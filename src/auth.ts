import { ApiError, call } from "./api.ts";
import { type Config, saveToken } from "./config.ts";

/**
 * 会话令牌登录。
 *
 * 两条硬事实：
 * 1) 登录返回可能是会话（含 token）或 MFA 挑战（不含 token）。MFA 情况下拿不到
 *    令牌，只能明确告诉调用方"需要第二步"，不能静默失败。
 * 2) 登录是写操作，但它发生在还没有令牌的时候，所以不能走 call() 的 allowWrite 闸门。
 *
 * 设计约束：本模块不保存账号密码，也不做"配置里有密码就自动登录"。
 * 密码只在交互式 login 的那一次请求里存在，之后一律用令牌。
 */

export interface LoginResult {
	ok: boolean;
	token?: string;
	mfaRequired?: boolean;
	mfaToken?: string;
	methods?: string[];
	user?: unknown;
	message: string;
}

interface LoginResponse {
	user?: unknown;
	token?: string;
	language?: string;
	mfaRequired?: boolean;
	mfaToken?: string;
	methods?: string[];
}

/** 提取服务端返回的错误描述，尽量给出可操作的信息。 */
function describeFailure(status: number, body: unknown, text: string): string {
	const obj = (body ?? {}) as { error?: string; code?: string; message?: string };
	const detail = obj.error ?? obj.message ?? text.slice(0, 300);
	const code = obj.code ? `[${obj.code}] ` : "";
	if (status === 401) {
		return `${code}用户名或密码不正确（HTTP 401）。${detail}`;
	}
	if (status === 429) {
		return `${code}登录尝试过于频繁，请稍后再试（HTTP 429）。`;
	}
	return `${code}登录失败（HTTP ${status}）：${detail}`;
}

async function postJson(
	cfg: Config,
	path: string,
	payload: unknown,
): Promise<{
	ok: boolean;
	status: number;
	body: LoginResponse;
	text: string;
	networkError?: string;
}> {
	const url = `${cfg.baseUrl.replace(/\/$/, "")}${path}`;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
	try {
		const res = await fetch(url, {
			method: "POST",
			signal: controller.signal,
			headers: { "content-type": "application/json", accept: "application/json" },
			body: JSON.stringify(payload),
		});
		const text = await res.text();
		let body: LoginResponse = {};
		try {
			body = text ? (JSON.parse(text) as LoginResponse) : {};
		} catch {
			/* 非 JSON，按文本处理 */
		}
		return { ok: res.ok, status: res.status, body, text };
	} catch (err) {
		const e = err as Error;
		return {
			ok: false,
			status: 0,
			body: {},
			text: "",
			networkError:
				e.name === "AbortError"
					? `登录超时（${cfg.timeoutMs}ms）`
					: `连不上 NarraFork：${e.message}。确认服务在运行且地址正确（当前 ${cfg.baseUrl}）。`,
		};
	} finally {
		clearTimeout(timer);
	}
}

export async function login(cfg: Config, username: string, password: string): Promise<LoginResult> {
	if (!username || !password) {
		return { ok: false, message: "需要用户名和密码" };
	}
	const r = await postJson(cfg, "/api/auth/login", { username, password });
	if (r.networkError) return { ok: false, message: r.networkError };
	if (!r.ok) return { ok: false, message: describeFailure(r.status, r.body, r.text) };

	if (r.body.mfaRequired) {
		return {
			ok: false,
			mfaRequired: true,
			mfaToken: r.body.mfaToken,
			methods: r.body.methods,
			message: "该账号启用了两步验证，密码正确但还需输入验证码。",
		};
	}
	if (!r.body.token) {
		return {
			ok: false,
			user: r.body.user,
			message: "登录返回里没有令牌，无法继续。可能是服务版本不一致。",
		};
	}
	saveToken(cfg, r.body.token);
	return { ok: true, token: r.body.token, user: r.body.user, message: "登录成功，令牌已保存。" };
}

/** MFA 第二步：用 mfaToken + 验证码换真令牌。 */
export async function mfaVerify(
	cfg: Config,
	mfaToken: string,
	code: string,
	method: "totp" | "backup_code" = "totp",
): Promise<LoginResult> {
	const r = await postJson(cfg, "/api/auth/mfa/verify", { mfaToken, method, code });
	if (r.networkError) return { ok: false, message: `验证码校验请求失败：${r.networkError}` };
	if (!r.ok) {
		const obj = (r.body ?? {}) as { error?: string; code?: string };
		return {
			ok: false,
			message: `${obj.code ? `[${obj.code}] ` : ""}验证码校验失败（HTTP ${r.status}）：${obj.error ?? r.text.slice(0, 200)}`,
		};
	}
	if (!r.body.token) return { ok: false, message: "验证码通过但没有返回令牌。" };
	saveToken(cfg, r.body.token);
	return { ok: true, token: r.body.token, user: r.body.user, message: "两步验证通过，令牌已保存。" };
}

/**
 * 用当前令牌登出：通知服务端吊销该会话，再清除本地令牌。
 *
 * 服务端吊销失败（例如令牌已过期）不阻止本地清除——用户想登出就应该登出。
 */
export async function logout(cfg: Config): Promise<LoginResult> {
	let revoked = false;
	let note = "";
	try {
		await call(cfg, { method: "POST", path: "/api/auth/logout", write: true });
		revoked = true;
	} catch (err) {
		if (err instanceof ApiError) {
			note = `服务端会话未能吊销（${err.code}），可能已过期。`;
		}
	}
	return { ok: true, message: revoked ? "已登出，服务端会话已吊销。" : `本地令牌已清除。${note}` };
}
