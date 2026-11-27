/**
 * 会话调度的公共常量与默认值。
 *
 * 外部客户端（Devin / ChatGPT 之类）建会话时通常不知道该传什么，
 * 于是每次都传空、让服务端走全局默认。而全局默认对"无人值守的远程会话"
 * 未必合适——比如 `acceptEdits` 会为每个编辑请求等人工确认，而远程侧
 * 根本没人可点。
 *
 * 这里把三件事的默认值与取值集中定义，供工具层引用：
 *   - 权限模式：默认「全部允许」
 *   - 模型：省略则跟随账号默认
 *   - 思考强度：按任务复杂度自行判断
 */

/**
 * NarraFork 支持的全部权限模式（与 server/lib/permission-modes.ts 一致）。
 *
 * 语义差别很大，选错会让会话要么卡死（等人确认而无人可答），
 * 要么跑飞（无差别放行）。因此下面的说明不是注释，是要给调用方看的。
 */
export const PERMISSION_MODES = [
	"default",
	"acceptEdits",
	"bypassPermissions",
	"readOnly",
	"dontAsk",
] as const;

export type PermissionMode = (typeof PERMISSION_MODES)[number];

/**
 * 权限模式的语义说明。
 *
 * 写进工具描述与 skill：调用方要凭这些做选择，而不是靠猜名字。
 */
export const PERMISSION_MODE_DOCS: Record<PermissionMode, string> = {
	readOnly: "只允许只读操作。探索代码、看日志用这个；它不能改文件、不能跑写命令。",
	dontAsk:
		"需要交互确认的操作直接拒绝。适合「宁可失败也不要越权」的场景，但注意它会让需要确认的正常操作也失败。",
	acceptEdits:
		"自动接受文件编辑，但其它需要确认的操作仍要问。**远程会话不要用**：没人可点确认，会一直挂着。",
	default: "按 NarraFork 全局默认走。远程无人值守时行为不确定，不建议。",
	bypassPermissions:
		"需要确认的操作路由到危险反思循环：由模型自己评估风险后决定继续或放弃。" +
		"**这是远程无人值守会话的正确选择**——它不等于跳过检查：" +
		"灾难性命令仍被无条件拒绝，反思无法完成决策时默认取消（fail-closed）。",
};

/**
 * 新建会话的默认权限模式。
 *
 * 用 `bypassPermissions` 而不是 `acceptEdits`：外部客户端建出来的会话是
 * 无人值守的，`acceptEdits` 会让每个编辑请求等人点确认，而远程侧没人可点，
 * 会话就卡在那里。`bypassPermissions` 把这类请求路由给危险反思循环，
 * 由模型自己决策——既不会卡死，也不是无差别放行（灾难性命令仍被拒）。
 */
export const DEFAULT_PERMISSION_MODE: PermissionMode = "bypassPermissions";

/** 思考强度的合法取值，与 NarraFork 的 reasoningEffort 枚举一致 */
export const REASONING_EFFORTS = ["none", "low", "medium", "high", "xhigh", "max"] as const;

export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

/**
 * 思考强度的档位，从低到高。
 *
 * 注意：**能不能用某一档取决于模型**。NarraFork 会按模型的
 * `reasoning_effort_levels` 做 clamp——模型不支持 xhigh 时传 xhigh 会被
 * 降到它支持的最高档，而不是报错。所以"允许开 max"要成立，前提是
 * 选的模型确实支持 max；换个小模型再传 max 只是浪费参数。
 *
 * 调用方该做的：先确认模型支持哪些档（见 nf_models / nf_env 的模型信息），
 * 再决定开到多高。
 */
export const EFFORT_LADDER: readonly ReasoningEffort[] = [
	"none",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
];

/**
 * 判断某档位是否在模型支持的范围内。
 *
 * `levels` 为该模型声明的档位列表。三种状态要分清（与 NarraFork 一致）：
 *   - 不传 / undefined → 模型未声明，视为都支持，不做判断
 *   - 空数组          → 该模型**没有可选档位**，任何档位都不支持
 *   - 非空数组        → 只支持其中的档位
 */
export function isEffortSupported(
	effort: ReasoningEffort,
	levels?: readonly string[] | null,
): { ok: boolean; reason?: string } {
	if (levels === undefined || levels === null) return { ok: true };
	if (levels.length === 0) {
		return { ok: false, reason: "该模型未声明任何可选思考档位，传了也会被忽略" };
	}
	if (!levels.includes(effort)) {
		return {
			ok: false,
			reason: `该模型只支持 ${levels.join(" | ")}，${effort} 会被服务端降级到它支持的最高档`,
		};
	}
	return { ok: true };
}

/**
 * 按任务复杂度推断思考强度。
 *
 * 存在的理由：调用方（模型）往往懒得判断，一律传默认值或干脆不传。
 * 给一个基于关键词的初筛，比"什么都不给"更有用——它至少能让简单的
 * 机械任务不要开到 max（浪费且更慢），让复杂的架构任务不要停在 low。
 *
 * **这是启发式，不是规则。** 调用方觉得自己判断更准时，完全可以直接传值，
 * 包括传 max——只要所选模型支持。
 */
export function suggestReasoningEffort(taskDescription: string): {
	effort: ReasoningEffort;
	reason: string;
} {
	const t = taskDescription.toLowerCase();

	const heavy = [
		"重构",
		"架构",
		"设计",
		"分析",
		"排查",
		"调试",
		"优化",
		"迁移",
		"review",
		"refactor",
		"architect",
		"debug",
		"investigate",
		"analyze",
		"migrate",
	];
	const light = [
		"改名",
		"重命名",
		"格式化",
		"跑一下",
		"执行",
		"列出",
		"查看",
		"ls ",
		"cat ",
		"grep ",
		"rename",
		"format",
		"list",
		"show",
		"run ",
	];

	if (light.some((k) => t.includes(k))) {
		return { effort: "low", reason: "看起来是机械操作（改名/格式化/查看），低强度足够且更快" };
	}
	if (heavy.some((k) => t.includes(k))) {
		return {
			effort: "high",
			reason:
				"涉及分析或改动结构，需要更充分的推理。若所选模型支持且任务确实艰巨（大范围重构、疑难排查），可以上调到 xhigh 或 max",
		};
	}
	return { effort: "medium", reason: "通用任务，中等强度是性价比最好的默认值" };
}

/** 校验权限模式 */
export function isPermissionMode(v: unknown): v is PermissionMode {
	return typeof v === "string" && (PERMISSION_MODES as readonly string[]).includes(v);
}

/** 校验思考强度 */
export function isReasoningEffort(v: unknown): v is ReasoningEffort {
	return typeof v === "string" && (REASONING_EFFORTS as readonly string[]).includes(v);
}

/**
 * 权限模式从紧到松的排序，用于"只能收紧不能放宽"这类判断。
 *
 * readOnly < dontAsk < default < acceptEdits < bypassPermissions
 */
export const PERMISSION_TIGHTNESS: Record<PermissionMode, number> = {
	readOnly: 0,
	dontAsk: 1,
	default: 2,
	acceptEdits: 3,
	bypassPermissions: 4,
};
