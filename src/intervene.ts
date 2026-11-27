import { call } from "./api.ts";
import type { Config } from "./config.ts";

/**
 * 规划模式、上下文压缩、回滚方案。
 *
 * ## 为什么需要
 *
 * 这三类操作界面上一直有，但 MCP 之前完全够不着。后果是：
 * - 云端派活时没法让会话"先出方案再动手"（规划模式进不去）
 * - 上下文写满了只能重建会话（压缩够不着）
 * - 改错了没法回滚到某个方案（revert-plans 够不着）
 *
 * ## 规划模式的语义
 *
 * 进入后会话只允许写计划文件、不允许改源码。这不是"建议"——是执行层的硬约束。
 * 所以远程派复杂任务时，先进规划模式看方案，比直接让它改代码安全得多。
 */

export interface PlanModeState {
	narratorId: string;
	inPlanMode: boolean;
	/** 计划文件路径（在规划模式中时有值） */
	planFile?: string;
}

/** 查询当前是否在规划模式 */
export async function getPlanMode(cfg: Config, narratorId: string): Promise<PlanModeState> {
	const raw = (await call(cfg, { path: `/api/narrators/${narratorId}` })) as Record<string, unknown>;
	// 服务端把规划模式信息放在 customTraits / metadata 里，取可行的字段
	const traits = (raw.customTraits ?? {}) as Record<string, unknown>;
	const inPlanMode = raw.planMode === true || traits.planMode === true;
	const planFile =
		typeof raw.planFilePath === "string"
			? raw.planFilePath
			: typeof traits.planFilePath === "string"
				? traits.planFilePath
				: undefined;
	return { narratorId, inPlanMode, ...(planFile ? { planFile } : {}) };
}

/** 进入规划模式 */
export async function enterPlanMode(cfg: Config, narratorId: string): Promise<unknown> {
	return await call(cfg, {
		method: "POST",
		path: `/api/narrators/${narratorId}/plan-mode/enter`,
		write: true,
	});
}

/** 退出规划模式 */
export async function exitPlanMode(cfg: Config, narratorId: string): Promise<unknown> {
	return await call(cfg, {
		method: "POST",
		path: `/api/narrators/${narratorId}/plan-mode/exit`,
		write: true,
	});
}

// === 上下文压缩 ===

export interface CompactRecord {
	messageId: string;
	status?: string;
	createdAt?: string;
	summary?: string;
}

/** 发起一次上下文压缩（整段） */
export async function startCompact(
	cfg: Config,
	narratorId: string,
	body?: Record<string, unknown>,
): Promise<unknown> {
	return await call(cfg, {
		method: "POST",
		path: `/api/narrators/${narratorId}/compact`,
		body: body ?? {},
		write: true,
	});
}

/** 取消正在进行的压缩 */
export async function cancelCompact(cfg: Config, narratorId: string): Promise<unknown> {
	return await call(cfg, {
		method: "POST",
		path: `/api/narrators/${narratorId}/compact/cancel`,
		write: true,
	});
}

/** 查一条压缩记录 */
export async function getCompact(
	cfg: Config,
	narratorId: string,
	messageId: string,
): Promise<unknown> {
	return await call(cfg, { path: `/api/narrators/${narratorId}/compact/${messageId}` });
}

/** 重试失败的压缩 */
export async function retryCompact(
	cfg: Config,
	narratorId: string,
	messageId: string,
): Promise<unknown> {
	return await call(cfg, {
		method: "POST",
		path: `/api/narrators/${narratorId}/compact/${messageId}/retry`,
		write: true,
	});
}

/** 撤销一条压缩（恢复被压掉的内容） */
export async function undoCompact(
	cfg: Config,
	narratorId: string,
	messageId: string,
): Promise<unknown> {
	return await call(cfg, {
		method: "DELETE",
		path: `/api/narrators/${narratorId}/compact/${messageId}`,
		write: true,
	});
}

/** 对指定若干条消息做分段压缩 */
export async function segmentCompact(
	cfg: Config,
	narratorId: string,
	messageIds: string[],
): Promise<unknown> {
	if (messageIds.length === 0) throw new Error("messageIds 不能为空");
	if (messageIds.length > 500) throw new Error("messageIds 最多 500 条");
	return await call(cfg, {
		method: "POST",
		path: `/api/narrators/${narratorId}/segment-compact`,
		body: { messageIds },
		write: true,
	});
}

// === 回滚方案 ===

export interface RevertPlan {
	id: string;
	createdAt?: string;
	messageId?: string;
	fileCount?: number;
}

/**
 * 列回滚方案。
 *
 * 注意：NarraFork 没有「列出全部方案」的接口——只有按 planId 取详情
 * （GET /revert-plans/:planId）。方案 id 由会话在改动时生成并随消息返回。
 * 所以这里无法枚举，只能按已知 id 查。列全部需要先读消息流找 planId，
 * 这里如实返回空列表并说明原因，不编造。
 */
export async function listRevertPlans(_cfg: Config, narratorId: string): Promise<RevertPlan[]> {
	// 无列表端点。返回空并由上层给出说明，避免让调用方以为"没有方案"。
	void narratorId;
	return [];
}

/** 查某个回滚方案的详情 */
export async function revertPlanDetail(
	cfg: Config,
	narratorId: string,
	planId: string,
): Promise<unknown> {
	return await call(cfg, { path: `/api/narrators/${narratorId}/revert-plans/${planId}` });
}

/** 查某个回滚方案涉及的文件 */
export async function revertPlanFiles(
	cfg: Config,
	narratorId: string,
	planId: string,
): Promise<unknown> {
	return await call(cfg, { path: `/api/narrators/${narratorId}/revert-plans/${planId}/files` });
}

/** 应用一个回滚方案 */
export async function applyRevertPlan(
	cfg: Config,
	narratorId: string,
	planId: string,
): Promise<unknown> {
	return await call(cfg, {
		method: "POST",
		path: `/api/narrators/${narratorId}/revert-plans/${planId}/apply`,
		write: true,
	});
}

// === 草稿 ===

/** 读草稿 */
export async function getDraft(cfg: Config, narratorId: string): Promise<unknown> {
	return await call(cfg, { path: `/api/narrators/${narratorId}/draft` });
}

/** 保存草稿（服务端动词是 PUT，不是 PATCH） */
export async function saveDraft(
	cfg: Config,
	narratorId: string,
	body: Record<string, unknown>,
): Promise<unknown> {
	return await call(cfg, {
		method: "PUT",
		path: `/api/narrators/${narratorId}/draft`,
		body,
		write: true,
	});
}

/** 恢复草稿（从历史位置还原） */
export async function restoreDraft(
	cfg: Config,
	narratorId: string,
	body: Record<string, unknown>,
): Promise<unknown> {
	return await call(cfg, {
		method: "POST",
		path: `/api/narrators/${narratorId}/draft/restore`,
		body,
		write: true,
	});
}
