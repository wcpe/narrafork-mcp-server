import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	adminSocketPath,
	adminSocketSupported,
	adminTokenPath,
	callAdmin,
	generateAndPersistKey,
	resolveAdminToken,
	type SessionInfo,
	startAdminServer,
} from "../src/admin.ts";

/**
 * 管理通道的行为测试。
 *
 * 起真实的 unix socket 而不是桩件：这条通道的价值全在"两个进程能通"，
 * 用桩件测等于没测。socket 建在临时目录，互不干扰。
 */

let dir = "";
let close: (() => Promise<void>) | null = null;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "nf-admin-test-"));
	close = null;
});

afterEach(async () => {
	if (close) await close();
	close = null;
	rmSync(dir, { recursive: true, force: true });
});

/** 起一个带默认处理器的管理服务，返回调用助手 */
async function boot(overrides: Partial<Parameters<typeof startAdminServer>[0]["handlers"]> = {}) {
	const token = resolveAdminToken(dir);
	const state = {
		sessions: [
			{
				sessionId: "s1",
				clientName: "ChatGPT",
				clientVersion: "1.0",
				remoteAddress: "127.0.0.1",
				createdAt: Date.now() - 60_000,
				lastSeen: Date.now(),
				toolCalls: 3,
				allowlisted: true,
			},
		] as SessionInfo[],
		allowlist: { enabled: false, entries: new Set<string>() },
		keys: ["old-key-0123456789"],
	};

	const srv = startAdminServer({
		configDir: dir,
		token,
		log: () => {},
		handlers: {
			listSessions: () => state.sessions,
			kickSession: (sid) => {
				const before = state.sessions.length;
				state.sessions = state.sessions.filter((s) => s.sessionId !== sid);
				return state.sessions.length < before;
			},
			rotateKey: async () => {
				const next = await generateAndPersistKey(join(dir, "http-key.txt"));
				state.keys = [next];
				state.sessions = [];
				return next;
			},
			getAllowlist: () => ({
				enabled: state.allowlist.enabled,
				entries: [...state.allowlist.entries],
			}),
			setAllowlistEnabled: (v) => {
				state.allowlist.enabled = v;
			},
			addAllowlistEntry: (e) => {
				state.allowlist.entries.add(e);
				return { enabled: state.allowlist.enabled, entries: [...state.allowlist.entries] };
			},
			removeAllowlistEntry: (e) => {
				state.allowlist.entries.delete(e);
				return { enabled: state.allowlist.enabled, entries: [...state.allowlist.entries] };
			},
			getStatus: () => ({ sessionCount: state.sessions.length }),
			...overrides,
		},
	});
	close = srv.close;
	// listen 与随后的 chmod 都是异步的：等到权限也收紧再返回，
	// 否则断言权限时会与 listen 回调竞态
	for (let i = 0; i < 100; i++) {
		try {
			if ((statSync(adminSocketPath(dir)).mode & 0o777) === 0o600) break;
		} catch {
			/* 文件还没出现 */
		}
		await new Promise((r) => setTimeout(r, 10));
	}
	return { token, state };
}

describe("令牌与密钥文件", () => {
	it("首次调用生成令牌并以 0600 落盘", () => {
		const t = resolveAdminToken(dir);
		expect(t.length).toBeGreaterThan(20);
		expect(statSync(adminTokenPath(dir)).mode & 0o777).toBe(0o600);
	});

	it("重复调用返回同一个令牌（不能每次重启都换，否则运行中的服务对不上）", () => {
		expect(resolveAdminToken(dir)).toBe(resolveAdminToken(dir));
	});

	it("密钥落盘权限为 0600 且写的是新值", async () => {
		const p = join(dir, "http-key.txt");
		const k = await generateAndPersistKey(p);
		expect(readFileSync(p, "utf8").trim()).toBe(k);
		expect(statSync(p).mode & 0o777).toBe(0o600);
	});

	it("两次生成的值不同", async () => {
		const p = join(dir, "http-key.txt");
		const a = await generateAndPersistKey(p);
		const b = await generateAndPersistKey(p);
		expect(a).not.toBe(b);
	});
});

describe("管理请求", () => {
	it("平台支持时 socket 文件权限收紧到 0600", async () => {
		if (!adminSocketSupported()) return;
		await boot();
		expect(statSync(adminSocketPath(dir)).mode & 0o777).toBe(0o600);
	});

	it("令牌错误返回 401", async () => {
		await boot();
		const r = await callAdmin(dir, "wrong-token", "GET", "/sessions");
		expect(r.ok).toBe(false);
		expect(r.status).toBe(401);
	});

	it("列出会话", async () => {
		const { token } = await boot();
		const r = await callAdmin<{ sessions: SessionInfo[] }>(dir, token, "GET", "/sessions");
		expect(r.ok).toBe(true);
		expect(r.data?.sessions).toHaveLength(1);
		expect(r.data?.sessions[0]?.clientName).toBe("ChatGPT");
	});

	it("踢出会话后列表变空", async () => {
		const { token } = await boot();
		const kicked = await callAdmin<{ kicked: boolean }>(dir, token, "POST", "/kick", {
			sessionId: "s1",
		});
		expect(kicked.ok).toBe(true);
		expect(kicked.data?.kicked).toBe(true);

		const after = await callAdmin<{ sessions: SessionInfo[] }>(dir, token, "GET", "/sessions");
		expect(after.data?.sessions).toHaveLength(0);
	});

	it("踢不存在的会话返回 404", async () => {
		const { token } = await boot();
		const r = await callAdmin(dir, token, "POST", "/kick", { sessionId: "__nope__" });
		expect(r.ok).toBe(false);
		expect(r.status).toBe(404);
	});

	it("踢出缺少 sessionId 返回 400", async () => {
		const { token } = await boot();
		const r = await callAdmin(dir, token, "POST", "/kick", {});
		expect(r.status).toBe(400);
	});

	it("轮换密钥返回新值，且与旧值不同", async () => {
		const { token, state } = await boot();
		const old = state.keys[0];
		const r = await callAdmin<{ key: string }>(dir, token, "POST", "/key/rotate");
		expect(r.ok).toBe(true);
		expect(r.data?.key).toBeTruthy();
		expect(r.data?.key).not.toBe(old);
	});

	it("轮换密钥会踢掉全部会话（旧密钥已失效，留着等于它仍有效）", async () => {
		const { token } = await boot();
		await callAdmin(dir, token, "POST", "/key/rotate");
		const after = await callAdmin<{ sessions: SessionInfo[] }>(dir, token, "GET", "/sessions");
		expect(after.data?.sessions).toHaveLength(0);
	});

	it("白名单默认关闭，可启用、增删条目", async () => {
		const { token } = await boot();

		let r = await callAdmin<{ enabled: boolean; entries: string[] }>(dir, token, "GET", "/allowlist");
		expect(r.data?.enabled).toBe(false);

		r = await callAdmin<{ enabled: boolean; entries: string[] }>(
			dir,
			token,
			"POST",
			"/allowlist/enabled",
			{ enabled: true },
		);
		expect(r.data?.enabled).toBe(true);

		r = await callAdmin<{ enabled: boolean; entries: string[] }>(
			dir,
			token,
			"POST",
			"/allowlist/add",
			{
				entry: "ChatGPT",
			},
		);
		expect(r.data?.entries).toEqual(["ChatGPT"]);

		r = await callAdmin<{ enabled: boolean; entries: string[] }>(
			dir,
			token,
			"POST",
			"/allowlist/remove",
			{ entry: "ChatGPT" },
		);
		expect(r.data?.entries).toEqual([]);
	});

	it("enable 缺 enabled 布尔值时返回 400（不能把 undefined 当 false）", async () => {
		const { token } = await boot();
		const r = await callAdmin(dir, token, "POST", "/allowlist/enabled", {});
		expect(r.status).toBe(400);
	});

	it("未知路径返回 404", async () => {
		const { token } = await boot();
		const r = await callAdmin(dir, token, "GET", "/__nope__");
		expect(r.status).toBe(404);
	});
});

describe("连接失败时的提示", () => {
	it("socket 不存在时提示先 start，而不是抛 ECONNREFUSED", async () => {
		if (!adminSocketSupported()) return;
		const r = await callAdmin(dir, "any", "GET", "/sessions");
		expect(r.ok).toBe(false);
		expect(r.error).toContain("start");
	});
});
