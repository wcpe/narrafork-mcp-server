import { describe, expect, it } from "vitest";
import {
	BUNDLED_SKILL_NAMES,
	CLIENT_SKILL_DIRS,
	listBundledSkills,
	readBundledSkill,
} from "../src/bundled.ts";
import {
	parseFrontmatter,
	parseSkillDetail,
	parseSkillSummary,
	stripFrontmatter,
} from "../src/skills.ts";
import { describeDiff } from "../src/tools/skill.ts";

/**
 * skill 读写的两个易错点：
 *
 * 1. frontmatter 往返。接口的 content 不含头部，而内置 SKILL.md 含头部。
 *    处理错了就会写进双层 `---`，解析时 name/description 取到错值。
 * 2. 内置 skill 的可用性。读不到时应当明确报错，而不是当成空内容静默安装。
 */

describe("frontmatter 剥离", () => {
	it("剥掉开头的 frontmatter，只留正文", () => {
		const text = "---\nname: x\ndescription: y\n---\n\n# 正文\n内容";
		expect(stripFrontmatter(text)).toBe("# 正文\n内容");
	});

	it("没有 frontmatter 时原样返回（去首部空白）", () => {
		expect(stripFrontmatter("\n\n# 正文")).toBe("# 正文");
	});

	it("正文里的 --- 不会被当成结束标记", () => {
		const text = "---\nname: x\n---\n\n第一段\n\n---\n\n第二段";
		const body = stripFrontmatter(text);
		expect(body).toContain("第一段");
		expect(body).toContain("---");
		expect(body).toContain("第二段");
	});

	it("只有开头 --- 没有闭合时，按普通正文处理，不吞内容", () => {
		const text = "---\n这是一行正文\n还有一行";
		expect(stripFrontmatter(text)).toBe("---\n这是一行正文\n还有一行");
	});

	it("CRLF 换行也能正确处理", () => {
		const text = "---\r\nname: x\r\n---\r\n\r\n# 正文";
		expect(stripFrontmatter(text)).toBe("# 正文");
	});

	it("两次剥离结果一致（幂等）", () => {
		const text = "---\nname: x\n---\n\n# 正文";
		const once = stripFrontmatter(text);
		expect(stripFrontmatter(once)).toBe(once);
	});
});

describe("frontmatter 解析", () => {
	it("读出 name 与 description", () => {
		const meta = parseFrontmatter('---\nname: "a"\ndescription: "b"\n---\n正文');
		expect(meta?.name).toBe("a");
		expect(meta?.description).toBe("b");
	});

	it("无引号也能读", () => {
		const meta = parseFrontmatter("---\nname: a\ndescription: b\n---\n");
		expect(meta?.name).toBe("a");
		expect(meta?.description).toBe("b");
	});

	it("没有 frontmatter 返回 null", () => {
		expect(parseFrontmatter("# 只有正文")).toBeNull();
	});

	it("description 里的冒号不被误切", () => {
		const meta = parseFrontmatter('---\ndescription: "用法：先 A 再 B"\n---\n');
		expect(meta?.description).toBe("用法：先 A 再 B");
	});

	it("剥离与解析配套：剥完的正文不再含 frontmatter 字段名", () => {
		const text = '---\nname: "n"\ndescription: "d"\n---\n\n# 正文';
		expect(stripFrontmatter(text)).not.toContain("description:");
		expect(parseFrontmatter(text)?.name).toBe("n");
	});
});

describe("接口返回解析", () => {
	it("摘要只取已知字段", () => {
		const s = parseSkillSummary({
			name: "a",
			description: "b",
			location: "/x/SKILL.md",
			files: ["templates/a.md", 42],
			disabled: true,
			canUpdateFromUrl: false,
			unknown: "ignore",
		});
		expect(s).toEqual({
			name: "a",
			description: "b",
			location: "/x/SKILL.md",
			files: ["templates/a.md"],
			disabled: true,
			canUpdateFromUrl: false,
		});
	});

	it("详情带 content", () => {
		const d = parseSkillDetail({ name: "a", description: "b", content: "# 正文" });
		expect(d.content).toBe("# 正文");
		expect(d.files).toEqual([]);
		expect(d.disabled).toBe(false);
	});

	it("缺字段给安全默认值，不抛错", () => {
		const d = parseSkillDetail({});
		expect(d.name).toBe("");
		expect(d.content).toBe("");
		expect(d.disabled).toBe(false);
	});
});

describe("内置 skill", () => {
	it("名单与客户端目录表都非空", () => {
		expect(BUNDLED_SKILL_NAMES.length).toBeGreaterThanOrEqual(3);
		expect(Object.keys(CLIENT_SKILL_DIRS)).toEqual(
			expect.arrayContaining(["claude", "cursor", "codex", "vscode"]),
		);
	});

	it("三个内置 skill 都能读到内容（构建已 inline 或退回源码目录）", () => {
		const found = listBundledSkills();
		expect(found.length).toBe(BUNDLED_SKILL_NAMES.length);
		for (const s of found) expect(s.bytes).toBeGreaterThan(100);
	});

	it("内置 skill 都带 frontmatter，且能被剥离成纯正文", () => {
		for (const name of BUNDLED_SKILL_NAMES) {
			const text = readBundledSkill(name);
			expect(text, `${name} 应可读`).toBeTruthy();
			const meta = parseFrontmatter(text ?? "");
			expect(meta?.description, `${name} 应有 description`).toBeTruthy();
			const body = stripFrontmatter(text ?? "");
			expect(body.startsWith("---"), `${name} 剥离后不应仍以 --- 开头`).toBe(false);
		}
	});

	it("读不存在的内置 skill 返回 null 而不是抛错", () => {
		expect(readBundledSkill("__no_such_skill__")).toBeNull();
	});

	it("内置 skill 的正文长度都在接口上限内", () => {
		for (const name of BUNDLED_SKILL_NAMES) {
			const text = readBundledSkill(name) ?? "";
			expect(Buffer.byteLength(text, "utf8")).toBeLessThan(200_000);
		}
	});
});

describe("安装差异描述（dryRun 的判定依据）", () => {
	const next = { description: "d", content: "正文" };

	it("远端不存在 → willCreate", () => {
		const d = describeDiff(null, next);
		expect(d.willCreate).toBe(true);
		expect(d.summary).toContain("将新建");
	});

	it("完全一致 → 判定无需改动", () => {
		const d = describeDiff({ description: "d", content: "正文" }, next);
		expect(d.descriptionChanged).toBe(false);
		expect(d.bodyChanged).toBe(false);
		expect(d.summary).toContain("无需改动");
	});

	it("只差尾部空白不算正文变化（服务端会补换行）", () => {
		const d = describeDiff({ description: "d", content: "正文\n\n" }, next);
		expect(d.bodyChanged).toBe(false);
	});

	it("正文字符数变化被计入 delta", () => {
		const d = describeDiff({ description: "d", content: "短" }, next);
		expect(d.bodyChanged).toBe(true);
		expect(d.currentChars).toBe(1);
		expect(d.nextChars).toBe(2);
		expect(d.deltaChars).toBe(1);
		expect(d.summary).toContain("+1");
	});

	it("只改 description 也算变化", () => {
		const d = describeDiff({ description: "旧", content: "正文" }, next);
		expect(d.descriptionChanged).toBe(true);
		expect(d.bodyChanged).toBe(false);
	});

	it("delta 为负时格式正确", () => {
		const d = describeDiff({ description: "d", content: "很长的正文" }, next);
		expect(d.deltaChars).toBeLessThan(0);
		expect(d.summary).toContain("-");
	});
});
