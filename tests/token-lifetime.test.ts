import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	ABSOLUTE_SESSION_MAX_MS,
	SESSION_RENEW_BEFORE_MS,
	testConfig,
	tokenLifetime,
} from "../src/config.ts";

/**
 * 令牌寿命估算。
 *
 * 会话令牌是不透明字符串，客户端拿不到过期时间，只能靠本地记录的
 * 首次登录时间推算"距 30 天上限还有多久"。这里固化的就是那条规则。
 */

const DAY = 24 * 60 * 60 * 1000;

function cfgAt(loggedInAt: number) {
	const root = mkdtempSync(join(tmpdir(), "nf-life-"));
	cleanup.push(root);
	return testConfig({
		baseUrl: "http://127.0.0.1:1",
		token: "t",
		tokenFile: join(root, "token.txt"),
		allowWrite: false,
		timeoutMs: 1000,
		locale: "zh-CN",
		loggedInAt,
	});
}

let cleanup: string[] = [];

beforeEach(() => {
	cleanup = [];
});

afterEach(() => {
	for (const dir of cleanup) {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			/* Windows 句柄延迟 */
		}
	}
});

describe("tokenLifetime", () => {
	it("没有记录登录时间时给出未知而不是瞎猜", () => {
		const life = tokenLifetime(cfgAt(0));
		expect(life.loggedInAt).toBeNull();
		expect(life.remainingMs).toBeNull();
		expect(life.shouldRelogin).toBe(false);
	});

	it("刚登录时剩余约等于 30 天", () => {
		const now = Date.now();
		const life = tokenLifetime(cfgAt(now), now);
		expect(life.remainingMs).toBe(ABSOLUTE_SESSION_MAX_MS);
		expect(life.shouldRelogin).toBe(false);
		expect(life.expired).toBe(false);
	});

	it("已用 5 天时剩余约 25 天，且不提醒", () => {
		const now = Date.now();
		const life = tokenLifetime(cfgAt(now - 5 * DAY), now);
		expect(life.ageDays).toBeCloseTo(5, 1);
		expect(life.remainingMs).toBeCloseTo(25 * DAY, -5);
		expect(life.shouldRelogin).toBe(false);
	});

	it("进入续期提醒窗口后 shouldRelogin 为 true", () => {
		const now = Date.now();
		// 已用时间使剩余正好落在提醒阈值附近
		const used = ABSOLUTE_SESSION_MAX_MS - SESSION_RENEW_BEFORE_MS + DAY / 2;
		const life = tokenLifetime(cfgAt(now - used), now);
		expect(life.shouldRelogin).toBe(true);
		expect(life.expired).toBe(false);
	});

	it("超过 30 天后标记为已过期", () => {
		const now = Date.now();
		const life = tokenLifetime(cfgAt(now - 31 * DAY), now);
		expect(life.expired).toBe(true);
		expect(life.shouldRelogin).toBe(true);
		expect(life.remainingMs).toBeLessThan(0);
	});

	it("30 天绝对上限是硬边界，不受滑动续期影响", () => {
		// 这条断言固化服务端语义：无论中间续期多少次，从首次登录起算 30 天必失效
		expect(ABSOLUTE_SESSION_MAX_MS).toBe(30 * DAY);
	});
});
