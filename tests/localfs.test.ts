import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	appendTo,
	editFile,
	listDir,
	makeDir,
	readRange,
	readWhole,
	removePath,
	renamePath,
	statPath,
	writeWhole,
} from "../src/localfs.ts";

/**
 * 本机文件读写的测试。
 *
 * 这套能力绕过了 NarraFork 自带的路径保护，所以**安全边界是它最重要的部分**：
 * 越界写 /etc/passwd、顺着符号链接跳出去、碰 ~/.ssh 里的私钥——这些都必须被拦住。
 * 功能正确性反而是次要的。
 *
 * 测试在临时目录里跑（位于主目录之外），因此这里主要验证「拒绝」这一侧；
 * 允许的那一侧用主目录下的临时子目录验证。
 */

let workDir: string;

beforeEach(() => {
	// 测试用目录放在主目录下，才能过边界检查
	workDir = mkdtempSync(join(homedir(), ".nf-localfs-test-"));
});

afterEach(() => {
	try {
		rmSync(workDir, { recursive: true, force: true });
	} catch {
		/* 忽略 */
	}
});

function p(rel: string): string {
	return join(workDir, rel);
}

describe("边界：拒绝主目录之外", () => {
	it("拒绝 /etc/passwd", async () => {
		await expect(readWhole("/etc/passwd")).rejects.toThrow(/不在用户主目录/);
	});

	it("拒绝 /tmp 下的路径", async () => {
		const outside = mkdtempSync(join(tmpdir(), "nf-outside-"));
		try {
			await expect(readWhole(join(outside, "x.txt"))).rejects.toThrow(/不在用户主目录/);
		} finally {
			rmSync(outside, { recursive: true, force: true });
		}
	});

	it("拒绝用 .. 跳出主目录", async () => {
		const outside = join(homedir(), "..", "etc", "passwd");
		await expect(readWhole(outside)).rejects.toThrow(/不在用户主目录/);
	});

	it("拒绝空路径与含 NUL 的路径", async () => {
		await expect(readWhole("")).rejects.toThrow(/不能为空/);
		await expect(readWhole("/tmp/a\0b")).rejects.toThrow(/非法字符/);
	});
});

describe("边界：拒绝凭证类路径", () => {
	it("拒绝 .ssh", async () => {
		await expect(readWhole(join(homedir(), ".ssh", "id_rsa"))).rejects.toThrow(/凭证/);
	});

	it("拒绝 .aws 与 .env", async () => {
		await expect(writeWhole(join(homedir(), ".aws", "credentials"), "x")).rejects.toThrow(/凭证/);
		await expect(writeWhole(join(workDir, ".env"), "K=V")).rejects.toThrow(/凭证/);
	});

	it("拒绝 .git-credentials 与 .netrc", async () => {
		await expect(readWhole(join(homedir(), ".git-credentials"))).rejects.toThrow(/凭证/);
		await expect(readWhole(join(homedir(), ".netrc"))).rejects.toThrow(/凭证/);
	});
});

describe("读写往返", () => {
	it("write 后 read 得到相同内容与一致的 sha256", async () => {
		const target = p("a.txt");
		const w = await writeWhole(target, "hello\n");
		const r = await readWhole(target);
		expect(r.content).toBe("hello\n");
		expect(r.sha256).toBe(w.sha256);
		expect(r.sizeBytes).toBe(6);
	});

	it("write 会自动建父目录", async () => {
		const target = p("deep/nested/b.txt");
		await writeWhole(target, "x");
		expect(readFileSync(target, "utf8")).toBe("x");
	});

	it("append 追加而非覆盖", async () => {
		const target = p("c.txt");
		await writeWhole(target, "line1\n");
		await appendTo(target, "line2\n");
		expect(readFileSync(target, "utf8")).toBe("line1\nline2\n");
	});

	it("readWhole 拒绝读目录", async () => {
		mkdirSync(p("dir"), { recursive: true });
		await expect(readWhole(p("dir"))).rejects.toThrow(/是目录/);
	});

	it("超过上限时拒绝整读并指向 readRange", async () => {
		const target = p("big.txt");
		writeFileSync(target, "x".repeat(2048), "utf8");
		await expect(readWhole(target, 1024)).rejects.toThrow(/readRange/);
	});
});

describe("readRange", () => {
	it("按行取片段并给出总行数", async () => {
		const target = p("lines.txt");
		writeFileSync(target, "a\nb\nc\nd\ne\n", "utf8");
		const r = await readRange(target, 1, 2);
		expect(r.content).toBe("b\nc");
		expect(r.startLine).toBe(2);
		expect(r.endLine).toBe(3);
	});

	it("越界范围被夹到文件末尾", async () => {
		const target = p("s.txt");
		writeFileSync(target, "a\nb", "utf8");
		const r = await readRange(target, 10, 5);
		expect(r.content).toBe("");
	});
});

describe("edit 唯一性", () => {
	it("唯一匹配时替换成功", async () => {
		const target = p("e.txt");
		writeFileSync(target, "const a = 1;\n", "utf8");
		await editFile(target, [{ oldString: "1", newString: "2" }]);
		expect(readFileSync(target, "utf8")).toBe("const a = 2;\n");
	});

	it("多处匹配时拒绝，不静默改第一处", async () => {
		const target = p("dup.txt");
		writeFileSync(target, "x\nx\n", "utf8");
		await expect(editFile(target, [{ oldString: "x", newString: "y" }])).rejects.toThrow(/出现多次/);
		// 文件必须原样未动
		expect(readFileSync(target, "utf8")).toBe("x\nx\n");
	});

	it("replaceAll 时替换全部", async () => {
		const target = p("all.txt");
		writeFileSync(target, "x\nx\n", "utf8");
		await editFile(target, [{ oldString: "x", newString: "y", replaceAll: true }]);
		expect(readFileSync(target, "utf8")).toBe("y\ny\n");
	});

	it("oldString 找不到时拒绝", async () => {
		const target = p("nf.txt");
		writeFileSync(target, "abc\n", "utf8");
		await expect(editFile(target, [{ oldString: "zzz", newString: "y" }])).rejects.toThrow(/找不到/);
	});

	it("oldString 为空时拒绝", async () => {
		const target = p("empty.txt");
		writeFileSync(target, "abc", "utf8");
		await expect(editFile(target, [{ oldString: "", newString: "y" }])).rejects.toThrow(/不能为空/);
	});
});

describe("edits 批量原子性", () => {
	it("全部命中时一起生效", async () => {
		const target = p("multi.txt");
		writeFileSync(target, "a b c\n", "utf8");
		await editFile(target, [
			{ oldString: "a", newString: "A" },
			{ oldString: "c", newString: "C" },
		]);
		expect(readFileSync(target, "utf8")).toBe("A b C\n");
	});

	it("任一失败则整体不写盘", async () => {
		const target = p("atomic.txt");
		writeFileSync(target, "a b\n", "utf8");
		await expect(
			editFile(target, [
				{ oldString: "a", newString: "A" },
				{ oldString: "zzz", newString: "Z" }, // 找不到
			]),
		).rejects.toThrow(/找不到/);
		// 关键：第一条也不能生效——半套编辑落盘会让文件处于无法解释的状态
		expect(readFileSync(target, "utf8")).toBe("a b\n");
	});
});

describe("目录与删除", () => {
	it("list 列出条目", async () => {
		writeFileSync(p("x.txt"), "1", "utf8");
		mkdirSync(p("sub"), { recursive: true });
		const r = await listDir(workDir);
		const names = r.entries.map((e) => e.name).sort();
		expect(names).toContain("x.txt");
		expect(names).toContain("sub");
	});

	it("list 默认不显示隐藏项", async () => {
		writeFileSync(p(".hidden"), "1", "utf8");
		const r = await listDir(workDir);
		expect(r.entries.map((e) => e.name)).not.toContain(".hidden");
	});

	it("删除目录必须显式递归", async () => {
		mkdirSync(p("deldir"), { recursive: true });
		await expect(removePath(p("deldir"))).rejects.toThrow(/recursive/);
		await removePath(p("deldir"), true);
	});

	it("mkdir 幂等并报告是否新建", async () => {
		const a = await makeDir(p("newdir"));
		expect(a.created).toBe(true);
		const b = await makeDir(p("newdir"));
		expect(b.created).toBe(false);
	});

	it("rename 移动文件", async () => {
		await writeWhole(p("src.txt"), "data");
		await renamePath(p("src.txt"), p("dst.txt"));
		expect(readFileSync(p("dst.txt"), "utf8")).toBe("data");
	});

	it("stat 给出类型与 sha256", async () => {
		await writeWhole(p("st.txt"), "abc");
		const s = await statPath(p("st.txt"));
		expect(s.type).toBe("file");
		expect(s.sizeBytes).toBe(3);
		expect(s.sha256).toMatch(/^[0-9a-f]{64}$/);
	});
});
