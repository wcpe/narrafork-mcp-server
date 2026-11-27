import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	type CommandPolicy,
	commandPatternMatches,
	evaluatePolicy,
	loadNarraForkPolicy,
	tokenizeShellCommand,
} from "../src/cmdpolicy.ts";

/**
 * 命令策略的测试。
 *
 * 这套规则的目的是**不可绕过**：即使 NarraFork 的白名单写的很宽，
 * `rm -rf /` 也必须被拦住。因此重点不在"允许的能过"，而在"危险的过不去"。
 */

function emptyPolicy(): CommandPolicy {
	return { whitelist: [], blacklist: [], source: null, notes: [] };
}

describe("内置硬拒绝", () => {
	const policy = emptyPolicy();

	it("rm -rf 被拒", () => {
		const d = evaluatePolicy(["rm", "-rf", "/"], policy);
		expect(d.decision).toBe("deny");
		if (d.decision === "deny") expect(d.source).toBe("builtin");
	});

	it("rm 的各种写法都被拒", () => {
		const variants = [
			["rm", "-fr", "x"],
			["rm", "-r", "-f", "x"],
			["rm", "-f", "-r", "x"],
			["rm", "-Rf", "x"],
			["rm", "--recursive", "--force", "x"],
		];
		for (const v of variants) {
			expect(evaluatePolicy(v, policy).decision).toBe("deny");
		}
	});

	it("裸 rm 也被拒（要求用 nf_files delete）", () => {
		const d = evaluatePolicy(["rm", "a.txt"], policy);
		expect(d.decision).toBe("deny");
		if (d.decision === "deny") expect(d.reason).toContain("nf_files");
	});

	it("磁盘级破坏命令被拒", () => {
		for (const cmd of [["dd"], ["mkfs"], ["mkfs.ext4"], ["fdisk"], ["wipefs"]]) {
			expect(evaluatePolicy(cmd, policy).decision).toBe("deny");
		}
	});

	it("关机重启类被拒", () => {
		for (const cmd of [["shutdown"], ["reboot"], ["poweroff"], ["halt"]]) {
			expect(evaluatePolicy(cmd, policy).decision).toBe("deny");
		}
	});

	it("递归改权限被拒", () => {
		expect(evaluatePolicy(["chmod", "-R", "777", "/"], policy).decision).toBe("deny");
		expect(evaluatePolicy(["chown", "-R", "x:y", "/"], policy).decision).toBe("deny");
	});

	it("内置规则不能被白名单放行", () => {
		// 即使 NarraFork 白名单显式允许 rm，内置拒绝仍然优先
		const p: CommandPolicy = {
			whitelist: [{ pattern: "rm", enabled: true }],
			blacklist: [],
			source: "test",
			notes: [],
		};
		expect(evaluatePolicy(["rm", "-rf", "/"], p).decision).toBe("deny");
	});

	it("正常命令放行", () => {
		expect(evaluatePolicy(["git", "status"], policy).decision).toBe("allow");
		expect(evaluatePolicy(["ls", "-la"], policy).decision).toBe("allow");
		expect(evaluatePolicy(["node", "--version"], policy).decision).toBe("allow");
	});
});

describe("NarraFork 黑名单", () => {
	it("命中黑名单被拒，并带上 denyPrompt", () => {
		const p: CommandPolicy = {
			whitelist: [],
			blacklist: [{ pattern: "git push", enabled: true, denyPrompt: "禁止推送" }],
			source: "test",
			notes: [],
		};
		const d = evaluatePolicy(["git", "push", "origin"], p);
		expect(d.decision).toBe("deny");
		if (d.decision === "deny") {
			expect(d.source).toBe("narrafork");
			expect(d.reason).toBe("禁止推送");
		}
	});

	it("enabled=false 的规则不生效", () => {
		const p: CommandPolicy = {
			whitelist: [],
			blacklist: [{ pattern: "git push", enabled: false }],
			source: "test",
			notes: [],
		};
		expect(evaluatePolicy(["git", "push"], p).decision).toBe("allow");
	});
});

describe("NarraFork 白名单", () => {
	it("白名单非空时，未命中的命令被拒", () => {
		const p: CommandPolicy = {
			whitelist: [{ pattern: "git", enabled: true }],
			blacklist: [],
			source: "test",
			notes: [],
		};
		expect(evaluatePolicy(["git", "status"], p).decision).toBe("allow");
		const d = evaluatePolicy(["npm", "install"], p);
		expect(d.decision).toBe("unmatched");
	});

	it("白名单空表示不限制", () => {
		const p = emptyPolicy();
		expect(evaluatePolicy(["npm", "install"], p).decision).toBe("allow");
	});

	it("支持 * 通配", () => {
		const p: CommandPolicy = {
			whitelist: [{ pattern: "npm *", enabled: true }],
			blacklist: [],
			source: "test",
			notes: [],
		};
		expect(evaluatePolicy(["npm", "run", "build"], p).decision).toBe("allow");
	});
});

describe("匹配语义与 NarraFork 对齐", () => {
	it("pattern 是命令前缀，不是全等", () => {
		expect(commandPatternMatches(["git", "push", "origin"], "git push")).toBe(true);
		expect(commandPatternMatches(["git", "status"], "git push")).toBe(false);
	});

	it("命令比 pattern 短时不匹配", () => {
		expect(commandPatternMatches(["git"], "git push")).toBe(false);
	});

	it("* 匹配任意单 token", () => {
		expect(commandPatternMatches(["git", "commit", "-m"], "git *")).toBe(true);
	});

	it("特殊字符按字面处理", () => {
		expect(commandPatternMatches(["a.b"], "a.b")).toBe(true);
		expect(commandPatternMatches(["axb"], "a.b")).toBe(false);
	});
});

describe("tokenizeShellCommand", () => {
	it("按空白切分", () => {
		expect(tokenizeShellCommand("git  status   -s")).toEqual(["git", "status", "-s"]);
	});

	it("去掉 sudo/env/nohup 前缀，让危险命令仍能命中", () => {
		expect(tokenizeShellCommand("sudo rm -rf /")).toEqual(["rm", "-rf", "/"]);
		expect(tokenizeShellCommand("nohup node app.js")).toEqual(["node", "app.js"]);
	});

	it("不展开变量，因此 rm -rf $HOME 仍命中内置规则", () => {
		const tokens = tokenizeShellCommand("rm -rf $HOME");
		expect(tokens).toEqual(["rm", "-rf", "$HOME"]);
		expect(evaluatePolicy(tokens, emptyPolicy()).decision).toBe("deny");
	});
});

describe("loadNarraForkPolicy", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "nf-policy-"));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("文件不存在时返回空策略且不抛错", () => {
		const p = loadNarraForkPolicy(join(dir, "nope.json"));
		expect(p.whitelist).toEqual([]);
		expect(p.blacklist).toEqual([]);
		expect(p.source).toBeNull();
	});

	it("读取 agent 段的白名单与黑名单", () => {
		const f = join(dir, "settings.json");
		writeFileSync(
			f,
			JSON.stringify({
				agent: {
					commandWhitelist: [{ pattern: "git" }, { pattern: "npm *", enabled: false }],
					commandBlacklist: [{ pattern: "git push", denyPrompt: "no push" }],
				},
			}),
			"utf8",
		);
		const p = loadNarraForkPolicy(f);
		expect(p.whitelist).toHaveLength(2);
		expect(p.whitelist[0]?.enabled).toBe(true); // 缺省视为启用
		expect(p.whitelist[1]?.enabled).toBe(false);
		expect(p.blacklist[0]?.denyPrompt).toBe("no push");
	});

	it("JSON 损坏时降级为空策略而不是崩溃", () => {
		const f = join(dir, "bad.json");
		writeFileSync(f, "{not json", "utf8");
		const p = loadNarraForkPolicy(f);
		expect(p.whitelist).toEqual([]);
		expect(p.notes.length).toBeGreaterThan(0);
	});

	it("忽略没有 pattern 的条目", () => {
		const f = join(dir, "s.json");
		writeFileSync(f, JSON.stringify({ agent: { commandWhitelist: [{}, { pattern: "" }] } }), "utf8");
		expect(loadNarraForkPolicy(f).whitelist).toEqual([]);
	});
});
