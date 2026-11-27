import { describe, expect, it } from "vitest";
import {
	DEFAULT_PERMISSION_MODE,
	EFFORT_LADDER,
	isEffortSupported,
	isPermissionMode,
	isReasoningEffort,
	PERMISSION_MODE_DOCS,
	PERMISSION_MODES,
	PERMISSION_TIGHTNESS,
	REASONING_EFFORTS,
	suggestReasoningEffort,
} from "../src/scheduling.ts";

/**
 * 会话调度默认值的测试。
 *
 * 这里的核心是「默认值选对了不是可选项」：`acceptEdits` 用在无人值守会话上
 * 会让每个编辑请求等人点确认，而远程侧没人可点，会话就卡死在那里。
 * 默认值选错的表现不是报错，是"会话一直没反应"，极难排查。
 */

describe("权限模式", () => {
	it("覆盖 NarraFork 的全部五种模式", () => {
		expect([...PERMISSION_MODES].sort()).toEqual(
			["acceptEdits", "bypassPermissions", "default", "dontAsk", "readOnly"].sort(),
		);
	});

	it("默认是 bypassPermissions（无人值守的正确选择）", () => {
		// 这条最容易被"顺手改成 acceptEdits"而破坏
		expect(DEFAULT_PERMISSION_MODE).toBe("bypassPermissions");
	});

	it("每种模式都有语义说明", () => {
		for (const m of PERMISSION_MODES) {
			const doc = PERMISSION_MODE_DOCS[m];
			expect(doc).toBeTruthy();
			expect(doc.length).toBeGreaterThan(10);
		}
	});

	it("bypassPermissions 的说明里点明它不是跳过检查", () => {
		// 这是最容易被误解的一点，说明里必须写清
		const doc = PERMISSION_MODE_DOCS.bypassPermissions;
		expect(doc).toMatch(/灾难性|无条件拒绝/);
	});

	it("acceptEdits 的说明里警告远程会卡死", () => {
		expect(PERMISSION_MODE_DOCS.acceptEdits).toMatch(/远程/);
	});

	it("isPermissionMode 严格校验", () => {
		expect(isPermissionMode("readOnly")).toBe(true);
		expect(isPermissionMode("allowByDefault")).toBe(false); // 旧版遗留名
		expect(isPermissionMode("Readonly")).toBe(false); // 大小写
		expect(isPermissionMode(undefined)).toBe(false);
		expect(isPermissionMode(1)).toBe(false);
	});

	it("松紧排序自洽：readOnly 最紧，bypassPermissions 最松", () => {
		expect(PERMISSION_TIGHTNESS.readOnly).toBeLessThan(PERMISSION_TIGHTNESS.dontAsk);
		expect(PERMISSION_TIGHTNESS.dontAsk).toBeLessThan(PERMISSION_TIGHTNESS.default);
		expect(PERMISSION_TIGHTNESS.default).toBeLessThan(PERMISSION_TIGHTNESS.acceptEdits);
		expect(PERMISSION_TIGHTNESS.acceptEdits).toBeLessThan(PERMISSION_TIGHTNESS.bypassPermissions);
	});
});

describe("思考强度", () => {
	it("覆盖 NarraFork 的六个取值", () => {
		expect([...REASONING_EFFORTS]).toEqual(["none", "low", "medium", "high", "xhigh", "max"]);
	});

	it("isReasoningEffort 严格校验", () => {
		expect(isReasoningEffort("high")).toBe(true);
		expect(isReasoningEffort("HIGH")).toBe(false);
		expect(isReasoningEffort("highest")).toBe(false);
		expect(isReasoningEffort(null)).toBe(false);
	});
});

describe("isEffortSupported（按模型判断）", () => {
	it("模型未声明档位时视为都支持", () => {
		// undefined / null 表示"没声明"，不是"不支持"
		expect(isEffortSupported("max", undefined).ok).toBe(true);
		expect(isEffortSupported("max", null).ok).toBe(true);
	});

	it("空数组表示该模型没有可选档位", () => {
		const r = isEffortSupported("max", []);
		expect(r.ok).toBe(false);
		expect(r.reason).toMatch(/没有|忽略/);
	});

	it("模型只支持部分档位时，超出范围被告知会降级", () => {
		const r = isEffortSupported("max", ["low", "medium", "high"]);
		expect(r.ok).toBe(false);
		expect(r.reason).toMatch(/降级|最高档/);
	});

	it("模型支持该档位时通过", () => {
		expect(isEffortSupported("max", ["low", "medium", "high", "max"]).ok).toBe(true);
	});

	it("档位阶梯覆盖全部六个值且有序", () => {
		expect([...EFFORT_LADDER]).toEqual(["none", "low", "medium", "high", "xhigh", "max"]);
	});
});

describe("suggestReasoningEffort", () => {
	it("机械操作给 low", () => {
		for (const t of ["把这个变量改名", "格式化一下这个文件", "列出目录内容"]) {
			expect(suggestReasoningEffort(t).effort).toBe("low");
		}
	});

	it("分析类给 high", () => {
		for (const t of ["排查这个内存泄漏", "重构这个模块", "分析性能瓶颈"]) {
			expect(suggestReasoningEffort(t).effort).toBe("high");
		}
	});

	it("通用任务给 medium", () => {
		expect(suggestReasoningEffort("给这个接口加个字段").effort).toBe("medium");
	});

	it("建议值不给 max，但 max 本身是合法选项", () => {
		/*
		 * 建议函数偏保守：把简单任务开到 max 既慢又贵。
		 * 但 max 必须是合法取值——用不用由调用方按模型能力决定，不由建议函数封死。
		 */
		for (const t of ["重构整个架构", "排查", "改名", "随便什么"]) {
			expect(suggestReasoningEffort(t).effort).not.toBe("max");
		}
		expect(isReasoningEffort("max")).toBe(true);
		expect(EFFORT_LADDER).toContain("max");
	});

	it("每种建议都带理由，便于调用方判断要不要采纳", () => {
		expect(suggestReasoningEffort("改名").reason).toBeTruthy();
		expect(suggestReasoningEffort("排查").reason).toBeTruthy();
		expect(suggestReasoningEffort("写个函数").reason).toBeTruthy();
	});
});
