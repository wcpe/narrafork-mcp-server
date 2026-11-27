import { call } from "./api.ts";
import type { Config } from "./config.ts";

/**
 * 会话消息历史。
 *
 * ## 为什么走 pretext-document
 *
 * NarraFork 没有 `GET /:id/messages`（实测 404）。消息历史由
 * `GET /:id/pretext-document` 提供：按 seq 分页，返回 protocol 2 的
 * `messages` + `blocks` 两个数组。
 *
 * WebSocket 侧的 `catch_up` 看着像历史，实际不是——它只在客户端传入
 * `catchUpCursor`（已知最后一条消息）时才补发增量；不传则回 `full_reload`。
 * 因此首次加载历史只能靠这个 REST 接口。
 *
 * ## 正文在哪
 *
 * 一条消息的 `contentText` 常常是 null（实测 assistant 消息多为空），
 * 真正的正文在 `blocks[].elements[]` 里：
 *   - `output` 块的 `text` 元素 = 模型最终输出
 *   - `reasoning` 块的 `reasoning` 元素 = 思考过程
 *   - `tool_*` 块的 `tool_use` 元素 = 工具调用
 * 只读 contentText 会得到一片空白，这是最容易踩的坑。
 */

const PAGE_MAX = 100;

export interface HistoryElement {
	type?: string;
	text?: string;
	toolName?: string;
	toolUseId?: string;
	input?: unknown;
}

export interface HistoryBlock {
	id: string;
	/** 所属消息 id，用于把扁平返回的 blocks 归到各自消息下 */
	messageId: string;
	kind: string;
	subtype?: string;
	elements: HistoryElement[];
}

export interface HistoryMessage {
	id: string;
	seq: number;
	role: string;
	/** 模型最终输出的纯文本（由 output 块拼出） */
	text: string;
	/** 思考过程文本（reasoning 块） */
	reasoning: string;
	/** 该消息里的工具调用名 */
	tools: string[];
	model?: string;
	createdAt?: string;
	blocks: HistoryBlock[];
	/** 是否为子代理产生的消息 */
	parentToolUseId?: string;
	authorNarratorId?: string;
}

export interface HistoryPage {
	narratorId: string;
	messages: HistoryMessage[];
	minSeq?: number;
	maxSeq?: number;
	hasPrev: boolean;
	hasNext: boolean;
	messageVersion?: number;
	/** 继续往前/往后翻时传给 beforeSeq / afterSeq 的值 */
	nextBeforeSeq?: number;
	nextAfterSeq?: number;
}

const asStr = (v: unknown): string => (typeof v === "string" ? v : "");

/** 从 elements 里挑出指定类型的文本 */
function joinText(elements: HistoryElement[], type: string): string {
	return elements
		.filter((e) => e.type === type && typeof e.text === "string")
		.map((e) => e.text ?? "")
		.join("\n")
		.trim();
}

export function parseBlocks(raw: unknown): HistoryBlock[] {
	if (!Array.isArray(raw)) return [];
	return raw.map((b) => {
		const o = (b ?? {}) as Record<string, unknown>;
		const els = Array.isArray(o.elements) ? o.elements : [];
		return {
			id: asStr(o.id),
			messageId: asStr(o.messageId),
			kind: asStr(o.kind),
			...(asStr(o.subtype) ? { subtype: asStr(o.subtype) } : {}),
			elements: els.map((e) => {
				const eo = (e ?? {}) as Record<string, unknown>;
				return {
					...(asStr(eo.type) ? { type: asStr(eo.type) } : {}),
					...(typeof eo.text === "string" ? { text: eo.text } : {}),
					...(asStr(eo.toolName) ? { toolName: asStr(eo.toolName) } : {}),
					...(asStr(eo.toolUseId) ? { toolUseId: asStr(eo.toolUseId) } : {}),
					...(eo.input !== undefined ? { input: eo.input } : {}),
				};
			}),
		};
	});
}

/** 把一条原始 message 与其 blocks 合成可读结构 */
export function parseMessage(raw: Record<string, unknown>, blocks: HistoryBlock[]): HistoryMessage {
	// contentText 优先；它为空时（assistant 常见）从 output 块取
	const contentText = asStr(raw.contentText);
	const outputText = blocks.flatMap((b) => (b.kind === "output" ? b.elements : []));
	const text = (contentText || joinText(outputText, "text")).trim();
	const reasoning = blocks
		.flatMap((b) => (b.kind === "reasoning" ? b.elements : []))
		.map((e) => e.text ?? "")
		.join("\n")
		.trim();
	const tools = blocks.filter((b) => b.kind.startsWith("tool")).map((b) => b.subtype || b.kind);

	return {
		id: asStr(raw.id),
		seq: typeof raw.seq === "number" ? raw.seq : Number(raw.seq ?? 0),
		role: asStr(raw.role) || "unknown",
		text,
		reasoning,
		tools,
		...(asStr(raw.model) ? { model: asStr(raw.model) } : {}),
		...(asStr(raw.createdAt) ? { createdAt: asStr(raw.createdAt) } : {}),
		...(asStr(raw.parentToolUseId) ? { parentToolUseId: asStr(raw.parentToolUseId) } : {}),
		...(asStr(raw.authorNarratorId) ? { authorNarratorId: asStr(raw.authorNarratorId) } : {}),
		blocks,
	};
}

/**
 * 拉一页历史。
 *
 * beforeSeq 与 afterSeq 二选一：
 *   beforeSeq 给"往旧读"的起点（不含），不传则取最新一页
 *   afterSeq  给"往新读"的起点（不含）
 */
export async function fetchHistory(
	cfg: Config,
	narratorId: string,
	opts?: { beforeSeq?: number; afterSeq?: number; limit?: number },
): Promise<HistoryPage> {
	const query: Record<string, string> = {};
	const limit = Math.min(Math.max(opts?.limit ?? 50, 1), PAGE_MAX);
	query.limit = String(limit);
	if (opts?.beforeSeq !== undefined) query.beforeSeq = String(opts.beforeSeq);
	if (opts?.afterSeq !== undefined) query.afterSeq = String(opts.afterSeq);

	const raw = (await call(cfg, {
		path: `/api/narrators/${narratorId}/pretext-document`,
		query,
	})) as Record<string, unknown>;

	const rawMessages = Array.isArray(raw.messages) ? raw.messages : [];
	const blocks = parseBlocks(raw.blocks);

	// blocks 按 messageId 归组：一次取回的是整页，不要按消息重复拉
	const byMessage = new Map<string, HistoryBlock[]>();
	for (const b of blocks) {
		if (!b.messageId) continue;
		const arr = byMessage.get(b.messageId) ?? [];
		arr.push(b);
		byMessage.set(b.messageId, arr);
	}

	const messages: HistoryMessage[] = rawMessages.map((m) => {
		const mo = (m ?? {}) as Record<string, unknown>;
		return parseMessage(mo, byMessage.get(asStr(mo.id)) ?? []);
	});

	const minSeq = typeof raw.minSeq === "number" ? raw.minSeq : undefined;
	const maxSeq = typeof raw.maxSeq === "number" ? raw.maxSeq : undefined;

	return {
		narratorId,
		messages,
		...(minSeq !== undefined ? { minSeq } : {}),
		...(maxSeq !== undefined ? { maxSeq } : {}),
		hasPrev: raw.hasPrev === true,
		hasNext: raw.hasNext === true,
		...(typeof raw.messageVersion === "number" ? { messageVersion: raw.messageVersion } : {}),
		// 继续往旧读用 minSeq-1 之前；往新读从 maxSeq+1 开始
		...(minSeq !== undefined ? { nextBeforeSeq: minSeq } : {}),
		...(maxSeq !== undefined ? { nextAfterSeq: maxSeq + 1 } : {}),
	};
}

/** text 模式下只保留人能读的部分 */
export function toTextSummary(m: HistoryMessage): Record<string, unknown> {
	return {
		seq: m.seq,
		role: m.role,
		...(m.text ? { text: m.text } : {}),
		...(m.tools.length > 0 ? { tools: m.tools } : {}),
		...(m.createdAt ? { createdAt: m.createdAt } : {}),
		...(m.parentToolUseId ? { subagent: true } : {}),
	};
}
