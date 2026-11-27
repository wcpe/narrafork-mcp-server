import { describe, expect, it } from "vitest";
import { parseBackgroundTask } from "../src/background.ts";
import { isQueueMode, parseQueueRow, QUEUE_MODE_DOCS, QUEUE_MODES } from "../src/queue.ts";
import { parsePolicyEntries, parseTraits } from "../src/traits.ts";

/**
 * 队列、后台任务、traits 的解析逻辑。
 *
 * 这些函数只做「把服务端返回的原始行翻译成可读结构」，
 * 但其中藏着两条容易错的语义：queueMode 的默认折算、以及 traits 的两种返回形态。
 */

describe("队列解析", () => {
	it("metadataJson 里的 queueMode 优先于 priority 折算", () => {
		const row = {
			id: "m1",
			seq: 1,
			priority: true,
			message: "hi",
			metadataJson: JSON.stringify({ queueMode: "interrupt" }),
		};
		expect(parseQueueRow(row).mode).toBe("interrupt");
	});

	it("没有显式 queueMode 时，priority=true 折算成 tool（与服务端一致）", () => {
		const row = { id: "m1", seq: 1, priority: true, message: "hi" };
		expect(parseQueueRow(row).mode).toBe("tool");
	});

	it("既没有 queueMode 也没有 priority 时默认 turn", () => {
		const row = { id: "m1", seq: 1, message: "hi" };
		expect(parseQueueRow(row).mode).toBe("turn");
	});

	it("metadataJson 解析失败不抛错，退回默认", () => {
		const row = { id: "m1", seq: 1, message: "hi", metadataJson: "{坏 JSON" };
		expect(parseQueueRow(row).mode).toBe("turn");
	});

	it("metadataJson 里的非法 queueMode 被忽略", () => {
		const row = {
			id: "m1",
			seq: 1,
			message: "hi",
			metadataJson: JSON.stringify({ queueMode: "乱写" }),
		};
		expect(parseQueueRow(row).mode).toBe("turn");
	});

	it("预览截断到 200 字符", () => {
		const row = { id: "m1", seq: 1, message: "x".repeat(500) };
		expect(parseQueueRow(row).preview.length).toBe(200);
	});

	it("附件数量被单独带出（正文可能为空）", () => {
		const row = { id: "m1", seq: 1, message: "", fileReferences: [{}, {}] };
		const parsed = parseQueueRow(row);
		expect(parsed.attachmentCount).toBe(2);
		expect(parsed.preview).toBe("");
	});

	it("isQueueMode 只认三个合法值", () => {
		for (const m of QUEUE_MODES) expect(isQueueMode(m)).toBe(true);
		expect(isQueueMode("default")).toBe(false);
		expect(isQueueMode(undefined)).toBe(false);
		expect(isQueueMode(1)).toBe(false);
	});

	it("三种模式都有说明文案，且互不相同", () => {
		const texts = QUEUE_MODES.map((m) => QUEUE_MODE_DOCS[m]);
		expect(texts.every((t) => t.length > 0)).toBe(true);
		expect(new Set(texts).size).toBe(3);
	});
});

describe("后台任务解析", () => {
	it("只保留字符串字段，缺失不写 undefined 键", () => {
		const t = parseBackgroundTask({ id: "t1", alias: "run-tests", status: "running" });
		expect(t).toEqual({ id: "t1", alias: "run-tests", status: "running" });
		expect(Object.hasOwn(t, "title")).toBe(false);
	});

	it("非字符串字段被丢弃，不塞进结果", () => {
		const t = parseBackgroundTask({ id: "t1", status: 42 });
		expect(t).toEqual({ id: "t1" });
	});

	it("id 缺失时给空串而不是 undefined", () => {
		expect(parseBackgroundTask({}).id).toBe("");
	});
});

describe("traits 解析", () => {
	it("直接数组形态", () => {
		const t = parseTraits({ disabledTools: ["Bash"], blockedSkills: ["x"] });
		expect(t.disabledTools).toEqual(["Bash"]);
		expect(t.blockedSkills).toEqual(["x"]);
	});

	it("包在 {tools:[...]} 里的形态也能读", () => {
		const t = parseTraits({ disabledTools: { version: 1, tools: ["Write"] } });
		expect(t.disabledTools).toEqual(["Write"]);
	});

	it("customTraits 外层包裹也能读", () => {
		const t = parseTraits({ customTraits: { disabledTools: ["Edit"] } });
		expect(t.disabledTools).toEqual(["Edit"]);
	});

	it("非字符串元素被过滤掉", () => {
		const t = parseTraits({ disabledTools: ["Bash", 42, null, "Write"] });
		expect(t.disabledTools).toEqual(["Bash", "Write"]);
	});

	it("缺失字段给空数组，不是 undefined", () => {
		const t = parseTraits({});
		expect(t.disabledTools).toEqual([]);
		expect(t.blockedSkills).toEqual([]);
	});

	it("完全无输入时不抛错", () => {
		expect(() => parseTraits(undefined)).not.toThrow();
		expect(() => parseTraits(null)).not.toThrow();
	});
});

describe("策略条目解析", () => {
	it("兼容 path / pattern / value 三种字段名", () => {
		expect(parsePolicyEntries([{ id: "1", path: "/a" }])[0]?.value).toBe("/a");
		expect(parsePolicyEntries([{ id: "1", pattern: "git *" }])[0]?.value).toBe("git *");
		expect(parsePolicyEntries([{ id: "1", value: "x" }])[0]?.value).toBe("x");
	});

	it("id 兼容 entryId / dirId", () => {
		expect(parsePolicyEntries([{ entryId: "e1" }])[0]?.id).toBe("e1");
		expect(parsePolicyEntries([{ dirId: "d1" }])[0]?.id).toBe("d1");
	});

	it("items 包裹形态也能读", () => {
		expect(parsePolicyEntries({ items: [{ id: "1", path: "/b" }] })[0]?.value).toBe("/b");
	});

	it("空值给空数组", () => {
		expect(parsePolicyEntries([])).toEqual([]);
	});
});
