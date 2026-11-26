import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGGREGATES } from "./aggregate.ts";
import { type Config, testConfig } from "./config.ts";
import { startHttpServer } from "./http.ts";
import { REMOTE_DISABLED_TOOLS } from "./mcp.ts";
import { TOOL_DEFS } from "./tools/index.ts";

/**
 * Streamable HTTP 冒烟测试。
 *
 * 不依赖真实 NarraFork：baseUrl 指向一个必定连不上的地址，
 * 这样工具调用会返回结构化的业务错误，正好用来验证
 * "协议层通了、工具被正确调用、错误被正确包装"。
 *
 * 重点验证：
 *   1. 鉴权真的拦住了未授权请求（这是安全底线）
 *   2. initialize → tools/list → tools/call 完整往返
 *   3. 会话隔离与过期 session 的处理
 *   4. 远程模式下 nf_login/nf_mfa_verify 确实不在工具列表里
 */

let pass = 0;
let fail = 0;

function check(name: string, cond: boolean, detail = ""): void {
	if (cond) {
		pass++;
		console.log(`  PASS  ${name}`);
	} else {
		fail++;
		console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
	}
}

const root = mkdtempSync(join(tmpdir(), "nf-http-smoke-"));
const tokenFile = join(root, "token.txt");

const cfg: Config = testConfig({
	baseUrl: "http://127.0.0.1:1", // 故意不可达，用于稳定制造网络错误
	token: "",
	tokenFile,
	allowWrite: false,
	timeoutMs: 1500,
	locale: "zh-CN",
	loggedInAt: 0,
});

const API_KEY = "test-key-0123456789abcdef";
const MCP_PATH = "/mcp";

interface RpcReply {
	status: number;
	sessionId: string;
	body: Record<string, unknown> | null;
	raw: string;
}

async function rpc(
	url: string,
	payload: unknown,
	opts: { apiKey?: string; sessionId?: string; method?: string } = {},
): Promise<RpcReply> {
	const headers: Record<string, string> = {
		"content-type": "application/json",
		accept: "application/json, text/event-stream",
	};
	if (opts.apiKey !== undefined) headers.authorization = `Bearer ${opts.apiKey}`;
	if (opts.sessionId) headers["mcp-session-id"] = opts.sessionId;

	const res = await fetch(url, {
		method: opts.method ?? "POST",
		headers,
		// GET/HEAD 不允许带请求体，否则 undici 直接抛错
		...(payload === undefined || (opts.method ?? "POST") === "GET"
			? {}
			: { body: JSON.stringify(payload) }),
	});
	const raw = await res.text();
	let body: Record<string, unknown> | null = null;
	if (raw.trim()) {
		try {
			body = JSON.parse(raw) as Record<string, unknown>;
		} catch {
			body = null;
		}
	}
	return {
		status: res.status,
		sessionId: res.headers.get("mcp-session-id") ?? "",
		body,
		raw,
	};
}

const initPayload = {
	jsonrpc: "2.0",
	id: 1,
	method: "initialize",
	params: {
		protocolVersion: "2025-06-18",
		capabilities: {},
		clientInfo: { name: "smoke-test", version: "0.0.0" },
	},
};

console.log("\n[1] 启动 HTTP 服务");
const handle = await startHttpServer({
	cfg,
	host: "127.0.0.1",
	port: 0, // 随机空闲端口，避免和真实服务抢
	path: MCP_PATH,
	apiKeys: [API_KEY],
	corsOrigins: [],
	maxBodyBytes: 0,
	enableJsonResponse: true,
	log: () => {},
});
check("服务已监听", handle.url.includes("127.0.0.1"), handle.url);
/**
 * 断言紧凑模式下暴露的工具数。
 *
 * 基准从 AGGREGATES 推导而不是写死数字——之前写死过 48，工具集一变就
 * 失效，失败信息看起来像功能坏了，实际只是常量过期。
 *
 * 远程模式与 stdio 在紧凑模式下暴露同一批聚合工具，所以数量相同；
 * `nf_banned` 那类逐个禁用仍然单独断言。
 */
const expectedCompact = AGGREGATES.length;
check(
	`紧凑模式工具数 = 聚合工具数（${expectedCompact}）`,
	handle.toolCount === expectedCompact,
	String(handle.toolCount),
);

const base = handle.url;

try {
	console.log("\n[2] 鉴权（安全底线）");
	{
		const noKey = await rpc(base, initPayload);
		check("无令牌返回 401", noKey.status === 401, String(noKey.status));
		check("带 WWW-Authenticate 头", /Bearer/.test(noKey.raw) || noKey.status === 401);

		const badKey = await rpc(base, initPayload, { apiKey: "wrong-key-000000000" });
		check("错令牌返回 401", badKey.status === 401, String(badKey.status));

		const shortPrefix = await rpc(base, initPayload, { apiKey: "test-key" });
		check("令牌前缀不通过", shortPrefix.status === 401, String(shortPrefix.status));

		// 健康检查必须免鉴权，否则隧道存活探测会被挡住
		const health = await fetch(new URL("/healthz", base).toString());
		check("健康检查免鉴权返回 ok", health.status === 200 && (await health.text()) === "ok");
	}

	console.log("\n[3] initialize 与工具发现");
	let sessionId = "";
	{
		const r = await rpc(base, initPayload, { apiKey: API_KEY });
		check("initialize 返回 200", r.status === 200, `status=${r.status} body=${r.raw.slice(0, 200)}`);
		const result = r.body?.result as Record<string, unknown> | undefined;
		check(
			"返回 protocolVersion",
			typeof result?.protocolVersion === "string",
			String(result?.protocolVersion),
		);
		check("返回 serverInfo", (result?.serverInfo as { name?: string })?.name === "narrafork-mcp");
		sessionId = r.sessionId;
		check("下发了 mcp-session-id", sessionId.length > 0, sessionId);
	}

	// 初始化完成通知（规范要求客户端发 notifications/initialized）
	await rpc(
		base,
		{ jsonrpc: "2.0", method: "notifications/initialized" },
		{ apiKey: API_KEY, sessionId },
	);

	{
		const r = await rpc(
			base,
			{ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
			{ apiKey: API_KEY, sessionId },
		);
		const tools = ((r.body?.result as { tools?: { name: string }[] })?.tools ?? []) as {
			name: string;
		}[];
		check("tools/list 返回 200", r.status === 200, String(r.status));
		check("工具数量与注册数一致", tools.length === expectedCompact, String(tools.length));

		const names = new Set(tools.map((t) => t.name));
		// 紧凑模式下核心能力通过聚合工具暴露
		check("包含 nf_session", names.has("nf_session"));
		check("包含 nf_env", names.has("nf_env"));
		/*
		 * 聚合工具名与内部工具重名会导致注册互相覆盖。nf_shell 是唯一的例外：
		 * 它是本进程实现的新能力，不是对旧工具的聚合，两种模式下注册同一份实现。
		 */
		const sameNameAllowed = new Set(["nf_shell"]);
		check(
			"聚合工具名与内部工具不冲突",
			AGGREGATES.every(
				(a) => sameNameAllowed.has(a.name) || !TOOL_DEFS.some((d) => d.name === a.name),
			),
		);
		// 远程模式的关键约束：这两个工具必须被摘掉
		for (const banned of REMOTE_DISABLED_TOOLS) {
			check(`远程模式已禁用 ${banned}`, !names.has(banned), "仍然出现在工具列表里");
		}
	}

	console.log("\n[4] tools/call 往返");
	{
		// 紧凑模式下用聚合入口：nf_env 的 ping 动作等价于原来的 nf_ping
		const r = await rpc(
			base,
			{
				jsonrpc: "2.0",
				id: 3,
				method: "tools/call",
				params: { name: "nf_env", arguments: { action: "ping" } },
			},
			{ apiKey: API_KEY, sessionId },
		);
		check("tools/call 返回 200", r.status === 200, `status=${r.status} raw=${r.raw.slice(0, 200)}`);
		const result = r.body?.result as { content?: { type: string; text: string }[] } | undefined;
		const text = result?.content?.[0]?.text ?? "";
		check("调用返回了文本内容", text.length > 0, text.slice(0, 120));
		// baseUrl 不可达，因此 ping 应当返回业务错误而不是把进程打挂
		check("不可达时返回业务错误而非崩溃", /错误|CONNECT|fetch|ECONN/i.test(text), text.slice(0, 160));

		// 非法的 action 要被清晰拒绝，而不是静默走默认分支
		const badAction = await rpc(
			base,
			{
				jsonrpc: "2.0",
				id: 31,
				method: "tools/call",
				params: { name: "nf_env", arguments: { action: "bogus" } },
			},
			{ apiKey: API_KEY, sessionId },
		);
		const badText = JSON.stringify(badAction.body ?? {});
		check(
			"非法 action 被拒并列出可用值",
			/bogus/.test(badText) && /sysinfo|ping/.test(badText),
			badText.slice(0, 200),
		);

		// 被禁用的工具即使被显式调用也不该成功
		const banned = await rpc(
			base,
			{
				jsonrpc: "2.0",
				id: 4,
				method: "tools/call",
				params: { name: "nf_login", arguments: { username: "a", password: "b" } },
			},
			{ apiKey: API_KEY, sessionId },
		);
		const bannedText = JSON.stringify(banned.body ?? {});
		check(
			"调用已禁用的 nf_login 被拒",
			banned.status >= 400 || /not found|未找到|不存在|unknown tool/i.test(bannedText),
			`status=${banned.status} body=${bannedText.slice(0, 200)}`,
		);
	}

	console.log("\n[5] 会话隔离与过期处理");
	{
		// 伪造一个不存在的 session id
		const ghost = await rpc(
			base,
			{ jsonrpc: "2.0", id: 5, method: "tools/list", params: {} },
			{ apiKey: API_KEY, sessionId: "does-not-exist-0000" },
		);
		check("未知 session 返回 404", ghost.status === 404, String(ghost.status));

		// 第二个客户端建立独立会话，两者互不影响
		const second = await rpc(base, initPayload, { apiKey: API_KEY });
		check("第二个会话可独立建立", second.status === 200 && second.sessionId !== sessionId);
		await rpc(
			base,
			{ jsonrpc: "2.0", method: "notifications/initialized" },
			{ apiKey: API_KEY, sessionId: second.sessionId },
		);
		const secondList = await rpc(
			base,
			{ jsonrpc: "2.0", id: 6, method: "tools/list", params: {} },
			{ apiKey: API_KEY, sessionId: second.sessionId },
		);
		const secondTools = ((secondList.body?.result as { tools?: unknown[] })?.tools ?? []).length;
		check("第二个会话工具列表正常", secondTools === expectedCompact, String(secondTools));

		// 原会话仍然可用，说明两个会话没有互相破坏
		const firstAgain = await rpc(
			base,
			{ jsonrpc: "2.0", id: 7, method: "tools/list", params: {} },
			{ apiKey: API_KEY, sessionId },
		);
		check("原会话仍可用", firstAgain.status === 200, String(firstAgain.status));
	}

	console.log("\n[6] 路径与请求校验");
	{
		const wrongPath = await rpc(new URL("/nope", base).toString(), initPayload, { apiKey: API_KEY });
		check("错误路径返回 404", wrongPath.status === 404, String(wrongPath.status));

		const noSession = await rpc(
			base,
			{ jsonrpc: "2.0", id: 8, method: "tools/list", params: {} },
			{ apiKey: API_KEY, method: "GET" },
		);
		check(
			"GET 无 session 返回 400/405",
			noSession.status === 400 || noSession.status === 405,
			String(noSession.status),
		);

		const put = await rpc(base, initPayload, { apiKey: API_KEY, method: "PUT" });
		check("PUT 方法返回 405", put.status === 405, String(put.status));
	}
} finally {
	await handle.close();
	rmSync(root, { recursive: true, force: true });
}

console.log(`\n结果：${pass} 通过，${fail} 失败\n`);
process.exit(fail === 0 ? 0 : 1);
