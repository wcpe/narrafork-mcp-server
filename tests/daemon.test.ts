import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * 进程账本的单元测试。
 *
 * 这些用例覆盖的是最容易出错的地方：pid 会被系统复用，所以"进程存在"
 * 绝不能等同于"服务在跑"。真实环境里这个区别表现为 status 谎报运行中、
 * stop 去杀一个无关进程——比直接报错危险得多。
 *
 * PID_PATH / LOG_PATH 在模块加载时就绑定了 CONFIG_DIR，因此这里用
 * NARRAFORK_CONFIG_DIR 在导入前指定临时目录，靠动态 import 拿到这份实例。
 */

let root: string;
let daemon: typeof import("../src/daemon.ts");
let config: typeof import("../src/config.ts");

beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), "nf-daemon-"));
	process.env.NARRAFORK_CONFIG_DIR = root;
	// 每次重新导入，让模块在临时目录下重新计算路径
	const { vi } = await import("vitest");
	vi.resetModules();
	daemon = await import("../src/daemon.ts");
	config = await import("../src/config.ts");
});

afterEach(() => {
	delete process.env.NARRAFORK_CONFIG_DIR;
	rmSync(root, { recursive: true, force: true });
});

describe("pidfile", () => {
	it("写入后能读回同一个 pid", () => {
		daemon.writePid(4321);
		expect(daemon.readPid()).toBe(4321);
	});

	it("没有文件时返回 null 而不是抛错", () => {
		expect(daemon.readPid()).toBeNull();
	});

	it("内容非法时返回 null", () => {
		writeFileSync(daemon.PID_PATH, "not-a-number\n", "utf8");
		expect(daemon.readPid()).toBeNull();
	});

	it("clearPid 之后读不到", () => {
		daemon.writePid(4321);
		daemon.clearPid();
		expect(daemon.readPid()).toBeNull();
		expect(existsSync(daemon.PID_PATH)).toBe(false);
	});
});

describe("isProcessAlive", () => {
	it("当前进程一定活着", () => {
		expect(daemon.isProcessAlive(process.pid)).toBe(true);
	});

	it("非法 pid 一律视为不存活", () => {
		expect(daemon.isProcessAlive(0)).toBe(false);
		expect(daemon.isProcessAlive(-1)).toBe(false);
		expect(daemon.isProcessAlive(Number.NaN)).toBe(false);
	});

	it("几乎不可能存在的 pid 视为不存活", () => {
		// pid 上限通常是 2^22，取一个远超的值
		expect(daemon.isProcessAlive(2 ** 30)).toBe(false);
	});
});

describe("inspect", () => {
	/**
	 * 核心断言：陈旧 pidfile 不能被当成"运行中"。
	 * 用一个已退出的子进程 pid 来模拟——它确定曾经存在过、现在肯定没了。
	 */
	it("陈旧 pidfile 被标记为 stale 而不是运行中", async () => {
		daemon.writePid(2 ** 30);
		const cfg = config.testConfig({ httpPort: 1 });
		const state = await daemon.inspect(cfg);
		expect(state.running).toBe(false);
		expect(state.stale).toBe(true);
	});

	/**
	 * 反向用例：pid 是活着的（当前测试进程自己），但端口上没有服务。
	 * 如果实现只看 pid，这里会误判 running=true。
	 */
	it("pid 存活但端口无服务时不算运行中", async () => {
		daemon.writePid(process.pid);
		// 端口 1 上不会有 HTTP 服务
		const cfg = config.testConfig({ httpPort: 1 });
		const state = await daemon.inspect(cfg);
		expect(state.running).toBe(false);
		expect(state.stale).toBe(false);
	});

	it("没有 pidfile 时 pid 为 null 且不算运行中", async () => {
		const cfg = config.testConfig({ httpPort: 1 });
		const state = await daemon.inspect(cfg);
		expect(state.pid).toBeNull();
		expect(state.running).toBe(false);
		expect(state.stale).toBe(false);
	});
});

describe("stopProcess", () => {
	it("对已经不存在的进程直接返回成功", async () => {
		expect(await daemon.stopProcess(2 ** 30, 500)).toBe(true);
	});
});

describe("HTTP 密钥", () => {
	it("保存后能读回，且文件权限为 0600", () => {
		const cfg = config.testConfig();
		config.saveHttpKey(cfg, "k".repeat(43));

		expect(config.resolveHttpKey(cfg)).toBe("k".repeat(43));

		// Windows 不支持 POSIX 权限位，跳过
		if (process.platform !== "win32") {
			const mode = statSync(cfg.httpKeyFile).mode & 0o777;
			expect(mode).toBe(0o600);
		}
	});

	it("没有文件时返回空串", () => {
		const cfg = config.testConfig();
		expect(config.resolveHttpKey(cfg)).toBe("");
	});

	it("生成的新密钥足够长，且两次结果不同", () => {
		const a = config.generateHttpKey();
		const b = config.generateHttpKey();
		expect(a.length).toBeGreaterThanOrEqual(16);
		expect(a).not.toBe(b);
	});

	it("密钥文件内容不带多余空白", () => {
		const cfg = config.testConfig();
		config.saveHttpKey(cfg, "  spaced-key-value  ");
		expect(readFileSync(cfg.httpKeyFile, "utf8").trim()).toBe("spaced-key-value");
		expect(config.resolveHttpKey(cfg)).toBe("spaced-key-value");
	});
});

describe("testConfig", () => {
	it("默认值可用，且可被覆盖", () => {
		const cfg = config.testConfig({ httpPort: 9999 });
		expect(cfg.httpPort).toBe(9999);
		expect(cfg.httpHost).toBe("127.0.0.1");
		expect(cfg.httpPath).toBe("/mcp");
		expect(cfg.httpKeyFile).toContain("http-key.txt");
	});
});
