import { randomUUID, timingSafeEqual } from "node:crypto";
import {
	createServer,
	type IncomingMessage,
	request,
	type Server,
	type ServerResponse,
} from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Config } from "./config.ts";
import { createMcpServer, enabledToolCount } from "./mcp.ts";
import { buildWwwAuthenticate, createOAuthServer, isOAuthPath } from "./oauth.ts";
import { buildProxyTarget, matchPreview, type PreviewEntry } from "./preview.ts";

/**
 * Streamable HTTP 模式的 MCP 服务。
 *
 * 为什么要单独一个入口：ChatGPT / Devin 这类跑在云上的客户端拿不到本机
 * 127.0.0.1，也没法 fork 子进程跑 stdio，只能连一个公网可达的 HTTPS 端点。
 * stdio 模式保留给本地客户端（Claude Code / Cursor / Codex / VS Code）。
 *
 * 安全边界（重要）：
 * 本服务能通过 NarraFork 触发代码执行（nf_git 写操作、会话自身的工具调用），
 * 一旦露出公网就等于交出宿主机器。
 * 因此这里强制要求 Bearer 令牌，没有"无鉴权"模式可选。
 */

/**
 * 把预览请求转发到本机目标端口。
 *
 * 为什么用 http.request 而不是 fetch：需要原样透传方法、头、请求体，
 * 且要支持流式响应——dev server 的 HMR 与 SSE 都是长连接，fetch 会把
 * 整个响应缓冲下来，等于把实时性丢掉。
 *
 * 逐跳头部（connection / transfer-encoding 等）不转发，由 Node 自己管。
 */
function proxyPreview(
	entry: PreviewEntry,
	rest: string,
	req: IncomingMessage,
	res: ServerResponse,
): void {
	const target = buildProxyTarget(entry, rest, req.headers);

	const upstream = request(
		{
			host: target.host,
			port: target.port,
			method: req.method,
			path: target.path,
			headers: target.headers,
		},
		(up) => {
			// 透传状态码与响应头，但去掉逐跳字段
			const headers = { ...up.headers };
			delete headers.connection;
			delete headers["transfer-encoding"];
			res.writeHead(up.statusCode ?? 502, headers);
			up.pipe(res);
		},
	);

	upstream.on("error", (err) => {
		// 目标端口没在监听是最常见的情况，给出可操作的提示而不是裸露的 ECONNREFUSED
		if (!res.headersSent) {
			sendJson(res, 502, {
				error: "preview_upstream_failed",
				message: `无法连接到 127.0.0.1:${entry.port}：${err.message}。确认那个端口上的服务已经启动。`,
			});
		} else {
			res.end();
		}
	});

	// 请求体直接管道过去，避免缓冲大上传
	req.pipe(upstream);
}

export interface HttpServeOptions {
	cfg: Config;
	host: string;
	port: number;
	/** 路径，默认 /mcp */
	path: string;
	/** 必填：客户端需携带的 Bearer 令牌 */
	apiKeys: string[];
	/** 额外禁用的工具名 */
	disabledTools?: readonly string[];
	/** 工具暴露粒度：compact（8 个聚合，默认）或 full（全部精确工具） */
	profile?: "compact" | "full";
	/**
	 * 对外可访问的基地址，例如 https://your.domain.example。
	 *
	 * OAuth 元数据里的所有 URL 都要是绝对地址，客户端据此发现授权服务器。
	 * 省略时按请求头推断（见 resolveIssuer），但反向代理下推断容易出错，
	 * 部署时应显式配置。
	 */
	issuer?: string;
	/** 允许的 CORS 来源；空数组表示不加 CORS 头 */
	corsOrigins: string[];
	/** 单次请求体的最大字节数，默认 4MB */
	maxBodyBytes: number;
	/**
	 * 以 JSON 而非 SSE 流返回响应。
	 *
	 * 默认 false（SSE，符合规范且支持流式进度）。置 true 时每个请求
	 * 得到标准 JSON 响应，便于简单客户端与自动化测试断言。
	 */
	enableJsonResponse?: boolean;
	log: (...parts: unknown[]) => void;
}

/** 一个已建立的 MCP 会话 */
interface Session {
	transport: StreamableHTTPServerTransport;
	server: ReturnType<typeof createMcpServer>;
	lastSeen: number;
}

const DEFAULT_MAX_BODY = 4 * 1024 * 1024;

/**
 * 常量时间比较，避免用响应时间猜令牌。
 *
 * 先比长度会泄漏长度信息，但长度本身不足以缩小搜索空间；
 * 真正的防护是 timingSafeEqual 对等长输入不提前返回。
 */
function safeEqual(a: string, b: string): boolean {
	const ba = Buffer.from(a, "utf8");
	const bb = Buffer.from(b, "utf8");
	if (ba.length !== bb.length) return false;
	return timingSafeEqual(ba, bb);
}

/** 从 Authorization 头里取 Bearer 令牌；也接受 X-API-Key，方便不支持自定义头的客户端 */
function extractToken(req: IncomingMessage): string {
	const auth = req.headers.authorization;
	if (typeof auth === "string") {
		const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
		const token = m?.[1]?.trim();
		if (token) return token;
	}
	const apiKey = req.headers["x-api-key"];
	if (typeof apiKey === "string") return apiKey.trim();
	return "";
}

/** 读取请求体并限制大小，超限直接断开而不是把内存吃光 */
async function readBody(req: IncomingMessage, limit: number): Promise<unknown> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of req) {
		const buf = chunk as Buffer;
		size += buf.length;
		if (size > limit) {
			throw new Error(`请求体超过上限 ${limit} 字节`);
		}
		chunks.push(buf);
	}
	if (size === 0) return undefined;
	const text = Buffer.concat(chunks).toString("utf8");
	if (!text.trim()) return undefined;
	try {
		return JSON.parse(text);
	} catch {
		throw new Error("请求体不是合法 JSON");
	}
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
	const body = JSON.stringify(payload);
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"content-length": Buffer.byteLength(body),
	});
	res.end(body);
}

/** JSON-RPC 形态的错误响应，MCP 客户端能正确解析 */
function sendRpcError(res: ServerResponse, status: number, code: number, message: string): void {
	sendJson(res, status, {
		jsonrpc: "2.0",
		error: { code, message },
		id: null,
	});
}

export function createHttpServer(opts: HttpServeOptions): Server {
	const { cfg, path, apiKeys, log } = opts;
	const maxBody = opts.maxBodyBytes > 0 ? opts.maxBodyBytes : DEFAULT_MAX_BODY;
	const sessions = new Map<string, Session>();

	// 会话清理：客户端异常断开时不会有 DELETE 请求，只能靠空闲超时兜底
	const SESSION_IDLE_MS = 30 * 60 * 1000;
	const sweeper = setInterval(() => {
		const now = Date.now();
		for (const [id, s] of sessions) {
			if (now - s.lastSeen > SESSION_IDLE_MS) {
				log(`会话空闲超时，回收 ${id}`);
				sessions.delete(id);
				void s.transport.close().catch(() => {});
				void s.server.close().catch(() => {});
			}
		}
	}, 60 * 1000);
	sweeper.unref();

	/**
	 * 推断对外基地址。
	 *
	 * 反向代理/隧道后面，req.headers.host 是代理转发来的原始 host，
	 * x-forwarded-proto 才指示真实协议。没配置 issuer 时按这个推，
	 * 但代理链复杂时可能推错——所以部署环境应当显式设置 issuer。
	 */
	function resolveIssuer(req: IncomingMessage): string {
		if (opts.issuer) return opts.issuer.replace(/\/$/, "");
		const host = String(req.headers.host ?? `localhost:${opts.port}`);
		const protoHeader = req.headers["x-forwarded-proto"];
		const proto = typeof protoHeader === "string" ? protoHeader.split(",")[0]?.trim() : undefined;
		return `${proto || "http"}://${host}`;
	}

	/*
	 * OAuth 授权服务器。
	 *
	 * ChatGPT 的 MCP 连接器只提供"无鉴权"与"OAuth"两个选项，没有填
	 * 静态 Bearer 令牌的地方。无鉴权等于把能执行代码的端点公开，
	 * 所以必须提供 OAuth。授权门禁复用现有 httpApiKey：新客户端要证明
	 * "知道密钥"才能拿到令牌，安全等级与改造前持平。
	 */
	let oauth: ReturnType<typeof createOAuthServer> | null = null;
	function getOAuth(req: IncomingMessage): ReturnType<typeof createOAuthServer> {
		if (!oauth) {
			oauth = createOAuthServer({
				issuer: resolveIssuer(req),
				mcpPath: path,
				apiKeys,
				log: (m) => log(m),
			});
		}
		return oauth;
	}

	function applyCors(req: IncomingMessage, res: ServerResponse): void {
		if (opts.corsOrigins.length === 0) return;
		const origin = req.headers.origin;
		if (typeof origin !== "string") return;
		const allowed = opts.corsOrigins.includes("*") || opts.corsOrigins.includes(origin);
		if (!allowed) return;
		res.setHeader("access-control-allow-origin", origin);
		res.setHeader("vary", "Origin");
		res.setHeader(
			"access-control-allow-headers",
			"authorization, content-type, x-api-key, mcp-session-id, mcp-protocol-version",
		);
		res.setHeader("access-control-allow-methods", "GET, POST, DELETE, OPTIONS");
		res.setHeader("access-control-expose-headers", "mcp-session-id, mcp-protocol-version");
	}

	/**
	 * 建一个新会话：独立 McpServer + 独立 transport。
	 *
	 * session id 由 SDK 在 initialize 响应时生成，因此登记动作放在
	 * onsessioninitialized 回调里——那一刻才拿得到真实 id。
	 */
	async function openSession(): Promise<Session> {
		let session: Session | null = null;
		const server = createMcpServer({
			cfg,
			remote: true,
			disabledTools: opts.disabledTools,
			profile: opts.profile,
		});
		const transport = new StreamableHTTPServerTransport({
			sessionIdGenerator: () => randomUUID(),
			...(opts.enableJsonResponse ? { enableJsonResponse: true } : {}),
			onsessioninitialized: (sid) => {
				if (!session) return;
				session.lastSeen = Date.now();
				sessions.set(sid, session);
				log(`新会话 ${sid}`);
			},
		});
		transport.onclose = () => {
			const sid = transport.sessionId;
			if (sid) sessions.delete(sid);
		};
		await server.connect(transport);
		session = { transport, server, lastSeen: Date.now() };
		return session;
	}

	/** 初始化失败时立刻回收，别留下永不使用的会话 */
	function discardSession(session: Session): void {
		for (const [id, s] of sessions) {
			if (s === session) sessions.delete(id);
		}
		void session.transport.close().catch(() => {});
		void session.server.close().catch(() => {});
	}

	const httpServer = createServer((req, res) => {
		void handle(req, res).catch((err: unknown) => {
			log("请求处理异常", err instanceof Error ? err.message : String(err));
			if (!res.headersSent) {
				sendRpcError(res, 500, -32603, "内部错误");
			} else {
				res.end();
			}
		});
	});

	async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
		applyCors(req, res);

		// 健康检查不需要鉴权：隧道侧做存活探测时通常不带令牌
		if (url.pathname === "/healthz") {
			res.writeHead(200, { "content-type": "text/plain" });
			res.end("ok");
			return;
		}

		/*
		 * OAuth 端点与元数据发现。
		 *
		 * 这些路径必须在 MCP 鉴权之前处理：客户端正是在"还没有令牌"时
		 * 才来取元数据、走授权流程。放在鉴权后面会形成死循环。
		 *
		 * 它们自身的安全边界由授权端点的密钥门禁保证，不是无鉴权裸奔。
		 */
		if (isOAuthPath(url.pathname)) {
			const handled = await getOAuth(req).handle(req, res, url);
			if (handled) return;
		}

		// 预检请求在鉴权之前返回，否则浏览器侧会看到 401 而不是 CORS 失败
		if (req.method === "OPTIONS") {
			res.writeHead(204);
			res.end();
			return;
		}

		/*
		 * 端口预览：形如 /<16位hex前缀>/<rest> 的请求转发到本机某个端口。
		 *
		 * 放在 MCP 端点判断之前，因为预览路径与 MCP 路径是并列的两类入口。
		 * 鉴权仍然必需——预览通道能访问 dev server，那也是本机资源，
		 * 不能因为"路径不同"就跳过令牌检查。
		 */
		const preview = matchPreview(url.pathname);
		if (preview) {
			const presentedKey = extractToken(req);
			if (!presentedKey || !apiKeys.some((k) => safeEqual(k, presentedKey))) {
				res.setHeader("www-authenticate", 'Bearer realm="narrafork-mcp-preview"');
				sendJson(res, 401, { error: "unauthorized", message: "预览通道同样需要访问令牌" });
				return;
			}
			proxyPreview(preview.entry, preview.rest, req, res);
			return;
		}

		if (url.pathname !== path) {
			sendJson(res, 404, {
				error: "not_found",
				message: `未知路径。MCP 端点是 ${path}；端口预览需先 nf_preview expose 得到带前缀的地址`,
			});
			return;
		}

		/*
		 * 鉴权：无令牌不进入协议层。
		 *
		 * WWW-Authenticate 必须带 resource_metadata（RFC 9728 §5）——
		 * 客户端收到 401 后据此去取元数据，才能自动发现授权服务器。
		 * 只给 `Bearer realm=...` 的话，ChatGPT 会报"未能自动获取 OAuth 设置"。
		 */
		const presented = extractToken(req);
		if (!presented || !apiKeys.some((k) => safeEqual(k, presented))) {
			res.setHeader(
				"www-authenticate",
				buildWwwAuthenticate(resolveIssuer(req), path, "narrafork-mcp"),
			);
			sendRpcError(res, 401, -32001, "缺少或错误的访问令牌");
			return;
		}

		if (req.method !== "POST" && req.method !== "GET" && req.method !== "DELETE") {
			res.writeHead(405, { allow: "GET, POST, DELETE, OPTIONS" });
			res.end();
			return;
		}

		const sidHeader = req.headers["mcp-session-id"];
		const sid = typeof sidHeader === "string" ? sidHeader : "";

		// 已有会话：直接复用
		if (sid) {
			const session = sessions.get(sid);
			if (!session) {
				// 服务端重启或空闲回收后，旧 session id 必须让客户端重新 initialize
				sendRpcError(res, 404, -32001, "会话不存在或已过期，请重新 initialize");
				return;
			}
			session.lastSeen = Date.now();
			const body = req.method === "POST" ? await readBody(req, maxBody) : undefined;
			await session.transport.handleRequest(req, res, body);
			return;
		}

		// 无会话 ID：只有 POST（initialize）可以新建会话
		if (req.method !== "POST") {
			sendRpcError(res, 400, -32000, "缺少 mcp-session-id 头");
			return;
		}

		const body = await readBody(req, maxBody);
		const session = await openSession();
		await session.transport.handleRequest(req, res, body);

		// 没能生成 session id 说明 initialize 失败，立刻回收
		if (!session.transport.sessionId) discardSession(session);
	}

	return httpServer;
}

export interface StartHttpResult {
	server: Server;
	url: string;
	toolCount: number;
	close: () => Promise<void>;
}

/**
 * 启动 HTTP 服务并返回可关闭的句柄。
 *
 * 抽成函数而不是入口脚本，是为了让测试能直接拿到端口和关闭方法。
 */
export async function startHttpServer(opts: HttpServeOptions): Promise<StartHttpResult> {
	const server = createHttpServer(opts);
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(opts.port, opts.host, () => {
			server.off("error", reject);
			resolve();
		});
	});

	const addr = server.address();
	const port = typeof addr === "object" && addr ? addr.port : opts.port;
	const hostForUrl = opts.host === "0.0.0.0" || opts.host === "::" ? "127.0.0.1" : opts.host;
	const url = `http://${hostForUrl}:${port}${opts.path}`;

	return {
		server,
		url,
		toolCount: enabledToolCount({
			cfg: opts.cfg,
			remote: true,
			disabledTools: opts.disabledTools,
			profile: opts.profile,
		}),
		close: async () => {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}
