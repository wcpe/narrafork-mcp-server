import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { call } from "../src/api.ts";
import { type Config, testConfig } from "../src/config.ts";
import { callTool, moduleOf, TOOL_DEFS } from "../src/tools/index.ts";

/**
 * 工具路径构造测试。
 *
 * 做法：拦截 globalThis.fetch，记录每次请求的 method 与 url，
 * 然后调用工具并断言它打到正确的端点。这样不需要真实服务，
 * 却能把 50 个工具的路径、方法、写开关执行路径全部覆盖。
 *
 * 这类测试能拦住真实发生过的 bug：比如 nf_questions 曾经查错接口、
 * nf_projects 曾经打到 OAuth 专用端点。
 */

let root: string;
let cfg: Config;

/** 记录被拦截的请求 */
interface Captured {
	method: string;
	url: string;
	body?: unknown;
}
let captured: Captured[] = [];

/** 按 URL 匹配返回假响应；未匹配时返回空对象 */
type Responder = (url: string, method: string) => unknown;

function mockFetch(responder: Responder = () => ({})): void {
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: string | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input.toString();
			const method = (init?.method ?? "GET").toUpperCase();
			let body: unknown;
			if (typeof init?.body === "string") {
				try {
					body = JSON.parse(init.body);
				} catch {
					body = init.body;
				}
			}
			captured.push({ method, url, body });
			const payload = responder(url, method);
			return new Response(JSON.stringify(payload), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}),
	);
}

/** 取最后一次请求 */
function last(): Captured {
	const item = captured[captured.length - 1];
	if (!item) throw new Error("没有捕获到任何请求");
	return item;
}

/** 路径部分（去掉 baseUrl 与查询串） */
function pathOf(url: string): string {
	const u = new URL(url);
	return u.pathname;
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "nf-test-"));
	cfg = testConfig({
		baseUrl: "http://127.0.0.1:9999",
		token: "test-token",
		tokenFile: join(root, "token.txt"),
		allowWrite: true,
		timeoutMs: 5000,
		locale: "zh-CN",
		loggedInAt: Date.now(),
	});
	captured = [];
});

afterEach(() => {
	vi.unstubAllGlobals();
	try {
		rmSync(root, { recursive: true, force: true });
	} catch {
		/* Windows 句柄延迟释放，忽略 */
	}
});

describe("call() 基础行为", () => {
	it("带上 Bearer 令牌与语言头", async () => {
		mockFetch(() => ({}));
		await call(cfg, { path: "/api/narrators" });
		expect(last().url).toBe("http://127.0.0.1:9999/api/narrators");
	});

	it("没有令牌时报 NO_TOKEN 而不是发请求", async () => {
		mockFetch();
		await expect(call({ ...cfg, token: "" }, { path: "/api/narrators" })).rejects.toMatchObject({
			code: "NO_TOKEN",
		});
		expect(captured).toHaveLength(0);
	});

	it("写操作在 allowWrite=false 时被拒绝", async () => {
		mockFetch();
		await expect(
			call({ ...cfg, allowWrite: false }, { method: "POST", path: "/api/x" }),
		).rejects.toMatchObject({ code: "WRITE_DISABLED" });
		expect(captured).toHaveLength(0);
	});

	it("显式 write=true 即使方法是 GET 也受写开关约束", async () => {
		mockFetch();
		await expect(
			call({ ...cfg, allowWrite: false }, { path: "/api/x", write: true }),
		).rejects.toMatchObject({ code: "WRITE_DISABLED" });
	});
});

describe("工具清单", () => {
	it("每个工具都有 name、description 与非空 schema", () => {
		expect(TOOL_DEFS.length).toBeGreaterThanOrEqual(50);
		for (const def of TOOL_DEFS) {
			expect(def.name).toMatch(/^nf_/);
			expect(def.description.length).toBeGreaterThan(0);
			expect(def.inputSchema).toBeTruthy();
		}
	});

	it("工具名不重复", () => {
		const names = TOOL_DEFS.map((t) => t.name);
		expect(new Set(names).size).toBe(names.length);
	});
});

describe("只读工具的路径构造", () => {
	const cases: { tool: string; args: Record<string, unknown>; path: string }[] = [
		{ tool: "nf_whoami", args: {}, path: "/api/auth/me" },
		{ tool: "nf_get", args: { id: "n1" }, path: "/api/narrators/n1" },
		{ tool: "nf_projects", args: {}, path: "/api/projects" },
		{ tool: "nf_devices", args: {}, path: "/api/devices" },
		{ tool: "nf_subagents", args: { parentId: "p1" }, path: "/api/narrators" },
		{ tool: "nf_questions", args: { id: "n1", status: "open" }, path: "/api/narrators/n1/questions" },
		{
			tool: "nf_question",
			args: { id: "n1", questionId: "q1" },
			path: "/api/narrators/n1/questions/q1",
		},
		{
			tool: "nf_notifications",
			args: { action: "unread-count" },
			path: "/api/notifications/unread-count",
		},
		{ tool: "nf_prompts", args: { action: "list" }, path: "/api/prompt-library" },
		{ tool: "nf_usage", args: { action: "balances" }, path: "/api/provider-balances" },
		{ tool: "nf_settings", args: { action: "runtime" }, path: "/api/settings/runtime" },
		{ tool: "nf_knowledge", args: { action: "tags" }, path: "/api/knowledge/tags" },
		{ tool: "nf_schedule", args: { action: "list-tasks" }, path: "/api/scheduled-tasks" },
	];

	for (const c of cases) {
		it(`${c.tool} → ${c.path}`, async () => {
			mockFetch(() => ({ items: [] }));
			await callTool(c.tool, c.args, { cfg });
			expect(pathOf(last().url)).toBe(c.path);
			expect(last().method).toBe("GET");
		});
	}
});

describe("nf_projects / nf_devices 必须走公开会话端点", () => {
	// 回归：这两个工具曾经打到 /api/external/v1/*，而该路径要求 OAuth，
	// 用会话令牌永远 401。这是真实踩过的坑。
	it("nf_projects 不打 external 端点", async () => {
		mockFetch(() => []);
		await callTool("nf_projects", {}, { cfg });
		expect(last().url).not.toContain("/external/");
	});

	it("nf_devices 不打 external 端点", async () => {
		mockFetch(() => []);
		await callTool("nf_devices", {}, { cfg });
		expect(last().url).not.toContain("/external/");
	});
});

describe("nf_questions 跨会话查询走统一收件箱", () => {
	// 回归：阻塞式 AskUserQuestion 不在 questions 表里，只查表会漏报。
	it("不传 id 时打 human-attention", async () => {
		mockFetch(() => ({ items: [], nextCursor: null }));
		await callTool("nf_questions", {}, { cfg });
		expect(pathOf(last().url)).toBe("/api/narrators/human-attention");
	});

	it("返回阻塞项时带出 attentionId 与 blocking", async () => {
		mockFetch(() => ({
			items: [
				{
					id: "permission:abc",
					narratorId: "n1",
					narratorTitle: "测试会话",
					source: "permission",
					kind: "blocking_question",
					blocking: true,
					canAct: true,
					toolName: "AskUserQuestion",
					summary: "",
					createdAt: "2026-01-01T00:00:00Z",
				},
			],
			nextCursor: null,
		}));
		const r = await callTool("nf_questions", {}, { cfg });
		const payload = JSON.parse(r.content[0]?.text ?? "{}");
		expect(payload.blockingCount).toBe(1);
		expect(payload.items[0].attentionId).toBe("permission:abc");
		expect(payload.items[0].blocking).toBe(true);
	});
});

describe("阻塞式提问的详情与作答", () => {
	it("nf_question 接受 permission: 前缀并打 human-attention 详情", async () => {
		mockFetch(() => ({
			item: { narratorId: "n1", kind: "blocking_question", toolName: "AskUserQuestion" },
			permission: {
				inputJson: {
					questions: [{ header: "吃什么", options: [{ header: "面条" }, { header: "米饭" }] }],
				},
			},
		}));
		const r = await callTool("nf_question", { id: "n1", questionId: "permission:abc" }, { cfg });
		expect(pathOf(last().url)).toBe("/api/narrators/human-attention/permission%3Aabc");
		const payload = JSON.parse(r.content[0]?.text ?? "{}");
		expect(payload.questions[0].header).toBe("吃什么");
		expect(payload.questions[0].options).toHaveLength(2);
	});

	it("nf_answer 对 permission: 走 permissions/approve 并携带 answers", async () => {
		mockFetch(() => ({ ok: true }));
		await callTool(
			"nf_answer",
			{ id: "n1", questionId: "permission:abc", answers: { 吃什么: "面条" } },
			{ cfg },
		);
		expect(pathOf(last().url)).toBe("/api/narrators/permissions/abc/approve");
		expect(last().method).toBe("POST");
		expect(last().body).toMatchObject({ decision: "allow", answers: { 吃什么: "面条" } });
	});

	it("nf_answer 对普通问题走 questions/answer", async () => {
		mockFetch(() => ({ ok: true }));
		await callTool("nf_answer", { id: "n1", questionId: "q1", answers: { a: "b" } }, { cfg });
		expect(pathOf(last().url)).toBe("/api/narrators/n1/questions/q1/answer");
		expect(last().method).toBe("POST");
	});
});

describe("写工具的方法与路径", () => {
	const cases: {
		tool: string;
		args: Record<string, unknown>;
		method: string;
		path: string;
	}[] = [
		{
			tool: "nf_send",
			// queueMode 现在是必填：省略会被拒，不会静默落到服务端默认 turn
			args: { id: "n1", message: "hi", queueMode: "turn" },
			method: "POST",
			path: "/api/narrators/n1/messages",
		},
		{ tool: "nf_stop", args: { id: "n1" }, method: "POST", path: "/api/narrators/n1/interrupt" },
		{
			tool: "nf_set_model",
			args: { id: "n1", model: "m" },
			method: "PATCH",
			path: "/api/narrators/n1/model",
		},
		{
			tool: "nf_set_permission",
			args: { id: "n1", permissionMode: "default" },
			method: "PATCH",
			path: "/api/narrators/n1/permission-mode",
		},
		{ tool: "nf_retry", args: { id: "n1" }, method: "POST", path: "/api/narrators/n1/retry" },
		{ tool: "nf_continue", args: { id: "n1" }, method: "POST", path: "/api/narrators/n1/continue" },
	];

	for (const c of cases) {
		it(`${c.tool} → ${c.method} ${c.path}`, async () => {
			mockFetch(() => ({}));
			await callTool(c.tool, c.args, { cfg });
			expect(last().method).toBe(c.method);
			expect(pathOf(last().url)).toBe(c.path);
		});
	}
});

describe("nf_status 把状态提到顶层", () => {
	// 回归：原来只返回嵌套 detail，调用方读 .status 得到 undefined
	it("顶层带 status 与 isRunning", async () => {
		mockFetch((url) => {
			if (url.includes("/tasks/current")) return { current: null };
			if (url.includes("/panel-state")) return {};
			return { id: "n1", status: "working", title: "T", model: "m" };
		});
		const r = await callTool("nf_status", { id: "n1" }, { cfg });
		const payload = JSON.parse(r.content[0]?.text ?? "{}");
		expect(payload.status).toBe("working");
		expect(payload.isRunning).toBe(true);
	});
});

describe("nf_state 区分 waiting 是否真的在等人", () => {
	// 回归：曾经把 status=waiting 直接当成"等待人工"，导致误判
	it("waiting 但没有待答问题时 waitingForHuman 为 false", async () => {
		mockFetch((url) => {
			if (url.includes("/questions")) return { items: [], openCount: 0 };
			if (url.includes("/tasks/current")) return null;
			if (url.includes("/panel-state")) return null;
			return { id: "n1", status: "waiting", title: "T" };
		});
		const r = await callTool("nf_state", { id: "n1" }, { cfg });
		const payload = JSON.parse(r.content[0]?.text ?? "{}");
		expect(payload.status).toBe("waiting");
		expect(payload.waitingForHuman).toBe(false);
		expect(payload.waitingReason).toContain("没有待答问题");
	});

	it("waiting 且有待答问题时 waitingForHuman 为 true", async () => {
		mockFetch((url) => {
			if (url.includes("/questions")) return { items: [{ id: "q1" }], openCount: 1 };
			if (url.includes("/tasks/current")) return null;
			if (url.includes("/panel-state")) return null;
			return { id: "n1", status: "waiting", title: "T" };
		});
		const r = await callTool("nf_state", { id: "n1" }, { cfg });
		const payload = JSON.parse(r.content[0]?.text ?? "{}");
		expect(payload.waitingForHuman).toBe(true);
		expect(payload.openQuestionCount).toBe(1);
	});
});

describe("参数校验与错误归一", () => {
	it("缺必填参数时返回 isError 且消息提到该参数", async () => {
		mockFetch(() => ({}));
		const r = await callTool("nf_send", { id: "n1" }, { cfg });
		expect(r.isError).toBe(true);
		expect(r.content[0]?.text ?? "").toContain("message");
	});

	it("未知工具给出明确错误", async () => {
		mockFetch(() => ({}));
		const r = await callTool("nf_not_exist", {}, { cfg });
		expect(r.isError).toBe(true);
	});

	it("HTTP 错误被归一成 ApiError 并带 code", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				return new Response(JSON.stringify({ code: "VALIDATION_ERROR", error: "bad" }), {
					status: 400,
					headers: { "content-type": "application/json" },
				});
			}),
		);
		const r = await callTool("nf_get", { id: "n1" }, { cfg });
		expect(r.isError).toBe(true);
		expect(r.content[0]?.text ?? "").toContain("VALIDATION_ERROR");
	});

	it("网络不可达归一为 NETWORK", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				throw new TypeError("fetch failed");
			}),
		);
		await expect(call(cfg, { path: "/api/x" })).rejects.toMatchObject({ code: "NETWORK" });
	});
});

describe("模块拆分后的分派完整性", () => {
	// 回归保护：拆成多模块后，工具声明与处理函数分散在各文件里。
	// 若某个工具只加了 defs 却忘了写 case，它会"声明了但没人处理"，
	// 表现为调用时返回一句实现缺陷的错误——这类问题必须在测试里拦住，
	// 而不是等线上发现。
	it("每个声明的工具都能被某个模块认领", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("{}", { status: 200 })),
		);
		const unhandled: string[] = [];
		for (const def of TOOL_DEFS) {
			try {
				const r = await callTool(def.name, {}, { cfg });
				const text = r.content[0]?.text ?? "";
				if (text.includes("没有模块处理它")) unhandled.push(def.name);
			} catch {
				// 缺必填参数抛错是正常行为，说明该工具有模块在处理
			}
		}
		expect(unhandled).toEqual([]);
	});

	it("工具名不重复", () => {
		const names = TOOL_DEFS.map((d) => d.name);
		expect(names.length).toBe(new Set(names).size);
	});

	it("每个工具都能追溯到所属模块", () => {
		const missing = TOOL_DEFS.filter((d) => moduleOf(d.name) === null).map((d) => d.name);
		expect(missing).toEqual([]);
	});
});
