import type { Dirent } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";

/**
 * 本机文件内容搜索。
 *
 * NarraFork 没有对外的 grep / glob 路由（`/api/fs` 只有 browse / preview 之类），
 * 而"在代码库里找一段文本"是外部客户端最常用的动作之一。既然文件系统本来就在
 * 本机，直接在这里实现即可，不必绕道会话。
 *
 * 刻意不调 ripgrep：那会引入外部二进制依赖，而 pnpm 包要能零依赖运行。
 * Node 自带的遍历足够应付常见仓库规模；真正的大仓库由调用方用 limit 控制。
 */

/** 搜索时跳过的目录名。这些目录里的内容几乎从不相关，却极耗时间。 */
const SKIP_DIRS = new Set([
	"node_modules",
	".git",
	".svn",
	".hg",
	"dist",
	"build",
	"target",
	".next",
	".nuxt",
	".cache",
	"__pycache__",
	".venv",
	"venv",
	".gradle",
	".idea",
	".tmp",
]);

export interface GrepMatch {
	path: string;
	/** 行号，从 1 开始 */
	line: number;
	/** 匹配行的内容（已截断） */
	text: string;
	/** 上下文行（前后各 contextLines 行），按行号升序 */
	context?: { line: number; text: string }[];
}

export interface GrepResult {
	matches: GrepMatch[];
	/** 是否因为达到上限而提前停止 */
	truncated: boolean;
	/** 扫描了多少个文件 */
	filesScanned: number;
}

interface GrepOptions {
	/** 搜索根目录（绝对路径） */
	root: string;
	/** 正则或字面量 */
	pattern: string;
	/** 把 pattern 当字面量而不是正则 */
	literal?: boolean;
	/** 大小写不敏感 */
	ignoreCase?: boolean;
	/** 只搜匹配这些扩展名的文件（如 [".ts", ".md"]）；省略即全部文本文件 */
	extensions?: string[];
	/** 最多返回多少条匹配 */
	limit?: number;
	/** 最多扫描多少个文件，防止在超大目录里跑太久 */
	maxFiles?: number;
	/** 每行最多保留多少字符 */
	maxLineLength?: number;
	/** 每个匹配前后各带多少行上下文（ripgrep 的 -C） */
	contextLines?: number;
	/** 单个文件最多贡献多少条匹配，避免一个巨型文件吃满全部额度 */
	maxMatchesPerFile?: number;
	/** 排除模式：路径命中任一字符串就跳过 */
	exclude?: string[];
}

/** 看起来是二进制就跳过：含 NUL 字节的前 8KB 即判定 */
function looksBinary(buf: Buffer): boolean {
	const n = Math.min(buf.length, 8192);
	for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
	return false;
}

/**
 * 递归收集文件路径。
 *
 * 用广度优先而不是递归调用，避免深目录把调用栈打穿。符号链接一律跳过：
 * 跟随链接可能在环形结构里无限循环，也可能跑到搜索根之外。
 */
async function collectFiles(
	root: string,
	maxFiles: number,
	extensions?: string[],
): Promise<{ files: string[]; truncated: boolean }> {
	const files: string[] = [];
	const queue: string[] = [root];
	let truncated = false;

	while (queue.length > 0) {
		const dir = queue.shift() as string;
		let entries: Dirent<string>[];
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch {
			// 权限不足、目录消失：跳过而不是让整次搜索失败
			continue;
		}
		for (const e of entries) {
			if (files.length >= maxFiles) {
				truncated = true;
				break;
			}
			const full = join(dir, e.name);
			if (e.isSymbolicLink()) continue;
			if (e.isDirectory()) {
				if (SKIP_DIRS.has(e.name)) continue;
				queue.push(full);
				continue;
			}
			if (!e.isFile()) continue;
			if (extensions && extensions.length > 0) {
				if (!extensions.some((ext) => e.name.endsWith(ext))) continue;
			}
			files.push(full);
		}
		if (truncated) break;
	}
	return { files, truncated };
}

/** 把路径统一成相对 root 的 POSIX 形式，便于跨平台阅读 */
function displayPath(root: string, full: string): string {
	const rel = relative(root, full);
	return rel === "" ? "." : rel.split(sep).join("/");
}

export async function grepFiles(opts: GrepOptions): Promise<GrepResult> {
	const limit = opts.limit ?? 100;
	const maxFiles = opts.maxFiles ?? 5000;
	const maxLineLength = opts.maxLineLength ?? 300;

	let re: RegExp;
	try {
		const source = opts.literal ? opts.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : opts.pattern;
		re = new RegExp(source, opts.ignoreCase ? "i" : "");
	} catch (err) {
		throw new Error(`正则不合法：${(err as Error).message}`);
	}

	const { files, truncated: filesTruncated } = await collectFiles(
		opts.root,
		maxFiles,
		opts.extensions,
	);

	const matches: GrepMatch[] = [];
	let filesScanned = 0;
	let truncated = filesTruncated;
	const excluded = opts.exclude ?? [];

	for (const f of files) {
		if (excluded.length > 0 && excluded.some((x) => f.includes(x))) continue;
		if (matches.length >= limit) {
			truncated = true;
			break;
		}
		let buf: Buffer;
		try {
			buf = await readFile(f);
		} catch {
			continue;
		}
		if (looksBinary(buf)) continue;
		filesScanned++;
		const lines = buf.toString("utf8").split(/\r?\n/);
		const perFileLimit = opts.maxMatchesPerFile ?? 20;
		let perFile = 0;
		const ctx = Math.max(0, opts.contextLines ?? 0);

		for (let i = 0; i < lines.length; i++) {
			const line = lines[i] ?? "";
			if (!re.test(line)) continue;
			const entry: GrepMatch = {
				path: displayPath(opts.root, f),
				line: i + 1,
				text: line.trim().slice(0, maxLineLength),
			};
			if (ctx > 0) {
				const from = Math.max(0, i - ctx);
				const to = Math.min(lines.length, i + ctx + 1);
				entry.context = [];
				for (let j = from; j < to; j++) {
					if (j === i) continue;
					entry.context.push({
						line: j + 1,
						text: (lines[j] ?? "").trim().slice(0, maxLineLength),
					});
				}
			}
			matches.push(entry);
			perFile++;
			if (matches.length >= limit) {
				truncated = true;
				break;
			}
			if (perFile >= perFileLimit) break;
		}
	}

	return { matches, truncated, filesScanned };
}

export interface GlobMatch {
	path: string;
	sizeBytes: number;
}

export interface GlobResult {
	matches: GlobMatch[];
	truncated: boolean;
}

/**
 * 按 glob 找文件。
 *
 * 只支持最常见的两种形态：`*.ext` 后缀匹配、以及 `**\/name` 这样的包含匹配。
 * 完整的 glob 语义（花括号、字符组、否定）实现起来容易出错，而调用方实际要问的
 * 几乎总是"哪里有 .java 文件"或"哪里叫 build.gradle"——这两种用字符串判断即可。
 */
export async function globFiles(root: string, pattern: string, limit = 200): Promise<GlobResult> {
	const maxFiles = 20000;
	const { files, truncated: filesTruncated } = await collectFiles(root, maxFiles);

	const startsWithStar = pattern.startsWith("*");
	const suffix = startsWithStar ? pattern.slice(1) : pattern;
	const matches: GlobMatch[] = [];
	let truncated = filesTruncated;

	for (const f of files) {
		if (matches.length >= limit) {
			truncated = true;
			break;
		}
		const rel = displayPath(root, f);
		const hit = startsWithStar
			? rel.endsWith(suffix)
			: rel === pattern || rel.endsWith(`/${pattern}`) || rel.includes(pattern);
		if (!hit) continue;
		let sizeBytes = 0;
		try {
			sizeBytes = (await stat(f)).size;
		} catch {
			// 拿不到大小就给 0，不影响"找到了"这个事实
		}
		matches.push({ path: rel, sizeBytes });
	}

	return { matches, truncated };
}
