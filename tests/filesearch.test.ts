import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { globFiles, grepFiles } from "../src/filesearch.ts";

/**
 * 本机文件搜索的测试。
 *
 * 这里是"在代码库里找一段文本"这条链路的实现。几个刻意的行为要固化：
 * 跳过依赖目录、跳过二进制、旧字符串多处匹配时拒绝替换（由 edit 那一侧
 * 负责，此处验证 find 的唯一性前提）、以及超过上限时明确标记 truncated
 * 而不是静默截断。
 */

let root: string;

function w(rel: string, content: string): void {
	const full = join(root, rel);
	mkdirSync(join(full, ".."), { recursive: true });
	writeFileSync(full, content, "utf8");
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "nf-search-"));
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("grepFiles", () => {
	it("找到匹配并给出行号", async () => {
		w("a.ts", "line one\nthe needle is here\nline three\n");
		const r = await grepFiles({ root, pattern: "needle" });
		expect(r.matches).toHaveLength(1);
		expect(r.matches[0]?.line).toBe(2);
		expect(r.matches[0]?.path).toBe("a.ts");
	});

	it("跳过 node_modules 与 .git", async () => {
		w("src/a.ts", "needle\n");
		w("node_modules/pkg/index.js", "needle\n");
		w(".git/config", "needle\n");
		const r = await grepFiles({ root, pattern: "needle" });
		expect(r.matches.map((m) => m.path)).toEqual(["src/a.ts"]);
	});

	it("跳过二进制文件", async () => {
		w("ok.txt", "needle\n");
		// 含 NUL 字节即判定为二进制
		const buf = Buffer.from([0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65, 0x00, 0x01]);
		writeFileSync(join(root, "bin.dat"), buf);
		const r = await grepFiles({ root, pattern: "needle" });
		expect(r.matches.map((m) => m.path)).toEqual(["ok.txt"]);
	});

	it("literal 模式下正则元字符按字面处理", async () => {
		w("a.txt", "call foo(1) here\n");
		const asRegex = await grepFiles({ root, pattern: "foo(1)", literal: false });
		// 不带 literal 时括号是分组，匹配不到带括号的原文
		expect(asRegex.matches).toHaveLength(0);
		const asLiteral = await grepFiles({ root, pattern: "foo(1)", literal: true });
		expect(asLiteral.matches).toHaveLength(1);
	});

	it("ignoreCase 生效", async () => {
		w("a.txt", "Needle\n");
		expect((await grepFiles({ root, pattern: "needle" })).matches).toHaveLength(0);
		expect((await grepFiles({ root, pattern: "needle", ignoreCase: true })).matches).toHaveLength(1);
	});

	it("extensions 过滤生效", async () => {
		w("a.ts", "needle\n");
		w("b.md", "needle\n");
		const r = await grepFiles({ root, pattern: "needle", extensions: [".ts"] });
		expect(r.matches.map((m) => m.path)).toEqual(["a.ts"]);
	});

	it("达到上限时标记 truncated", async () => {
		for (let i = 0; i < 10; i++) w(`f${i}.txt`, "needle\n");
		const r = await grepFiles({ root, pattern: "needle", limit: 3 });
		expect(r.matches).toHaveLength(3);
		expect(r.truncated).toBe(true);
	});

	it("非法正则给出清晰错误", async () => {
		await expect(grepFiles({ root, pattern: "([", literal: false })).rejects.toThrow(/正则不合法/);
	});

	it("不存在的根目录返回空而不是崩溃", async () => {
		const r = await grepFiles({ root: join(root, "nope"), pattern: "x" });
		expect(r.matches).toEqual([]);
	});
});

describe("globFiles", () => {
	it("按后缀匹配", async () => {
		w("a.ts", "");
		w("src/b.ts", "");
		w("c.md", "");
		const r = await globFiles(root, "*.ts");
		expect(r.matches.map((m) => m.path).sort()).toEqual(["a.ts", "src/b.ts"]);
	});

	it("按文件名匹配", async () => {
		w("build.gradle.kts", "");
		w("sub/build.gradle.kts", "");
		w("other.txt", "");
		const r = await globFiles(root, "build.gradle.kts");
		expect(r.matches).toHaveLength(2);
	});

	it("跳过依赖目录", async () => {
		w("a.ts", "");
		w("node_modules/x/b.ts", "");
		const r = await globFiles(root, "*.ts");
		expect(r.matches.map((m) => m.path)).toEqual(["a.ts"]);
	});

	it("带出文件大小", async () => {
		w("a.txt", "12345");
		const r = await globFiles(root, "*.txt");
		expect(r.matches[0]?.sizeBytes).toBe(5);
	});

	it("达到上限时标记 truncated", async () => {
		for (let i = 0; i < 10; i++) w(`f${i}.ts`, "");
		const r = await globFiles(root, "*.ts", 3);
		expect(r.matches).toHaveLength(3);
		expect(r.truncated).toBe(true);
	});
});
