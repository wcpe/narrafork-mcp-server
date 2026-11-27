import { call } from "./api.ts";
import type { Config } from "./config.ts";

/**
 * 会话内的后台任务（子代理）。
 *
 * ## 与 nf_shell 的 bgStart 不是一回事
 *
 *   nf_shell bgStart   本机 shell 进程，MCP 自己管的
 *   这里                NarraFork 会话内部起的子代理任务
 *
 * 两者互不可见。之前只能通过 nf_shell 看自己起的进程，会话里跑的子代理
 * 完全够不着——不知道跑没跑完、不知道输出是什么。
 */

export interface BackgroundTask {
	id: string;
	alias?: string;
	title?: string;
	status?: string;
	kind?: string;
	startedAt?: string;
	finishedAt?: string;
	/** 子代理 narrator id */
	subagentNarratorId?: string;
}

export function parseBackgroundTask(raw: Record<string, unknown>): BackgroundTask {
	const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
	return {
		id: String(raw.id ?? ""),
		...(str(raw.alias) ? { alias: str(raw.alias) } : {}),
		...(str(raw.title) ? { title: str(raw.title) } : {}),
		...(str(raw.status) ? { status: str(raw.status) } : {}),
		...(str(raw.kind) ? { kind: str(raw.kind) } : {}),
		...(str(raw.startedAt) ? { startedAt: str(raw.startedAt) } : {}),
		...(str(raw.finishedAt) ? { finishedAt: str(raw.finishedAt) } : {}),
		...(str(raw.subagentNarratorId) ? { subagentNarratorId: str(raw.subagentNarratorId) } : {}),
	};
}

/**
 * 列会话的后台任务。
 *
 * 不带分页参数时服务端返回旧版数组快照（只含活跃行）；带 limit/cursor
 * 时返回分页对象。这里统一按数组处理，并把分页信息一并带出。
 */
export async function listBackgroundTasks(
	cfg: Config,
	narratorId: string,
	opts?: { limit?: number; cursor?: string },
): Promise<{ tasks: BackgroundTask[]; activeCount?: number; nextCursor?: string }> {
	const query: Record<string, string> = {};
	if (opts?.limit !== undefined) query.limit = String(opts.limit);
	if (opts?.cursor !== undefined) query.cursor = opts.cursor;

	const raw = await call(cfg, {
		path: `/api/narrators/${narratorId}/background-tasks`,
		...(Object.keys(query).length > 0 ? { query } : {}),
	});

	if (Array.isArray(raw)) {
		return { tasks: raw.map((r) => parseBackgroundTask(r as Record<string, unknown>)) };
	}
	const obj = raw as { items?: unknown[]; activeCount?: number; nextCursor?: string };
	return {
		tasks: (obj.items ?? []).map((r) => parseBackgroundTask(r as Record<string, unknown>)),
		...(typeof obj.activeCount === "number" ? { activeCount: obj.activeCount } : {}),
		...(typeof obj.nextCursor === "string" ? { nextCursor: obj.nextCursor } : {}),
	};
}

/** 读某个后台任务的完整输出 */
export async function backgroundTaskOutput(
	cfg: Config,
	narratorId: string,
	taskId: string,
): Promise<unknown> {
	return await call(cfg, { path: `/api/narrators/${narratorId}/background-tasks/${taskId}/output` });
}

/** 读某个后台任务的尾部输出（增量看进度用） */
export async function backgroundTaskTail(
	cfg: Config,
	narratorId: string,
	taskId: string,
): Promise<unknown> {
	return await call(cfg, {
		path: `/api/narrators/${narratorId}/background-tasks/${taskId}/output/tail`,
	});
}

/** 取消一个后台任务 */
export async function cancelBackgroundTask(
	cfg: Config,
	narratorId: string,
	taskId: string,
): Promise<unknown> {
	return await call(cfg, {
		method: "POST",
		path: `/api/narrators/${narratorId}/background-tasks/${taskId}/cancel`,
		write: true,
	});
}

/** 把一个任务标识（id / alias / 子代理 narrator id）解析成子代理 narrator id */
export async function resolveBackgroundTask(
	cfg: Config,
	narratorId: string,
	target: string,
): Promise<unknown> {
	return await call(cfg, {
		path: `/api/narrators/${narratorId}/background-tasks/resolve`,
		query: { target },
	});
}
