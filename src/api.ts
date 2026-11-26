import { type Config, loadConfig, resolveToken } from "./config.ts";

export class ApiError extends Error {
	status: number;
	code: string;
	detail: unknown;
	constructor(status: number, code: string, message: string, detail?: unknown) {
		super(message);
		this.status = status;
		this.code = code;
		this.detail = detail;
	}
}

export interface ApiCall {
	method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
	/** 相对路径，例如 /api/narrators */
	path: string;
	body?: unknown;
	query?: Record<string, string | number | boolean | undefined>;
	/** 写操作：需要 config.allowWrite=true */
	write?: boolean;
	timeoutMs?: number;
}

function buildQuery(query?: Record<string, string | number | boolean | undefined>): string {
	if (!query) return "";
	const parts: string[] = [];
	for (const [k, v] of Object.entries(query)) {
		if (v === undefined) continue;
		parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
	}
	return parts.length ? `?${parts.join("&")}` : "";
}

/** 统一出口：所有请求都走这里，鉴权与写开关只在一个地方实现。 */
export async function call(cfg: Config, req: ApiCall): Promise<unknown> {
	const method = req.method ?? "GET";
	const isWrite = req.write ?? method !== "GET";
	if (isWrite && !cfg.allowWrite) {
		throw new ApiError(
			403,
			"WRITE_DISABLED",
			"写操作被禁用。运行 `narrafork-mcp set allowWrite true` 才允许创建会话/发消息/停止/改模型。",
		);
	}
	const token = resolveToken(cfg);
	if (!token) {
		throw new ApiError(
			401,
			"NO_TOKEN",
			`没有登录令牌。先运行 \`narrafork-mcp login\` 登录一次（令牌会存到 ${cfg.tokenFile}）。`,
		);
	}
	const url = `${cfg.baseUrl.replace(/\/$/, "")}${req.path}${buildQuery(req.query)}`;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), req.timeoutMs ?? cfg.timeoutMs);
	try {
		const res = await fetch(url, {
			method,
			signal: controller.signal,
			headers: {
				authorization: `Bearer ${token}`,
				accept: "application/json",
				...(req.body === undefined ? {} : { "content-type": "application/json" }),
				"accept-language": cfg.locale,
			},
			...(req.body === undefined ? {} : { body: JSON.stringify(req.body) }),
		});
		const text = await res.text();
		let parsed: unknown = text;
		if (text) {
			try {
				parsed = JSON.parse(text);
			} catch {
				/* 非 JSON 就原样返回文本 */
			}
		}
		if (!res.ok) {
			const obj = (parsed ?? {}) as { error?: string; code?: string; message?: string };
			throw new ApiError(
				res.status,
				obj.code ?? `HTTP_${res.status}`,
				obj.error ?? obj.message ?? `请求失败（HTTP ${res.status}）`,
				parsed,
			);
		}
		return parsed;
	} catch (err) {
		if (err instanceof ApiError) throw err;
		const e = err as Error;
		if (e.name === "AbortError") {
			throw new ApiError(408, "TIMEOUT", `请求超时（${req.timeoutMs ?? cfg.timeoutMs}ms）：${url}`);
		}
		throw new ApiError(
			0,
			"NETWORK",
			`连不上 NarraFork：${e.message}。确认服务在跑，且 config.json 的 baseUrl 正确（当前 ${cfg.baseUrl}）。`,
		);
	} finally {
		clearTimeout(timer);
	}
}

/** 便捷包装：用默认配置调用 */
export function api(req: ApiCall): Promise<unknown> {
	return call(loadConfig(), req);
}
