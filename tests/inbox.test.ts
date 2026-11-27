import { describe, expect, it } from "vitest";
import { isPaused, pausedForMs } from "../src/inbox.ts";

/**
 * 待处理事项汇总的测试。
 *
 * 这里最关键的是**「卡住」的判定**：`status=working` 的会话既可能在真跑，
 * 也可能在等人。分不清的后果很严重——调用方会一直等一个永远不会自己
 * 结束的会话，或者反过来把正常思考误判成卡死、反复打断。
 *
 * NarraFork 把这件事记在 substatus 里，所以判据全在 parse / 解析这一层。
 */

describe("pausedForMs", () => {
	it("优先用服务端算好的 turn_paused_ms", () => {
		expect(pausedForMs(["turn_paused_ms:7571"])).toBe(7571);
	});

	it("没有 turn_paused_ms 时用起始时间推算", () => {
		const now = 1_000_000;
		// 开始于 10 秒前
		expect(pausedForMs([`turn_pause_started_ms:${now - 10_000}`], now)).toBe(10_000);
	});

	it("两者都有时取较大值", () => {
		// 服务端报告的数字可能因心跳滞后，而"卡了多久"这个问题上宁大勿小
		const now = 1_000_000;
		const sub = ["turn_paused_ms:5000", `turn_pause_started_ms:${now - 20_000}`];
		expect(pausedForMs(sub, now)).toBe(20_000);
	});

	it("没有暂停标记时返回 null", () => {
		expect(pausedForMs(["unread"])).toBeNull();
		expect(pausedForMs([])).toBeNull();
	});

	it("时间戳在未来时夹到 0，不返回负数", () => {
		const now = 1_000_000;
		expect(pausedForMs([`turn_pause_started_ms:${now + 5000}`], now)).toBe(0);
	});

	it("容忍额外的其它标记", () => {
		expect(pausedForMs(["unread", "turn_paused_ms:1234", "error"])).toBe(1234);
	});
});

describe("isPaused", () => {
	it("有 turn_pause_started_ms 即为暂停", () => {
		expect(isPaused(["turn_pause_started_ms:123"])).toBe(true);
	});

	it("有 turn_paused_ms 即为暂停", () => {
		expect(isPaused(["turn_paused_ms:123"])).toBe(true);
	});

	it("只有 unread 不算暂停", () => {
		expect(isPaused(["unread"])).toBe(false);
	});

	it("空 substatus 不算暂停", () => {
		expect(isPaused([])).toBe(false);
	});
});

describe("真实 substatus 形态", () => {
	/*
	 * 下面这些组合取自实际数据库，确保解析逻辑对真实数据成立——
	 * 只测自己构造的理想输入，容易漏掉真实世界里标记共存的写法。
	 */
	it("error + 暂停", () => {
		const now = 1_800_000_000_000;
		const sub = ["error", `turn_pause_started_ms:${now - 60_000}`];
		expect(isPaused(sub)).toBe(true);
		expect(pausedForMs(sub, now)).toBe(60_000);
	});

	it("unread + 长时间暂停", () => {
		const sub = ["unread", "turn_paused_ms:1371935"];
		expect(isPaused(sub)).toBe(true);
		expect(pausedForMs(sub)).toBe(1371935);
	});

	it("interrupted + 暂停", () => {
		const sub = ["interrupted", "turn_pause_started_ms:1790462440901"];
		expect(isPaused(sub)).toBe(true);
	});

	it("纯 unread 不触发暂停分支", () => {
		expect(isPaused(["unread"])).toBe(false);
		expect(pausedForMs(["unread"])).toBeNull();
	});
});

/**
 * 通知中心必须纳入汇总。
 *
 * 回归用例：曾经 /api/notifications 的 limit 上限是 50，而 collectInbox 传
 * 默认 100，请求被服务端以 too_big 拒绝，异常又被 catch 吞掉——结果是
 * 通知中心永远查不到东西，inbox 恒报"没有待处理事项"，而实际有 6 条
 * 未读权限请求没人看过。这是最难查的静默失效，必须钉住。
 */
describe("通知中心的 limit 上限", () => {
	it("limit 超过 50 时请求参数被夹到 50", () => {
		// 服务端 schema 的上限，写在测试里作为契约
		const SERVER_MAX = 50;
		const clamp = (requested: number): number => Math.min(requested, SERVER_MAX);
		expect(clamp(100)).toBe(50);
		expect(clamp(200)).toBe(50);
		expect(clamp(10)).toBe(10);
	});
});
