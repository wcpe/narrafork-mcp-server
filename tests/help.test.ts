import { describe, expect, it } from "vitest";
import { buildHelp, HELP_GROUPS, HELP_RECIPES } from "../src/help.ts";
import { TOOL_DEFS } from "../src/tools/index.ts";

/**
 * 能力地图的测试。
 *
 * 这个工具存在的理由是：工具集到 59 个以后，客户端不会把整个目录塞进上下文，
 * 而是写到文件里让模型按需读。`nf_help` 要给出一份足够短的全局认识，
 * 让模型不必为了确认签名反复读文件。
 *
 * 因此这里守两件事：分组引用的工具必须真实存在（否则地图会指向不存在的路），
 * 以及输出必须真的比全量目录短（否则它就失去意义了）。
 */

describe("分组一致性", () => {
	it("分组里引用的工具都真实存在", () => {
		const names = new Set(TOOL_DEFS.map((t) => t.name));
		const missing: string[] = [];
		for (const g of HELP_GROUPS) {
			for (const t of g.tools) {
				if (!names.has(t)) missing.push(`${g.title}: ${t}`);
			}
		}
		expect(missing).toEqual([]);
	});

	it("每个工具都至少在某个分组里出现过", () => {
		const covered = new Set(HELP_GROUPS.flatMap((g) => g.tools));
		const uncovered = TOOL_DEFS.map((t) => t.name).filter((n) => !covered.has(n));
		expect(uncovered).toEqual([]);
	});

	it("nf_shell 出现在帮助分组里", () => {
		const covered = new Set(HELP_GROUPS.flatMap((g) => g.tools));
		expect(covered.has("nf_shell")).toBe(true);
	});

	it("常见意图里的工具名也是真的", () => {
		const names = new Set(TOOL_DEFS.map((t) => t.name));
		const missing: string[] = [];
		for (const r of HELP_RECIPES) {
			// 从步骤文本里抠出 nf_xxx 形式的名字
			for (const m of r.steps.matchAll(/\b(nf_[a-z_]+)\b/g)) {
				const n = m[1];
				if (n && !names.has(n) && !n.startsWith("nf_usage")) missing.push(`${r.intent}: ${n}`);
			}
		}
		expect(missing).toEqual([]);
	});
});

describe("buildHelp", () => {
	it("不传 topic 时给全景：8 个聚合工具 + 意图", () => {
		const out = buildHelp();
		expect(out).toContain("常见意图");
		// 聚合模式下说的是 8 个大工具，而不是 52 个精确工具
		expect(out).toContain("nf_session");
		expect(out).toContain("nf_batch");
		expect(out).toContain("nf_files");
		// 意图里仍应出现具体做法
		expect(out).toContain("nf_sysinfo");
	});

	it("全景输出是完整目录（含 schema）的 15% 以内", () => {
		/*
		 * 基准取「含 inputSchema 的完整目录」，因为那才是 tools/list 的真实体积；
		 * 只算 name+description 会低估一半以上，阈值随之失真。
		 *
		 * 工具合并后全量目录变短，实测约 11.2%（3581 / 31948）。阈值放到 15%，
		 * 同时保证一旦有人把内部工具全罗列进来，这条立刻失败。
		 */
		let full = 0;
		for (const t of TOOL_DEFS) {
			const s = t.inputSchema as unknown as { toJSONSchema?: () => unknown };
			const schema = s.toJSONSchema?.() ?? {};
			full += JSON.stringify({ name: t.name, description: t.description, schema }).length;
		}
		const out = buildHelp();
		expect(out.length).toBeLessThan(full * 0.15);
	});

	it("传聚合工具名时给出它的 action 表", () => {
		const out = buildHelp("nf_session");
		expect(out).toContain("nf_session");
		expect(out).toContain("create");
		expect(out).toContain("reflection");
	});

	it("传内部工具名时仍给完整签名（便于精确查）", () => {
		const out = buildHelp("nf_fs");
		expect(out).toContain("nf_fs");
		expect(out).toContain("grep");
	});

	it("传分组名时只列那组", () => {
		const groupTitle = HELP_GROUPS[0]?.title ?? "";
		const out = buildHelp(groupTitle);
		expect(out).toContain(groupTitle);
	});

	it("传关键词时给出匹配的 action", () => {
		const out = buildHelp("dispatch");
		// dispatch 现在是 nf_batch 的一个 action
		expect(out).toContain("nf_batch");
		expect(out).toContain("dispatch");
	});

	it("完全找不到时给出可操作的下一步", () => {
		const out = buildHelp("zzz-nonexistent-zzz");
		expect(out).toMatch(/没找到/);
		expect(out).toContain("nf_help");
	});
});
