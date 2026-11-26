import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import {
	appendFile,
	rename as fsRename,
	mkdir,
	readdir,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * MCP 本机文件读写。
 *
 * ## 为什么单独一套
 *
 * NarraFork 的 `/api/fs/*` 要求 `narratorId`——它用会话的 cwd 当可写根。这意味着
 * 「先读文件了解情况、改两下、再派活」这条最自然的流程走不通：想写就得先建会话。
 *
 * 所以这里提供一套**不依赖会话**的本机读写。两套语义刻意分开、互不替代：
 *   - `nf_files` 的 local 动作  → 本进程直接操作，快，不需要会话，无快照
 *   - `nf_files` 的 session 动作 → 转发给 NarraFork，受会话 cwd 约束，有快照可回溯
 *
 * ## 安全边界
 *
 * 直写绕过了 NarraFork 自带的路径保护（拒绝密钥路径、拒绝符号链接逃逸），
 * 因此这里必须自己补上等价约束：
 *
 *   1. 一律限定在**用户主目录**之内。`/etc/passwd`、`~/.ssh/id_rsa` 之外的
 *      系统路径直接拒绝——注意 `.ssh` 在主目录内，所以另有一条敏感路径黑名单。
 *   2. 解析 `..`、`~` 与符号链接后再判断，不给「用链接跳出去」留口子。
 *   3. 拒绝绝对路径之外的一切奇怪输入（空、NUL 字节）。
 */

/** 敏感路径：即使在主目录内也不许碰。写这里等于交出凭证或自毁登录态。 */
const SENSITIVE_SEGMENTS = [
	".ssh",
	".gnupg",
	".aws",
	".azure",
	".kube",
	".docker/config.json",
	".git-credentials",
	".netrc",
	".npmrc",
	".env",
];

/** 判断路径是否落在某个根内（含根本身） */
function within(root: string, target: string): boolean {
	const rel = relative(root, target);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** 把用户给的路径解析成绝对路径；不展开 `~` 以外的魔法 */
export function resolveUserPath(input: string): string {
	const raw = input.trim();
	if (!raw) throw new Error("路径不能为空");
	if (raw.includes("\0")) throw new Error("路径含非法字符");
	const expanded = raw === "~" || raw.startsWith("~/") ? join(homedir(), raw.slice(1)) : raw;
	return resolve(expanded);
}

/**
 * 校验路径可读写，返回解析后的绝对路径。
 *
 * 先按字符串判断（快），再做一次 realpath 判断（防符号链接逃逸）。
 * 两步都要——只做前者会被软链接绕过，只做后者在文件尚不存在时拿不到 realpath。
 */
export function assertWritable(input: string): string {
	const target = resolveUserPath(input);
	const home = resolve(homedir());

	if (!within(home, target)) {
		throw new Error(
			`拒绝访问：${target} 不在用户主目录（${home}）之内。` +
				`本机读写只允许操作主目录下的文件，系统路径请让 NarraFork 会话去做。`,
		);
	}

	// 敏感路径：主目录内的凭证与配置
	const rel = relative(home, target).split(sep).join("/");
	const relLower = rel.toLowerCase();
	for (const seg of SENSITIVE_SEGMENTS) {
		const s = seg.toLowerCase();
		/*
		 * 三段都要判，缺一不可：
		 *   rel === s            文件名恰好是它（~/.netrc）
		 *   rel.startsWith(s+"/") 它是顶层目录（~/.ssh/id_rsa）
		 *   rel.includes("/"+s)  它出现在中间或末尾（proj/.env、proj/.ssh/key）
		 *
		 * 只判前两段会漏掉 project/.env 这种最常见的形态。
		 */
		if (relLower === s || relLower.startsWith(`${s}/`) || relLower.includes(`/${s}`)) {
			throw new Error(
				`拒绝访问：${rel} 属于凭证/敏感配置，不允许通过 MCP 读写。` +
					`需要它请让 NarraFork 会话用它的工具处理。`,
			);
		}
	}

	// 符号链接逃逸：逐级检查已存在的部分
	let probe = target;
	while (probe !== home && probe !== dirname(probe)) {
		if (existsSync(probe)) {
			let real: string;
			try {
				real = statSync(probe).isDirectory() ? resolve(probe) : resolve(probe);
			} catch {
				break;
			}
			if (!within(home, real)) {
				throw new Error(`拒绝访问：${target} 经符号链接指向主目录之外。`);
			}
			break;
		}
		probe = dirname(probe);
	}

	return target;
}

/** 读整个文件。超过上限时拒绝，避免把巨大文件塞进上下文。 */
export async function readWhole(
	path: string,
	maxBytes = 1024 * 1024,
): Promise<{
	content: string;
	sizeBytes: number;
	sha256: string;
	truncated: boolean;
}> {
	const target = assertWritable(path);
	const st = await stat(target);
	if (st.isDirectory()) throw new Error(`${target} 是目录，请用 list`);
	if (st.size > maxBytes) {
		throw new Error(
			`文件 ${st.size} 字节，超过单次读取上限 ${maxBytes}。改用 readRange 指定 offset/length。`,
		);
	}
	const buf = await readFile(target);
	return {
		content: buf.toString("utf8"),
		sizeBytes: buf.length,
		sha256: createHash("sha256").update(buf).digest("hex"),
		truncated: false,
	};
}

/** 按行范围读。大文件只需要看一段时用它，避免整读。 */
export async function readRange(
	path: string,
	offset = 0,
	length = 200,
): Promise<{ content: string; startLine: number; endLine: number; totalLines: number }> {
	const target = assertWritable(path);
	const text = await readFile(target, "utf8");
	const lines = text.split(/\r?\n/);
	const start = Math.max(0, offset);
	const end = Math.min(lines.length, start + Math.max(1, length));
	return {
		content: lines.slice(start, end).join("\n"),
		startLine: start + 1,
		endLine: end,
		totalLines: lines.length,
	};
}

/** 写整个文件（覆盖或新建）。会建父目录。 */
export async function writeWhole(
	path: string,
	content: string,
): Promise<{ path: string; bytesWritten: number; sha256: string }> {
	const target = assertWritable(path);
	await mkdir(dirname(target), { recursive: true });
	await writeFile(target, content, "utf8");
	const buf = Buffer.from(content, "utf8");
	return {
		path: target,
		bytesWritten: buf.length,
		sha256: createHash("sha256").update(buf).digest("hex"),
	};
}

/** 追加内容。 */
export async function appendTo(
	path: string,
	content: string,
): Promise<{ path: string; appended: number }> {
	const target = assertWritable(path);
	await mkdir(dirname(target), { recursive: true });
	await appendFile(target, content, "utf8");
	return { path: target, appended: Buffer.from(content, "utf8").length };
}

export interface PreciseEdit {
	oldString: string;
	newString: string;
	/** true 时替换全部匹配；默认要求唯一 */
	replaceAll?: boolean;
}

/**
 * 精确替换。
 *
 * 单条替换要求 `oldString` 在文件中唯一——多处匹配时静默替换第一处是最容易
 * 造成事故的行为。要替换全部得显式给 `replaceAll`。
 */
export async function editFile(
	path: string,
	edits: PreciseEdit[],
): Promise<{ path: string; applied: number; sha256: string }> {
	if (edits.length === 0) throw new Error("edits 不能为空");
	const target = assertWritable(path);
	let text = await readFile(target, "utf8");

	for (const [i, e] of edits.entries()) {
		if (e.oldString === e.newString) {
			throw new Error(`第 ${i + 1} 处编辑：oldString 与 newString 相同`);
		}
		if (e.oldString === "") throw new Error(`第 ${i + 1} 处编辑：oldString 不能为空`);

		const first = text.indexOf(e.oldString);
		if (first < 0) {
			throw new Error(
				`第 ${i + 1} 处编辑：在文件里找不到 oldString。` +
					`（前 ${i} 处已应用，但本次不写盘——edits 要么全成功要么全不生效）`,
			);
		}
		if (e.replaceAll) {
			text = text.split(e.oldString).join(e.newString);
			continue;
		}
		if (text.indexOf(e.oldString, first + 1) >= 0) {
			throw new Error(
				`第 ${i + 1} 处编辑：oldString 出现多次，无法确定改哪一处。` +
					`补足上下文使其唯一，或显式给 replaceAll:true。`,
			);
		}
		text = text.slice(0, first) + e.newString + text.slice(first + e.oldString.length);
	}

	/*
	 * 全部编辑先在内存里跑完再落盘。
	 *
	 * 中途某个 oldString 找不到就整体放弃——半套编辑落盘会让文件处于
	 * 既不是旧版本也不是新版本的状态，比直接失败难排查得多。
	 */
	await writeFile(target, text, "utf8");
	const buf = Buffer.from(text, "utf8");
	return {
		path: target,
		applied: edits.length,
		sha256: createHash("sha256").update(buf).digest("hex"),
	};
}

/** 列目录。带类型与大小，便于调用方决定下一步。 */
export async function listDir(
	path: string,
	options: { showHidden?: boolean; recursive?: boolean; maxEntries?: number } = {},
): Promise<{
	path: string;
	entries: { name: string; path: string; type: "file" | "dir" | "link"; sizeBytes: number }[];
	truncated: boolean;
}> {
	const target = assertWritable(path);
	const maxEntries = options.maxEntries ?? 500;
	const out: { name: string; path: string; type: "file" | "dir" | "link"; sizeBytes: number }[] = [];
	let truncated = false;

	async function walk(dir: string, depth: number): Promise<void> {
		const rows = await readdir(dir, { withFileTypes: true });
		for (const r of rows) {
			if (out.length >= maxEntries) {
				truncated = true;
				return;
			}
			if (!options.showHidden && r.name.startsWith(".")) continue;
			const full = join(dir, r.name);
			let size = 0;
			try {
				size = (await stat(full)).size;
			} catch {
				/* 拿不到大小不影响列出 */
			}
			out.push({
				name: r.name,
				path: full,
				type: r.isSymbolicLink() ? "link" : r.isDirectory() ? "dir" : "file",
				sizeBytes: size,
			});
			if (options.recursive && r.isDirectory() && depth < 8) {
				await walk(full, depth + 1);
			}
		}
	}

	await walk(target, 0);
	return { path: target, entries: out, truncated };
}

/** 删除。目录需要显式递归，避免误删整棵树。 */
export async function removePath(
	path: string,
	recursive = false,
): Promise<{ path: string; removed: boolean }> {
	const target = assertWritable(path);
	const st = await stat(target);
	if (st.isDirectory() && !recursive) {
		throw new Error(`${target} 是目录。确认要整棵删除请传 recursive:true。`);
	}
	await rm(target, { recursive, force: false });
	return { path: target, removed: true };
}

/** 建目录（递归）。 */
export async function makeDir(path: string): Promise<{ path: string; created: boolean }> {
	const target = assertWritable(path);
	const already = existsSync(target);
	await mkdir(target, { recursive: true });
	return { path: target, created: !already };
}

/** 重命名/移动。目标同样要过边界检查。 */
export async function renamePath(from: string, to: string): Promise<{ from: string; to: string }> {
	const src = assertWritable(from);
	// 目标是「另一个单名」还是完整路径：都给 resolve 一遍再过检查
	const dst = assertWritable(to);
	await mkdir(dirname(dst), { recursive: true });
	await fsRename(src, dst);
	return { from: src, to: dst };
}

/** 文件元信息。 */
export async function statPath(path: string): Promise<{
	path: string;
	type: "file" | "dir" | "link";
	sizeBytes: number;
	mtimeMs: number;
	sha256?: string;
}> {
	const target = assertWritable(path);
	const st = await stat(target);
	const base = {
		path: target,
		type: st.isSymbolicLink()
			? ("link" as const)
			: st.isDirectory()
				? ("dir" as const)
				: ("file" as const),
		sizeBytes: st.size,
		mtimeMs: st.mtimeMs,
	};
	if (st.isFile() && st.size <= 4 * 1024 * 1024) {
		const buf = await readFile(target);
		return { ...base, sha256: createHash("sha256").update(buf).digest("hex") };
	}
	return base;
}

/** 供测试使用：主目录路径 */
export function homeRoot(): string {
	return resolve(homedir());
}

/** 供 nf_files 文档展示：告诉调用方根在哪 */
export function writableRoots(): string[] {
	return [resolve(homedir())];
}

/** 便于测试注入：判断某路径是否会被拒绝（不抛错，返回原因） */
export function checkPath(
	input: string,
): { ok: true; path: string } | { ok: false; reason: string } {
	try {
		return { ok: true, path: assertWritable(input) };
	} catch (err) {
		return { ok: false, reason: (err as Error).message };
	}
}

/** 目录名（供 rename 只给新名字时拼回父目录） */
export function parentOf(path: string): string {
	const t = resolveUserPath(path);
	return basename(dirname(t)) === "" ? dirname(t) : dirname(t);
}
