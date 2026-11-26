import { type Config, resolveToken } from "./config.ts";

/**
 * 内部 WebSocket 客户端。
 *
 * 关键事实（来自 server/http-dispatcher.ts:262-275）：
 * 内部 /ws/narrator 接受 ?token=<session 令牌>，不需要 cookie。
 * 这就是外部进程能看到消息与状态的唯一正路——REST 没有消息历史接口。
 */

interface Pending {
	resolve: (v: unknown) => void;
	reject: (e: Error) => void;
	timer: NodeJS.Timeout;
}

export interface WsEvent {
	type: string;
	[key: string]: unknown;
}

export class NarratorWs {
	private readonly ws: WebSocket;
	private readonly waiters = new Map<string, Pending>();
	private readonly listeners = new Set<(ev: WsEvent) => void>();
	private readonly buffer: WsEvent[] = [];
	private opened = false;
	private closed = false;
	private openPromise: Promise<void> | null = null;

	constructor(cfg: Config) {
		const token = resolveToken(cfg);
		if (!token) throw new Error("没有令牌，无法连接 WebSocket");
		const base = cfg.baseUrl.replace(/^http/, "ws").replace(/\/$/, "");
		const url = `${base}/ws/narrator?token=${encodeURIComponent(token)}`;
		this.ws = new WebSocket(url);
		this.ws.onopen = () => {
			this.opened = true;
		};
		this.ws.onmessage = (e) => {
			let msg: WsEvent;
			try {
				msg = JSON.parse(String(e.data)) as WsEvent;
			} catch {
				return;
			}
			// 心跳帧直接回 pong，不当成业务事件
			if (msg.type === "ping") {
				try {
					this.ws.send(JSON.stringify({ type: "pong" }));
				} catch {
					/* 连接已断 */
				}
				return;
			}
			this.buffer.push(msg);
			if (this.buffer.length > 2000) this.buffer.shift();
			for (const l of this.listeners) {
				try {
					l(msg);
				} catch {
					/* 单个监听器出错不影响其它 */
				}
			}
			// 唤醒等待特定类型的请求
			const reqId = typeof msg.requestId === "string" ? msg.requestId : undefined;
			if (reqId && this.waiters.has(reqId)) {
				const p = this.waiters.get(reqId)!;
				this.waiters.delete(reqId);
				clearTimeout(p.timer);
				p.resolve(msg);
			}
		};
		this.ws.onerror = () => {
			this.closed = true;
		};
		this.ws.onclose = () => {
			this.closed = true;
			for (const [, p] of this.waiters) {
				clearTimeout(p.timer);
				p.reject(new Error("WebSocket 已关闭"));
			}
			this.waiters.clear();
		};
	}

	/** 等连接建立 */
	open(timeoutMs = 10_000): Promise<void> {
		if (this.opened) return Promise.resolve();
		if (this.openPromise) return this.openPromise;
		this.openPromise = new Promise<void>((resolve, reject) => {
			const started = Date.now();
			const tick = (): void => {
				if (this.opened) {
					resolve();
					return;
				}
				if (this.closed) {
					reject(new Error("WebSocket 连接被关闭（检查令牌是否有效）"));
					return;
				}
				if (Date.now() - started > timeoutMs) {
					reject(new Error(`WebSocket 连接超时（${timeoutMs}ms）`));
					return;
				}
				setTimeout(tick, 100);
			};
			tick();
		});
		return this.openPromise;
	}

	/** 发一条带 requestId 的请求并等对应回应 */
	async request(
		payload: Record<string, unknown>,
		expectTypes: string[],
		timeoutMs = 20_000,
	): Promise<WsEvent> {
		await this.open();
		const requestId = `r${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
		return new Promise<WsEvent>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.waiters.delete(requestId);
				reject(new Error(`等待回应超时（${timeoutMs}ms），期望 ${expectTypes.join("|")}`));
			}, timeoutMs);
			this.waiters.set(requestId, { resolve: resolve as (v: unknown) => void, reject, timer });
			try {
				this.ws.send(JSON.stringify({ ...payload, requestId }));
			} catch (err) {
				clearTimeout(timer);
				this.waiters.delete(requestId);
				reject(new Error(`发送失败：${(err as Error).message}`));
			}
		});
	}

	/**
	 * 订阅若干会话。
	 * 实测服务端不回 subscribed 回执（只发 ping），所以这里不等待特定回应，
	 * 发出去后给一个很短的静默窗口就开始收集，避免死等 15 秒。
	 */
	async subscribe(narratorIds: string[]): Promise<void> {
		await this.open();
		try {
			this.ws.send(JSON.stringify({ type: "subscribe", narratorIds }));
		} catch (err) {
			throw new Error(`订阅失败：${(err as Error).message}`);
		}
		// 给服务端一点时间建立订阅关系
		await new Promise((r) => setTimeout(r, 300));
	}

	/** 等某个会话出现指定类型的事件 */
	waitFor(narratorId: string, types: string[], timeoutMs = 60_000): Promise<WsEvent | null> {
		const want = new Set(types);
		// 先看缓冲区里是否已有
		for (let i = this.buffer.length - 1; i >= 0; i--) {
			const ev = this.buffer[i];
			// 索引访问在 noUncheckedIndexedAccess 下可能为 undefined，跳过即可
			if (!ev) continue;
			if (want.has(ev.type) && ev.narratorId === narratorId) return Promise.resolve(ev);
		}
		return new Promise<WsEvent | null>((resolve) => {
			const timer = setTimeout(() => {
				this.listeners.delete(listener);
				resolve(null);
			}, timeoutMs);
			const listener = (ev: WsEvent): void => {
				if (want.has(ev.type) && ev.narratorId === narratorId) {
					clearTimeout(timer);
					this.listeners.delete(listener);
					resolve(ev);
				}
			};
			this.listeners.add(listener);
		});
	}

	/** 收集某个会话在窗口期内到达的事件 */
	async collect(narratorId: string, types: string[], durationMs: number): Promise<WsEvent[]> {
		const want = new Set(types);
		const out: WsEvent[] = [];
		const listener = (ev: WsEvent): void => {
			if (ev.narratorId === narratorId && want.has(ev.type)) out.push(ev);
		};
		this.listeners.add(listener);
		await new Promise((r) => setTimeout(r, durationMs));
		this.listeners.delete(listener);
		return out;
	}

	get recent(): WsEvent[] {
		return [...this.buffer];
	}

	close(): void {
		try {
			this.ws.close();
		} catch {
			/* 已关闭 */
		}
	}
}

/** 每个配置维护一条连接，避免每个工具调用都重连 */
const pool = new Map<string, NarratorWs>();

export function getWs(cfg: Config): NarratorWs {
	const key = `${cfg.baseUrl}|${resolveToken(cfg).slice(0, 12)}`;
	let ws = pool.get(key);
	if (!ws) {
		ws = new NarratorWs(cfg);
		pool.set(key, ws);
	}
	return ws;
}
