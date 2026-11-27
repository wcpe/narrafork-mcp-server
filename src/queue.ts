import { call } from "./api.ts";
import type { Config } from "./config.ts";

/**
 * 消息队列管理。
 *
 * ## 为什么需要
 *
 * `nf_send` 发出去的消息，在会话正忙时并不会立刻执行——它进队列，按
 * queueMode 决定何时插入。之前 MCP 只能"发"，看不到发出去之后排队排到哪、
 * 也改不了顺序或模式。用户观感就是"消息扔进去没反应"。
 *
 * 界面早就有这些操作（看队列、改模式、调顺序、删掉排错的），
 * 这部分把它补上。
 *
 * ## queueMode 的三种语义（与 NarraFork 界面一致）
 *
 *   turn      等当前整轮结束再处理（默认）—— 消息不会丢，但可能等很久
 *   tool      在下一个工具边界插入，已产出的内容保留
 *   interrupt 停掉正在跑的工具，立即介入；已有改动不回滚
 *
 * 三者的差别是**什么时候打断当前工作**，不是"发不发得出去"。
 */

export const QUEUE_MODES = ["turn", "tool", "interrupt"] as const;
export type QueueMode = (typeof QUEUE_MODES)[number];

/** 队列项的语义说明，写进工具描述供调用方选择 */
export const QUEUE_MODE_DOCS: Record<QueueMode, string> = {
	turn: "等当前整轮结束再作为下一轮处理。最安全，但会话在长任务上时可能等很久",
	tool: "在下一个工具边界插入，已产出的文本与已完成调用保留。适合中途补充信息",
	interrupt: "停掉正在跑的工具，立即介入当前任务。已有改动不回滚。适合方向错了要马上纠正",
};

export function isQueueMode(v: unknown): v is QueueMode {
	return typeof v === "string" && (QUEUE_MODES as readonly string[]).includes(v);
}

/** 队列中的一条消息 */
export interface QueuedMessage {
	id: string;
	seq: number;
	/** 解析后的模式（服务端会把 priority 折算进来） */
	mode: QueueMode;
	priority: boolean;
	/** 消息正文预览 */
	preview: string;
	createdAt?: string;
	/** 附件数量（有附件时正文可能为空） */
	attachmentCount?: number;
}

/** 从服务端返回的原始行里解析出可读结构 */
export function parseQueueRow(raw: Record<string, unknown>): QueuedMessage {
	// metadataJson 里存着用户选的 queueMode；没有则按 priority 折算，
	// 与服务端的 resolveBufferQueueMode 保持一致
	let metadata: Record<string, unknown> = {};
	if (typeof raw.metadataJson === "string") {
		try {
			metadata = JSON.parse(raw.metadataJson) as Record<string, unknown>;
		} catch {
			metadata = {};
		}
	} else if (raw.metadata && typeof raw.metadata === "object") {
		metadata = raw.metadata as Record<string, unknown>;
	}

	const priority = raw.priority === true;
	const rawMode = metadata.queueMode;
	const mode: QueueMode = isQueueMode(rawMode) ? rawMode : priority ? "tool" : "turn";

	const text =
		typeof raw.message === "string" ? raw.message : typeof raw.text === "string" ? raw.text : "";
	const refs = raw.fileReferences;
	const attachmentCount = Array.isArray(refs) ? refs.length : undefined;

	return {
		id: String(raw.id ?? ""),
		seq: typeof raw.seq === "number" ? raw.seq : Number(raw.seq ?? 0),
		mode,
		priority,
		preview: text.slice(0, 200),
		createdAt: typeof raw.createdAt === "string" ? raw.createdAt : undefined,
		...(attachmentCount !== undefined ? { attachmentCount } : {}),
	};
}

/** 列队列 */
export async function listQueue(
	cfg: Config,
	narratorId: string,
): Promise<{
	narratorId: string;
	count: number;
	messages: QueuedMessage[];
	note: string;
}> {
	const raw = await call(cfg, { path: `/api/narrators/${narratorId}/buffer` });
	const rows = (Array.isArray(raw) ? raw : ((raw as { items?: unknown[] }).items ?? [])) as Record<
		string,
		unknown
	>[];
	const messages = rows.map(parseQueueRow).sort((a, b) => a.seq - b.seq);
	return {
		narratorId,
		count: messages.length,
		messages,
		note:
			messages.length === 0
				? "队列为空——没有排队等待处理的消息。"
				: "按 seq 升序；mode=turn 的排在所有 tool/interrupt 之后处理。",
	};
}

/** 改某条排队消息的模式 */
export async function setQueueMode(
	cfg: Config,
	narratorId: string,
	messageId: string,
	mode: QueueMode,
): Promise<unknown> {
	return await call(cfg, {
		method: "PATCH",
		path: `/api/narrators/${narratorId}/buffer/${messageId}/mode`,
		body: { mode },
		write: true,
	});
}

/** 调整顺序：orderedIds 必须是队列里全部普通消息的完整顺序 */
export async function reorderQueue(
	cfg: Config,
	narratorId: string,
	orderedIds: string[],
): Promise<unknown> {
	return await call(cfg, {
		method: "PUT",
		path: `/api/narrators/${narratorId}/buffer/reorder`,
		body: { orderedIds },
		write: true,
	});
}

/** 删除一条排队消息 */
export async function removeQueued(
	cfg: Config,
	narratorId: string,
	messageId: string,
): Promise<unknown> {
	return await call(cfg, {
		method: "DELETE",
		path: `/api/narrators/${narratorId}/buffer/${messageId}`,
		write: true,
	});
}

/** 清空整个队列 */
export async function clearQueue(cfg: Config, narratorId: string): Promise<unknown> {
	return await call(cfg, {
		method: "DELETE",
		path: `/api/narrators/${narratorId}/buffer`,
		write: true,
	});
}
