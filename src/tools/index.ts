import { ApiError } from "../api.ts";
import * as agent from "./agent.ts";
import * as catalog from "./catalog.ts";
import * as control from "./control.ts";
import * as dispatch from "./dispatch.ts";
import * as env from "./env.ts";
import * as message from "./message.ts";
import * as repo from "./repo.ts";
import * as session from "./session.ts";
import * as skill from "./skill.ts";
import type { Args, ToolCtx, ToolDef, ToolHandler, ToolResult } from "./types.ts";
import { fail } from "./types.ts";
import * as workspace from "./workspace.ts";

export type { Args, ToolCtx, ToolDef, ToolHandler, ToolResult } from "./types.ts";
export { fail, ok } from "./types.ts";

/**
 * 模块列表。新增模块只需在这里加一行，其余无需改动。
 *
 * 顺序决定 tools/list 的输出顺序，因此保持与拆分前一致：
 * 会话与消息在前，环境与目录在后，编排居中。
 */
const MODULES = [
	env, // 连通性、模型、上下文、项目设备、settings/fs/search_all/notifications/prompts/usage
	session,
	message,
	agent,
	control,
	skill,
	workspace,
	repo,
	dispatch,
	catalog,
] as const;

/** 全部工具定义，顺序即 tools/list 的返回顺序 */
export const TOOL_DEFS: ToolDef[] = MODULES.flatMap((m) => m.defs);

const HANDLERS: readonly ToolHandler[] = MODULES.map((m) => m.handle);

/** 已声明的工具名集合，用于快速判重 */
const DECLARED = new Set(TOOL_DEFS.map((d) => d.name));

/**
 * 分派一次工具调用。
 *
 * 依次询问每个模块，谁认领谁处理。全部不认领才报未知工具——
 * 这样新增工具时不需要维护一张中央映射表，也就不存在"表里漏了一行"
 * 导致工具静默失效的可能。配套的测试会断言每个声明工具都能被分派到。
 */
export async function callTool(name: string, args: Args, ctx: ToolCtx): Promise<ToolResult> {
	if (!DECLARED.has(name)) {
		return fail(`未知工具：${name}`);
	}
	try {
		for (const handle of HANDLERS) {
			const result = await handle(name, args, ctx);
			if (result) return result;
		}
	} catch (err) {
		// 参数缺失、类型不符、以及 API 错误都在这里归一成 isError 结果。
		// 拆分前这段 try/catch 包住整个 switch；现在包住分派循环，语义相同。
		if (err instanceof ApiError) {
			return fail(`[${err.code}] ${err.message}`);
		}
		return fail((err as Error).message);
	}
	// 声明了却没有模块认领：这是实现缺陷，明确报出来而不是假装成功
	return fail(`工具 ${name} 已声明但没有模块处理它。这是实现缺陷，请报告。`);
}

/** 模块名 → 模块对象的映射，便于排查"这个工具在哪个文件" */
const MODULE_NAMES: ReadonlyArray<readonly [string, (typeof MODULES)[number]]> = [
	["env", env],
	["session", session],
	["message", message],
	["agent", agent],
	["control", control],
	["skill", skill],
	["workspace", workspace],
	["repo", repo],
	["dispatch", dispatch],
	["catalog", catalog],
];

/** 供测试与排查使用：某个工具定义在哪个模块文件里 */
export function moduleOf(name: string): string | null {
	for (const [modName, m] of MODULE_NAMES) {
		if (m.defs.some((d) => d.name === name)) return modName;
	}
	return null;
}
