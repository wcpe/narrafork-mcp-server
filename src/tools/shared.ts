import { call } from "../api.ts";
import type { Config } from "../config.ts";

/**
 * 多个工具模块共用的实现与类型。
 *
 * 这里是「工具之间的公共语言」：会话行的形状、终态集合、事件压缩、
 * 等待循环。放在单独文件里，避免各模块各写一份而行为漂移。
 */

export const TERMINAL_STATUS = new Set(["idle", "done", "error", "stopped", "failed"]);

export interface NarratorRow {
	id: string;
	title?: string;
	model?: string;
	status?: string;
	type?: string;
	parentNarratorId?: string | null;
	createdAt?: string;
	[key: string]: unknown;
}

export function pickNarrator(n: NarratorRow): Record<string, unknown> {
	return {
		id: n.id,
		title: n.title,
		model: n.model,
		status: n.status,
		type: n.type,
		parentNarratorId: n.parentNarratorId ?? null,
		createdAt: n.createdAt,
	};
}

/** 把 WS 推来的原始事件压成可读摘要，避免把整条事件塞给模型。 */
export function summarizeEvent(ev: Record<string, unknown>): Record<string, unknown> {
	const type = String(ev.type ?? "");
	const base: Record<string, unknown> = { type };
	if (ev.status !== undefined) base.status = ev.status;
	if (ev.substatus !== undefined) base.substatus = ev.substatus;
	if (ev.model !== undefined) base.model = ev.model;
	if (ev.turnStartedAt !== undefined) base.turnStartedAt = ev.turnStartedAt;

	// message_upserted：一次可能带多条消息
	const messages = ev.messages as Record<string, unknown>[] | undefined;
	if (Array.isArray(messages)) {
		base.messages = messages.map((m) => {
			const text = typeof m.contentText === "string" && m.contentText ? m.contentText : undefined;
			return {
				id: m.id,
				role: m.role,
				...(m.cause ? {} : {}),
				...(text ? { text: text.slice(0, 4000) } : {}),
				...(typeof m.bodyRevision === "number" ? { revision: m.bodyRevision } : {}),
			};
		});
		base.cause = ev.cause;
	}

	// block_delta：流式增量的正文（assistant 实际输出的文字在这里）
	const kind = ev.kind;
	if (type === "block_delta" || type === "block_opened") {
		base.kind = kind;
		base.blockId = ev.blockId;
		if (typeof ev.text === "string") base.text = ev.text;
	}

	// 兼容旧的 message 事件形态
	const msg = ev.message as Record<string, unknown> | undefined;
	if (msg) {
		base.role = msg.role;
		const text = msg.contentText ?? msg.text;
		if (typeof text === "string") base.text = text.slice(0, 4000);
	}
	return base;
}

/** 从事件流里挑出 assistant 说出来的正文，按 blockId 拼回完整句子。 */
export function assembleAssistantText(events: Record<string, unknown>[]): string {
	const byBlock = new Map<string, string>();
	for (const ev of events) {
		if (ev.kind !== "output" && ev.kind !== undefined) continue;
		const blockId = typeof ev.blockId === "string" ? ev.blockId : "";
		const text = typeof ev.text === "string" ? ev.text : "";
		if (!blockId || !text) continue;
		byBlock.set(blockId, (byBlock.get(blockId) ?? "") + text);
	}
	return [...byBlock.values()].join("\n").trim();
}


export async function waitIdle(
	cfg: Config,
	id: string,
	timeoutMs: number,
	pollMs: number,
): Promise<Record<string, unknown>> {
	const deadline = Date.now() + timeoutMs;
	let last: NarratorRow | null = null;
	for (;;) {
		const n = (await call(cfg, { path: `/api/narrators/${id}` })) as NarratorRow;
		last = n;
		const status = String(n.status ?? "").toLowerCase();
		if (TERMINAL_STATUS.has(status)) {
			return { id, status, idle: true, narrator: pickNarrator(n) };
		}
		if (Date.now() >= deadline) {
			return {
				id,
				status,
				idle: false,
				timedOut: true,
				hint: "还在跑。可以再调 nf_wait_idle 继续等，或 nf_messages 看中间进展。",
				narrator: last ? pickNarrator(last) : null,
			};
		}
		await new Promise((r) => setTimeout(r, pollMs));
	}
}
