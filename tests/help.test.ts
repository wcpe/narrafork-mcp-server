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
	it("不传 topic 时给全景，含分组与意图", () => {
		const out = buildHelp();
		expect(out).toContain("常见意图");
		expect(out).toContain("工具分组");
		expect(out).toContain("nf_dispatch");
		expect(out).toContain("nf_sysinfo");
	});

	it("全景输出明显短于完整工具目录", () => {
		// 这正是它存在的意义：如果它和全量目录差不多长，就没有省下任何东西
		const full = JSON.stringify(
			TOOL_DEFS.map((t) => ({ n: t.name, d: t.description })),
			null,
			2,
		);
		const out = buildHelp();
		expect(out.length).toBeLessThan(full.length * 0.5);
	});

	it("传工具名时给出该工具的完整描述", () => {
		const out = buildHelp("nf_fs");
		expect(out).toContain("nf_fs");
		// nf_fs 的描述里提到 grep，说明拿到的是真实描述而非占位
		expect(out).toContain("grep");
	});

	it("传分组名时只列那组", () => {
		const groupTitle = HELP_GROUPS[0]?.title ?? "";
		const out = buildHelp(groupTitle);
		expect(out).toContain(groupTitle);
	});

	it("传任意关键词时给出模糊匹配结果", () => {
		const out = buildHelp("dispatch");
		expect(out).toContain("nf_dispatch");
	});

	it("完全找不到时给出可操作的下一步", () => {
		const out = buildHelp("zzz-nonexistent-zzz");
		expect(out).toMatch(/没找到/);
		expect(out).toContain("nf_help");
	});
});
