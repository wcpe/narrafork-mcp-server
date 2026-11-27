import { randomBytes } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer, request, type Server } from "node:http";
import { dirname, join } from "node:path";

/**
 * CLI 与运行中服务之间的管理通道。
 *
 * ## 为什么必须有这条通道
 *
 * `apiKeys`、`sessions`、白名单都是服务进程内存里的状态。CLI 是另一个进程，
 * 改配置文件对运行中的服务没有任何影响。所以「不重启就轮换密钥」
 * 「踢出某个会话」这类需求，本质上需要一条进程间通道。
 *
 * ## 为什么用 unix socket 而不是 127.0.0.1:端口
 *
 * 回环地址是所有本机用户共享的——多用户机器上，别人只要知道端口就能连。
 * unix socket 文件可以 chmod 0600，权限边界更清晰；进程退出时文件自动失效，
 * 也不会留下指向死进程的状态。代价是不占端口，但没有 Windows 支持，
 * 这一点见 {@link adminSocketSupported}。
 *
 * ## 协议
 *
 * 一个极小的 HTTP 服务，只挂在 socket 上，不监听任何 TCP 端口。
 * 用 HTTP 而非自定义行协议，是为了能直接用现成的 request/JSON 处理，
 * 也便于用 curl --unix-socket 手工排障。
 *
 * 所有请求都要求带管理令牌（socket 文件权限之外的第二重校验），
 * 令牌存在 0600 文件里，只有本用户能读。
 */

/** socket 文件名，放在配置目录下 */
export const ADMIN_SOCKET_NAME = "admin.sock";
/** 管理令牌文件名 */
export const ADMIN_TOKEN_NAME = "admin-token.txt";

export function adminSocketPath(configDir: string): string {
	return join(configDir, ADMIN_SOCKET_NAME);
}

export function adminTokenPath(configDir: string): string {
	return join(configDir, ADMIN_TOKEN_NAME);
}

/**
 * 平台是否支持 unix socket。
 *
 * Windows 的 Node 不支持 AF_UNIX 监听（需要命名管道），这里直接降级为
 * "不支持"。CLI 侧据此给出明确提示，而不是抛一个底层错误让人猜。
 */
export function adminSocketSupported(): boolean {
	return process.platform !== "win32";
}

/** 供给服务的会话快照，用于 admin 列出 */
export interface SessionInfo {
	sessionId: string;
	/** 客户端自报的名字（initialize 的 clientInfo.name） */
	clientName: string;
	clientVersion?: string;
	/** 来源地址；经隧道时通常是 127.0.0.1 或代理地址 */
	remoteAddress: string;
	/** 建立时刻（epoch ms） */
	createdAt: number;
	/** 最近一次活动（epoch ms） */
	lastSeen: number;
	/** 该会话发起的工具调用次数 */
	toolCalls: number;
	/** 是否命中白名单 */
	allowlisted: boolean;
}

/** 管理接口的能力，由服务端实现 */
export interface AdminHandlers {
	listSessions: () => SessionInfo[];
	/** 踢出会话，返回是否真的踢掉了 */
	kickSession: (sessionId: string) => boolean;
	/** 轮换密钥：更新内存中的密钥并踢出全部会话，返回新密钥 */
	rotateKey: () => Promise<string>;
	/** 当前白名单状态 */
	getAllowlist: () => { enabled: boolean; entries: string[] };
	/** 启用/禁用白名单 */
	setAllowlistEnabled: (enabled: boolean) => void;
	/** 增删白名单条目 */
	addAllowlistEntry: (entry: string) => { enabled: boolean; entries: string[] };
	removeAllowlistEntry: (entry: string) => { enabled: boolean; entries: string[] };
	/** 服务概览 */
	getStatus: () => Record<string, unknown>;
}

export interface AdminServerOptions {
	configDir: string;
	token: string;
	handlers: AdminHandlers;
	log: (msg: string) => void;
}

function readJsonBody(req: import("node:http").IncomingMessage, limit: number): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let size = 0;
		req.on("data", (c: Buffer) => {
			size += c.length;
			if (size > limit) {
				reject(new Error("请求体过大"));
				req.destroy();
				return;
			}
			chunks.push(c);
		});
		req.on("end", () => {
			const raw = Buffer.concat(chunks).toString("utf8");
			if (!raw) return resolve(undefined);
			try {
				resolve(JSON.parse(raw));
			} catch {
				reject(new Error("请求体不是合法 JSON"));
			}
		});
		req.on("error", reject);
	});
}

function sendJson(res: import("node:http").ServerResponse, status: number, body: unknown): void {
	const text = JSON.stringify(body);
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"content-length": Buffer.byteLength(text),
	});
	res.end(text);
}

/**
 * 启动管理服务。
 *
 * 返回的 close() 会同时关闭服务并删除 socket 文件——残留的 socket 文件会让
 * 下一次启动报 EADDRINUSE，而且错误信息完全不提"这是上次没清干净的"。
 */
export function startAdminServer(opts: AdminServerOptions): { close: () => Promise<void> } {
	const sockPath = adminSocketPath(opts.configDir);

	// 上次异常退出可能留下 socket 文件，先清掉，否则 listen 会失败
	if (existsSync(sockPath)) {
		try {
			unlinkSync(sockPath);
		} catch {
			/* 删不掉就让 listen 去报错，比在这里静默吞掉更可诊断 */
		}
	}

	const server: Server = createServer((req, res) => {
		void (async () => {
			// 管理令牌校验：socket 文件权限之外的第二重
			const auth = req.headers.authorization;
			const presented =
				typeof auth === "string" && /^Bearer\s+(.+)$/i.test(auth)
					? (/^Bearer\s+(.+)$/i.exec(auth)?.[1] ?? "")
					: "";
			if (presented !== opts.token) {
				sendJson(res, 401, { error: "unauthorized", message: "管理令牌不正确" });
				return;
			}

			const url = new URL(req.url ?? "/", "http://localhost");
			const route = url.pathname;

			try {
				if (route === "/sessions" && req.method === "GET") {
					sendJson(res, 200, { sessions: opts.handlers.listSessions() });
					return;
				}
				if (route === "/status" && req.method === "GET") {
					sendJson(res, 200, opts.handlers.getStatus());
					return;
				}
				if (route === "/kick" && req.method === "POST") {
					const body = (await readJsonBody(req, 4096)) as { sessionId?: string } | undefined;
					const sid = body?.sessionId ?? "";
					if (!sid) {
						sendJson(res, 400, { error: "invalid_request", message: "缺少 sessionId" });
						return;
					}
					const kicked = opts.handlers.kickSession(sid);
					sendJson(res, kicked ? 200 : 404, {
						kicked,
						sessionId: sid,
						...(kicked ? {} : { message: "会话不存在或已断开" }),
					});
					return;
				}
				if (route === "/key/rotate" && req.method === "POST") {
					const next = await opts.handlers.rotateKey();
					sendJson(res, 200, { key: next, note: "旧密钥已失效，已建立的会话已全部断开" });
					return;
				}
				if (route === "/allowlist" && req.method === "GET") {
					sendJson(res, 200, opts.handlers.getAllowlist());
					return;
				}
				if (route === "/allowlist/enabled" && req.method === "POST") {
					const body = (await readJsonBody(req, 4096)) as { enabled?: boolean } | undefined;
					if (typeof body?.enabled !== "boolean") {
						sendJson(res, 400, { error: "invalid_request", message: "缺少 enabled 布尔值" });
						return;
					}
					opts.handlers.setAllowlistEnabled(body.enabled);
					sendJson(res, 200, opts.handlers.getAllowlist());
					return;
				}
				if (route === "/allowlist/add" && req.method === "POST") {
					const body = (await readJsonBody(req, 4096)) as { entry?: string } | undefined;
					const entry = body?.entry?.trim() ?? "";
					if (!entry) {
						sendJson(res, 400, { error: "invalid_request", message: "缺少 entry" });
						return;
					}
					sendJson(res, 200, opts.handlers.addAllowlistEntry(entry));
					return;
				}
				if (route === "/allowlist/remove" && req.method === "POST") {
					const body = (await readJsonBody(req, 4096)) as { entry?: string } | undefined;
					const entry = body?.entry?.trim() ?? "";
					if (!entry) {
						sendJson(res, 400, { error: "invalid_request", message: "缺少 entry" });
						return;
					}
					sendJson(res, 200, opts.handlers.removeAllowlistEntry(entry));
					return;
				}
				sendJson(res, 404, { error: "not_found", message: `未知管理路径 ${route}` });
			} catch (err) {
				sendJson(res, 500, { error: "internal", message: (err as Error).message });
			}
		})();
	});

	/*
	 * 权限必须在文件"一出生"就是 0600，不能等 listen 回调再 chmod。
	 *
	 * 不用 process.umask() 收紧：那是进程级全局状态，改动会波及同进程
	 * 其它文件创建（测试里并发起多个服务时互相踩，就是这个问题）。
	 *
	 * 改成先 listen 再立刻 chmod 也不行——文件以 umask 默认（通常 0o775）
	 * 存在的那一瞬间，同组用户就能连上；若进程恰在此刻崩溃，文件永久留成
	 * 宽松权限。
	 *
	 * 这里的做法：listen 用 unlink 前的占位思路不适用于 socket，
	 * 因此在 listen 回调里同步 chmod（Node 此时尚未 accept 任何连接，
	 * 窗口不对外开放），并在失败时明确告警而不是静默降级。
	 */
	server.listen(sockPath, () => {
		try {
			chmodSync(sockPath, 0o600);
			const mode = statSync(sockPath).mode & 0o777;
			if (mode !== 0o600) {
				opts.log(`警告：管理 socket 权限为 0${mode.toString(8)}，期望 0600。请检查 ${sockPath}`);
			}
		} catch (err) {
			opts.log(
				`管理 socket 权限收紧失败：${(err as Error).message}。该 socket 可能对其他用户可访问。`,
			);
		}
		opts.log(`管理通道已就绪：${sockPath}`);
	});

	// listen 失败（例如路径不存在）不能让整个 MCP 服务挂掉，只记日志
	server.on("error", (err: NodeJS.ErrnoException) => {
		opts.log(`管理通道启动失败：${err.message}。CLI 管理命令将不可用，MCP 服务不受影响。`);
	});

	return {
		close: async () => {
			await new Promise<void>((resolve) => {
				server.close(() => resolve());
				// 还有 keep-alive 连接时 close 不会回调，这里不强等
				setTimeout(resolve, 500).unref();
			});
			try {
				if (existsSync(sockPath)) unlinkSync(sockPath);
			} catch {
				/* 清理失败不影响退出 */
			}
		},
	};
}

/** 一次管理请求的结果 */
export interface AdminCallResult<T> {
	ok: boolean;
	status: number;
	data?: T;
	error?: string;
}

/**
 * 以 CLI 身份调用管理接口。
 *
 * 连不上 socket 时给出可操作的提示而不是 ECONNREFUSED：最常见原因是
 * 服务没起，或起在另一个配置目录下（NARRAFORK_CONFIG_DIR 不同）。
 */
export async function callAdmin<T>(
	configDir: string,
	token: string,
	method: string,
	path: string,
	body?: unknown,
): Promise<AdminCallResult<T>> {
	if (!adminSocketSupported()) {
		return { ok: false, status: 0, error: "当前平台不支持 unix socket 管理通道（Windows）" };
	}
	const sockPath = adminSocketPath(configDir);
	if (!existsSync(sockPath)) {
		return {
			ok: false,
			status: 0,
			error:
				`找不到管理 socket：${sockPath}\n` +
				"说明服务未在运行，或它使用了不同的配置目录。先执行 narrafork-mcp start。",
		};
	}

	return await new Promise<AdminCallResult<T>>((resolve) => {
		const payload = body === undefined ? undefined : JSON.stringify(body);
		const req = request(
			{
				socketPath: sockPath,
				path,
				method,
				headers: {
					authorization: `Bearer ${token}`,
					...(payload
						? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) }
						: {}),
				},
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (c: Buffer) => chunks.push(c));
				res.on("end", () => {
					const raw = Buffer.concat(chunks).toString("utf8");
					let parsed: unknown;
					try {
						parsed = raw ? JSON.parse(raw) : undefined;
					} catch {
						/* 保持 undefined，由调用方按状态码判断 */
					}
					const status = res.statusCode ?? 0;
					if (status >= 200 && status < 300) {
						resolve({ ok: true, status, data: parsed as T });
					} else {
						const msg = (parsed as { message?: string } | undefined)?.message ?? raw;
						resolve({ ok: false, status, error: msg || `HTTP ${status}` });
					}
				});
			},
		);
		// 服务卡死时不能让 CLI 也挂住
		req.setTimeout(8000, () => {
			req.destroy(new Error("管理请求超时"));
		});
		req.on("error", (err: NodeJS.ErrnoException) => {
			const hint =
				err.code === "ECONNREFUSED" || err.code === "ENOENT"
					? "（服务可能刚刚退出，重新 start 一次）"
					: "";
			resolve({ ok: false, status: 0, error: `${err.message}${hint}` });
		});
		if (payload) req.write(payload);
		req.end();
	});
}

/** 判断传入的连接是否来自可控来源（供可能的外部调用方复用） */
export function isLoopbackAddress(addr: string | undefined): boolean {
	if (!addr) return false;
	const a = addr.replace(/^::ffff:/, "");
	return a === "127.0.0.1" || a === "::1" || a === "localhost";
}

export type { Server };

/**
 * 读取或创建管理令牌。
 *
 * 与服务端从密钥文件读令牌是同一套思路：令牌不落进 config.json
 * （那里权限宽松、容易被复制备份），单独文件才能收紧到 0600。
 */
export function resolveAdminToken(configDir: string): string {
	const p = adminTokenPath(configDir);
	if (existsSync(p)) {
		const existing = readFileSync(p, "utf8").trim();
		if (existing) return existing;
	}
	const token = randomBytes(32).toString("base64url");
	// 目录可能不存在（首次启动），先确保父目录在
	try {
		mkdirSync(dirname(p), { recursive: true });
	} catch {
		/* 建不出来就让下面的写失败，比静默吞掉更可诊断 */
	}
	writeFileSync(p, `${token}\n`, { encoding: "utf8", mode: 0o600 });
	return token;
}

/**
 * 生成新访问密钥并落盘，返回新密钥。
 *
 * 写盘用 0600 并先写临时文件再 rename：中途崩溃不会留下半截密钥文件，
 * 导致下次启动读到一个既不是旧密钥也不是新密钥的东西。
 */
export async function generateAndPersistKey(path: string): Promise<string> {
	const next = randomBytes(32).toString("base64url");
	const tmp = `${path}.tmp-${process.pid}`;
	writeFileSync(tmp, `${next}\n`, { encoding: "utf8", mode: 0o600 });
	renameSync(tmp, path);
	return next;
}
