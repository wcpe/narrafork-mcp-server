import { describe, expect, it } from "vitest";
import { parseBlocks, parseMessage, toTextSummary } from "../src/history.ts";

/**
 * 消息历史的解析。
 *
 * 最关键的一点：`contentText` 经常是 null，正文在 blocks[].elements[] 里。
 * 只读 contentText 会得到一片空白，看起来像"没有产出"——这正是最初
 * 「收不到产出」这类反馈的来源之一。
 */

function blocks(bs: Array<Record<string, unknown>>): ReturnType<typeof parseBlocks> {
	// 补上 messageId，模拟服务端返回的扁平结构
	return parseBlocks(bs.map((b) => ({ messageId: "m1", ...b })));
}

describe("blocks 解析", () => {
	it("保留 messageId 以便归组到消息", () => {
		const p = parseBlocks([{ id: "b1", messageId: "m1", kind: "output", elements: [] }]);
		expect(p[0]?.messageId).toBe("m1");
	});

	it("非数组输入给空数组，不抛错", () => {
		expect(parseBlocks(undefined)).toEqual([]);
		expect(parseBlocks(null)).toEqual([]);
		expect(parseBlocks("x")).toEqual([]);
	});

	it("elements 里的 text 被保留", () => {
		const p = blocks([{ id: "b1", kind: "output", elements: [{ type: "text", text: "hi" }] }]);
		expect(p[0]?.elements[0]?.text).toBe("hi");
	});

	it("tool 元素带 toolName 与 toolUseId", () => {
		const p = blocks([
			{
				id: "b1",
				kind: "tool",
				subtype: "Bash",
				elements: [{ type: "tool_use", toolName: "Bash", toolUseId: "t1" }],
			},
		]);
		expect(p[0]?.subtype).toBe("Bash");
		expect(p[0]?.elements[0]?.toolName).toBe("Bash");
	});
});

describe("消息解析", () => {
	it("contentText 有值时直接用它", () => {
		const m = parseMessage({ id: "m1", seq: 1, role: "assistant", contentText: "直接正文" }, []);
		expect(m.text).toBe("直接正文");
	});

	it("contentText 为 null 时从 output 块取正文（关键回归）", () => {
		const bs = blocks([
			{ id: "b1", kind: "output", elements: [{ type: "text", text: "块里的正文" }] },
		]);
		const m = parseMessage({ id: "m1", seq: 2, role: "assistant", contentText: null }, bs);
		expect(m.text).toBe("块里的正文");
	});

	it("contentText 为空串时也回退到 blocks", () => {
		const bs = blocks([{ id: "b1", kind: "output", elements: [{ type: "text", text: "回退" }] }]);
		const m = parseMessage({ id: "m1", seq: 3, role: "assistant", contentText: "" }, bs);
		expect(m.text).toBe("回退");
	});

	it("reasoning 块单独提取，不混进正文", () => {
		const bs = blocks([
			{ id: "b1", kind: "reasoning", elements: [{ type: "reasoning", text: "思考中" }] },
			{ id: "b2", kind: "output", elements: [{ type: "text", text: "答案" }] },
		]);
		const m = parseMessage({ id: "m1", seq: 1, role: "assistant" }, bs);
		expect(m.text).toBe("答案");
		expect(m.reasoning).toBe("思考中");
	});

	it("工具名从 block 的 subtype 取", () => {
		const bs = blocks([
			{ id: "b1", kind: "tool", subtype: "Bash", elements: [{ type: "tool_use" }] },
			{ id: "b2", kind: "tool", subtype: "Write", elements: [{ type: "tool_use" }] },
		]);
		const m = parseMessage({ id: "m1", seq: 1, role: "assistant" }, bs);
		expect(m.tools).toEqual(["Bash", "Write"]);
	});

	it("只有工具没有正文时 text 为空但 tools 非空（不是数据丢失）", () => {
		const bs = blocks([
			{ id: "b1", kind: "tool", subtype: "Read", elements: [{ type: "tool_use" }] },
		]);
		const m = parseMessage({ id: "m1", seq: 1, role: "assistant", contentText: null }, bs);
		expect(m.text).toBe("");
		expect(m.tools).toEqual(["Read"]);
	});

	it("子代理消息带 parentToolUseId", () => {
		const m = parseMessage({ id: "m1", seq: 1, role: "assistant", parentToolUseId: "t9" }, []);
		expect(m.parentToolUseId).toBe("t9");
	});

	it("seq 缺失时不产生 NaN", () => {
		const m = parseMessage({ id: "m1" }, []);
		expect(m.seq).toBe(0);
	});
});

describe("text 摘要", () => {
	it("只保留人能读的字段", () => {
		const bs = blocks([{ id: "b1", kind: "output", elements: [{ type: "text", text: "正文" }] }]);
		const m = parseMessage({ id: "m1", seq: 7, role: "assistant" }, bs);
		const s = toTextSummary(m);
		expect(s).toEqual({ seq: 7, role: "assistant", text: "正文" });
	});

	it("没有正文时不写 text 键", () => {
		const m = parseMessage({ id: "m1", seq: 1, role: "user" }, []);
		expect(Object.hasOwn(toTextSummary(m), "text")).toBe(false);
	});

	it("子代理消息标 subagent", () => {
		const m = parseMessage({ id: "m1", seq: 1, role: "assistant", parentToolUseId: "t1" }, []);
		expect(toTextSummary(m).subagent).toBe(true);
	});
});
