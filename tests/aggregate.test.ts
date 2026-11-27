import { describe, expect, it } from "vitest";
import { AGGREGATES, resolveAggregate, validateAggregates } from "../src/aggregate.ts";
import { TOOL_DEFS } from "../src/tools/index.ts";

/**
 * 聚合层的测试。
 *
 * 聚合层只做翻译：(聚合工具, action) → 内部工具名。它不能重写实现，
 * 也不能漏掉任何一个内部工具——否则那个能力就从工具面上消失了，
 * 而调用方看不到任何提示。
 *
 * 因此这里守三件事：
 *  1. 每个内部工具都至少被一个 action 覆盖（否则它就"消失"了）
 *  2. action 表里指向的内部工具都真实存在（否则调用时报未知工具）
 *  3. 参数翻译正确（action 被消费掉，action2 还原成 action）
 */

describe("覆盖完整性", () => {
	it("每个内部工具都至少被一个 action 覆盖", () => {
		const covered = new Set(AGGREGATES.flatMap((a) => Object.values(a.actions).map((t) => t.tool)));
		const missing = TOOL_DEFS.map((t) => t.name).filter((n) => !covered.has(n));
		expect(missing).toEqual([]);
	});

	it("action 表里指向的工具都真实存在", () => {
		const names = new Set(TOOL_DEFS.map((t) => t.name));
		const bogus: string[] = [];
		for (const a of AGGREGATES) {
			for (const [act, target] of Object.entries(a.actions)) {
				if (!names.has(target.tool)) bogus.push(`${a.name}.${act} → ${target.tool}`);
			}
		}
		expect(bogus).toEqual([]);
	});

	it("聚合工具名不与内部工具冲突", () => {
		// nf_shell 与内部同名是刻意的：它是本进程实现的新工具，
		// 不是对旧工具的聚合，因此允许重名（注册时 compact 模式不注册内部版）
		const internal = new Set(TOOL_DEFS.map((t) => t.name));
		const allowed = new Set(["nf_shell"]);
		const clash = AGGREGATES.map((a) => a.name).filter((n) => internal.has(n) && !allowed.has(n));
		expect(clash).toEqual([]);
	});

	it("工具数量确实收窄了", () => {
		// nf_shell 是新增能力，聚合工具随之变成 9 个
		expect(AGGREGATES.length).toBeLessThanOrEqual(10);
		expect(TOOL_DEFS.length).toBeGreaterThan(AGGREGATES.length * 3);
	});
});

describe("resolveAggregate", () => {
	it("把 (聚合工具, action) 还原成内部工具", () => {
		const r = resolveAggregate("nf_session", { action: "create", title: "t" });
		expect(r?.tool).toBe("nf_create");
		expect(r?.args).toEqual({ title: "t" });
	});

	it("消费掉 action 字段，避免污染内层参数", () => {
		const r = resolveAggregate("nf_batch", { action: "dispatch", tasks: [] });
		expect(r?.args).not.toHaveProperty("action");
		expect(r?.args).toHaveProperty("tasks");
	});

	it("映射表里的子操作名被填入内层 action", () => {
		// 单一词表：gitStatus 直接映射到 nf_git 的 status，不需要第二级参数
		const r = resolveAggregate("nf_files", { action: "gitStatus", id: "n1" });
		expect(r?.tool).toBe("nf_git");
		expect(r?.args.action).toBe("status");
		expect(r?.args.id).toBe("n1");
	});

	it("不认识的 action 返回 null", () => {
		expect(resolveAggregate("nf_session", { action: "bogus" })).toBeNull();
	});

	it("缺少 action 时返回 null", () => {
		expect(resolveAggregate("nf_session", {})).toBeNull();
	});

	it("不是聚合工具时返回 null", () => {
		expect(resolveAggregate("nf_create", { action: "create" })).toBeNull();
	});
});

describe("多 action 指向同一内部工具", () => {
	it("nf_files 的多个 action 都落到 nf_fs，但 action 值不同", () => {
		for (const act of ["list", "read", "grep", "glob"]) {
			const r = resolveAggregate("nf_files", { action: act, path: "/x" });
			expect(r?.tool).toBe("nf_fs");
			// 内层靠 action 区分，必须原样传下去
			expect(r?.args.action).toBe(act);
		}
	});
});

describe("单一 action 词表", () => {
	/*
	 * 早先这里有个糟糕的设计：内层工具本身是 action 式时，要求调用方
	 * 再传一个 action2。结果是 {action:"composition"} 这种最自然的写法
	 * 反而不对，必须记两个参数名。
	 *
	 * 现在所有子操作都展平成同一个词表，调用方只需记住一个词。
	 */
	it("上下文构成直接是 contextComposition", () => {
		const r = resolveAggregate("nf_ui", { action: "contextComposition", id: "n1" });
		expect(r?.tool).toBe("nf_context");
		expect(r?.args.action).toBe("composition");
		expect(r?.args.id).toBe("n1");
	});

	it("工作目录白名单直接是 contextDirs", () => {
		const r = resolveAggregate("nf_ui", { action: "contextDirs", id: "n1" });
		expect(r?.tool).toBe("nf_context");
		expect(r?.args.action).toBe("dirs");
	});

	it("参数里不该再出现 action2 这种第二级字段", () => {
		const r = resolveAggregate("nf_ui", { action: "contextComposition", id: "n1" });
		expect(r?.args).not.toHaveProperty("action2");
	});

	it("不需要内层 action 的映射不注入 action", () => {
		// nf_create 自己不接受 action，注入会让它困惑
		const r = resolveAggregate("nf_session", { action: "create", title: "t" });
		expect(r?.args).not.toHaveProperty("action");
	});

	it("设置类子操作也展平", () => {
		const r = resolveAggregate("nf_env", { action: "settingsProviders" });
		expect(r?.tool).toBe("nf_settings");
		expect(r?.args.action).toBe("providers");
	});

	it("知识库子操作展平", () => {
		const r = resolveAggregate("nf_admin", { action: "knowledgeSearch", query: "x" });
		expect(r?.tool).toBe("nf_knowledge");
		expect(r?.args.action).toBe("search");
		expect(r?.args.query).toBe("x");
	});
});

describe("validateAggregates 自检", () => {
	it("全部映射都合法：目标存在且子操作已登记", () => {
		/*
		 * 这条守的是最隐蔽的一类错误：内层是 action 式却没登记子操作名时，
		 * 内层会收到一个没有 action 的调用、走它自己的默认分支——
		 * 表现为"调用成功但结果不对"，比直接报错难查得多。
		 */
		expect(validateAggregates()).toEqual([]);
	});
});
