import { call } from "./api.ts";
import type { Config } from "./config.ts";

/**
 * 会话级权限与限制配置。
 *
 * 四类东西都在这里：
 *   1. custom-traits     禁用哪些工具、屏蔽哪些 skill、限制子代理可用模型
 *   2. directory 黑白名单  会话可读写的目录范围
 *   3. command 黑白名单    会话可执行的命令范围
 *   4. grants             权限授予记录
 *
 * ## 和 MCP 自己的 cmdpolicy 的关系
 *
 * 这里是 **NarraFork 侧**的策略，作用于 NarraFork 会话内部的执行。
 * MCP 自己的 `src/cmdpolicy.ts` 管的是 **MCP 本机 shell**。
 * 两套策略互不覆盖：改这里不会放宽 MCP 的本机执行限制。
 */

export interface CustomTraits {
	disabledTools: string[];
	blockedSkills: string[];
	subagentModelRestriction?: unknown;
}

export function parseTraits(raw: unknown): CustomTraits {
	const obj = (raw ?? {}) as Record<string, unknown>;
	const traits = (obj.customTraits ?? obj) as Record<string, unknown>;
	const list = (v: unknown): string[] =>
		Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

	const disabled = traits.disabledTools;
	const blocked = traits.blockedSkills;
	return {
		disabledTools: Array.isArray(disabled)
			? list(disabled)
			: list((disabled as { tools?: unknown })?.tools),
		blockedSkills: Array.isArray(blocked)
			? list(blocked)
			: list((blocked as { skills?: unknown })?.skills),
		...(traits.subagentModelRestriction !== undefined
			? { subagentModelRestriction: traits.subagentModelRestriction }
			: {}),
	};
}

/** 读会话的 custom-traits */
export async function getTraits(cfg: Config, narratorId: string): Promise<CustomTraits> {
	const raw = await call(cfg, { path: `/api/narrators/${narratorId}/custom-traits` });
	return parseTraits(raw);
}

/**
 * 设置禁用的工具（全量替换）。
 * 服务端只接受「可配置工具」里的名字，无效名会被静默丢弃。
 */
export async function setDisabledTools(
	cfg: Config,
	narratorId: string,
	tools: string[],
): Promise<unknown> {
	return await call(cfg, {
		method: "PUT",
		path: `/api/narrators/${narratorId}/custom-traits/disabled-tools`,
		body: { tools },
		write: true,
	});
}

/** 清空禁用工具列表 */
export async function clearDisabledTools(cfg: Config, narratorId: string): Promise<unknown> {
	return await call(cfg, {
		method: "DELETE",
		path: `/api/narrators/${narratorId}/custom-traits/disabled-tools`,
		write: true,
	});
}

/** 设置屏蔽的 skill（全量替换） */
export async function setBlockedSkills(
	cfg: Config,
	narratorId: string,
	skills: string[],
): Promise<unknown> {
	return await call(cfg, {
		method: "PUT",
		path: `/api/narrators/${narratorId}/custom-traits/blocked-skills`,
		body: { skills },
		write: true,
	});
}

/** 清空屏蔽 skill 列表 */
export async function clearBlockedSkills(cfg: Config, narratorId: string): Promise<unknown> {
	return await call(cfg, {
		method: "DELETE",
		path: `/api/narrators/${narratorId}/custom-traits/blocked-skills`,
		write: true,
	});
}

/** 设置子代理模型限制 */
export async function setSubagentModelRestriction(
	cfg: Config,
	narratorId: string,
	restriction: unknown,
): Promise<unknown> {
	return await call(cfg, {
		method: "PUT",
		path: `/api/narrators/${narratorId}/custom-traits/subagent-model-restriction`,
		body: restriction as Record<string, unknown>,
		write: true,
	});
}

/** 清空子代理模型限制 */
export async function clearSubagentModelRestriction(
	cfg: Config,
	narratorId: string,
): Promise<unknown> {
	return await call(cfg, {
		method: "DELETE",
		path: `/api/narrators/${narratorId}/custom-traits/subagent-model-restriction`,
		write: true,
	});
}

// === 目录黑白名单 ===

export interface PolicyEntry {
	id: string;
	/** 值（路径或命令 pattern） */
	value?: string;
	note?: string;
}

export function parsePolicyEntries(raw: unknown): PolicyEntry[] {
	const rows = (Array.isArray(raw) ? raw : ((raw as { items?: unknown[] }).items ?? [])) as Record<
		string,
		unknown
	>[];
	return rows.map((r) => ({
		id: String(r.id ?? r.entryId ?? r.dirId ?? ""),
		...(typeof (r.path ?? r.pattern ?? r.value) === "string"
			? { value: String(r.path ?? r.pattern ?? r.value) }
			: {}),
		...(typeof (r.note ?? r.reason) === "string" ? { note: String(r.note ?? r.reason) } : {}),
	}));
}

/** 读目录白名单 / 黑名单 / 命令白名单 / 命令黑名单 */
export async function listPolicy(
	cfg: Config,
	narratorId: string,
	kind: "whitelist-dirs" | "blacklist-dirs" | "cmd-whitelist" | "cmd-blacklist",
): Promise<PolicyEntry[]> {
	const raw = await call(cfg, { path: `/api/narrators/${narratorId}/${kind}` });
	return parsePolicyEntries(raw);
}

/** 删除一条策略条目 */
export async function removePolicyEntry(
	cfg: Config,
	narratorId: string,
	kind: "whitelist-dirs" | "blacklist-dirs" | "cmd-whitelist" | "cmd-blacklist",
	entryId: string,
): Promise<unknown> {
	return await call(cfg, {
		method: "DELETE",
		path: `/api/narrators/${narratorId}/${kind}/${entryId}`,
		write: true,
	});
}

// === grants ===

/** 列权限授予记录 */
export async function listGrants(cfg: Config, narratorId: string): Promise<unknown[]> {
	const raw = await call(cfg, { path: `/api/narrators/${narratorId}/grants` });
	return (Array.isArray(raw) ? raw : ((raw as { items?: unknown[] }).items ?? [])) as unknown[];
}

/** 撤销一条权限授予 */
export async function revokeGrant(
	cfg: Config,
	narratorId: string,
	grantId: string,
): Promise<unknown> {
	return await call(cfg, {
		method: "DELETE",
		path: `/api/narrators/${narratorId}/grants/${grantId}`,
		write: true,
	});
}
