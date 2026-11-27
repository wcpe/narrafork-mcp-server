import {
	backgroundTaskOutput,
	backgroundTaskTail,
	cancelBackgroundTask,
	listBackgroundTasks,
	resolveBackgroundTask,
} from "../background.ts";
import {
	applyRevertPlan,
	cancelCompact,
	enterPlanMode,
	exitPlanMode,
	getCompact,
	getDraft,
	getPlanMode,
	listRevertPlans,
	restoreDraft,
	retryCompact,
	revertPlanDetail,
	revertPlanFiles,
	saveDraft,
	segmentCompact,
	startCompact,
	undoCompact,
} from "../intervene.ts";
import {
	clearQueue,
	listQueue,
	QUEUE_MODE_DOCS,
	removeQueued,
	reorderQueue,
	setQueueMode,
} from "../queue.ts";
import {
	clearBlockedSkills,
	clearDisabledTools,
	clearSubagentModelRestriction,
	getTraits,
	listGrants,
	listPolicy,
	removePolicyEntry,
	revokeGrant,
	setBlockedSkills,
	setDisabledTools,
	setSubagentModelRestriction,
} from "../traits.ts";
import type { Args, ToolCtx, ToolDef, ToolHandler, ToolResult } from "./types.ts";
import { arr, fail, num, ok, optStr, S, str } from "./types.ts";

/**
 * 会话操作补全：队列、干预、后台任务、限制配置。
 *
 * 这四个工具补的是「界面上有、MCP 之前够不着」的部分。
 * 全部是 action 式单层词表，没有二级参数。
 */

export const defs: ToolDef[] = [
	{
		name: "nf_queue",
		description:
			"会话消息队列。nf_send 发出去的消息在会话忙时进队列，这里能看到排了什么、改它们的紧迫程度。\n" +
			"action=list 看队列 | setMode 改某条的模式 | reorder 调顺序 | remove 删一条 | clear 清空。\n" +
			`模式语义：turn=${QUEUE_MODE_DOCS.turn}；tool=${QUEUE_MODE_DOCS.tool}；interrupt=${QUEUE_MODE_DOCS.interrupt}。`,
		inputSchema: S({
			action: { type: "string", description: "list（默认）| setMode | reorder | remove | clear" },
			id: { type: "string", description: "会话 id" },
			messageId: { type: "string", description: "setMode/remove 用：队列里的消息 id" },
			mode: { type: "string", description: "setMode 用：turn | tool | interrupt" },
			orderedIds: {
				type: "array",
				items: { type: "string" },
				description: "reorder 用：队列全部消息的完整顺序",
			},
		}),
	},
	{
		name: "nf_intervene",
		description:
			"干预会话的执行方式：规划模式、上下文压缩、回滚方案、草稿。\n" +
			"action=planMode 查是否在规划模式 | planEnter 进入（只允许写计划，不许改源码）| planExit 退出 |\n" +
			"compact 压缩上下文 | compactCancel 中止 | compactUndo 撤销一次压缩 | compactRetry 重试 |\n" +
			"segmentCompact 只压指定几条 | revertList/revertDetail/revertApply 处理回滚方案 |\n" +
			"draftGet/draftSave/draftRestore 草稿。",
		inputSchema: S({
			action: {
				type: "string",
				description:
					"planMode | planEnter | planExit | compact | compactCancel | compactUndo | compactRetry | " +
					"segmentCompact | revertList | revertDetail | revertApply | draftGet | draftSave | draftRestore",
			},
			id: { type: "string", description: "会话 id" },
			messageId: { type: "string", description: "compactUndo/compactRetry/compact 用：压缩记录 id" },
			messageIds: {
				type: "array",
				items: { type: "string" },
				description: "segmentCompact 用：要压缩的消息 id 列表",
			},
			revertPlanId: { type: "string", description: "revertDetail/revertApply 用" },
			draftText: { type: "string", description: "draftSave 用：草稿正文" },
		}),
	},
	{
		name: "nf_bgtask",
		description:
			"会话内部的后台任务（子代理）。注意与 nf_shell 的 bgList 不同：那是 MCP 本机进程，这是 NarraFork 会话里起的子代理。\n" +
			"action=list 列任务 | output 读完整输出 | tail 读尾部 | cancel 取消 | resolve 把 id/别名解析成子代理会话 id。",
		inputSchema: S({
			action: { type: "string", description: "list（默认）| output | tail | cancel | resolve" },
			id: { type: "string", description: "父会话 id" },
			taskId: { type: "string", description: "output/tail/cancel/resolve 用：任务 id 或别名" },
			limit: { type: "number", description: "list 用：分页大小" },
			cursor: { type: "string", description: "list 用：分页游标" },
		}),
	},
	{
		name: "nf_traits",
		description:
			"会话级限制配置。\n" +
			"action=list 看当前禁用工具与屏蔽 skill | setDisabledTools/clearDisabledTools 禁用工具 |\n" +
			"setBlockedSkills/clearBlockedSkills 屏蔽 skill | setSubagentModel/clearSubagentModel 限制子代理模型 |\n" +
			"listWhitelistDirs/listBlacklistDirs 目录白黑名单 | listCmdWhitelist/listCmdBlacklist 命令白黑名单 |\n" +
			"removePolicyEntry 删条目 | listGrants/revokeGrant 权限授予。\n" +
			"注意：这些是 NarraFork 会话内部的策略，不影响 MCP 自己的本机 shell 限制。",
		inputSchema: S({
			action: {
				type: "string",
				description:
					"list | setDisabledTools | clearDisabledTools | setBlockedSkills | clearBlockedSkills | " +
					"setSubagentModel | clearSubagentModel | listWhitelistDirs | listBlacklistDirs | " +
					"listCmdWhitelist | listCmdBlacklist | removePolicyEntry | listGrants | revokeGrant",
			},
			id: { type: "string", description: "会话 id" },
			tools: { type: "array", items: { type: "string" }, description: "setDisabledTools 用" },
			skills: { type: "array", items: { type: "string" }, description: "setBlockedSkills 用" },
			restriction: { type: "object", description: "setSubagentModel 用" },
			policyKind: {
				type: "string",
				description:
					"removePolicyEntry 用：whitelist-dirs | blacklist-dirs | cmd-whitelist | cmd-blacklist",
			},
			entryId: { type: "string", description: "removePolicyEntry 用" },
			grantId: { type: "string", description: "revokeGrant 用" },
		}),
	},
];

async function handleQueue(args: Args, ctx: ToolCtx): Promise<ToolResult> {
	const { cfg } = ctx;
	const action = optStr(args, "action") ?? "list";
	const id = str(args, "id");
	switch (action) {
		case "list":
			return ok(await listQueue(cfg, id));
		case "setMode": {
			const messageId = str(args, "messageId");
			const mode = str(args, "mode");
			if (!["turn", "tool", "interrupt"].includes(mode)) {
				return fail("mode 只能是 turn | tool | interrupt");
			}
			return ok(await setQueueMode(cfg, id, messageId, mode as "turn" | "tool" | "interrupt"));
		}
		case "reorder": {
			const orderedIds = arr(args, "orderedIds");
			if (!orderedIds || orderedIds.length === 0) {
				return fail("reorder 需要 orderedIds，且必须是队列里全部消息的完整顺序");
			}
			return ok(await reorderQueue(cfg, id, orderedIds));
		}
		case "remove":
			return ok(await removeQueued(cfg, id, str(args, "messageId")));
		case "clear":
			return ok(await clearQueue(cfg, id));
		default:
			return fail(`未知 action: ${action}。可用：list | setMode | reorder | remove | clear`);
	}
}

async function handleIntervene(args: Args, ctx: ToolCtx): Promise<ToolResult> {
	const { cfg } = ctx;
	const action = str(args, "action");
	const id = str(args, "id");
	switch (action) {
		case "planMode":
			return ok(await getPlanMode(cfg, id));
		case "planEnter":
			return ok(await enterPlanMode(cfg, id));
		case "planExit":
			return ok(await exitPlanMode(cfg, id));
		case "compact":
			return ok(await startCompact(cfg, id));
		case "compactCancel":
			return ok(await cancelCompact(cfg, id));
		case "compactUndo":
			return ok(await undoCompact(cfg, id, str(args, "messageId")));
		case "compactRetry":
			return ok(await retryCompact(cfg, id, str(args, "messageId")));
		case "compactGet":
			return ok(await getCompact(cfg, id, str(args, "messageId")));
		case "segmentCompact": {
			const messageIds = arr(args, "messageIds");
			if (!messageIds || messageIds.length === 0) {
				return fail("segmentCompact 需要 messageIds");
			}
			return ok(await segmentCompact(cfg, id, messageIds));
		}
		case "revertList": {
			const plans = await listRevertPlans(cfg, id);
			return ok({
				plans,
				note: "NarraFork 没有枚举回滚方案的接口，只能用 revertDetail 按已知 planId 查。",
			});
		}
		case "revertDetail":
			return ok(await revertPlanDetail(cfg, id, str(args, "revertPlanId")));
		case "revertFiles":
			return ok(await revertPlanFiles(cfg, id, str(args, "revertPlanId")));
		case "revertApply":
			return ok(await applyRevertPlan(cfg, id, str(args, "revertPlanId")));
		case "draftGet":
			return ok(await getDraft(cfg, id));
		case "draftSave": {
			const text = optStr(args, "draftText");
			if (text === undefined) return fail("draftSave 需要 draftText");
			return ok(await saveDraft(cfg, id, { text }));
		}
		case "draftRestore":
			return ok(await restoreDraft(cfg, id, {}));
		default:
			return fail(
				`未知 action: ${action}。可用：planMode | planEnter | planExit | compact | compactCancel | ` +
					"compactUndo | compactRetry | compactGet | segmentCompact | revertList | revertDetail | " +
					"revertFiles | revertApply | draftGet | draftSave | draftRestore",
			);
	}
}

async function handleBgtask(args: Args, ctx: ToolCtx): Promise<ToolResult> {
	const { cfg } = ctx;
	const action = optStr(args, "action") ?? "list";
	const id = str(args, "id");
	switch (action) {
		case "list":
			return ok(
				await listBackgroundTasks(cfg, id, {
					...(args.limit !== undefined ? { limit: num(args, "limit") } : {}),
					...(optStr(args, "cursor") !== undefined ? { cursor: str(args, "cursor") } : {}),
				}),
			);
		case "output":
			return ok(await backgroundTaskOutput(cfg, id, str(args, "taskId")));
		case "tail":
			return ok(await backgroundTaskTail(cfg, id, str(args, "taskId")));
		case "cancel":
			return ok(await cancelBackgroundTask(cfg, id, str(args, "taskId")));
		case "resolve":
			return ok(await resolveBackgroundTask(cfg, id, str(args, "taskId")));
		default:
			return fail(`未知 action: ${action}。可用：list | output | tail | cancel | resolve`);
	}
}

async function handleTraits(args: Args, ctx: ToolCtx): Promise<ToolResult> {
	const { cfg } = ctx;
	const action = str(args, "action");
	const id = str(args, "id");
	switch (action) {
		case "list":
			return ok(await getTraits(cfg, id));
		case "setDisabledTools": {
			const tools = arr(args, "tools");
			if (!tools) return fail("setDisabledTools 需要 tools 数组");
			return ok(await setDisabledTools(cfg, id, tools));
		}
		case "clearDisabledTools":
			return ok(await clearDisabledTools(cfg, id));
		case "setBlockedSkills": {
			const skills = arr(args, "skills");
			if (!skills) return fail("setBlockedSkills 需要 skills 数组");
			return ok(await setBlockedSkills(cfg, id, skills));
		}
		case "clearBlockedSkills":
			return ok(await clearBlockedSkills(cfg, id));
		case "setSubagentModel":
			return ok(await setSubagentModelRestriction(cfg, id, args.restriction));
		case "clearSubagentModel":
			return ok(await clearSubagentModelRestriction(cfg, id));
		case "listWhitelistDirs":
			return ok(await listPolicy(cfg, id, "whitelist-dirs"));
		case "listBlacklistDirs":
			return ok(await listPolicy(cfg, id, "blacklist-dirs"));
		case "listCmdWhitelist":
			return ok(await listPolicy(cfg, id, "cmd-whitelist"));
		case "listCmdBlacklist":
			return ok(await listPolicy(cfg, id, "cmd-blacklist"));
		case "removePolicyEntry": {
			const kind = str(args, "policyKind");
			const allowed = ["whitelist-dirs", "blacklist-dirs", "cmd-whitelist", "cmd-blacklist"];
			if (!allowed.includes(kind)) {
				return fail(`policyKind 只能是 ${allowed.join(" | ")}`);
			}
			return ok(
				await removePolicyEntry(
					cfg,
					id,
					kind as "whitelist-dirs" | "blacklist-dirs" | "cmd-whitelist" | "cmd-blacklist",
					str(args, "entryId"),
				),
			);
		}
		case "listGrants":
			return ok(await listGrants(cfg, id));
		case "revokeGrant":
			return ok(await revokeGrant(cfg, id, str(args, "grantId")));
		default:
			return fail(
				`未知 action: ${action}。可用：list | setDisabledTools | clearDisabledTools | ` +
					"setBlockedSkills | clearBlockedSkills | setSubagentModel | clearSubagentModel | " +
					"listWhitelistDirs | listBlacklistDirs | listCmdWhitelist | listCmdBlacklist | " +
					"removePolicyEntry | listGrants | revokeGrant",
			);
	}
}

/** 模块入口：认领四个控制类工具，其余返回 null 交给下一个模块 */
export const handle: ToolHandler = async (name, args, ctx) => {
	switch (name) {
		case "nf_queue":
			return await handleQueue(args, ctx);
		case "nf_intervene":
			return await handleIntervene(args, ctx);
		case "nf_bgtask":
			return await handleBgtask(args, ctx);
		case "nf_traits":
			return await handleTraits(args, ctx);
		default:
			return null;
	}
};
