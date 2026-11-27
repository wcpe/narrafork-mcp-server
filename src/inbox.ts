import { call } from "./api.ts";
import type { Config } from "./config.ts";

/**
 * 待处理事项的聚合视图。
 *
 * ## 为什么需要
 *
 * 外部客户端要判断"我现在该做什么"，原本得分别查三处：
 *
 *   1. `/api/narrators/human-attention` —— 提问、权限确认、outline 待办
 *   2. 会话列表 + 状态 —— 哪些卡在 working 一直不动
 *   3. 会话 substatus —— 哪些有 unread 产出或 error
 *
 * 三处都要查、都要自己拼，漏掉任何一处就会出现「工具说没事，实际界面在等」
 * 的尴尬。这个模块把它们合成一次调用。
 *
 * ## 卡死怎么判断
 *
 * NarraFork 把"暂停等人"记在 substatus 里：
 *   - `turn_pause_started_ms:<毫秒时间戳>` —— 从什么时候开始暂停
 *   - `turn_paused_ms:<毫秒数>` —— 已经暂停了多久
 *
 * `status=working` 且有 pause 标记 → 它正在等人，不是真的在干活。
 * 这跟"真的在跑"必须区分开，否则调用方会一直等一个永远不会自己结束的会话。
 */

/** 待处理事项的一类 */
export type AttentionKind = "question" | "permission" | "outline" | "stuck" | "error" | "unread";

export interface AttentionItem {
	kind: AttentionKind;
	/** 严重程度：blocking 表示不处理就会一直卡着 */
	blocking: boolean;
	narratorId: string;
	narratorTitle: string | null;
	/** 处理时要回传的标识（question / permission / outline 有） */
	attentionId?: string;
	/** 一句话说明发生了什么 */
	summary: string;
	/** 已经等了多少毫秒（stuck 类有） */
	waitingMs?: number;
	/** 建议的下一步工具调用 */
	next: string;
}

export interface InboxResult {
	/** 需要人处理的总数 */
	total: number;
	/** 其中阻塞的数量（不处理会话就停着） */
	blocking: number;
	/** 按类别分组计数，便于一眼看全局 */
	byKind: Record<string, number>;
	items: AttentionItem[];
	/** 没有待办时的提示 */
	hint?: string;
}

/** substatus 可能是 JSON 字符串或数组 */
function parseSubstatus(raw: unknown): string[] {
	if (Array.isArray(raw)) return raw.filter((x): x is string => typeof x === "string");
	if (typeof raw === "string") {
		try {
			const p = JSON.parse(raw);
			return Array.isArray(p) ? p.filter((x): x is string => typeof x === "string") : [];
		} catch {
			return [];
		}
	}
	return [];
}

/**
 * 从 substatus 里读出"暂停了多久"。
 *
 * 优先用 `turn_paused_ms`（服务端算好的），没有就用 `turn_pause_started_ms`
 * 和当前时间相减。两者都有时取较大值——服务端的 `turn_paused_ms` 可能因为
 * 心跳而滞后，而"卡了多久"这个问题上宁大勿小。
 */
export function pausedForMs(substatus: string[], now = Date.now()): number | null {
	let reported: number | null = null;
	let derived: number | null = null;

	for (const s of substatus) {
		const m1 = /^turn_paused_ms:(\d+)$/.exec(s);
		if (m1?.[1]) reported = Number(m1[1]);
		const m2 = /^turn_pause_started_ms:(\d+)$/.exec(s);
		if (m2?.[1]) derived = Math.max(0, now - Number(m2[1]));
	}

	if (reported === null && derived === null) return null;
	return Math.max(reported ?? 0, derived ?? 0);
}

/** 判断一个会话是否处于"暂停等人"状态 */
export function isPaused(substatus: string[]): boolean {
	return substatus.some(
		(s) => s.startsWith("turn_pause_started_ms:") || s.startsWith("turn_paused_ms:"),
	);
}

interface AttentionRow {
	id?: unknown;
	narratorId?: unknown;
	narratorTitle?: unknown;
	source?: unknown;
	kind?: unknown;
	blocking?: unknown;
	summary?: unknown;
	toolName?: unknown;
}

interface NarratorRow {
	id?: unknown;
	title?: unknown;
	status?: unknown;
	substatus?: unknown;
	errorMessage?: unknown;
}

/** 把待处理事项按"要不要处理"排序：阻塞的在前，然后按等待时长降序 */
function rank(a: AttentionItem, b: AttentionItem): number {
	if (a.blocking !== b.blocking) return a.blocking ? -1 : 1;
	return (b.waitingMs ?? 0) - (a.waitingMs ?? 0);
}

/**
 * 汇总全部待处理事项。
 *
 * @param includeUnread 是否把"有未读产出"也算进来。默认 false——
 *   那不是待处理，只是有结果可看；调用方通常关心的是"卡住我的"。
 */
export async function collectInbox(
	cfg: Config,
	options: { includeUnread?: boolean; limit?: number; stuckAfterMs?: number } = {},
): Promise<InboxResult> {
	const items: AttentionItem[] = [];
	const limit = Math.min(Math.max(options.limit ?? 100, 1), 200);
	// 卡多久算"卡死"：默认 2 分钟。太短会把正常思考误判成卡住
	const stuckAfterMs = options.stuckAfterMs ?? 120_000;

	// ① 统一收件箱：提问 / 权限确认 / outline 待办
	let attentionItems: AttentionRow[] = [];
	try {
		const page = (await call(cfg, {
			path: "/api/narrators/human-attention",
			query: { limit },
		})) as { items?: AttentionRow[] };
		attentionItems = page.items ?? [];
	} catch {
		// 收件箱接口失败不该让整个汇总失败——其它来源仍可能有信息
	}

	for (const i of attentionItems) {
		const src = typeof i.source === "string" ? i.source : "unknown";
		// 服务端的 source 是 question / permission / outline
		const kind: AttentionKind =
			src === "permission" ? "permission" : src === "outline" ? "outline" : "question";
		const blocking = i.blocking === true;
		items.push({
			kind,
			blocking,
			narratorId: String(i.narratorId ?? ""),
			narratorTitle: typeof i.narratorTitle === "string" ? i.narratorTitle : null,
			attentionId: typeof i.id === "string" ? i.id : undefined,
			summary: typeof i.summary === "string" ? i.summary.slice(0, 300) : `${src} 待处理`,
			next:
				kind === "question"
					? "nf_monitor({action:'question', questionId}) 看选项 → nf_monitor({action:'answer'})"
					: kind === "permission"
						? "nf_monitor({action:'answer', questionId, answers}) 决定放行或拒绝"
						: "这是 outline 待办，用 nf_ui({action:'outline'}) 查看",
		});
	}

	// ② 会话状态：暂停等人与报错
	let narrators: NarratorRow[] = [];
	try {
		const raw = await call(cfg, { path: "/api/narrators", query: { limit } });
		narrators = (
			Array.isArray(raw) ? raw : ((raw as { items?: NarratorRow[] }).items ?? [])
		) as NarratorRow[];
	} catch {
		// 同上
	}

	const now = Date.now();
	for (const n of narrators) {
		const status = typeof n.status === "string" ? n.status : "";
		if (status === "archived") continue;

		const sub = parseSubstatus(n.substatus);
		const id = String(n.id ?? "");
		const title = typeof n.title === "string" ? n.title : null;
		const waiting = pausedForMs(sub, now);

		// 暂停等人：这是"卡死"的主要来源
		if (isPaused(sub) && waiting !== null) {
			const overThreshold = waiting >= stuckAfterMs;
			items.push({
				kind: "stuck",
				// 只有超过阈值才标阻塞，否则可能只是正常的一轮思考
				blocking: overThreshold,
				narratorId: id,
				narratorTitle: title,
				summary: overThreshold
					? `已暂停 ${Math.round(waiting / 1000)} 秒，在等人处理（不是真的在跑）`
					: `暂停 ${Math.round(waiting / 1000)} 秒，可能还在思考`,
				waitingMs: waiting,
				next: "nf_monitor({action:'questions'}) 查它具体在等什么",
			});
		}

		// 报错：需要人看
		if (sub.includes("error") || (typeof n.errorMessage === "string" && n.errorMessage)) {
			items.push({
				kind: "error",
				blocking: false,
				narratorId: id,
				narratorTitle: title,
				summary:
					typeof n.errorMessage === "string" && n.errorMessage
						? n.errorMessage.slice(0, 300)
						: "会话处于 error 状态",
				next: "看 nf_monitor({action:'state', id}) 或直接 nf_session({action:'retry', id}) 重试",
			});
		}

		// 未读产出：不是待处理，只是有结果
		if (options.includeUnread && sub.includes("unread")) {
			items.push({
				kind: "unread",
				blocking: false,
				narratorId: id,
				narratorTitle: title,
				summary: "有未读产出",
				next: "nf_monitor({action:'watch', id}) 或 nf_monitor({action:'search', id, query})",
			});
		}

		// 中断：跑了一半被打断，可能需要人决定继续还是放弃
		if (sub.includes("interrupted")) {
			items.push({
				kind: "error",
				blocking: false,
				narratorId: id,
				narratorTitle: title,
				summary: "上一轮被中断",
				next: "nf_session({action:'continue', id}) 继续，或 nf_session({action:'retry', id}) 重跑",
			});
		}
	}

	items.sort(rank);

	const byKind: Record<string, number> = {};
	for (const it of items) byKind[it.kind] = (byKind[it.kind] ?? 0) + 1;
	const blocking = items.filter((i) => i.blocking).length;

	return {
		total: items.length,
		blocking,
		byKind,
		items: items.slice(0, limit),
		hint:
			items.length === 0
				? "当前没有待处理事项。"
				: blocking > 0
					? `有 ${blocking} 项阻塞中，不处理的话对应会话不会自己继续。先处理 blocking 的。`
					: `有 ${items.length} 项但不阻塞，可以按需要处理。`,
	};
}
