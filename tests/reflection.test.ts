import { describe, expect, it, vi } from "vitest";
import { call } from "../src/api.ts";
import { testConfig } from "../src/config.ts";
import {
	DEFAULT_REFLECTION_LEVEL,
	isReflectionLevel,
	REFLECTION_LEVELS,
	requireReflectionLevel,
} from "../src/reflection.ts";

/**
 * 反思拦截的测试。
 *
 * 这套规则的本质是「不给逃生口」：NarraFork 服务端允许 inherit（跟随全局）
 * 和 off（彻底关闭），本包在工具层一律拒绝，要求调用方显式选一个级别。
 *
 * 这里固化的就是这条约定，以及它必须在请求发出**之前**生效——
 * 拦不住的写法（先发请求再报错）在生产上等同于没拦。
 */

describe("requireReflectionLevel", () => {
	it("接受三个显式级别", () => {
		for (const lv of REFLECTION_LEVELS) {
			expect(requireReflectionLevel(lv)).toBe(lv);
		}
	});

	it("拒绝 off，并说明原因是不可逆操作", () => {
		expect(() => requireReflectionLevel("off")).toThrow(/不可逆/);
	});

	it("拒绝 inherit，并说明原因是随全局漂移", () => {
		expect(() => requireReflectionLevel("inherit")).toThrow(/全局/);
	});

	it("缺失时抛错而不是默默用默认值", () => {
		// 这条是关键：只拦值不拦缺失的话，传一个不含该字段的 body 就能绕过
		expect(() => requireReflectionLevel(undefined)).toThrow(/必须显式指定/);
		expect(() => requireReflectionLevel("")).toThrow(/必须显式指定/);
		expect(() => requireReflectionLevel(null)).toThrow(/必须显式指定/);
	});

	it("大小写错误时列出合法值，便于调用方自我纠正", () => {
		expect(() => requireReflectionLevel("Light")).toThrow(/light/);
	});

	it("非字符串输入同样拒绝", () => {
		expect(() => requireReflectionLevel(1)).toThrow();
	});
});

describe("isReflectionLevel", () => {
	it("只认三个级别", () => {
		expect(isReflectionLevel("light")).toBe(true);
		expect(isReflectionLevel("standard")).toBe(true);
		expect(isReflectionLevel("strict")).toBe(true);
		expect(isReflectionLevel("off")).toBe(false);
		expect(isReflectionLevel("inherit")).toBe(false);
	});
});

describe("默认级别", () => {
	it("是最宽松的 light，保证开启但不增加太多摩擦", () => {
		expect(DEFAULT_REFLECTION_LEVEL).toBe("light");
	});
});

describe("call() 的前置拦截", () => {
	const cfg = testConfig({ baseUrl: "http://127.0.0.1:1", token: "t", allowWrite: true });

	/**
	 * 核心断言：非法值必须在 fetch 之前被拦下。
	 * 若实现是「先发请求再由服务端拒绝」，这里 stub 的 fetch 会被调用，
	 * 测试就会失败——这正是我们要防的退化。
	 */
	it("非法反思值不会发出请求", async () => {
		const spy = vi.fn(async () => new Response("{}", { status: 200 }));
		vi.stubGlobal("fetch", spy);
		try {
			await expect(
				call(cfg, {
					method: "PATCH",
					path: "/api/narrators/n1/reflection-overrides",
					body: { dangerReflectionOverride: "off" },
					write: true,
				}),
			).rejects.toThrow(/不可逆/);
			expect(spy).not.toHaveBeenCalled();
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("缺少 dangerReflectionOverride 时同样不发请求", async () => {
		const spy = vi.fn(async () => new Response("{}", { status: 200 }));
		vi.stubGlobal("fetch", spy);
		try {
			await expect(
				call(cfg, {
					method: "PATCH",
					path: "/api/narrators/n1/reflection-overrides",
					body: { questionReflectionOverride: "on" },
					write: true,
				}),
			).rejects.toThrow(/必须显式指定/);
			expect(spy).not.toHaveBeenCalled();
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("合法值放行", async () => {
		const spy = vi.fn(async () => new Response("{}", { status: 200 }));
		vi.stubGlobal("fetch", spy);
		try {
			await call(cfg, {
				method: "PATCH",
				path: "/api/narrators/n1/reflection-overrides",
				body: { dangerReflectionOverride: "strict" },
				write: true,
			});
			expect(spy).toHaveBeenCalledTimes(1);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("不碰无关路径", async () => {
		const spy = vi.fn(async () => new Response("{}", { status: 200 }));
		vi.stubGlobal("fetch", spy);
		try {
			await call(cfg, {
				method: "POST",
				path: "/api/narrators",
				body: { title: "x" },
				write: true,
			});
			expect(spy).toHaveBeenCalledTimes(1);
		} finally {
			vi.unstubAllGlobals();
		}
	});
});
