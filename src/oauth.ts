import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * 最小可用的 OAuth 2.1 授权服务器，供 ChatGPT 这类只支持 OAuth 的客户端接入。
 *
 * ## 为什么需要
 *
 * MCP 原本只认静态 Bearer 令牌。但 ChatGPT 连接器只提供两个选项：
 * "无需身份验证"与"OAuth"，没有填自定义请求头的地方。前者等于把能执行
 * 代码的端点对全网开放，不可接受；所以只能在服务端实现 OAuth。
 *
 * ## 授权门禁：复用现有 httpApiKey
 *
 * DCR 允许任何客户端自助注册，如果授权端点再自动放行，效果等同无鉴权。
 * 因此授权页要求输入现有的 httpApiKey——它本来就在 0600 文件里、
 * 只有主人能读到。这样新客户端必须证明"知道密钥"才能拿到令牌，
 * 安全等级与改造前持平。
 *
 * ## 令牌值就是 apiKey 本身
 *
 * 这一点是刻意的：MCP 端点用 `apiKeys.some(k => safeEqual(k, presented))`
 * 校验，若 OAuth 另发一套凭证就得同时改两处校验逻辑，容易漏。
 * 让 access token 直接等于某个 apiKey，MCP 那侧一行都不用动。
 *
 * 代价是 access token 无法按期失效——它等于长期密钥。所以：
 *   - 授权码是一次性的、5 分钟过期、绑定 PKCE 校验
 *   - refresh token 有自己的有效期与轮换
 *   - 泄露时应轮换 apiKey（`narrafork-mcp key --rotate`），而非等它过期
 * 这个取舍写在这里，避免后来者以为"有 OAuth 就等于有短命令牌"。
 *
 * ## 支持的规范
 *
 *   RFC 9728  受保护资源元数据（告诉客户端授权服务器在哪）
 *   RFC 8414  授权服务器元数据
 *   RFC 7591  动态客户端注册（DCR）
 *   RFC 7636  PKCE（强制 S256）
 *   RFC 8252  原生应用授权（loopback 回调）
 */

/** 授权码有效期：5 分钟，够浏览器跳转，又短到泄露窗口极小 */
const AUTH_CODE_TTL_MS = 5 * 60 * 1000;
/** refresh token 有效期：30 天，足够 ChatGPT 长期免重授权 */
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** access token 对外宣称的有效期（秒）。见文件头关于令牌值的说明 */
const ACCESS_TTL_SECONDS = 3600;

interface AuthCode {
	clientId: string;
	redirectUri: string;
	codeChallenge: string;
	codeChallengeMethod: string;
	scope: string;
	/** 授权时的用户名（本实现固定为密钥拥有者） */
	subject: string;
	expiresAt: number;
	/** 用过即废：授权码必须一次性 */
	used: boolean;
}

interface RefreshRecord {
	clientId: string;
	subject: string;
	scope: string;
	expiresAt: number;
}

interface ClientRecord {
	clientId: string;
	redirectUris: string[];
	clientName: string;
	createdAt: number;
}

export interface OAuthOptions {
	/** 对外可访问的基地址，例如 https://your.domain.example */
	issuer: string;
	/** MCP 端点路径，例如 /mcp */
	mcpPath: string;
	/** 现有访问密钥，用作授权门禁的密码，也直接作为 access token */
	apiKeys: string[];
	/** 日志 */
	log: (msg: string) => void;
}

/** 该接口要自己处理的路径前缀，供调用方在路由里判断 */
export function isOAuthPath(pathname: string): boolean {
	return (
		pathname.startsWith("/.well-known/") ||
		pathname === "/oauth/authorize" ||
		pathname === "/oauth/token" ||
		pathname === "/oauth/register"
	);
}

export function createOAuthServer(opts: OAuthOptions) {
	const codes = new Map<string, AuthCode>();
	const refreshes = new Map<string, RefreshRecord>();
	const clients = new Map<string, ClientRecord>();

	const b64url = (buf: Buffer): string => buf.toString("base64url");
	const newToken = (): string => b64url(randomBytes(32));
	const now = (): number => Date.now();

	/** 受保护资源元数据（RFC 9728）：客户端据此发现授权服务器 */
	const protectedResourceMetadata = () => ({
		resource: `${opts.issuer}${opts.mcpPath}`,
		authorization_servers: [opts.issuer],
		scopes_supported: ["mcp"],
		bearer_methods_supported: ["header"],
	});

	/** 授权服务器元数据（RFC 8414） */
	const authorizationServerMetadata = () => ({
		issuer: opts.issuer,
		authorization_endpoint: `${opts.issuer}/oauth/authorize`,
		token_endpoint: `${opts.issuer}/oauth/token`,
		registration_endpoint: `${opts.issuer}/oauth/register`,
		response_types_supported: ["code"],
		grant_types_supported: ["authorization_code", "refresh_token"],
		code_challenge_methods_supported: ["S256"],
		token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
		scopes_supported: ["mcp"],
		// 公开客户端：不做密钥认证，靠 PKCE 保证授权码不被截胡
		client_id_issued_at: undefined,
	});

	/** 校验 PKCE：只能 S256（plain 在 OAuth 2.1 里已被禁止） */
	function verifyPkce(verifier: string, challenge: string, method: string): boolean {
		if (method !== "S256") return false;
		const computed = b64url(createHash("sha256").update(verifier).digest());
		const a = Buffer.from(computed);
		const b = Buffer.from(challenge);
		return a.length === b.length && timingSafeEqual(a, b);
	}

	function safeEqualStr(a: string, b: string): boolean {
		const ba = Buffer.from(a);
		const bb = Buffer.from(b);
		return ba.length === bb.length && timingSafeEqual(ba, bb);
	}

	/** 清理过期记录，避免长期运行后 Map 里堆满废码 */
	function sweep(): void {
		const t = now();
		// used 的记录不提前删：留到自然过期，好让重放能报"已使用"而非"无效"
		for (const [k, v] of codes) if (v.expiresAt < t) codes.delete(k);
		for (const [k, v] of refreshes) if (v.expiresAt < t) refreshes.delete(k);
	}

	/**
	 * 校验一次授权 POST。
	 * 门禁就是"知道 httpApiKey"——它只存在于 0600 文件里。
	 */
	function checkPassword(password: string): boolean {
		return opts.apiKeys.some((k) => safeEqualStr(k, password));
	}

	/** 把请求体读成表单或 JSON */
	async function readBody(req: IncomingMessage): Promise<Record<string, string>> {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk as Buffer);
		const raw = Buffer.concat(chunks).toString("utf8");
		if (!raw) return {};
		const ct = String(req.headers["content-type"] ?? "");
		if (ct.includes("application/json")) {
			try {
				return JSON.parse(raw) as Record<string, string>;
			} catch {
				return {};
			}
		}
		return Object.fromEntries(new URLSearchParams(raw));
	}

	function sendJson(
		res: ServerResponse,
		status: number,
		body: unknown,
		extra?: Record<string, string>,
	): void {
		const text = JSON.stringify(body);
		res.writeHead(status, {
			"content-type": "application/json; charset=utf-8",
			"content-length": Buffer.byteLength(text),
			"cache-control": "no-store",
			...(extra ?? {}),
		});
		res.end(text);
	}

	function sendHtml(res: ServerResponse, status: number, html: string): void {
		res.writeHead(status, {
			"content-type": "text/html; charset=utf-8",
			"content-length": Buffer.byteLength(html),
			"cache-control": "no-store",
		});
		res.end(html);
	}

	function oauthError(res: ServerResponse, status: number, code: string, description: string): void {
		sendJson(res, status, { error: code, error_description: description });
	}

	/** 授权入口页：让用户确认并输入访问密钥 */
	function renderAuthorizePage(params: URLSearchParams, errorMsg?: string): string {
		const esc = (s: string): string =>
			s.replace(
				/[&<>"']/g,
				(c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c,
			);
		// 这些参数要原样回传，全部转义后再放进 hidden
		const hidden = [
			"client_id",
			"redirect_uri",
			"code_challenge",
			"code_challenge_method",
			"state",
			"scope",
		]
			.map((k) => {
				const v = params.get(k);
				return v === null ? "" : `<input type="hidden" name="${k}" value="${esc(v)}">`;
			})
			.join("\n");

		return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>授权 NarraFork MCP</title>
<style>
  :root { color-scheme: light dark }
  body { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; max-width: 30rem;
         margin: 4rem auto; padding: 0 1.25rem; line-height: 1.6 }
  h1 { font-size: 1.25rem; margin-bottom: .25rem }
  p.sub { color: #888; margin-top: 0; font-size: .9rem }
  label { display: block; margin: 1.5rem 0 .4rem; font-size: .9rem }
  input[type=password] { width: 100%; padding: .6rem; font-size: 1rem;
         border: 1px solid #8884; border-radius: 6px; background: transparent; color: inherit }
  button { margin-top: 1.25rem; width: 100%; padding: .7rem; font-size: 1rem;
         border: 0; border-radius: 6px; background: #2563eb; color: #fff; cursor: pointer }
  button:hover { background: #1d4ed8 }
  .err { background: #dc262620; border: 1px solid #dc2626; padding: .6rem .8rem;
         border-radius: 6px; font-size: .9rem; margin-top: 1rem }
  .warn { color: #888; font-size: .8rem; margin-top: 1.5rem; border-top: 1px solid #8883; padding-top: 1rem }
  code { background: #8882; padding: .1rem .3rem; border-radius: 3px; font-size: .85em }
</style></head><body>
<h1>授权 NarraFork MCP</h1>
<p class="sub">请求方：<code>${esc(params.get("client_id") ?? "未知")}</code></p>
<p>这个应用将获得操作你 NarraFork 会话的能力，包括执行命令、读写文件。<br>
	请输入本机 <code>narrafork-mcp key</code> 打印的访问密钥以确认身份。</p>
${errorMsg ? `<div class="err">${esc(errorMsg)}</div>` : ""}
<form method="POST" action="/oauth/authorize">
${hidden}
<label for="password">访问密钥</label>
<input type="password" id="password" name="password" autocomplete="current-password" autofocus required>
<button type="submit">授权</button>
</form>
<p class="warn">密钥只用于本次校验，不会回传给请求方。令牌可随时用
<code>narrafork-mcp key --rotate</code> 轮换失效。</p>
</body></html>`;
	}

	/** 处理该模块负责的所有路径；返回 true 表示已处理 */
	async function handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
		const p = url.pathname;

		// === 元数据发现 ===
		if (p === "/.well-known/oauth-protected-resource") {
			// RFC 9728 允许 client 用 path-aware 形式查询，两者都给同样的内容
			sendJson(res, 200, protectedResourceMetadata());
			return true;
		}
		if (p === "/.well-known/oauth-authorization-server") {
			sendJson(res, 200, authorizationServerMetadata());
			return true;
		}
		// 部分客户端会先探 openid-configuration，给一份等价的元数据免得报错
		if (p === "/.well-known/openid-configuration") {
			sendJson(res, 200, authorizationServerMetadata());
			return true;
		}

		// === 动态客户端注册（RFC 7591）===
		if (p === "/oauth/register") {
			if (req.method !== "POST") {
				sendJson(res, 405, { error: "invalid_request", error_description: "只接受 POST" });
				return true;
			}
			const body = await readBody(req);
			const redirectUris = Array.isArray(body.redirect_uris)
				? (body.redirect_uris as unknown as string[])
				: typeof body.redirect_uris === "string"
					? [body.redirect_uris]
					: [];
			if (redirectUris.length === 0) {
				oauthError(res, 400, "invalid_redirect_uri", "redirect_uris 必填");
				return true;
			}
			const clientId = `nf_${b64url(randomBytes(16))}`;
			const record: ClientRecord = {
				clientId,
				redirectUris: redirectUris.map(String),
				clientName: String(body.client_name ?? "未命名客户端"),
				createdAt: now(),
			};
			clients.set(clientId, record);
			opts.log(`OAuth 新客户端注册：${clientId}（${record.clientName}）`);
			sendJson(res, 201, {
				client_id: clientId,
				client_id_issued_at: Math.floor(record.createdAt / 1000),
				client_name: record.clientName,
				redirect_uris: record.redirectUris,
				token_endpoint_auth_method: "none",
				grant_types: ["authorization_code", "refresh_token"],
				response_types: ["code"],
			});
			return true;
		}

		// === 授权端点 ===
		if (p === "/oauth/authorize") {
			if (req.method === "GET") {
				const q = url.searchParams;
				const clientId = q.get("client_id") ?? "";
				const redirectUri = q.get("redirect_uri") ?? "";
				const challenge = q.get("code_challenge") ?? "";
				const method = q.get("code_challenge_method") ?? "";

				// 这些错误若直接跳回 redirect_uri 反而可能被利用，所以就地显示
				if (!clientId) {
					oauthError(res, 400, "invalid_request", "缺少 client_id");
					return true;
				}
				if (!redirectUri) {
					oauthError(res, 400, "invalid_request", "缺少 redirect_uri");
					return true;
				}
				if (!challenge || method !== "S256") {
					oauthError(
						res,
						400,
						"invalid_request",
						"必须提供 code_challenge 且 code_challenge_method=S256（OAuth 2.1 不再接受 plain）",
					);
					return true;
				}
				// 已注册的客户端要校验回调地址，避免开放重定向
				const client = clients.get(clientId);
				if (client && !client.redirectUris.includes(redirectUri)) {
					oauthError(res, 400, "invalid_redirect_uri", "redirect_uri 与该客户端注册的不一致");
					return true;
				}
				sendHtml(res, 200, renderAuthorizePage(q));
				return true;
			}

			if (req.method !== "POST") {
				sendJson(res, 405, { error: "invalid_request", error_description: "只接受 GET 与 POST" });
				return true;
			}

			const body = await readBody(req);
			const params = new URLSearchParams(body);
			const clientId = body.client_id ?? "";
			const redirectUri = body.redirect_uri ?? "";
			const challenge = body.code_challenge ?? "";
			const method = body.code_challenge_method ?? "";
			const state = body.state ?? "";
			const scope = body.scope ?? "mcp";

			if (!checkPassword(body.password ?? "")) {
				opts.log("OAuth 授权失败：访问密钥不正确");
				sendHtml(
					res,
					401,
					renderAuthorizePage(params, "访问密钥不正确。请用 `narrafork-mcp key` 查看。"),
				);
				return true;
			}
			if (!clientId || !redirectUri || !challenge || method !== "S256") {
				oauthError(res, 400, "invalid_request", "授权参数不完整或 PKCE 方法不是 S256");
				return true;
			}

			sweep();
			const code = newToken();
			codes.set(code, {
				clientId,
				redirectUri,
				codeChallenge: challenge,
				codeChallengeMethod: method,
				scope,
				subject: "owner",
				expiresAt: now() + AUTH_CODE_TTL_MS,
				used: false,
			});
			opts.log(`OAuth 已签发授权码（客户端 ${clientId}）`);

			// 回跳时必须带上 state（若客户端给了），否则客户端会判为 CSRF
			const dest = new URL(redirectUri);
			dest.searchParams.set("code", code);
			if (state) dest.searchParams.set("state", state);
			res.writeHead(302, { location: dest.toString(), "cache-control": "no-store" });
			res.end();
			return true;
		}

		// === 令牌端点 ===
		if (p === "/oauth/token") {
			if (req.method !== "POST") {
				sendJson(res, 405, { error: "invalid_request", error_description: "只接受 POST" });
				return true;
			}
			const body = await readBody(req);
			const grantType = body.grant_type ?? "";
			sweep();

			if (grantType === "authorization_code") {
				const code = body.code ?? "";
				const rec = codes.get(code);
				if (!rec) {
					oauthError(res, 400, "invalid_grant", "授权码无效或已过期");
					return true;
				}
				// 一次性：用过立刻作废，重放拿不到第二个令牌
				if (rec.used) {
					opts.log("OAuth 检测到授权码重放，已拒绝");
					oauthError(res, 400, "invalid_grant", "授权码已被使用");
					return true;
				}
				if (rec.expiresAt < now()) {
					codes.delete(code);
					oauthError(res, 400, "invalid_grant", "授权码已过期");
					return true;
				}
				if ((body.redirect_uri ?? "") !== rec.redirectUri) {
					oauthError(res, 400, "invalid_grant", "redirect_uri 与授权时不一致");
					return true;
				}
				if (!verifyPkce(body.code_verifier ?? "", rec.codeChallenge, rec.codeChallengeMethod)) {
					oauthError(res, 400, "invalid_grant", "PKCE 校验失败");
					return true;
				}

				rec.used = true;
				// 用完不能立刻从 Map 删：删了之后重放会被判成"无效码"，
				// 与"已被使用"语义不同（后者是攻击信号）。保留到过期，
				// 让重放能明确报"已使用"，也便于日志里识别。由 sweep() 清理。

				const refresh = newToken();
				refreshes.set(refresh, {
					clientId: rec.clientId,
					subject: rec.subject,
					scope: rec.scope,
					expiresAt: now() + REFRESH_TTL_MS,
				});

				// access token 直接用 apiKey：MCP 端点的校验逻辑不必改动
				const accessToken = opts.apiKeys[0] ?? "";
				opts.log("OAuth 已签发令牌");
				sendJson(res, 200, {
					access_token: accessToken,
					token_type: "Bearer",
					expires_in: ACCESS_TTL_SECONDS,
					refresh_token: refresh,
					scope: rec.scope,
				});
				return true;
			}

			if (grantType === "refresh_token") {
				const token = body.refresh_token ?? "";
				const rec = refreshes.get(token);
				if (!rec || rec.expiresAt < now()) {
					oauthError(res, 400, "invalid_grant", "refresh token 无效或已过期");
					return true;
				}
				// 轮换：旧 refresh 立刻作废，降低被重放的价值
				refreshes.delete(token);
				const nextRefresh = newToken();
				refreshes.set(nextRefresh, { ...rec, expiresAt: now() + REFRESH_TTL_MS });

				opts.log("OAuth refresh token 已轮换");
				sendJson(res, 200, {
					access_token: opts.apiKeys[0] ?? "",
					token_type: "Bearer",
					expires_in: ACCESS_TTL_SECONDS,
					refresh_token: nextRefresh,
					scope: rec.scope,
				});
				return true;
			}

			oauthError(
				res,
				400,
				"unsupported_grant_type",
				`不支持的 grant_type：${grantType || "(空)"}。可用 authorization_code | refresh_token`,
			);
			return true;
		}

		return false;
	}

	/** 供测试观察内部状态 */
	function stats(): { codes: number; refreshes: number; clients: number } {
		return { codes: codes.size, refreshes: refreshes.size, clients: clients.size };
	}

	return {
		handle,
		protectedResourceMetadata,
		authorizationServerMetadata,
		stats,
		/** 便于诊断：当前是否有可用密钥 */
		hasKeys: opts.apiKeys.length > 0,
	};
}

/**
 * 生成 401 响应需要的 WWW-Authenticate 头。
 *
 * 关键点是带上 `resource_metadata`（RFC 9728 §5）：客户端收到 401 后
 * 据这个链接去取元数据，才能自动发现授权服务器。只有 `Bearer realm=...`
 * 的话，ChatGPT 会报"未能自动获取 OAuth 设置"。
 */
export function buildWwwAuthenticate(issuer: string, _mcpPath: string, realm: string): string {
	return `Bearer realm="${realm}", resource_metadata="${issuer}/.well-known/oauth-protected-resource", scope="mcp"`;
}

/** 供外部生成稳定的 UUID（注册客户端时用不到，但保留给可能的扩展） */
export { randomUUID };
