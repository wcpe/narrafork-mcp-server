import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * 命令执行策略：与 NarraFork 的配置同步，并在其上叠加一层不可绕过的危险拦截。
 *
 * ## 为什么不能只读 NarraFork 的配置
 *
 * NarraFork 的 `commandBlacklist` / `commandWhitelist` 目前**默认是空的**。
 * 如果这里只跟着它走，等于命令执行毫无过滤——而 `nf_shell` 是一个能跑任意
 * 命令的入口，风险远高于文件读写。
 *
 * 因此策略分两层：
 *
 *   1. **内置硬拒绝**（不可关闭）：`rm -rf`、`dd`、`mkfs`、`shutdown` 这类
 *      一个 typo 就能毁掉机器的命令。用户没要求也必须拦。
 *   2. **NarraFork 配置**：读 `~/.narrafork/settings.json` 的
 *      `agent.commandBlacklist` / `commandWhitelist`，语义完全对齐——
 *      按空白分词，逐 token 做 glob（`*` 匹配任意），黑名单优先，白名单
 *      非空则要求全部命中。
 *
 * 与 NarraFork 保持同一套匹配语义很重要：两处行为不一致会让调用方猜不透
 * "为什么会话能跑而 MCP 不能"。
 */

/** 与 NarraFork 一致的单 token glob 匹配 */
function globTokenMatches(value: string, pattern: string): boolean {
	if (pattern === "*") return true;
	if (!pattern.includes("*")) return value === pattern;
	const escaped = pattern.replace(/[.+^${}()|[\]\\]/gu, "\\$&").replaceAll("*", ".*");
	return new RegExp(`^${escaped}$`, "u").test(value);
}

/** 与 NarraFork 一致：pattern 按空白分词，逐 token 匹配命令前缀 */
export function commandPatternMatches(commandTokens: readonly string[], pattern: string): boolean {
	const patternTokens = pattern.trim().split(/\s+/u).filter(Boolean);
	if (patternTokens.length === 0 || commandTokens.length < patternTokens.length) return false;
	return patternTokens.every((token, index) => globTokenMatches(commandTokens[index] ?? "", token));
}

/**
 * 内置硬拒绝清单。
 *
 * 这些不是"建议"，是**无论 NarraFork 怎么配都拦**的底线。理由一致：
 * 执行一次就无法回滚，且几乎不可能是善意调用方的本意。
 *
 * 写成 pattern 而不是精确命令，是为了覆盖 `rm  -rf`（多空格）、
 * `rm -r -f`（拆开）等变体——分词后 token 数不同，所以要列几条。
 */
const BUILTIN_DENY: { pattern: string; why: string }[] = [
	// 递归强删：最常见的机器毁伤方式
	{ pattern: "rm -rf", why: "递归强制删除，无法回滚" },
	{ pattern: "rm -fr", why: "递归强制删除，无法回滚" },
	{ pattern: "rm -r -f", why: "递归强制删除，无法回滚" },
	{ pattern: "rm -f -r", why: "递归强制删除，无法回滚" },
	{ pattern: "rm -Rf", why: "递归强制删除，无法回滚" },
	{ pattern: "rm --recursive --force", why: "递归强制删除，无法回滚" },
	// 裸 rm：没有 -r 的 rm 也可能删掉重要单文件，要求调用方用 nf_files 的 delete
	{ pattern: "rm", why: "删除文件请用 nf_files 的 delete 动作（有明确的路径校验）" },
	// 磁盘级破坏
	{ pattern: "dd", why: "直接写块设备，一次失误即可毁掉整块磁盘" },
	{ pattern: "mkfs", why: "格式化文件系统" },
	{ pattern: "mkfs.*", why: "格式化文件系统" },
	{ pattern: "fdisk", why: "改分区表" },
	{ pattern: "parted", why: "改分区表" },
	{ pattern: "wipefs", why: "抹除文件系统签名" },
	// 权限与所有权（会让系统进入难以恢复的状态）
	{ pattern: "chmod -R", why: "递归改权限，容易把系统目录改坏" },
	{ pattern: "chown -R", why: "递归改所有权，容易把系统目录改坏" },
	// 关机与重启（会中断正在跑的会话）
	{ pattern: "shutdown", why: "会中断所有正在执行的会话" },
	{ pattern: "reboot", why: "会中断所有正在执行的会话" },
	{ pattern: "poweroff", why: "会中断所有正在执行的会话" },
	{ pattern: "halt", why: "会中断所有正在执行的会话" },
	// 内核与启动
	{ pattern: "insmod", why: "加载内核模块" },
	{ pattern: "rmmod", why: "卸载内核模块" },
	{ pattern: "modprobe", why: "改内核模块" },
	// fork bomb 的常见写法
	{ pattern: ":(){ :|:& };:", why: "fork bomb" },
	// 覆盖 PATH 里的关键系统文件
	{ pattern: "> /etc/*", why: "覆盖系统配置" },
	{ pattern: "mv /", why: "移动根目录相关路径" },
];

/** NarraFork 侧的策略规则 */
export interface PolicyRule {
	pattern: string;
	enabled: boolean;
	denyPrompt?: string;
}

export interface CommandPolicy {
	whitelist: PolicyRule[];
	blacklist: PolicyRule[];
	/** 策略来源文件；读不到时为 null */
	source: string | null;
	/** 读取过程中的问题（文件不存在、JSON 坏） */
	notes: string[];
}

/**
 * 读取 NarraFork 的命令策略。
 *
 * 找不到文件不是错误——很多部署没有这个文件。此时只有内置硬拒绝生效，
 * 白名单为空表示"没限制"，与 NarraFork 自己的语义一致。
 */
export function loadNarraForkPolicy(settingsPath?: string): CommandPolicy {
	const path = settingsPath ?? join(homedir(), ".narrafork", "settings.json");
	const notes: string[] = [];

	if (!existsSync(path)) {
		return {
			whitelist: [],
			blacklist: [],
			source: null,
			notes: ["未找到 NarraFork 配置，只有内置硬拒绝生效"],
		};
	}

	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(path, "utf8"));
	} catch (err) {
		return {
			whitelist: [],
			blacklist: [],
			source: path,
			notes: [`NarraFork 配置不是合法 JSON：${(err as Error).message}，只有内置硬拒绝生效`],
		};
	}

	const agent = (raw as { agent?: Record<string, unknown> }).agent ?? {};
	const pick = (key: string): PolicyRule[] => {
		const arr = agent[key];
		if (!Array.isArray(arr)) return [];
		const out: PolicyRule[] = [];
		for (const item of arr) {
			const o = item as Record<string, unknown>;
			if (typeof o.pattern !== "string" || !o.pattern.trim()) continue;
			out.push({
				pattern: o.pattern.trim(),
				// 与 NarraFork 一致：缺省视为启用
				enabled: o.enabled !== false,
				denyPrompt: typeof o.denyPrompt === "string" ? o.denyPrompt : undefined,
			});
		}
		return out;
	};

	return {
		whitelist: pick("commandWhitelist"),
		blacklist: pick("commandBlacklist"),
		source: path,
		notes,
	};
}

export type PolicyDecision =
	| { decision: "allow"; via: "builtin-ok" | "whitelist"; note?: string }
	| { decision: "deny"; reason: string; source: "builtin" | "narrafork" }
	| { decision: "unmatched"; reason: string };

/**
 * 判定一条命令是否可执行。
 *
 * tokens 是已经分好的命令 token（第一个是可执行文件名）。不在这里再分词，
 * 因为调用方在 shell 模式下拿到的是整串命令，分词方式会影响判定结果——
 * 那部分必须由调用方决定并说清楚。
 */
export function evaluatePolicy(tokens: readonly string[], policy: CommandPolicy): PolicyDecision {
	if (tokens.length === 0) {
		return { decision: "deny", reason: "命令为空", source: "builtin" };
	}

	// 1. 内置硬拒绝优先——不可被 NarraFork 配置放行
	for (const rule of BUILTIN_DENY) {
		if (commandPatternMatches(tokens, rule.pattern)) {
			return {
				decision: "deny",
				reason: `内置禁止：${rule.pattern}（${rule.why}）`,
				source: "builtin",
			};
		}
	}

	// 2. NarraFork 黑名单
	for (const rule of policy.blacklist) {
		if (rule.enabled && commandPatternMatches(tokens, rule.pattern)) {
			return {
				decision: "deny",
				reason: rule.denyPrompt ?? `NarraFork 黑名单命中：${rule.pattern}`,
				source: "narrafork",
			};
		}
	}

	// 3. NarraFork 白名单：非空则要求命中
	const active = policy.whitelist.filter((r) => r.enabled);
	if (active.length === 0) {
		return { decision: "allow", via: "builtin-ok" };
	}
	const hit = active.find((r) => commandPatternMatches(tokens, r.pattern));
	if (hit) return { decision: "allow", via: "whitelist", note: hit.pattern };

	return {
		decision: "unmatched",
		reason:
			`命令不在白名单内（NarraFork 配置了 ${active.length} 条白名单规则，都不匹配 "${tokens.join(" ")}"）。` +
			`要在 MCP 侧放宽请改 ~/.narrafork/settings.json 的 agent.commandWhitelist。`,
	};
}

/**
 * 把 shell 模式下的整串命令拆成 token 用于判定。
 *
 * 这是**保守近似**：真正的 shell 解析很复杂，这里只做足够拦危险命令的切分。
 * 已知局限：`$(...)`、反引号、变量展开都不会被展开——好处是
 * `rm -rf $HOME` 里的 `$HOME` 不会被替换成真实路径，反而更容易命中
 * `rm -rf` 这条内置规则。判定偏保守（宁可误拒）是对的。
 */
export function tokenizeShellCommand(command: string): string[] {
	return (
		command
			.trim()
			.split(/\s+/u)
			.filter(Boolean)
			// 去掉常见的前缀包装，让 `sudo rm -rf /` 也能命中 `rm -rf`
			.reduce<string[]>((acc, tok) => {
				if (acc.length === 0 && (tok === "sudo" || tok === "env" || tok === "nohup")) return acc;
				acc.push(tok);
				return acc;
			}, [])
	);
}
