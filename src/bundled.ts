import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 随包分发的内置 skill：读取与安装。
 *
 * ## 为什么要单独成模块
 *
 * 这段逻辑原先只存在于 cli.ts，只能由人在命令行执行 `narrafork-mcp install`。
 * 但 agent 更需要它：它自己发现「skill 的描述过时了」，应当能直接拉取新版
 * 覆盖进去，而不是每次等人手动跑一条命令。
 *
 * 所以把读取与写入抽出来，CLI 与工具层共用同一份实现——
 * 两边各写一遍的话，安装路径和 frontmatter 处理迟早会漂移。
 *
 * ## frontmatter 的两种落点不同（关键）
 *
 * - 装到**客户端目录**（`~/.claude/skills`）：整份 SKILL.md 原样写入，
 *   因为客户端自己解析 frontmatter。
 * - 装到**NarraFork**：只传正文与 name/description，
 *   由服务端 `buildSkillMd` 拼 frontmatter。多传头部会变成两层。
 *
 * 见 {@link bundledSkillAsNarraforkParts}。
 */

/** 内置 skill 名单。与 scripts/build.mjs 的 SKILLS 必须一致 */
export const BUNDLED_SKILL_NAMES = [
	"narrafork-orchestrator",
	"narrafork-mcp-cli",
	"narrafork-discover",
] as const;
export type BundledSkillName = (typeof BUNDLED_SKILL_NAMES)[number];

/**
 * 构建时由 esbuild define 注入的正文常量。
 * 直接跑源码时不存在，因此用 typeof 保护，再退回读仓库的 skills/ 目录。
 */
declare const __BUNDLED_SKILL_ORCHESTRATOR__: string | undefined;
declare const __BUNDLED_SKILL_CLI__: string | undefined;
declare const __BUNDLED_SKILL_DISCOVER__: string | undefined;

function bundledSkill(name: string): string | null {
	const table: Record<string, string | undefined> = {
		"narrafork-orchestrator":
			typeof __BUNDLED_SKILL_ORCHESTRATOR__ === "string" ? __BUNDLED_SKILL_ORCHESTRATOR__ : undefined,
		"narrafork-mcp-cli":
			typeof __BUNDLED_SKILL_CLI__ === "string" ? __BUNDLED_SKILL_CLI__ : undefined,
		"narrafork-discover":
			typeof __BUNDLED_SKILL_DISCOVER__ === "string" ? __BUNDLED_SKILL_DISCOVER__ : undefined,
	};
	const v = table[name];
	return typeof v === "string" && v.length > 0 ? v : null;
}

/**
 * 读某个内置 skill 的完整 SKILL.md（含 frontmatter）。
 *
 * 返回 null 表示读不到——通常是被人从 npm 装了一个不含 skills/ 的旧包。
 * 调用方应给出「用正式包安装」的提示，而不是当成空内容继续。
 */
export function readBundledSkill(name: string): string | null {
	const inlined = bundledSkill(name);
	if (inlined) return inlined;
	try {
		const here = dirname(fileURLToPath(import.meta.url));
		const candidate = join(here, "..", "skills", name, "SKILL.md");
		if (existsSync(candidate)) return readFileSync(candidate, "utf8");
	} catch {
		/* 读不到就返回 null，由调用方提示 */
	}
	return null;
}

/** 列出能读到的内置 skill 及其正文长度，用于自检与工具返回 */
export function listBundledSkills(): { name: string; bytes: number }[] {
	const out: { name: string; bytes: number }[] = [];
	for (const name of BUNDLED_SKILL_NAMES) {
		const text = readBundledSkill(name);
		if (text) out.push({ name, bytes: Buffer.byteLength(text, "utf8") });
	}
	return out;
}

/**
 * 客户端 skill 目录。与 cli.ts 的 CLIENTS 表保持一致。
 *
 * 这里独立维护一份而不是从 cli.ts 导出，是为了避免 tools 层反向依赖 CLI 模块
 * （cli.ts 引了 tools/index.ts，反向依赖会成环）。
 * 两者的一致性由测试保证。
 */
export const CLIENT_SKILL_DIRS: Record<string, { label: string; dir: string }> = {
	claude: { label: "Claude Code", dir: join(homedir(), ".claude", "skills") },
	cursor: { label: "Cursor", dir: join(homedir(), ".cursor", "skills") },
	codex: { label: "Codex", dir: join(homedir(), ".codex", "skills") },
	vscode: { label: "VS Code", dir: join(homedir(), ".vscode", "skills") },
};

/** 把内置 skill 装到某个客户端目录，整份 SKILL.md 原样写入 */
export function installBundledToClient(name: string, client: string): string {
	const spec = CLIENT_SKILL_DIRS[client];
	if (!spec) {
		throw new Error(`未知客户端 ${client}，可用：${Object.keys(CLIENT_SKILL_DIRS).join(" | ")}`);
	}
	const text = readBundledSkill(name);
	if (!text) throw new Error(`读不到内置 skill ${name} 的内容`);
	const dir = join(spec.dir, name);
	mkdirSync(dir, { recursive: true });
	const file = join(dir, "SKILL.md");
	writeFileSync(file, text, "utf8");
	return file;
}

/**
 * 把内置 skill 拆成 NarraFork 接口需要的三段：name / description / 正文。
 *
 * 必须剥掉 frontmatter——服务端会用 buildSkillMd 重新拼一层，
 * 原样传过去会得到双层头部，解析时 name/description 取错值。
 */
export function bundledSkillAsNarraforkParts(
	name: string,
	strip: (t: string) => string,
	parse: (t: string) => { name?: string; description?: string } | null,
): { name: string; description: string; content: string } {
	const text = readBundledSkill(name);
	if (!text) throw new Error(`读不到内置 skill ${name} 的内容`);
	const meta = parse(text);
	const description = meta?.description?.trim();
	if (!description) {
		throw new Error(
			`内置 skill ${name} 的 frontmatter 里没有 description，无法安装到 NarraFork（接口要求该字段必填）。`,
		);
	}
	return {
		// 优先用 frontmatter 里的 name（可能与目录名不同，是真正的 skill 名）
		name: meta?.name?.trim() || name,
		description,
		content: strip(text),
	};
}

/** 判断某条路径是否在给定根目录内（供诊断用） */
export function isInside(root: string, target: string): boolean {
	const rel = target.startsWith(root) ? target.slice(root.length) : null;
	return rel !== null && (rel === "" || rel.startsWith("/") || isAbsolute(rel) === false);
}
