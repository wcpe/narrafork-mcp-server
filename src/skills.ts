import { call } from "./api.ts";
import type { Config } from "./config.ts";

/**
 * NarraFork skill 的读、写、安装。
 *
 * ## 三者的关系（很容易混，先讲清）
 *
 *   1. **NarraFork 全局 skill** —— `~/.narrafork/skills/<name>/SKILL.md`
 *      所有 NarraFork 会话可见。走 `/api/skills/global*` 接口。
 *
 *   2. **本包内置 skill** —— 构建时 inline 进产物（见 scripts/build.mjs）
 *      是 narrafork-mcp 自己带的调度说明书，随包版本走。
 *
 *   3. **客户端 skill 目录** —— `~/.claude/skills` 等
 *      供 Claude Code / Cursor / Codex 这类宿主读取，与 NarraFork 无关。
 *
 * `nf_skill` 的作用就是把 2 装进 1（或 3），让 agent 自己更新而不必等人手动操作。
 *
 * ## 一个必须小心的地方：frontmatter
 *
 * 接口的 `content` 字段**不含 frontmatter**，服务端用
 * `buildSkillMd(name, description, content)` 自己拼上 `---` 头。
 * 而内置 skill 的 SKILL.md **带 frontmatter**。
 *
 * 所以安装时必须剥掉头部，否则写进 NarraFork 后会出现两层 frontmatter，
 * 解析时 name/description 会取到错误的值。{@link stripFrontmatter} 负责这件事。
 */

/** NarraFork 接口允许的正文上限（服务端 schema 限制 200_000） */
export const MAX_SKILL_CONTENT = 200_000;

/** 一个 skill 的摘要（列表接口返回的是这个，不含正文） */
export interface SkillSummary {
	name: string;
	description: string;
	location: string;
	files: string[];
	disabled: boolean;
	canUpdateFromUrl: boolean;
}

/** 一个 skill 的完整内容（详情接口，含正文） */
export interface SkillDetail extends SkillSummary {
	content: string;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

export function parseSkillSummary(raw: Record<string, unknown>): SkillSummary {
	return {
		name: str(raw.name),
		description: str(raw.description),
		location: str(raw.location),
		files: Array.isArray(raw.files)
			? raw.files.filter((f): f is string => typeof f === "string")
			: [],
		disabled: raw.disabled === true,
		canUpdateFromUrl: raw.canUpdateFromUrl === true,
	};
}

export function parseSkillDetail(raw: Record<string, unknown>): SkillDetail {
	return { ...parseSkillSummary(raw), content: str(raw.content) };
}

/**
 * 剥掉 SKILL.md 开头的 YAML frontmatter。
 *
 * 只处理位于文件最开头的 `---` 块。没有 frontmatter 时原样返回
 * （去掉首部空白），这样对两种输入都安全。
 *
 * 特意不用正则做贪婪匹配：正文里可能出现 `---` 分隔线，
 * 按行扫描到第一个独立 `---` 结束才是正确语义。
 */
export function stripFrontmatter(text: string): string {
	const lines = text.split(/\r?\n/);
	if (lines[0]?.trim() !== "---") return text.replace(/^\s+/, "");
	// 从第 2 行起找闭合的 ---
	for (let i = 1; i < lines.length; i++) {
		if (lines[i]?.trim() === "---") {
			return lines
				.slice(i + 1)
				.join("\n")
				.replace(/^\s+/, "");
		}
	}
	// 只有开头的 --- 没有闭合：这不是合法 frontmatter，按普通正文处理
	return text.replace(/^\s+/, "");
}

/**
 * 从 SKILL.md 正文里读出 name 与 description。
 *
 * 内置 skill 的 frontmatter 里有这两个字段，安装到 NarraFork 时需要拆出来
 * 单独传给接口（它们不是正文的一部分）。
 *
 * 解析刻意保守：只认 `key: value` 单行形式，值两侧引号剥掉。
 * 认不出就返回 null，由调用方决定是报错还是用兜底值——
 * 猜错 description 会让 skill 摘要变得莫名其妙，不如显式失败。
 */
export function parseFrontmatter(text: string): { name?: string; description?: string } | null {
	const lines = text.split(/\r?\n/);
	if (lines[0]?.trim() !== "---") return null;
	const out: { name?: string; description?: string } = {};
	for (let i = 1; i < lines.length; i++) {
		const line = lines[i] ?? "";
		if (line.trim() === "---") return out;
		const m = /^(name|description):\s*(.*)$/.exec(line);
		if (!m) continue;
		let v = (m[2] ?? "").trim();
		// 剥掉成对的引号（服务端写出来时是双引号，也兼容单引号）
		if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
			v = v.slice(1, -1);
		}
		v = v.replace(/\\"/g, '"');
		if (m[1] === "name") out.name = v;
		if (m[1] === "description") out.description = v;
	}
	return out;
}

// === NarraFork 全局 skill 接口 ===

/** 列全部全局 skill（不含正文） */
export async function listGlobalSkills(cfg: Config): Promise<SkillSummary[]> {
	const raw = await call(cfg, { path: "/api/skills/global" });
	const rows = (Array.isArray(raw) ? raw : ((raw as { items?: unknown[] }).items ?? [])) as Record<
		string,
		unknown
	>[];
	return rows.map(parseSkillSummary);
}

/** 取单个全局 skill 的完整内容（含正文） */
export async function getGlobalSkill(cfg: Config, name: string): Promise<SkillDetail> {
	const raw = await call(cfg, { path: `/api/skills/global/${encodeURIComponent(name)}` });
	return parseSkillDetail((raw ?? {}) as Record<string, unknown>);
}

/** 新建全局 skill。已存在时服务端会失败（独占创建），不会覆盖 */
export async function createGlobalSkill(
	cfg: Config,
	name: string,
	description: string,
	content: string,
): Promise<SkillDetail> {
	assertContentSize(content);
	const raw = await call(cfg, {
		method: "POST",
		path: "/api/skills/global",
		body: { name, description, content },
		write: true,
	});
	return parseSkillDetail((raw ?? {}) as Record<string, unknown>);
}

/** 更新全局 skill。不存在时 404（服务端有存在性检查），不会误建 */
export async function updateGlobalSkill(
	cfg: Config,
	name: string,
	description: string,
	content: string,
	renameTo?: string,
): Promise<SkillDetail> {
	assertContentSize(content);
	const raw = await call(cfg, {
		method: "PUT",
		path: `/api/skills/global/${encodeURIComponent(name)}`,
		body: { ...(renameTo ? { name: renameTo } : {}), description, content },
		write: true,
	});
	return parseSkillDetail((raw ?? {}) as Record<string, unknown>);
}

/** 删除全局 skill */
export async function deleteGlobalSkill(cfg: Config, name: string): Promise<unknown> {
	return await call(cfg, {
		method: "DELETE",
		path: `/api/skills/global/${encodeURIComponent(name)}`,
		write: true,
	});
}

/** 启用/禁用全局 skill */
export async function toggleGlobalSkill(
	cfg: Config,
	name: string,
	enabled: boolean,
): Promise<SkillDetail> {
	const raw = await call(cfg, {
		method: "POST",
		path: `/api/skills/global/${encodeURIComponent(name)}/toggle`,
		body: { enabled },
		write: true,
	});
	return parseSkillDetail((raw ?? {}) as Record<string, unknown>);
}

/**
 * 从 URL 导入全局 skill。
 *
 * 注意：这个接口标注了 requireAdmin，普通令牌会 403。
 * 调用方要能把「没权限」与「URL 抓不到」区分开，所以这里显式注释，
 * 由工具层给出可操作的提示。
 */
export async function importGlobalSkill(cfg: Config, url: string): Promise<SkillDetail> {
	const raw = await call(cfg, {
		method: "POST",
		path: "/api/skills/global/import",
		body: { url },
		write: true,
	});
	return parseSkillDetail((raw ?? {}) as Record<string, unknown>);
}

function assertContentSize(content: string): void {
	if (content.length > MAX_SKILL_CONTENT) {
		throw new Error(
			`skill 正文 ${content.length} 字符，超过接口上限 ${MAX_SKILL_CONTENT}。请精简后再写入。`,
		);
	}
}
