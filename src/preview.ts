import { randomBytes } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, readdirSync, statSync } from "node:fs";
import { mkdir, readdir, rm, stat, unlink, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { basename, join } from "node:path";
import { resolveUserPath } from "./localfs.ts";

/**
 * 端口预览：把本机端口通过 MCP 服务的 HTTP 入口暴露出去。
 *
 * ## 为什么需要
 *
 * 会话在机器上起了个 dev server（`vite` / `npm run dev`），外部客户端看不到——
 * 它连的是 MCP 的端口，不是那个 5173。让用户自己去打开隧道或改端口配置都很绕。
 *
 * 这里的做法是在 MCP 的 HTTP 服务里挂一条转发路径：客户端请求
 * `/preview/<port>/<...>` 就转发到 `127.0.0.1:<port>`。
 *
 * ## 安全
 *
 * 这是个开放代理，必须严格限制：
 *   - 只有显式 `expose` 过的端口才能访问，不是任意端口都能转发
 *   - 每次 expose 生成一个随机前缀，不知道前缀就访问不到
 *   - 只允许转发到回环地址，不能被用来探测内网
 *   - 有 TTL，过期自动失效，避免忘记关闭留下长期入口
 */

export interface PreviewEntry {
	/** 对外暴露的路径前缀（随机） */
	prefix: string;
	/** 目标本机端口 */
	port: number;
	/** 创建时间 */
	createdAt: number;
	/** 过期时间 */
	expiresAt: number;
	/** 可选的说明，便于调用方辨认 */
	label?: string;
	/** 已转发的请求数 */
	hits: number;
}

/** 默认 TTL：2 小时。够跑完一次调试，又不会长期留着 */
const DEFAULT_TTL_MS = 2 * 60 * 60 * 1000;

const previews = new Map<string, PreviewEntry>();

/** 清理过期项 */
function sweep(): void {
	const now = Date.now();
	for (const [k, v] of previews) {
		if (v.expiresAt <= now) previews.delete(k);
	}
}

/**
 * 暴露一个本机端口。
 *
 * 只接受 1-65535 的端口号；不校验端口上是否真有服务——那要等实际请求时才知道，
 * 提前探测反而会因为服务还没起来而误报。
 */
export function exposePort(
	port: number,
	options: { ttlMs?: number; label?: string } = {},
): PreviewEntry {
	if (!Number.isInteger(port) || port <= 0 || port > 65535) {
		throw new Error(`端口不合法：${port}`);
	}
	sweep();

	// 同一端口重复 expose 时复用已有前缀，避免调用方手里攒一堆失效链接
	for (const e of previews.values()) {
		if (e.port === port) {
			e.expiresAt = Date.now() + (options.ttlMs ?? DEFAULT_TTL_MS);
			if (options.label) e.label = options.label;
			return e;
		}
	}

	const prefix = randomBytes(8).toString("hex");
	const now = Date.now();
	const entry: PreviewEntry = {
		prefix,
		port,
		createdAt: now,
		expiresAt: now + (options.ttlMs ?? DEFAULT_TTL_MS),
		label: options.label,
		hits: 0,
	};
	previews.set(prefix, entry);
	return entry;
}

/** 列出当前暴露的端口 */
export function listPreviews(): PreviewEntry[] {
	sweep();
	return [...previews.values()];
}

/** 撤销某个暴露；不传则全部撤销 */
export function closePreview(prefix?: string): { closed: number } {
	sweep();
	if (!prefix) {
		const n = previews.size;
		previews.clear();
		return { closed: n };
	}
	return { closed: previews.delete(prefix) ? 1 : 0 };
}

/**
 * 在 HTTP 请求里匹配预览前缀。
 *
 * 路径形如 `/<prefix>/rest/of/path`。返回 null 表示不是预览请求，
 * 调用方应继续走原有路由。
 */
export function matchPreview(pathname: string): { entry: PreviewEntry; rest: string } | null {
	const m = /^\/([0-9a-f]{16})\/?(.*)$/.exec(pathname);
	if (!m) return null;
	const prefix = m[1] as string;
	const entry = previews.get(prefix);
	if (!entry) return null;
	if (entry.expiresAt <= Date.now()) {
		previews.delete(prefix);
		return null;
	}
	entry.hits++;
	return { entry, rest: m[2] ?? "" };
}

/**
 * 把请求转发到目标端口。
 *
 * 实现放在 http.ts 里——那里才同时拿到 IncomingMessage 与 ServerResponse。
 * 这里只负责给出目标地址与改写后的请求头，保持本模块不依赖 HTTP 服务器。
 */
export function buildProxyTarget(
	entry: PreviewEntry,
	rest: string,
	incomingHeaders: Record<string, string | string[] | undefined>,
): {
	host: string;
	port: number;
	path: string;
	headers: Record<string, string | string[] | undefined>;
} {
	const headers = { ...incomingHeaders };
	// Host 要改成目标，否则 dev server 的 host 校验会拒绝
	headers.host = `127.0.0.1:${entry.port}`;
	// 逐跳头部不能转发
	delete headers["proxy-connection"];
	delete headers["connection"];

	return {
		// 固定回环地址：不接受任何"目标主机"参数，因此没法被诱导去打内网其它机器
		host: "127.0.0.1",
		port: entry.port,
		path: `/${rest}`,
		headers,
	};
}

/** 用于本地端口探测（不暴露，仅内部判断服务是否已在监听） */
export function isPortOpen(port: number, timeoutMs = 500): Promise<boolean> {
	return new Promise((resolve) => {
		const sock = connect({ host: "127.0.0.1", port });
		const done = (ok: boolean) => {
			sock.destroy();
			resolve(ok);
		};
		sock.setTimeout(timeoutMs);
		sock.once("connect", () => done(true));
		sock.once("timeout", () => done(false));
		sock.once("error", () => done(false));
	});
}

/**
 * 附件管理：上传与下载。
 *
 * 保存在 MCP 配置目录下的 attachments/，不放进用户任意路径——
 * 这样有固定入口，也方便清理。
 */
export interface AttachmentMeta {
	id: string;
	name: string;
	sizeBytes: number;
	path: string;
	uploadedAt: number;
}

export class AttachmentStore {
	// 不用构造函数参数属性（`constructor(private readonly root: string)`）：
	// 项目开了 erasableSyntaxOnly，那类语法有运行时语义，不允许。
	private readonly root: string;

	constructor(root: string) {
		this.root = root;
	}

	private async ensure(): Promise<void> {
		await mkdir(this.root, { recursive: true });
	}

	/** 保存一段文本或二进制为附件，返回 id 与访问路径 */
	async save(name: string, data: Buffer | string): Promise<AttachmentMeta> {
		await this.ensure();
		const id = randomBytes(8).toString("hex");
		// 文件名只留主名，避免路径穿越
		const safe =
			basename(name)
				.replace(/[^\w.-]+/g, "_")
				.slice(0, 120) || "file";
		const target = join(this.root, `${id}-${safe}`);
		const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
		await writeFile(target, buf);
		return { id, name: safe, sizeBytes: buf.length, path: target, uploadedAt: Date.now() };
	}

	/** 从本机已有文件登记为附件（不复制，只记录路径） */
	async adopt(path: string): Promise<AttachmentMeta> {
		const abs = resolveUserPath(path);
		const st = await stat(abs);
		if (!st.isFile()) throw new Error(`${abs} 不是普通文件`);
		return {
			id: randomBytes(8).toString("hex"),
			name: basename(abs),
			sizeBytes: st.size,
			path: abs,
			uploadedAt: Date.now(),
		};
	}

	async list(): Promise<AttachmentMeta[]> {
		await this.ensure();
		const names = await readdir(this.root);
		const out: AttachmentMeta[] = [];
		for (const n of names) {
			const full = join(this.root, n);
			try {
				const st = await stat(full);
				if (!st.isFile()) continue;
				const [id, ...rest] = n.split("-");
				out.push({
					id: id ?? n,
					name: rest.join("-") || n,
					sizeBytes: st.size,
					path: full,
					uploadedAt: st.mtimeMs,
				});
			} catch {
				/* 单个读失败不影响整体 */
			}
		}
		return out.sort((a, b) => b.uploadedAt - a.uploadedAt);
	}

	async remove(id: string): Promise<{ removed: boolean }> {
		await this.ensure();
		const names = await readdir(this.root);
		const hit = names.find((n) => n.startsWith(`${id}-`));
		if (!hit) return { removed: false };
		await unlink(join(this.root, hit));
		return { removed: true };
	}

	/** 清空全部附件 */
	async clear(): Promise<{ removed: number }> {
		await this.ensure();
		const names = await readdir(this.root);
		let n = 0;
		for (const name of names) {
			try {
				await rm(join(this.root, name), { force: true });
				n++;
			} catch {
				/* skip */
			}
		}
		return { removed: n };
	}

	/** 读取附件内容（供下载） */
	readStream(
		id: string,
	): { stream: ReturnType<typeof createReadStream>; meta: { name: string; size: number } } | null {
		if (!existsSync(this.root)) return null;
		const hit = readdirSync(this.root).find((n) => n.startsWith(`${id}-`));
		if (!hit) return null;
		const full = join(this.root, hit);
		const size = statSync(full).size;
		return {
			stream: createReadStream(full),
			meta: { name: hit.split("-").slice(1).join("-") || hit, size },
		};
	}

	/** 上传（供 HTTP 端点用）：把请求体写成文件 */
	async saveFromStream(
		name: string,
		stream: import("node:stream").Readable,
	): Promise<AttachmentMeta> {
		await this.ensure();
		const id = randomBytes(8).toString("hex");
		const safe =
			basename(name)
				.replace(/[^\w.-]+/g, "_")
				.slice(0, 120) || "file";
		const target = join(this.root, `${id}-${safe}`);
		await new Promise<void>((resolve, reject) => {
			const out = createWriteStream(target);
			stream.pipe(out);
			out.once("finish", () => resolve());
			out.once("error", reject);
			stream.once("error", reject);
		});
		const st = await stat(target);
		return { id, name: safe, sizeBytes: st.size, path: target, uploadedAt: Date.now() };
	}
}

/** 供 http.ts 使用的单例（根目录由调用方在构造时给出） */
export function createAttachmentStore(root: string): AttachmentStore {
	return new AttachmentStore(root);
}
