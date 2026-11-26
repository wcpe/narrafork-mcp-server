import { z } from "zod";
import { ApiError, call } from "./api.ts";
import { login, mfaVerify } from "./auth.ts";
import type { Config } from "./config.ts";
import { getWs } from "./ws.ts";

export interface ToolCtx {
	cfg: Config;
}

export interface ToolResult {
	content: { type: "text"; text: string }[];
	isError?: boolean;
	structuredContent?: Record<string, unknown>;
}

export interface ToolDef {
	name: string;
	description: string;
	/** 官方 SDK 的 registerTool 直接接受 Zod 对象 */
	inputSchema: z.ZodObject<z.ZodRawShape>;
	annotations?: Record<string, unknown>;
}

type Args = Record<string, unknown>;

/** 工具参数的 JSON Schema 描述形态（仅用到 type/items/description/default 这几个关键字） */
interface PropSchema {
	type: "string" | "number" | "boolean" | "array" | "object";
	description?: string;
	items?: PropSchema;
	default?: unknown;
}

/**
 * 把单个属性的 JSON Schema 描述转成 Zod。
 *
 * 支持的关键字刻意与现有工具定义保持一致：type / items / description / default。
 * 出现未支持的关键字时抛错而不是静默忽略——静默忽略会让模型看得到一个字段、
 * 却在调用时被 Zod 丢掉，这种不一致极难排查。
 */
function propToZod(prop: PropSchema, z: typeof import("zod").z) {
	let schema: import("zod").z.ZodType;
	switch (prop.type) {
		case "string":
			schema = z.string();
			break;
		case "number":
			schema = z.number();
			break;
		case "boolean":
			schema = z.boolean();
			break;
		case "array":
			if (!prop.items) throw new Error("数组属性缺少 items 定义");
			schema = z.array(propToZod(prop.items, z));
			break;
		case "object":
			schema = z.record(z.string(), z.unknown());
			break;
		default:
			throw new Error(`不支持的属性类型：${String((prop as PropSchema).type)}`);
	}
	if (prop.description) schema = schema.describe(prop.description);
	if (prop.default !== undefined) schema = schema.default(prop.default);
	return schema;
}

/**
 * 构造工具参数 schema：同一份声明同时产出 Zod（供官方 SDK 使用）
 * 与 JSON Schema（供 CLI/自检展示），避免两边各写一遍而漂移。
 *
 * 50 个工具的参数声明因此保持原样，只有这一处实现从"直接产出 JSON Schema"
 * 换成"先建 Zod 再由 zod 生成 JSON Schema"。
 */
const S = (props: Record<string, PropSchema>, required?: string[]) => {
	const zmod = z;
	const shape: Record<string, import("zod").z.ZodType> = {};
	for (const [key, prop] of Object.entries(props)) {
		let field = propToZod(prop, zmod);
		if (!required?.includes(key)) field = field.optional();
		shape[key] = field;
	}
	return zmod.object(shape);
};

function str(a: Args, k: string, required = true): string {
	const v = a[k];
	if (typeof v === "string") return v;
	if (required) throw new Error(`缺少字符串参数 ${k}`);
	return "";
}

function optStr(a: Args, k: string): string | undefined {
	const v = a[k];
	return typeof v === "string" && v !== "" ? v : undefined;
}

function num(a: Args, k: string, def?: number): number {
	const v = a[k];
	if (typeof v === "number" && Number.isFinite(v)) return v;
	if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
	if (def !== undefined) return def;
	throw new Error(`缺少数字参数 ${k}`);
}

function optNum(a: Args, k: string): number | undefined {
	const v = a[k];
	return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function arr(a: Args, k: string): string[] | undefined {
	const v = a[k];
	return Array.isArray(v) ? v.map(String) : undefined;
}

function ok(payload: unknown): ToolResult {
	const text = JSON.stringify(payload, null, 2);
	const structured =
		payload && typeof payload === "object" && !Array.isArray(payload)
			? (payload as Record<string, unknown>)
			: undefined;
	return {
		content: [{ type: "text", text }],
		...(structured ? { structuredContent: structured } : {}),
	};
}

function fail(message: string): ToolResult {
	return { content: [{ type: "text", text: `错误：${message}` }], isError: true };
}

/* ------------------------------ 工具定义 ------------------------------ */

export const TOOL_DEFS: ToolDef[] = [
	/* 连通性 */
	{
		name: "nf_login",
		description:
			"用账号密码登录，成功后令牌自动存到 tokenFile。返回 ok=false 且 mfaRequired=true 时说明该账号开了两步验证，需要再用 nf_mfa_verify 补验证码。",
		inputSchema: S({
			username: { type: "string", description: "用户名" },
			password: {
				type: "string",
				description: "密码（建议改用终端 `narrafork-mcp login`，不要在对话里传）",
			},
		}),
	},
	{
		name: "nf_mfa_verify",
		description:
			"两步验证第二步：拿 nf_login 返回的 mfaToken + 6 位验证码换真令牌。验证码必须由人提供，工具不会猜。",
		inputSchema: S(
			{
				mfaToken: { type: "string" },
				code: { type: "string", description: "6 位验证码或备用码" },
				method: { type: "string", description: "totp（默认）| backup_code" },
			},
			["mfaToken", "code"],
		),
	},
	{
		name: "nf_ping",
		description: "探活：确认 NarraFork 服务在跑、令牌有效、能否列会话。第一次用先跑这个。",
		inputSchema: S({}),
		annotations: { readOnlyHint: true },
	},
	{
		name: "nf_whoami",
		description: "看当前令牌对应的账号（GET /api/auth/me）。",
		inputSchema: S({}),
		annotations: { readOnlyHint: true },
	},

	/* 会话列表与详情 */
	{
		name: "nf_list",
		description:
			"列出会话（GET /api/narrators）。原样支持接口本身的过滤参数：projectId / status / sortBy / sortOrder / limit。按工作区筛选请用 nf_workspace_get 取面板，NarraFork 接口本身没有 workspaceId 过滤。",
		inputSchema: S({
			kind: { type: "string", description: "本地按 type 过滤：main | subagent（接口无此参数）" },
			projectId: { type: "string" },
			status: { type: "string" },
			sortBy: { type: "string" },
			sortOrder: { type: "string" },
			limit: { type: "number", description: "默认 50" },
		}),
		annotations: { readOnlyHint: true },
	},
	{
		name: "nf_get",
		description: "取单个会话详情：模型、状态、父会话、工作目录、权限模式、trait。",
		inputSchema: S({ id: { type: "string" } }, ["id"]),
		annotations: { readOnlyHint: true },
	},

	/* 创建 */
	{
		name: "nf_create",
		description:
			"创建一个新会话。可选：标题、系统提示、模型、权限模式、工作目录。创建后可用 nf_send 给它发第一条任务。",
		inputSchema: S(
			{
				title: { type: "string", description: "会话标题" },
				model: { type: "string", description: "模型名；省略=跟随账号默认" },
				systemPrompt: { type: "string", description: "系统提示词" },
				permissionMode: {
					type: "string",
					description: "权限模式，例如 readOnly / default / acceptEdits",
				},
				contextProjectId: { type: "string", description: "绑定的项目 id" },
				deviceId: { type: "string", description: "执行设备 id，省略=默认设备" },
			},
			["title"],
		),
	},

	/* 消息 */
	{
		name: "nf_send",
		description:
			"给会话发消息并触发回合（POST /api/narrators/:id/messages）。queueMode 决定它正在跑时怎么处理：interrupt=立刻打断当前回合改做这条；tool=等当前工具调用结束再插入；turn=等当前整轮结束再作为下一轮（不填=接口默认）。",
		inputSchema: S(
			{
				id: { type: "string" },
				message: { type: "string", description: "消息正文，上限 10000 字符" },
				locale: { type: "string", description: "en | zh-CN" },
				queueMode: {
					type: "string",
					description: "interrupt（强制打断）| tool（工具边界插入）| turn（整轮结束后）。省略=接口默认",
				},
				priority: { type: "boolean", description: "是否优先处理" },
			},
			["id", "message"],
		),
	},
	{
		name: "nf_watch",
		description:
			"订阅会话并收集这段时间内推来的事件（消息、状态变化、工具调用）。这是看它说了什么、干了什么的唯一途径——内部 REST 没有消息历史接口。",
		inputSchema: S(
			{
				id: { type: "string" },
				seconds: { type: "number", description: "收集窗口，默认 30，最大 300" },
				types: {
					type: "array",
					items: { type: "string" },
					description: "只收这些类型；省略=全部（message/stream_event/status_change/substatus_change）",
				},
			},
			["id"],
		),
	},
	{
		name: "nf_say",
		description:
			"发消息并同时订阅、收集回复，一次拿到它说了什么。比 nf_send + nf_wait_idle + nf_watch 三步省事。",
		inputSchema: S(
			{
				id: { type: "string" },
				message: { type: "string" },
				seconds: { type: "number", description: "收集窗口，默认 60，最大 300" },
			},
			["id", "message"],
		),
	},
	{
		name: "nf_messages",
		description:
			"读会话的消息列表。detail 选 text=纯文本（默认）/ full=带工具载荷。order=asc 往新读、desc 往旧读。",
		inputSchema: S(
			{
				id: { type: "string" },
				detail: { type: "string", description: "text | full" },
				order: { type: "string", description: "asc | desc" },
				limit: { type: "number", description: "默认 50" },
				cursor: { type: "string" },
			},
			["id"],
		),
		annotations: { readOnlyHint: true },
	},
	{
		name: "nf_tool_call",
		description: "看某次工具调用的完整详情（大载荷单独取，避免整页过大）。",
		inputSchema: S({ id: { type: "string" }, toolUseId: { type: "string" } }, ["id", "toolUseId"]),
		annotations: { readOnlyHint: true },
	},

	/* 控制 */
	{
		name: "nf_stop",
		description: "打断会话当前正在跑的回合（POST /:id/interrupt）。已产出的内容保留。",
		inputSchema: S({ id: { type: "string" } }, ["id"]),
	},
	{
		name: "nf_set_model",
		description:
			"切换会话使用的模型（PATCH /:id/model）。传具体模型名，或传 inherit/跟随父 让子代理继承父会话模型。",
		inputSchema: S(
			{
				id: { type: "string" },
				model: { type: "string", description: "模型名；子代理也可传继承标记" },
			},
			["id", "model"],
		),
	},
	{
		name: "nf_set_permission",
		description:
			"切换权限模式（PATCH /:id/permission-mode），例如 readOnly / default / acceptEdits。",
		inputSchema: S({ id: { type: "string" }, permissionMode: { type: "string" } }, [
			"id",
			"permissionMode",
		]),
	},
	{
		name: "nf_retry",
		description: "重跑会话最后一次回合（POST /:id/retry）。",
		inputSchema: S({ id: { type: "string" } }, ["id"]),
	},
	{
		name: "nf_continue",
		description: "让会话继续上一回合（POST /:id/continue），用于它停下来后没有新指令的场景。",
		inputSchema: S({ id: { type: "string" }, message: { type: "string" } }, ["id"]),
	},

	/* 子代理 */
	{
		name: "nf_subagents",
		description:
			"列出某个会话派生出来的子代理（按父会话过滤）。返回每个子代理的 id、模型、状态、当前任务。",
		inputSchema: S({ parentId: { type: "string" }, limit: { type: "number" } }, ["parentId"]),
		annotations: { readOnlyHint: true },
	},
	{
		name: "nf_set_subagent_model",
		description:
			"限制某会话派子代理时能用的模型（PUT /:id/custom-traits/subagent-model-restriction）。传空数组=取消限制。",
		inputSchema: S({ id: { type: "string" }, models: { type: "array", items: { type: "string" } } }, [
			"id",
			"models",
		]),
	},

	/* 状态 */
	{
		name: "nf_status",
		description: "看会话当前任务与面板状态：是否在跑、跑到第几步、有没有待处理的东西。",
		inputSchema: S({ id: { type: "string" } }, ["id"]),
		annotations: { readOnlyHint: true },
	},
	{
		name: "nf_wait_idle",
		description: "阻塞等会话跑完当前回合（轮询其状态直到 idle 或超时）。用来替代自己写轮询循环。",
		inputSchema: S(
			{
				id: { type: "string" },
				timeout_seconds: { type: "number", description: "默认 300，最大 1800" },
				poll_seconds: { type: "number", description: "默认 2" },
			},
			["id"],
		),
		annotations: { readOnlyHint: true },
	},

	/* 工作区 */
	{
		name: "nf_workspaces",
		description:
			"列出工作区及其面板（会话）。工作区是聚合多个会话的容器，用来把一堆会话分组管理，避免列表太乱。",
		inputSchema: S({ detail: { type: "boolean", description: "true=带每个工作区的面板明细" } }),
		annotations: { readOnlyHint: true },
	},
	{
		name: "nf_workspace_get",
		description: "取单个工作区详情与面板列表。",
		inputSchema: S({ id: { type: "string" } }, ["id"]),
		annotations: { readOnlyHint: true },
	},
	{
		name: "nf_workspace_create",
		description:
			"新建工作区。tree 是 Dockview 布局的 JSON 字符串；不传则用最小空布局。建好后用 nf_workspace_add 把会话加进去。",
		inputSchema: S(
			{
				title: { type: "string" },
				tree: { type: "string", description: "布局 JSON 字符串；省略=最小空布局" },
			},
			["title"],
		),
	},
	{
		name: "nf_workspace_rename",
		description: "改工作区标题。",
		inputSchema: S({ id: { type: "string" }, title: { type: "string" } }, ["id", "title"]),
	},
	{
		name: "nf_workspace_delete",
		description: "删除工作区（只删容器，不删里面对话）。",
		inputSchema: S({ id: { type: "string" } }, ["id"]),
	},
	{
		name: "nf_workspace_add",
		description: "把会话加进工作区。一次一个 narratorId；重复添加是幂等的（已存在不会报错）。",
		inputSchema: S(
			{
				workspaceId: { type: "string" },
				narratorId: { type: "string" },
			},
			["workspaceId", "narratorId"],
		),
	},
	{
		name: "nf_workspace_remove",
		description: "把会话从工作区移出（不删会话）。",
		inputSchema: S({ workspaceId: { type: "string" }, panelId: { type: "string" } }, [
			"workspaceId",
			"panelId",
		]),
	},

	/* 派生子代理 */
	{
		name: "nf_fork",
		description:
			"从会话派生一个独立的子代理（fork）。可选从某条消息处分叉。新会话独立演进，用于并行探索。",
		inputSchema: S(
			{
				id: { type: "string", description: "源会话 id" },
				title: { type: "string", description: "新会话标题" },
				forkMessageUuid: { type: "string", description: "从哪条消息处分叉（uuid）" },
				forkMessageId: { type: "string", description: "从哪条消息处分叉（消息 id）" },
			},
			["id"],
		),
	},
	{
		name: "nf_fork_messages",
		description: "按指定消息集合派生一个新会话（只带这几条上下文）。",
		inputSchema: S(
			{
				id: { type: "string" },
				messageIds: { type: "array", items: { type: "string" } },
				title: { type: "string" },
			},
			["id", "messageIds"],
		),
	},

	/* 搜索 */
	{
		name: "nf_search",
		description: "在会话的消息历史里全文搜索（含 lazy fork 的祖先历史）。返回命中的消息片段。",
		inputSchema: S(
			{
				id: { type: "string" },
				q: { type: "string", description: "搜索词" },
				limit: { type: "number", description: "默认 60" },
			},
			["id", "q"],
		),
		annotations: { readOnlyHint: true },
	},

	/* git */
	{
		name: "nf_git",
		description:
			"会话工作区的 git 操作。action 决定子路径：status/diff/log/branches/workspace/line-stats/modifications/commit/stash-list/stash/checkout/push/fetch/reset/stage/unstage/discard/commits/ai-commit-message。写操作需要 allowWrite。",
		inputSchema: S(
			{
				id: { type: "string", description: "会话 id（决定工作区）" },
				action: { type: "string", description: "见描述里的 action 列表" },
				body: { type: "object", description: "该 action 的请求体，例如 commit 传 {message}" },
				query: { type: "object", description: "该 action 的查询参数，例如 log 传 {limit:20}" },
				sha: { type: "string", description: "commits/commits-diff 用" },
				operation: { type: "string", description: "stage|unstage|discard 直连时用" },
			},
			["id", "action"],
		),
	},

	/* 浏览器会话 */
	{
		name: "nf_browser",
		description:
			"会话的浏览器会话管理。action=list 列会话 / screenshot 取截图 / interact 交互 / ttl 改存活期 / close 关闭 / stop-tracing 停止录制。",
		inputSchema: S(
			{
				id: { type: "string", description: "会话 id" },
				action: { type: "string", description: "list|screenshot|interact|ttl|close|stop-tracing" },
				sessionId: { type: "string" },
				body: { type: "object", description: "interact / ttl 的请求体" },
			},
			["id", "action"],
		),
	},

	/* 大纲 */
	{
		name: "nf_outline",
		description:
			"大纲（outline）操作。action=spaces 列空间 / pages 列页面 / tree 取树 / search 搜索 / resolve 解析 / blocks 取块 / backlinks 反链 / history 历史。",
		inputSchema: S(
			{
				action: {
					type: "string",
					description: "spaces|pages|tree|search|resolve|blocks|backlinks|history|commits",
				},
				spaceId: { type: "string" },
				pageId: { type: "string" },
				blockId: { type: "string" },
				narratorId: { type: "string" },
				projectId: { type: "string" },
				q: { type: "string", description: "search 用" },
				query: { type: "object" },
			},
			["action"],
		),
		annotations: { readOnlyHint: true },
	},

	/* 侧边栏文件夹（服务端持久化在 user_recent_tabs，type=folder） */
	{
		name: "nf_folders",
		description:
			"列出侧边栏文件夹及其成员。文件夹是服务端持久化的（user_recent_tabs 里 type=folder 的行），不是前端本地状态。",
		inputSchema: S({}),
		annotations: { readOnlyHint: true },
	},
	{
		name: "nf_folder_create",
		description:
			"新建文件夹。必须给两个不同的 tab key（格式 type:id，例如 narrator:abc）：sourceKey 是被拖进去的会话，targetKey 是它落到的位置。文件夹会占 targetKey 的位置。",
		inputSchema: S(
			{
				sourceKey: { type: "string", description: "被拖入的 tab key，如 narrator:<会话id>" },
				targetKey: { type: "string", description: "作为落点的 tab key，必须与 sourceKey 不同" },
				title: { type: "string", description: "文件夹名" },
			},
			["sourceKey", "targetKey", "title"],
		),
	},
	{
		name: "nf_folder_update",
		description: "改文件夹的名字 / 图标 / 颜色 / 折叠时显示成员数。",
		inputSchema: S(
			{
				id: { type: "string", description: "文件夹 id" },
				title: { type: "string" },
				icon: { type: "string", description: "图标键；传 null 清除" },
				color: { type: "string", description: "颜色键；传 null 清除" },
				previewCount: { type: "number", description: "折叠时显示几个成员；null=默认" },
			},
			["id"],
		),
	},
	{
		name: "nf_folder_dissolve",
		description: "解散文件夹，成员留在原位置（不删会话）。",
		inputSchema: S({ id: { type: "string" } }, ["id"]),
	},
	{
		name: "nf_move_to_folder",
		description:
			"把会话移进/移出文件夹。folderId 传文件夹 id=加入；传 'null' 字符串=移出到顶层；省略=不改归属只调顺序。",
		inputSchema: S(
			{
				narratorId: { type: "string" },
				folderId: { type: "string", description: "文件夹 id；'null' 表示移出" },
				position: { type: "string", description: "top=置顶" },
			},
			["narratorId"],
		),
	},

	/* 模型目录 / 供应商 */
	{
		name: "nf_models",
		description:
			"模型与供应商。action=status/auto/card（/api/model-catalog/*）/ anthropic（/api/anthropic/models）/ gemini（/api/gemini/models）/ provider-models（指定 providerId）。NarraFork 没有统一的 /api/models，模型按供应商分支暴露。",
		inputSchema: S(
			{
				action: {
					type: "string",
					description: "status|auto|card|anthropic|gemini|provider-models",
				},
				providerId: { type: "string", description: "provider-models 时必填" },
				query: { type: "object" },
			},
			["action"],
		),
		annotations: { readOnlyHint: true },
	},

	/* 思考强度 */
	{
		name: "nf_reasoning_effort",
		description: "设置会话的思考强度（PATCH /api/narrators/:id/reasoning-effort）。",
		inputSchema: S(
			{
				id: { type: "string" },
				effort: {
					type: "string",
					description: "思考强度取值，例如 low/medium/high；也接受接口原样的字段名",
				},
				body: { type: "object", description: "直接给请求体时优先用它" },
			},
			["id"],
		),
	},

	/* 终端 */
	{
		name: "nf_terminal",
		description:
			"会话的终端（/api/terminals）。action=list 列 / tree 树 / create 建 / get 详情 / processes 进程 / rename 改名 / delete 删。",
		inputSchema: S(
			{
				action: { type: "string", description: "list|tree|create|get|processes|rename|delete" },
				id: { type: "string", description: "终端 id（get/processes/rename/delete 用）" },
				narratorId: { type: "string", description: "create 时绑定到哪个会话（在其工作目录里执行）" },
				name: { type: "string", description: "create/rename 的名字" },
				cols: { type: "number" },
				rows: { type: "number" },
				deviceId: { type: "string" },
				body: { type: "object", description: "rename 的请求体" },
			},
			["action"],
		),
	},

	/* 上下文与工作目录 */
	{
		name: "nf_context",
		description:
			"会话上下文与工作目录信息。action=composition 看上下文构成（GET /:id/context-composition）/ dirs 看工作目录白名单（GET /:id/whitelist-dirs）/ devices 列执行设备 / browse 浏览工作区目录。",
		inputSchema: S(
			{
				action: { type: "string", description: "composition|dirs|devices|browse" },
				id: { type: "string", description: "composition / dirs 需要会话 id" },
				query: { type: "object", description: "browse 的查询参数，例如 path" },
			},
			["action"],
		),
		annotations: { readOnlyHint: true },
	},

	/* 待答问题（AskUserQuestion 那类） */
	{
		name: "nf_questions",
		description:
			'列出需要人工处理的事项。省略 id 时跨全部会话查询（走 /api/narrators/human-attention 统一收件箱），给 id 则只看该会话。收件箱同时包含阻塞式提问、权限确认和 outline 待办——比只查 questions 表更全，是发现"哪个会话卡住了"的正确入口。拿到后：提问类用 nf_question 看选项、nf_answer 作答；权限类看 summary 决定。注意回答问题是作答，不是往消息队列发消息。',
		inputSchema: S({
			id: { type: "string", description: "会话 id；省略则跨全部会话查询统一收件箱" },
			status: {
				type: "string",
				description: "会话内查询时按状态过滤：open|answered|dismissed|withdrawn",
			},
			filter: { type: "string", description: "会话内查询时用 filter；与 status 二选一" },
			cursor: { type: "string" },
			limit: { type: "number" },
		}),
		annotations: { readOnlyHint: true },
	},
	{
		name: "nf_question",
		description:
			"取单个待处理事项的详情（含选项）。questionId 既可以是 questions 表的问题 id，也可以是 nf_questions 返回的 attentionId（形如 permission:xxx）。后者对阻塞式提问才有效——AskUserQuestion 的阻塞项不在 questions 表里，只查表会 404。",
		inputSchema: S({ id: { type: "string" }, questionId: { type: "string" } }, ["id", "questionId"]),
		annotations: { readOnlyHint: true },
	},
	{
		name: "nf_answer",
		description:
			"回答提问，让它继续跑。questionId 可以是 questions 表的问题 id，也可以是 nf_questions 返回的 attentionId（形如 permission:xxx，用于阻塞式 AskUserQuestion）。answers 是 {问题键: 答案文本} 映射，键通常用选项 header 或题目 header。阻塞式提问走 /permissions/:requestId/approve 并携带 answers。",
		inputSchema: S(
			{
				id: { type: "string" },
				questionId: { type: "string", description: "问题 id 或 attentionId（permission:xxx）" },
				answers: { type: "object", description: '形如 {"今天吃什么":"面条"}' },
				annotations: {
					type: "object",
					description: "可选，{键:{preview?,notes?}}，仅 questions 表路径支持",
				},
			},
			["id", "questionId", "answers"],
		),
	},
	{
		name: "nf_question_dismiss",
		description: "关闭/忽略一个问题（action=dismiss 或 ignore）。",
		inputSchema: S(
			{
				id: { type: "string" },
				questionId: { type: "string" },
				action: { type: "string", description: "dismiss | ignore" },
			},
			["id", "questionId", "action"],
		),
	},

	/* 状态映射 */
	{
		name: "nf_state",
		description:
			"把会话当前状态规范化成一目了然的快照：status（idle/working/waiting/archived）、是否等待人工、待答问题数、当前任务、面板待处理项。用于判断它是在跑、在等你回答、还是闲下来了。",
		inputSchema: S({ id: { type: "string" } }, ["id"]),
		annotations: { readOnlyHint: true },
	},

	/* 批量编排（面向无子代理能力的外部客户端） */
	{
		name: "nf_dispatch",
		description:
			"一次把多条任务并行派给多个会话，立即返回不等结果。这是给你这种「一次只能推进一件事、没有子代理」的客户端准备的：用一次调用换掉 N 次 nf_send，并行发生在 NarraFork 内部而不占用你的回合。每个任务可指定已有会话 id，或给 title 让它新建。返回 dispatchId，之后用 nf_collect 汇总结果。",
		inputSchema: S(
			{
				tasks: {
					type: "array",
					items: { type: "string" },
					description:
						"任务列表，每项为 JSON 字符串，形如 {\"title\":\"改前端\",\"message\":\"...\",\"model\":\"...\"}；给 id 则复用已有会话，给 title 则新建会话",
				},
				model: { type: "string", description: "默认模型，任务内省略时使用" },
				permissionMode: { type: "string", description: "新建会话时的权限模式" },
				deviceId: { type: "string", description: "新建会话时的执行设备" },
				queueMode: { type: "string", description: "interrupt | tool | turn，省略=接口默认" },
			},
			["tasks"],
		),
	},
	{
		name: "nf_collect",
		description:
			"汇总一次 nf_dispatch 里各会话的进度与结论。默认只快照当前状态（不阻塞）；给 waitSeconds 则在时限内轮询到全部结束或超时为止。用它在自己的回合里一次看完全部并行任务的进展，而不必逐个 nf_state。",
		inputSchema: S(
			{
				dispatchId: { type: "string", description: "nf_dispatch 返回的 dispatchId" },
				waitSeconds: {
					type: "number",
					description: "可选：最多等这么多秒。省略=立即返回当前快照",
				},
				pollSeconds: { type: "number", description: "轮询间隔，默认 3" },
			},
			["dispatchId"],
		),
	},

	/* 项目与设备 */
	{
		name: "nf_projects",
		description:
			"列你有权限看到的项目，创建会话时可用 projectId 绑定。普通用户只会看到自己可访问的项目。",
		inputSchema: S({ limit: { type: "number" } }),
		annotations: { readOnlyHint: true },
	},
	{
		name: "nf_devices",
		description:
			"列你创建的执行设备，创建会话时可用 deviceId 指定在哪个设备上执行。普通用户只会看到自己的设备。",
		inputSchema: S({}),
		annotations: { readOnlyHint: true },
	},

	/* 环境与资源（只读，按模块聚合） */
	{
		name: "nf_settings",
		description:
			"读 NarraFork 的配置与环境，只读不写。action=overview 看整体设置；runtime 看运行时；context-thresholds 看上下文阈值（可带 model）；search-protocols 看搜索协议；providers 看已配置的模型供应商。派活前用它确认这台 NarraFork 有哪些模型可用。",
		inputSchema: S({
			action: {
				type: "string",
				description: "overview（默认）| runtime | context-thresholds | search-protocols | providers",
			},
			model: { type: "string", description: "action=context-thresholds 时指定模型" },
		}),
		annotations: { readOnlyHint: true },
	},
	{
		name: "nf_fs",
		description:
			"只读浏览 NarraFork 所在机器的文件系统。action=browse 列目录（Windows 不传 path 时返回盘符）；preview 看文件内容预览；download-ticket 取下载凭据。不能写入、删除或改名。要看代码结构时，把文件读回来后自行解析，或让 NarraFork 的会话用它的结构化工具处理。",
		inputSchema: S({
			action: { type: "string", description: "browse（默认）| preview | download-ticket" },
			path: { type: "string", description: "绝对路径。browse 省略时 Windows 返回盘符、其它系统返回主目录" },
			showHidden: { type: "boolean", description: "browse 时是否显示隐藏项" },
			includeFiles: { type: "boolean", description: "browse 时是否连同文件一起列出（默认只列目录）" },
		}),
		annotations: { readOnlyHint: true },
	},
	{
		name: "nf_search_all",
		description:
			"全局搜索：跨越所有会话与内容找东西，可选范围（子代理/系统/工具/已归档）与时间、项目过滤。与已有的 nf_search（只在单个会话内搜）不同，这个工具不限定会话。",
		inputSchema: S(
			{
				query: { type: "string", description: "搜索词" },
				sort: { type: "string", description: "relevance（默认）| time" },
				include: {
					type: "string",
					description: "逗号分隔：subagents,system,tools,archived，扩展默认搜索范围",
				},
				projectId: { type: "string" },
				from: { type: "string", description: "起始时间" },
				to: { type: "string", description: "结束时间" },
				mine: { type: "boolean", description: "只搜自己拥有的会话" },
				limit: { type: "number", description: "返回条数，默认 20" },
			},
			["query"],
		),
		annotations: { readOnlyHint: true },
	},
	{
		name: "nf_notifications",
		description:
			"读通知中心：action=list 列通知；unread-count 看未读数。只读，不提供已读标记或删除。",
		inputSchema: S({
			action: { type: "string", description: "list（默认）| unread-count" },
			limit: { type: "number", description: "返回条数，默认 20" },
		}),
		annotations: { readOnlyHint: true },
	},
	{
		name: "nf_prompts",
		description:
			"读提示词库：action=list 列出全部提示词；get 取单条详情（需 id）。只读，不提供创建或修改。",
		inputSchema: S({
			action: { type: "string", description: "list（默认）| get" },
			id: { type: "string", description: "action=get 时必填" },
		}),
		annotations: { readOnlyHint: true },
	},
	{
		name: "nf_usage",
		description:
			"读用量与花费统计：action=stats 汇总；timeseries 时间序列；breakdown 分项；providers 按供应商；user-totals 按用户；credential-totals 按凭据；balances 看各供应商余额。用于判断还能跑多少活。",
		inputSchema: S({
			action: {
				type: "string",
				description:
					"stats（默认）| timeseries | breakdown | providers | user-totals | credential-totals | balances",
			},
			from: { type: "string", description: "起始时间（ISO 或 yyyy-mm-dd）" },
			to: { type: "string", description: "结束时间（ISO 或 yyyy-mm-dd）" },
			narratorId: { type: "string", description: "限定某个会话" },
		}),
		annotations: { readOnlyHint: true },
	},

	/* 知识、定时与例程（辅助会话使用） */
	{
		name: "nf_knowledge",
		description:
			"知识库：查集合与条目、全文搜索、看修订与关联。action=list-collections 列集合；list-entries 列条目；get-entry 取条目；search 全文搜索；revisions 看修订；graph 看关系图；tags 看标签；inbox-count 看待审数。只读，写操作请让会话自己做。",
		inputSchema: S(
			{
				action: {
					type: "string",
					description:
						"list-collections（默认）| list-entries | get-entry | search | revisions | graph | tags | inbox-count",
				},
				id: { type: "string", description: "get-entry / revisions / graph 的条目 id" },
				collectionId: { type: "string", description: "限定集合" },
				query: { type: "string", description: "action=search 的搜索词" },
				limit: { type: "number", description: "返回条数，默认 20" },
			},
			[],
		),
		annotations: { readOnlyHint: true },
	},
	{
		name: "nf_schedule",
		description:
			"定时任务与例程：action=list-tasks 列定时任务；get-task 看单个任务及其运行记录；toggle-task 启停；run-task 立即执行；list-routines 列例程；toggle-routine 启停；get-global-prompt 看全局提示词。启停与执行属写操作，需 allowWrite。",
		inputSchema: S({
			action: {
				type: "string",
				description:
					"list-tasks（默认）| get-task | toggle-task | run-task | list-routines | toggle-routine | get-global-prompt",
			},
			id: { type: "string", description: "任务或例程 id" },
			projectId: { type: "string", description: "按项目限定例程" },
			enabled: { type: "boolean", description: "toggle 时为 true 启用、false 停用" },
		}),
	},
];

/* ------------------------------ 实现 ------------------------------ */

/**
 * 批量派活的编排状态。
 *
 * 只存在进程内存里：dispatch 是「这一次编排」的临时账本，进程重启就该重来。
 * 真的需要跨重启追溯，会话本身在 NarraFork 里是持久化的，用 nf_list 找即可。
 * 加 TTL 是因为 HTTP 模式下进程长驻，不清理会无限增长。
 */
interface DispatchRecord {
	id: string;
	createdAt: number;
	/** 每个任务对应的会话 id；失败的项 id 为 null 并带 error */
	items: Array<{ label: string; narratorId: string | null; error?: string }>;
}

const DISPATCH_TTL_MS = 6 * 60 * 60 * 1000; // 6 小时
const dispatches = new Map<string, DispatchRecord>();

/** 生成一个短 id：时间戳 + 随机，够用且无需依赖 uuid */
function newDispatchId(): string {
	return `d${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** 清掉过期记录，避免 HTTP 长驻进程里无限增长 */
function pruneDispatches(): void {
	const now = Date.now();
	for (const [key, rec] of dispatches) {
		if (now - rec.createdAt > DISPATCH_TTL_MS) dispatches.delete(key);
	}
}


const TERMINAL_STATUS = new Set(["idle", "done", "error", "stopped", "failed"]);

interface NarratorRow {
	id: string;
	title?: string;
	model?: string;
	status?: string;
	type?: string;
	parentNarratorId?: string | null;
	createdAt?: string;
	[key: string]: unknown;
}

function pickNarrator(n: NarratorRow): Record<string, unknown> {
	return {
		id: n.id,
		title: n.title,
		model: n.model,
		status: n.status,
		type: n.type,
		parentNarratorId: n.parentNarratorId ?? null,
		createdAt: n.createdAt,
	};
}

/** 把 WS 推来的原始事件压成可读摘要，避免把整条事件塞给模型。 */
function summarizeEvent(ev: Record<string, unknown>): Record<string, unknown> {
	const type = String(ev.type ?? "");
	const base: Record<string, unknown> = { type };
	if (ev.status !== undefined) base.status = ev.status;
	if (ev.substatus !== undefined) base.substatus = ev.substatus;
	if (ev.model !== undefined) base.model = ev.model;
	if (ev.turnStartedAt !== undefined) base.turnStartedAt = ev.turnStartedAt;

	// message_upserted：一次可能带多条消息
	const messages = ev.messages as Record<string, unknown>[] | undefined;
	if (Array.isArray(messages)) {
		base.messages = messages.map((m) => {
			const text = typeof m.contentText === "string" && m.contentText ? m.contentText : undefined;
			return {
				id: m.id,
				role: m.role,
				...(m.cause ? {} : {}),
				...(text ? { text: text.slice(0, 4000) } : {}),
				...(typeof m.bodyRevision === "number" ? { revision: m.bodyRevision } : {}),
			};
		});
		base.cause = ev.cause;
	}

	// block_delta：流式增量的正文（assistant 实际输出的文字在这里）
	const kind = ev.kind;
	if (type === "block_delta" || type === "block_opened") {
		base.kind = kind;
		base.blockId = ev.blockId;
		if (typeof ev.text === "string") base.text = ev.text;
	}

	// 兼容旧的 message 事件形态
	const msg = ev.message as Record<string, unknown> | undefined;
	if (msg) {
		base.role = msg.role;
		const text = msg.contentText ?? msg.text;
		if (typeof text === "string") base.text = text.slice(0, 4000);
	}
	return base;
}

/** 从事件流里挑出 assistant 说出来的正文，按 blockId 拼回完整句子。 */
function assembleAssistantText(events: Record<string, unknown>[]): string {
	const byBlock = new Map<string, string>();
	for (const ev of events) {
		if (ev.kind !== "output" && ev.kind !== undefined) continue;
		const blockId = typeof ev.blockId === "string" ? ev.blockId : "";
		const text = typeof ev.text === "string" ? ev.text : "";
		if (!blockId || !text) continue;
		byBlock.set(blockId, (byBlock.get(blockId) ?? "") + text);
	}
	return [...byBlock.values()].join("\n").trim();
}

export async function callTool(name: string, args: Args, ctx: ToolCtx): Promise<ToolResult> {
	const { cfg } = ctx;
	try {
		switch (name) {
			case "nf_login": {
				// 账号密码只用于交互式登录这一条路径，用完即弃，不写盘。
				const username = optStr(args, "username") ?? "";
				const password = optStr(args, "password") ?? "";
				if (!username || !password) {
					return fail(
						"需要 username 与 password。注意：推荐在终端运行 `narrafork-mcp login` 交互式登录，不要在对话里传密码。",
					);
				}
				const r = await login(cfg, username, password);
				return ok({
					ok: r.ok,
					message: r.message,
					...(r.token ? { tokenSavedTo: cfg.tokenFile } : {}),
					...(r.mfaRequired ? { mfaRequired: true, mfaToken: r.mfaToken, methods: r.methods } : {}),
					...(r.user ? { user: r.user } : {}),
				});
			}
			case "nf_mfa_verify": {
				const method = (optStr(args, "method") ?? "totp") as "totp" | "backup_code";
				const r = await mfaVerify(cfg, str(args, "mfaToken"), str(args, "code"), method);
				return ok({
					ok: r.ok,
					message: r.message,
					...(r.token ? { tokenSavedTo: cfg.tokenFile } : {}),
				});
			}
			case "nf_ping": {
				const list = (await call(cfg, { path: "/api/narrators", query: { limit: 5 } })) as
					| unknown[]
					| { items?: unknown[] };
				const items = Array.isArray(list) ? list : (list.items ?? []);
				return ok({
					ok: true,
					baseUrl: cfg.baseUrl,
					allowWrite: cfg.allowWrite,
					narratorCountSample: items.length,
				});
			}
			case "nf_whoami": {
				return ok(await call(cfg, { path: "/api/auth/me" }));
			}

			case "nf_list": {
				// 原样映射 GET /api/narrators 支持的查询参数，不自造 workspace 过滤。
				const raw = (await call(cfg, {
					path: "/api/narrators",
					query: {
						limit: num(args, "limit", 50),
						projectId: optStr(args, "projectId"),
						status: optStr(args, "status"),
						sortBy: optStr(args, "sortBy"),
						sortOrder: optStr(args, "sortOrder"),
					},
				})) as unknown[] | { items?: NarratorRow[] };
				const items: NarratorRow[] = Array.isArray(raw) ? (raw as NarratorRow[]) : (raw.items ?? []);
				const kind = optStr(args, "kind");
				const filtered = kind
					? items.filter((n) => (n.type ?? "").toLowerCase() === kind.toLowerCase())
					: items;
				const subCount = new Map<string, number>();
				for (const n of items) {
					const p = n.parentNarratorId;
					if (p) subCount.set(p, (subCount.get(p) ?? 0) + 1);
				}
				return ok({
					count: filtered.length,
					narrators: filtered.map((n) => ({
						...pickNarrator(n),
						subagentCount: subCount.get(n.id) ?? 0,
					})),
				});
			}
			case "nf_get": {
				return ok(await call(cfg, { path: `/api/narrators/${str(args, "id")}` }));
			}

			case "nf_create": {
				const body: Record<string, unknown> = { title: str(args, "title") };
				for (const k of ["model", "systemPrompt", "permissionMode", "contextProjectId", "deviceId"]) {
					const v = optStr(args, k);
					if (v) body[k] = v;
				}
				const res = await call(cfg, { method: "POST", path: "/api/narrators", body, write: true });
				const created = res as NarratorRow;
				return ok({
					created: true,
					...pickNarrator(created),
					next: created?.id
						? `用 nf_send 给它发第一条任务：{id:"${created.id}", message:"..."}`
						: undefined,
				});
			}

			case "nf_send": {
				const id = str(args, "id");
				const body: Record<string, unknown> = { message: str(args, "message") };
				const locale = optStr(args, "locale");
				if (locale) body.locale = locale;
				const queueMode = optStr(args, "queueMode");
				if (queueMode) {
					if (!["interrupt", "tool", "turn"].includes(queueMode)) {
						return fail("queueMode 只能是 interrupt | tool | turn");
					}
					body.queueMode = queueMode;
				}
				if (args.priority === true) body.priority = true;
				const res = await call(cfg, {
					method: "POST",
					path: `/api/narrators/${id}/messages`,
					body,
					write: true,
				});
				return ok({
					accepted: true,
					queueMode: queueMode ?? "(接口默认)",
					note:
						"已受理（202）。用 nf_status 看是否 waiting/working，nf_wait_idle 等它空闲，nf_search 捞输出。",
					result: res,
				});
			}
			case "nf_watch": {
				const id = str(args, "id");
				const seconds = Math.min(num(args, "seconds", 30), 300);
				const types = arr(args, "types") ?? [
					"message_upserted",
					"block_delta",
					"status_change",
					"substatus_change",
				];
				const ws = getWs(cfg);
				await ws.subscribe([id]);
				const events = (await ws.collect(id, types, seconds * 1000)) as Record<string, unknown>[];
				const assistantText = assembleAssistantText(events);
				return ok({
					id,
					windowSeconds: seconds,
					count: events.length,
					...(assistantText ? { assistantText } : {}),
					events: events.map(summarizeEvent),
					...(events.length === 0
						? {
								hint:
									"这段时间没有推送。可能它已经跑完且没有新动作；试试加大 seconds，或先 nf_send 触发一轮再 watch。",
							}
						: {}),
				});
			}
			case "nf_say": {
				const id = str(args, "id");
				const seconds = Math.min(num(args, "seconds", 60), 300);
				const ws = getWs(cfg);
				await ws.subscribe([id]);
				const res = await call(cfg, {
					method: "POST",
					path: `/api/narrators/${id}/messages`,
					body: { message: str(args, "message") },
					write: true,
				});
				const events = (await ws.collect(
					id,
					["message_upserted", "block_delta", "status_change", "substatus_change"],
					seconds * 1000,
				)) as Record<string, unknown>[];
				const assistantText = assembleAssistantText(events);
				const lastStatus = [...events].reverse().find((e) => e.type === "status_change");
				return ok({
					accepted: true,
					id,
					windowSeconds: seconds,
					sentMessageId: (res as Record<string, unknown>)?.id,
					...(assistantText ? { assistantText } : {}),
					finalStatus: lastStatus?.status ?? null,
					eventCount: events.length,
					events: events.map(summarizeEvent),
					...(assistantText
						? {}
						: {
								hint: "没收到正文增量。可能窗口内还没开始回答：加长 seconds 或改用 nf_watch 继续观察。",
							}),
				});
			}
			case "nf_messages": {
				// 内部 REST 没有消息历史接口（实测 404）；只能走 WS。
				// 这里如实告知并给出替代，而不是返回一个假的空列表。
				return fail(
					"内部 REST 不提供消息历史（GET /api/narrators/:id/messages 实测 404）。看它说了什么请用 nf_watch（订阅并收集推送），或 nf_say（发消息并直接收回复）。",
				);
			}
			case "nf_tool_call": {
				return ok(
					await call(cfg, {
						path: `/api/narrators/${str(args, "id")}/tool-calls/${str(args, "toolUseId")}`,
					}),
				);
			}

			case "nf_stop": {
				return ok(
					await call(cfg, {
						method: "POST",
						path: `/api/narrators/${str(args, "id")}/interrupt`,
						write: true,
					}),
				);
			}
			case "nf_set_model": {
				const id = str(args, "id");
				const model = str(args, "model");
				const res = await call(cfg, {
					method: "PATCH",
					path: `/api/narrators/${id}/model`,
					body: { model },
					write: true,
				});
				return ok({ updated: true, id, model, result: res });
			}
			case "nf_set_permission": {
				const id = str(args, "id");
				const permissionMode = str(args, "permissionMode");
				const res = await call(cfg, {
					method: "PATCH",
					path: `/api/narrators/${id}/permission-mode`,
					body: { permissionMode },
					write: true,
				});
				return ok({ updated: true, id, permissionMode, result: res });
			}
			case "nf_retry": {
				return ok(
					await call(cfg, {
						method: "POST",
						path: `/api/narrators/${str(args, "id")}/retry`,
						write: true,
					}),
				);
			}
			case "nf_continue": {
				const body = optStr(args, "message");
				return ok(
					await call(cfg, {
						method: "POST",
						path: `/api/narrators/${str(args, "id")}/continue`,
						...(body ? { body: { message: body } } : {}),
						write: true,
					}),
				);
			}

			case "nf_subagents": {
				const parentId = str(args, "parentId");
				const raw = (await call(cfg, {
					path: "/api/narrators",
					query: { limit: num(args, "limit", 100) },
				})) as unknown[] | { items?: NarratorRow[] };
				const items: NarratorRow[] = Array.isArray(raw) ? (raw as NarratorRow[]) : (raw.items ?? []);
				const subs = items.filter((n) => n.parentNarratorId === parentId);
				return ok({
					parentId,
					count: subs.length,
					subagents: subs.map(pickNarrator),
				});
			}
			case "nf_set_subagent_model": {
				const id = str(args, "id");
				const models = arr(args, "models") ?? [];
				const res = await call(cfg, {
					method: "PUT",
					path: `/api/narrators/${id}/custom-traits/subagent-model-restriction`,
					body: { models },
					write: true,
				});
				return ok({ updated: true, id, models, result: res });
			}

			case "nf_status": {
				const id = str(args, "id");
				const [detail, task, panel] = await Promise.all([
					call(cfg, { path: `/api/narrators/${id}` }).catch((e) => ({ error: (e as Error).message })),
					call(cfg, { path: `/api/narrators/${id}/tasks/current` }).catch(() => null),
					call(cfg, { path: `/api/narrators/${id}/panel-state` }).catch(() => null),
				]);
				// 把最常用的几个字段提到顶层：调用方几乎总是先看 status，
				// 只给嵌套的 detail 会让人误读成 undefined。
				const d = (detail ?? {}) as Record<string, unknown>;
				const status = typeof d.status === "string" ? d.status.toLowerCase() : "unknown";
				return ok({
					id,
					title: d.title,
					status,
					substatus: d.substatus ?? [],
					isRunning: status === "working",
					waitingForHuman: status === "waiting",
					lastStopReason: d.lastStopReason,
					errorMessage: d.errorMessage,
					model: d.model,
					permissionMode: d.permissionMode,
					cwd: d.cwd,
					detail,
					currentTask: task,
					panelState: panel,
				});
			}
			case "nf_wait_idle": {
				const timeout = Math.min(num(args, "timeout_seconds", 300), 1800) * 1000;
				const poll = Math.max(500, num(args, "poll_seconds", 2) * 1000);
				const res = await waitIdle(cfg, str(args, "id"), timeout, poll);
				return ok(res);
			}

			case "nf_workspaces": {
				const raw = (await call(cfg, { path: "/api/workspaces" })) as unknown;
				const rows = (
					Array.isArray(raw) ? raw : ((raw as { items?: unknown[] }).items ?? [])
				) as Record<string, unknown>[];
				if (!args.detail) {
					return ok({
						count: rows.length,
						workspaces: rows.map((w) => ({
							id: w.id,
							title: w.title,
							updatedAt: w.updatedAt,
						})),
					});
				}
				const detailed: Record<string, unknown>[] = [];
				for (const w of rows) {
					const id = String(w.id);
					const panels = (await call(cfg, { path: `/api/workspaces/${id}/panels` }).catch(
						() => [],
					)) as unknown;
					const list = (
						Array.isArray(panels) ? panels : ((panels as { panels?: unknown[] }).panels ?? [])
					) as Record<string, unknown>[];
					detailed.push({
						id,
						title: w.title,
						panelCount: list.length,
						panels: list.map((p) => ({
							id: p.id,
							kind: p.kind,
							narratorId: p.narratorId ?? null,
						})),
					});
				}
				return ok({ count: detailed.length, workspaces: detailed });
			}
			case "nf_workspace_get": {
				const id = str(args, "id");
				const [ws, panels] = await Promise.all([
					call(cfg, { path: `/api/workspaces/${id}` }),
					call(cfg, { path: `/api/workspaces/${id}/panels` }).catch(() => []),
				]);
				return ok({ workspace: ws, panels });
			}
			case "nf_workspace_create": {
				const body: Record<string, unknown> = {
					// 最小可用 Dockview 布局；不传就自己造一个
					tree: optStr(args, "tree") ?? JSON.stringify({ grid: { root: {} } }),
				};
				const title = optStr(args, "title");
				if (title) body.title = title;
				const res = await call(cfg, {
					method: "POST",
					path: "/api/workspaces",
					body,
					write: true,
				});
				const created = res as Record<string, unknown>;
				return ok({
					created: true,
					id: created?.id,
					title: created?.title,
					next: created?.id
						? `用 nf_workspace_add 把会话加进去：{workspaceId:"${created.id}", narratorId:"..."}`
						: undefined,
				});
			}
			case "nf_workspace_rename": {
				const res = await call(cfg, {
					method: "PATCH",
					path: `/api/workspaces/${str(args, "id")}`,
					body: { title: str(args, "title") },
					write: true,
				});
				return ok({ updated: true, result: res });
			}
			case "nf_workspace_delete": {
				const res = await call(cfg, {
					method: "DELETE",
					path: `/api/workspaces/${str(args, "id")}`,
					write: true,
				});
				return ok({ deleted: true, result: res });
			}
			case "nf_workspace_add": {
				const wsId = str(args, "workspaceId");
				const res = await call(cfg, {
					method: "POST",
					path: `/api/workspaces/${wsId}/panels`,
					body: { kind: "narrator", narratorId: str(args, "narratorId") },
					write: true,
				});
				return ok({ added: true, result: res });
			}
			case "nf_workspace_remove": {
				const wsId = str(args, "workspaceId");
				const res = await call(cfg, {
					method: "DELETE",
					path: `/api/workspaces/${wsId}/panels/${str(args, "panelId")}`,
					write: true,
				});
				return ok({ removed: true, result: res });
			}

			case "nf_fork": {
				// 实测：POST /:id/fork 要求 forkMessageId 或 forkMessageUuid，不能空体
				const body: Record<string, unknown> = {};
				const title = optStr(args, "title");
				if (title) body.title = title;
				const from = optStr(args, "forkMessageUuid");
				if (from) body.forkMessageUuid = from;
				const fromId = optStr(args, "forkMessageId");
				if (fromId) body.forkMessageId = fromId;
				if (!from && !fromId) {
					return fail(
						"fork 需要一个分叉点：给 forkMessageUuid（消息 uuid）或 forkMessageId。可以先用 nf_search 找到某条消息拿到 id。",
					);
				}
				const res = await call(cfg, {
					method: "POST",
					path: `/api/narrators/${str(args, "id")}/fork`,
					body,
					write: true,
				});
				const created = res as NarratorRow;
				return ok({
					forked: true,
					...pickNarrator(created),
					next: created?.id ? `用 nf_say 给它派任务：{id:"${created.id}"}` : undefined,
				});
			}
			case "nf_fork_messages": {
				const ids = arr(args, "messageIds") ?? [];
				if (ids.length === 0) return fail("messageIds 不能为空");
				const body: Record<string, unknown> = { messageIds: ids };
				const title = optStr(args, "title");
				if (title) body.title = title;
				const res = await call(cfg, {
					method: "POST",
					path: `/api/narrators/${str(args, "id")}/fork-messages`,
					body,
					write: true,
				});
				return ok({ forked: true, ...pickNarrator(res as NarratorRow) });
			}

			case "nf_search": {
				return ok(
					await call(cfg, {
						path: `/api/narrators/${str(args, "id")}/search`,
						query: { q: str(args, "q"), limit: num(args, "limit", 60) },
					}),
				);
			}

			case "nf_git": {
				const id = str(args, "id");
				const action = str(args, "action");
				const body = (args.body as Record<string, unknown>) ?? undefined;
				const query = (args.query as Record<string, string | number>) ?? undefined;
				const WRITE_ACTIONS = new Set([
					"commit",
					"stash",
					"checkout",
					"push",
					"fetch",
					"reset",
					"stage",
					"unstage",
					"discard",
					"ai-commit-message",
				]);
				const READ_ACTIONS = new Set([
					"workspace",
					"status",
					"line-stats",
					"modifications",
					"diff",
					"stash-list",
					"log",
					"branches",
				]);
				let path: string;
				if (action === "commits" || action === "commits-diff") {
					const sha = str(args, "sha");
					path = `/api/narrators/${id}/git/commits/${sha}${action === "commits-diff" ? "/diff" : ""}`;
				} else if (action === "stage" || action === "unstage" || action === "discard") {
					path = `/api/narrators/${id}/git/${action}`;
				} else {
					path = `/api/narrators/${id}/git/${action}`;
				}
				const isWrite = WRITE_ACTIONS.has(action);
				if (
					!isWrite &&
					!READ_ACTIONS.has(action) &&
					action !== "commits" &&
					action !== "commits-diff"
				) {
					return fail(
						`未知 action：${action}。可用：${[...READ_ACTIONS, ...WRITE_ACTIONS, "commits", "commits-diff"].join(", ")}`,
					);
				}
				const res = await call(cfg, {
					method: isWrite ? "POST" : "GET",
					path,
					...(body ? { body } : {}),
					...(query ? { query } : {}),
					write: isWrite,
				});
				return ok(res);
			}

			case "nf_browser": {
				const id = str(args, "id");
				const action = str(args, "action");
				const base = `/api/narrators/${id}/browser-sessions`;
				switch (action) {
					case "list":
						return ok(await call(cfg, { path: base }));
					case "screenshot": {
						const sid = str(args, "sessionId");
						return ok(await call(cfg, { path: `${base}/${sid}/screenshot` }));
					}
					case "interact": {
						const sid = str(args, "sessionId");
						return ok(
							await call(cfg, {
								method: "POST",
								path: `${base}/${sid}/interact`,
								body: (args.body as Record<string, unknown>) ?? {},
								write: true,
							}),
						);
					}
					case "ttl": {
						const sid = str(args, "sessionId");
						return ok(
							await call(cfg, {
								method: "PATCH",
								path: `${base}/${sid}/ttl`,
								body: (args.body as Record<string, unknown>) ?? {},
								write: true,
							}),
						);
					}
					case "close": {
						const sid = str(args, "sessionId");
						return ok(await call(cfg, { method: "DELETE", path: `${base}/${sid}`, write: true }));
					}
					case "stop-tracing": {
						const sid = str(args, "sessionId");
						return ok(
							await call(cfg, {
								method: "POST",
								path: `${base}/${sid}/stop-tracing`,
								write: true,
							}),
						);
					}
					default:
						return fail("action 只能是 list|screenshot|interact|ttl|close|stop-tracing");
				}
			}

			case "nf_outline": {
				const action = str(args, "action");
				const query = (args.query as Record<string, string | number>) ?? undefined;
				switch (action) {
					case "spaces":
						return ok(await call(cfg, { path: "/api/outline/spaces" }));
					case "pages": {
						const sid = str(args, "spaceId");
						return ok(
							await call(cfg, { path: `/api/outline/spaces/${sid}/pages`, ...(query ? { query } : {}) }),
						);
					}
					case "tree":
						return ok(await call(cfg, { path: "/api/outline/tree", ...(query ? { query } : {}) }));
					case "search": {
						const q = optStr(args, "q");
						if (!q) return fail("search 需要 q");
						return ok(await call(cfg, { path: "/api/outline/search", query: { q } }));
					}
					case "resolve": {
						const q = optStr(args, "q");
						return ok(await call(cfg, { path: "/api/outline/resolve", ...(q ? { query: { q } } : {}) }));
					}
					case "blocks": {
						const sid = str(args, "spaceId");
						const bid = str(args, "blockId");
						return ok(await call(cfg, { path: `/api/outline/spaces/${sid}/blocks/${bid}` }));
					}
					case "backlinks": {
						const sid = str(args, "spaceId");
						const bid = str(args, "blockId");
						return ok(
							await call(cfg, {
								path: `/api/outline/spaces/${sid}/blocks/${bid}/backlinks`,
							}),
						);
					}
					case "history": {
						const sid = str(args, "spaceId");
						const bid = str(args, "blockId");
						return ok(await call(cfg, { path: `/api/outline/spaces/${sid}/blocks/${bid}/history` }));
					}
					default:
						return fail("action 只能是 spaces|pages|tree|search|resolve|blocks|backlinks|history");
				}
			}

			case "nf_folders": {
				// 文件夹就是 user_recent_tabs 里 type=folder 的行，成员靠 folderId 归属。
				// 两个 section 都要读：projects 与 work 各自独立。
				const rows: Record<string, unknown>[] = [];
				for (const section of ["projects", "work"]) {
					const raw = (await call(cfg, {
						path: "/api/user-preferences/recent-tabs",
						query: { section, limit: 50 },
					})) as unknown;
					const items = (
						Array.isArray(raw) ? raw : ((raw as { items?: unknown[] }).items ?? [])
					) as Record<string, unknown>[];
					for (const it of items) rows.push({ ...it, __section: section });
				}
				const folders = rows.filter((r) => r.type === "folder");
				const members = new Map<string, { key: string; title: string }[]>();
				for (const r of rows) {
					const fid = typeof r.folderId === "string" ? r.folderId : null;
					if (!fid) continue;
					const key = `${String(r.type)}:${String(r.entityId)}`;
					const list = members.get(fid) ?? [];
					list.push({ key, title: String(r.title ?? "") });
					members.set(fid, list);
				}
				return ok({
					count: folders.length,
					folders: folders.map((f) => {
						const id = String(f.entityId);
						return {
							id,
							title: f.title,
							section: f.__section,
							icon: f.folderIcon ?? null,
							color: f.folderColor ?? null,
							previewCount: f.folderPreviewCount ?? null,
							members: members.get(id) ?? [],
						};
					}),
				});
			}
			case "nf_folder_create": {
				const res = await call(cfg, {
					method: "POST",
					path: "/api/user-preferences/recent-tabs/folders",
					body: {
						sourceKey: str(args, "sourceKey"),
						targetKey: str(args, "targetKey"),
						title: str(args, "title"),
					},
					write: true,
				});
				return ok({ created: true, result: res });
			}
			case "nf_folder_update": {
				const body: Record<string, unknown> = {};
				const title = optStr(args, "title");
				if (title) body.title = title;
				if ("icon" in args) body.icon = args.icon === null ? null : args.icon;
				if ("color" in args) body.color = args.color === null ? null : args.color;
				if ("previewCount" in args) {
					body.previewCount = args.previewCount === null ? null : args.previewCount;
				}
				if (Object.keys(body).length === 0) {
					return fail("至少给一个要改的字段：title / icon / color / previewCount");
				}
				const res = await call(cfg, {
					method: "PATCH",
					path: `/api/user-preferences/recent-tabs/folders/${str(args, "id")}`,
					body,
					write: true,
				});
				return ok({ updated: true, result: res });
			}
			case "nf_folder_dissolve": {
				const res = await call(cfg, {
					method: "POST",
					path: `/api/user-preferences/recent-tabs/folders/${str(args, "id")}/dissolve`,
					write: true,
				});
				return ok({ dissolved: true, result: res });
			}
			case "nf_move_to_folder": {
				const narratorId = str(args, "narratorId");
				const body: Record<string, unknown> = { key: `narrator:${narratorId}` };
				const raw = optStr(args, "folderId");
				if (raw !== undefined) body.folderId = raw === "null" ? null : raw;
				const pos = optStr(args, "position");
				if (pos === "top") body.position = "top";
				const res = await call(cfg, {
					method: "PATCH",
					path: "/api/user-preferences/recent-tabs/move",
					body,
					write: true,
				});
				return ok({ moved: true, key: body.key, folderId: body.folderId ?? "(不变)", result: res });
			}

			case "nf_models": {
				const action = str(args, "action");
				const query = (args.query as Record<string, string | number>) ?? undefined;
				switch (action) {
					case "status":
						return ok(await call(cfg, { path: "/api/model-catalog/status" }));
					case "auto":
						return ok(await call(cfg, { path: "/api/model-catalog/auto" }));
					case "card":
						return ok(await call(cfg, { path: "/api/model-catalog/card" }));
					case "list":
						return ok(await call(cfg, { path: "/api/anthropic/models", ...(query ? { query } : {}) }));
					case "anthropic":
						return ok(await call(cfg, { path: "/api/anthropic/models", ...(query ? { query } : {}) }));
					case "gemini":
						return ok(await call(cfg, { path: "/api/gemini/models", ...(query ? { query } : {}) }));
					case "provider-models": {
						const pid = str(args, "providerId");
						return ok(await call(cfg, { path: `/api/anthropic/providers/${pid}/models` }));
					}
					default:
						return fail("action 只能是 status|auto|card|list|anthropic|gemini|provider-models");
				}
			}
			case "nf_reasoning_effort": {
				const body =
					(args.body as Record<string, unknown>) ??
					(args.effort !== undefined ? { reasoningEffort: args.effort } : undefined);
				if (!body) return fail("需要 effort 或 body");
				const res = await call(cfg, {
					method: "PATCH",
					path: `/api/narrators/${str(args, "id")}/reasoning-effort`,
					body,
					write: true,
				});
				return ok({ updated: true, result: res });
			}

			case "nf_terminal": {
				const action = str(args, "action");
				const base = "/api/terminals";
				const tid = optStr(args, "id");
				switch (action) {
					case "list":
						return ok(await call(cfg, { path: base }));
					case "tree":
						return ok(await call(cfg, { path: `${base}/tree` }));
					case "create": {
						const body: Record<string, unknown> = {};
						for (const k of ["narratorId", "name", "deviceId"]) {
							const v = optStr(args, k);
							if (v) body[k] = v;
						}
						if (args.cols !== undefined) body.cols = num(args, "cols");
						if (args.rows !== undefined) body.rows = num(args, "rows");
						return ok(await call(cfg, { method: "POST", path: base, body, write: true }));
					}
					case "get":
						if (!tid) return fail("get 需要 id");
						return ok(await call(cfg, { path: `${base}/${tid}` }));
					case "processes":
						if (!tid) return fail("processes 需要 id");
						return ok(await call(cfg, { path: `${base}/${tid}/processes` }));
					case "rename":
						if (!tid) return fail("rename 需要 id");
						return ok(
							await call(cfg, {
								method: "PATCH",
								path: `${base}/${tid}`,
								body: (args.body as Record<string, unknown>) ?? { name: str(args, "name") },
								write: true,
							}),
						);
					case "delete":
						if (!tid) return fail("delete 需要 id");
						return ok(await call(cfg, { method: "DELETE", path: `${base}/${tid}`, write: true }));
					default:
						return fail("action 只能是 list|tree|create|get|processes|rename|delete");
				}
			}

			case "nf_context": {
				const action = str(args, "action");
				const query = (args.query as Record<string, string | number>) ?? undefined;
				switch (action) {
					case "composition": {
						const id = str(args, "id");
						return ok(await call(cfg, { path: `/api/narrators/${id}/context-composition` }));
					}
					case "dirs": {
						const id = str(args, "id");
						return ok(await call(cfg, { path: `/api/narrators/${id}/whitelist-dirs` }));
					}
					case "devices":
						return ok(await call(cfg, { path: "/api/narrators/workspace-devices" }));
					case "browse":
						return ok(
							await call(cfg, {
								path: "/api/narrators/workspace-directory-browse",
								...(query ? { query } : {}),
							}),
						);
					default:
						return fail("action 只能是 composition|dirs|devices|browse");
				}
			}

			case "nf_questions": {
				const id = optStr(args, "id");
				// 不传 id：走统一收件箱。这是发现"有会话卡住"的唯一可靠入口——
				// 只查 questions 表会漏掉阻塞式提问（它们记在 human-attention 的
				// permission 来源下），表现为"界面在等，工具却报没有问题"。
				if (!id) {
					const page = (await call(cfg, {
						path: "/api/narrators/human-attention",
						query: { cursor: optStr(args, "cursor"), limit: optNum(args, "limit") },
					})) as { items?: Record<string, unknown>[]; nextCursor?: string | null };
					const items = page.items ?? [];
					const blocking = items.filter((i) => i.blocking === true).length;
					return ok({
						scope: "all",
						count: items.length,
						blockingCount: blocking,
						nextCursor: page.nextCursor ?? null,
						items: items.map((i) => ({
							narratorId: i.narratorId,
							narratorTitle: i.narratorTitle,
							// attentionId 是作答/处理时要回传的标识
							attentionId: i.id,
							source: i.source,
							kind: i.kind,
							blocking: i.blocking,
							canAct: i.canAct,
							toolName: i.toolName,
							summary: typeof i.summary === "string" ? i.summary.slice(0, 400) : i.summary,
							createdAt: i.createdAt,
						})),
						hint:
							items.length > 0
								? `有 ${blocking} 项阻塞中。source=questions 的用 nf_question + nf_answer 处理；source=permission 的看 summary 判断。`
								: "当前没有等待人工处理的事项。",
					});
				}
				const query: Record<string, string | number | undefined> = {
					cursor: optStr(args, "cursor"),
					limit: optNum(args, "limit"),
				};
				const filter = optStr(args, "filter");
				const status = optStr(args, "status");
				if (filter) query.filter = filter;
				else if (status) query.status = status;
				return ok(await call(cfg, { path: `/api/narrators/${id}/questions`, query }));
			}
			case "nf_question": {
				const questionId = str(args, "questionId");
				// 阻塞式提问（AskUserQuestion）不在 questions 表里，只存在运行时内存中，
				// 必须走 human-attention 单项接口，否则会 404。
				if (questionId.includes(":")) {
					const detail = (await call(cfg, {
						path: `/api/narrators/human-attention/${encodeURIComponent(questionId)}`,
					})) as { item?: Record<string, unknown>; permission?: Record<string, unknown> };
					const input = detail.permission?.inputJson as
						| { questions?: Record<string, unknown>[] }
						| undefined;
					const questions = input?.questions ?? [];
					return ok({
						attentionId: questionId,
						narratorId: detail.item?.narratorId,
						narratorTitle: detail.item?.narratorTitle,
						kind: detail.item?.kind,
						toolName: detail.item?.toolName,
						canAct: detail.item?.canAct,
						// 把题目与选项摊平，调用方不必再解开 inputJson 的嵌套
						questions: questions.map((q, i) => ({
							index: i,
							header: q.header,
							description: q.description,
							multiSelect: q.multiSelect ?? false,
							options: Array.isArray(q.options)
								? (q.options as Record<string, unknown>[]).map((o) => ({
										header: o.header,
										description: o.description,
									}))
								: [],
						})),
						raw: input,
					});
				}
				return ok(
					await call(cfg, {
						path: `/api/narrators/${str(args, "id")}/questions/${questionId}`,
					}),
				);
			}
			case "nf_answer": {
				const answers = (args.answers as Record<string, string>) ?? {};
				const questionId = str(args, "questionId");
				// 阻塞式提问：不在 questions 表里，走权限决议接口，answers 一并带上。
				// requestId 就是 attentionId 去掉 "permission:" 前缀的部分。
				if (questionId.includes(":")) {
					const requestId = questionId.slice(questionId.indexOf(":") + 1);
					const res = await call(cfg, {
						method: "POST",
						path: `/api/narrators/permissions/${encodeURIComponent(requestId)}/approve`,
						body: { decision: "allow", answers },
						write: true,
					});
					return ok({ answered: true, via: "permissions/approve", requestId, result: res });
				}
				const body: Record<string, unknown> = { answers };
				if (args.annotations && typeof args.annotations === "object") {
					body.annotations = args.annotations;
				}
				const res = await call(cfg, {
					method: "POST",
					path: `/api/narrators/${str(args, "id")}/questions/${questionId}/answer`,
					body,
					write: true,
				});
				return ok({ answered: true, via: "questions/answer", result: res });
			}
			case "nf_question_dismiss": {
				const action = str(args, "action");
				if (action !== "dismiss" && action !== "ignore") {
					return fail("action 只能是 dismiss 或 ignore");
				}
				const res = await call(cfg, {
					method: "POST",
					path: `/api/narrators/${str(args, "id")}/questions/${str(args, "questionId")}/${action}`,
					body: {},
					write: true,
				});
				return ok({ [action]: true, result: res });
			}

			case "nf_state": {
				const id = str(args, "id");
				// 三路并发：会话详情、当前任务、面板状态；问题数单独查，失败不影响主体
				const [detail, task, panel, questions] = await Promise.all([
					call(cfg, { path: `/api/narrators/${id}` }).catch((e) => ({ error: (e as Error).message })),
					call(cfg, { path: `/api/narrators/${id}/tasks/current` }).catch(() => null),
					call(cfg, { path: `/api/narrators/${id}/panel-state` }).catch(() => null),
					call(cfg, {
						path: `/api/narrators/${id}/questions`,
						query: { status: "open", limit: 20 },
					}).catch(() => null),
				]);
				const d = detail as Record<string, unknown>;
				const status = String(d?.status ?? "unknown").toLowerCase();
				const q = questions as { items?: unknown[]; openCount?: number } | null;
				const openCount = typeof q?.openCount === "number" ? q.openCount : (q?.items?.length ?? 0);
				// waiting 不等于"在等你回答问题"：会话也可能在等外部动作、等权限确认、
				// 或者仅仅是上一轮结束后的残留状态。只有确实存在待答问题时才算等人。
				const hasQuestions = openCount > 0;
				const waitingForHuman = hasQuestions;
				// 说不清在等什么时如实说明，不要编一个原因让人按错误方向处理
				const waitingReason = hasQuestions
					? `有 ${openCount} 个待答问题，用 nf_questions 查看、nf_answer 作答`
					: status === "waiting"
						? "状态为 waiting 但没有待答问题：可能在等外部动作/权限确认，或为残留状态。可用 nf_status 看 currentTask 与 panelState"
						: undefined;
				return ok({
					id,
					title: d?.title,
					status,
					// 这四项直接对应界面上的观感
					isRunning: status === "working",
					waitingForHuman,
					waitingReason,
					openQuestionCount: openCount,
					archived: status === "archived",
					statusLabel:
						status === "waiting"
							? hasQuestions
								? "等待中（有问题是待你回答）"
								: "等待中（无待答问题，原因见 waitingReason）"
							: status === "working"
								? "在跑"
								: status === "idle"
									? "空闲"
									: status,
					model: d?.model,
					currentTask: task,
					panelState: panel,
					openQuestions: q?.items ?? [],
				});
			}

			case "nf_projects": {
				// 项目列表直接返回数组，按 limit 在本地截断；不传 limit 则全量返回。
				const limit = optNum(args, "limit");
				const projects = await call(cfg, { path: "/api/projects" });
				if (Array.isArray(projects) && limit !== undefined && limit > 0) {
					return ok(projects.slice(0, limit));
				}
				return ok(projects);
			}
			case "nf_devices": {
				// 设备接口不分页，非管理员只会拿到自己创建的设备。
				return ok(await call(cfg, { path: "/api/devices" }));
			}

			case "nf_settings": {
				const action = optStr(args, "action") ?? "overview";
				switch (action) {
					case "overview":
						return ok(await call(cfg, { path: "/api/settings" }));
					case "runtime":
						return ok(await call(cfg, { path: "/api/settings/runtime" }));
					case "context-thresholds":
						return ok(
							await call(cfg, {
								path: "/api/settings/context-thresholds",
								query: { model: optStr(args, "model") },
							}),
						);
					case "search-protocols":
						return ok(await call(cfg, { path: "/api/settings/search/protocols" }));
					case "providers":
						// providers/export 需要管理员；普通用户退回用模型目录看可用供应商
						return ok(
							await call(cfg, { path: "/api/model-catalog/status" }).catch(() =>
								call(cfg, { path: "/api/model-catalog/auto" }),
							),
						);
					default:
						return fail(
							`不认识的 action：${action}。可用：overview | runtime | context-thresholds | search-protocols | providers`,
						);
				}
			}

			case "nf_fs": {
				const action = optStr(args, "action") ?? "browse";
				switch (action) {
					case "browse":
						return ok(
							await call(cfg, {
								path: "/api/fs/browse",
								query: {
									path: optStr(args, "path"),
									showHidden: args["showHidden"] ? "1" : undefined,
									includeFiles: args["includeFiles"] ? "1" : undefined,
								},
							}),
						);
					case "preview":
						return ok(
							await call(cfg, {
								path: "/api/fs/preview",
								query: { path: str(args, "path") },
							}),
						);
					case "download-ticket":
						// 只取凭据，不代下载：远程客户端拿不到本机 cookie
						return ok(
							await call(cfg, {
								method: "POST",
								path: "/api/fs/download-ticket",
								body: { path: str(args, "path") },
								write: true,
							}),
						);
					default:
						return fail(`不认识的 action：${action}。可用：browse | preview | download-ticket`);
				}
			}

			case "nf_search_all": {
				return ok(
					await call(cfg, {
						path: "/api/search",
						query: {
							q: str(args, "query"),
							sort: optStr(args, "sort"),
							include: optStr(args, "include"),
							projectId: optStr(args, "projectId"),
							from: optStr(args, "from"),
							to: optStr(args, "to"),
							mine: args["mine"] ? "1" : undefined,
							limit: num(args, "limit", 20),
						},
					}),
				);
			}

			case "nf_notifications": {
				const action = optStr(args, "action") ?? "list";
				if (action === "unread-count") {
					return ok(await call(cfg, { path: "/api/notifications/unread-count" }));
				}
				if (action === "list") {
					return ok(
						await call(cfg, {
							path: "/api/notifications",
							query: { limit: num(args, "limit", 20) },
						}),
					);
				}
				return fail(`不认识的 action：${action}。可用：list | unread-count`);
			}

			case "nf_prompts": {
				const action = optStr(args, "action") ?? "list";
				if (action === "list") return ok(await call(cfg, { path: "/api/prompt-library" }));
				if (action === "get") {
					return ok(await call(cfg, { path: `/api/prompt-library/${str(args, "id")}` }));
				}
				return fail(`不认识的 action：${action}。可用：list | get`);
			}

			case "nf_usage": {
				const action = optStr(args, "action") ?? "stats";
				const range = {
					from: optStr(args, "from"),
					to: optStr(args, "to"),
					narratorId: optStr(args, "narratorId"),
				};
				switch (action) {
					case "stats":
						return ok(await call(cfg, { path: "/api/usage-history/stats", query: range }));
					case "timeseries":
						return ok(await call(cfg, { path: "/api/usage-history/timeseries", query: range }));
					case "breakdown":
						return ok(await call(cfg, { path: "/api/usage-history/breakdown", query: range }));
					case "providers":
						return ok(await call(cfg, { path: "/api/usage-history/providers", query: range }));
					case "user-totals":
						return ok(await call(cfg, { path: "/api/usage-history/user-totals", query: range }));
					case "credential-totals":
						return ok(
							await call(cfg, { path: "/api/usage-history/credential-totals", query: range }),
						);
					case "balances":
						return ok(await call(cfg, { path: "/api/provider-balances" }));
					default:
						return fail(
							`不认识的 action：${action}。可用：stats | timeseries | breakdown | providers | user-totals | credential-totals | balances`,
						);
				}
			}

			case "nf_knowledge": {
				const action = optStr(args, "action") ?? "list-collections";
				const limit = num(args, "limit", 20);
				const collectionId = optStr(args, "collectionId");
				switch (action) {
					case "list-collections":
						return ok(
							await call(cfg, { path: "/api/knowledge/collections", query: { limit } }),
						);
					case "list-entries":
						return ok(
							await call(cfg, {
								path: "/api/knowledge/entries",
								query: { collectionId, limit },
							}),
						);
					case "get-entry":
						return ok(await call(cfg, { path: `/api/knowledge/entries/${str(args, "id")}` }));
					case "search":
						return ok(
							await call(cfg, {
								path: "/api/knowledge/search",
								query: { q: str(args, "query"), collectionId, limit },
							}),
						);
					case "revisions":
						return ok(
							await call(cfg, {
								path: `/api/knowledge/entries/${str(args, "id")}/revisions`,
								query: { limit },
							}),
						);
					case "graph":
						return ok(
							await call(cfg, { path: `/api/knowledge/entries/${str(args, "id")}/graph` }),
						);
					case "tags":
						return ok(await call(cfg, { path: "/api/knowledge/tags" }));
					case "inbox-count":
						return ok(await call(cfg, { path: "/api/knowledge/review-inbox/count" }));
					default:
						return fail(
							`不认识的 action：${action}。可用：list-collections | list-entries | get-entry | search | revisions | graph | tags | inbox-count`,
						);
				}
			}

			case "nf_schedule": {
				const action = optStr(args, "action") ?? "list-tasks";
				switch (action) {
					case "list-tasks":
						return ok(await call(cfg, { path: "/api/scheduled-tasks" }));
					case "get-task": {
						const id = str(args, "id");
						// 任务详情与运行记录一起给，省一次调用
						const [task, runs] = await Promise.all([
							call(cfg, { path: `/api/scheduled-tasks/${id}` }),
							call(cfg, { path: `/api/scheduled-tasks/${id}/runs` }).catch(() => null),
						]);
						return ok({ task, runs });
					}
					case "toggle-task":
						return ok(
							await call(cfg, {
								method: "POST",
								path: `/api/scheduled-tasks/${str(args, "id")}/toggle`,
								body: { enabled: args["enabled"] !== false },
								write: true,
							}),
						);
					case "run-task":
						return ok(
							await call(cfg, {
								method: "POST",
								path: `/api/scheduled-tasks/${str(args, "id")}/run`,
								write: true,
							}),
						);
					case "list-routines": {
						const projectId = optStr(args, "projectId");
						return ok(
							await call(cfg, {
								path: projectId ? `/api/routines/project/${projectId}` : "/api/routines",
							}),
						);
					}
					case "toggle-routine": {
						const projectId = optStr(args, "projectId");
						const id = str(args, "id");
						return ok(
							await call(cfg, {
								method: "POST",
								path: projectId
									? `/api/routines/project/${projectId}/${id}/toggle`
									: `/api/routines/${id}/toggle`,
								body: { enabled: args["enabled"] !== false },
								write: true,
							}),
						);
					}
					case "get-global-prompt":
						return ok(await call(cfg, { path: "/api/routines/global-prompt" }));
					default:
						return fail(
							`不认识的 action：${action}。可用：list-tasks | get-task | toggle-task | run-task | list-routines | toggle-routine | get-global-prompt`,
						);
				}
			}

			case "nf_dispatch": {
				pruneDispatches();
				const rawTasks = arr(args, "tasks");
				if (!rawTasks?.length) return fail("tasks 不能为空");
				const defaultModel = optStr(args, "model");
				const permissionMode = optStr(args, "permissionMode");
				const deviceId = optStr(args, "deviceId");
				const queueMode = optStr(args, "queueMode");
				if (queueMode && !["interrupt", "tool", "turn"].includes(queueMode)) {
					return fail("queueMode 只能是 interrupt | tool | turn");
				}

				// 每项是 JSON 字符串，解析失败就整批拒绝——避免"派了一半才发现格式错"
				const parsed: Array<Record<string, unknown>> = [];
				for (const [i, raw] of rawTasks.entries()) {
					let item: unknown;
					try {
						item = JSON.parse(raw);
					} catch {
						return fail(`tasks[${i}] 不是合法 JSON：${raw.slice(0, 80)}`);
					}
					if (!item || typeof item !== "object" || Array.isArray(item)) {
						return fail(`tasks[${i}] 必须是对象`);
					}
					const obj = item as Record<string, unknown>;
					if (!obj.id && !obj.title) return fail(`tasks[${i}] 必须给 id 或 title`);
					if (!obj.message) return fail(`tasks[${i}] 缺少 message`);
					parsed.push(obj);
				}

				const record: DispatchRecord = {
					id: newDispatchId(),
					createdAt: Date.now(),
					items: [],
				};

				// 先建会话（若需要），再并发发消息。两阶段是为了让新建的会话
				// 拿到 id 之后再发，且单个失败不拖垮整批。
				await Promise.all(
					parsed.map(async (obj, i) => {
						const label = String(obj.title ?? obj.id ?? `task-${i}`);
						try {
							let narratorId = typeof obj.id === "string" ? obj.id : null;
							if (!narratorId) {
								const body: Record<string, unknown> = { title: String(obj.title) };
								// 任务级覆盖优先于批次默认
								const model = typeof obj.model === "string" ? obj.model : defaultModel;
								if (model) body.model = model;
								const pm =
									typeof obj.permissionMode === "string" ? obj.permissionMode : permissionMode;
								if (pm) body.permissionMode = pm;
								const dev = typeof obj.deviceId === "string" ? obj.deviceId : deviceId;
								if (dev) body.deviceId = dev;
								const created = (await call(cfg, {
									method: "POST",
									path: "/api/narrators",
									body,
									write: true,
								})) as NarratorRow;
								narratorId = created?.id ?? null;
								if (!narratorId) throw new Error("创建会话未返回 id");
							}
							const sendBody: Record<string, unknown> = { message: String(obj.message) };
							if (queueMode) sendBody.queueMode = queueMode;
							await call(cfg, {
								method: "POST",
								path: `/api/narrators/${narratorId}/messages`,
								body: sendBody,
								write: true,
							});
							record.items.push({ label, narratorId });
						} catch (err) {
							record.items.push({
								label,
								narratorId: null,
								error: err instanceof ApiError ? `[${err.code}] ${err.message}` : (err as Error).message,
							});
						}
					}),
				);

				dispatches.set(record.id, record);

				const okCount = record.items.filter((it) => it.narratorId).length;
				const failCount = record.items.length - okCount;
				return ok({
					dispatchId: record.id,
					dispatched: okCount,
					failed: failCount,
					items: record.items,
					next:
						okCount > 0
							? `全部任务已并行启动。用 nf_collect({dispatchId:"${record.id}"}) 汇总进展；需要时就地等待可加 waitSeconds。`
							: "全部任务都失败了，检查上面的 error。",
				});
			}

			case "nf_collect": {
				pruneDispatches();
				const dispatchId = str(args, "dispatchId");
				const record = dispatches.get(dispatchId);
				if (!record) {
					return fail(
						`没有 dispatchId=${dispatchId} 的记录。dispatch 只存在本进程内，进程重启或超过 6 小时会失效；用 nf_list 找会话，或重新 nf_dispatch。`,
					);
				}
				const waitSeconds = optNum(args, "waitSeconds") ?? 0;
				const pollMs = Math.max(1000, (optNum(args, "pollSeconds") ?? 3) * 1000);
				const deadline = Date.now() + waitSeconds * 1000;

				/** 读一个会话的精简快照；失败不抛出，避免拖垮整批汇总 */
				const snapshot = async (narratorId: string) => {
					try {
						const [detail, questions] = await Promise.all([
							call(cfg, { path: `/api/narrators/${narratorId}` }),
							call(cfg, {
								path: `/api/narrators/${narratorId}/questions`,
								query: { status: "open", limit: 5 },
							}).catch(() => null),
						]);
						const d = detail as Record<string, unknown>;
						const q = questions as { items?: unknown[]; openCount?: number } | null;
						const openCount =
							typeof q?.openCount === "number" ? q.openCount : (q?.items?.length ?? 0);
						return {
							id: narratorId,
							title: d?.title,
							status: String(d?.status ?? "unknown").toLowerCase(),
							openQuestionCount: openCount,
							waitingForHuman: openCount > 0,
						};
					} catch (err) {
						return {
							id: narratorId,
							status: "unknown",
							error: err instanceof ApiError ? `[${err.code}] ${err.message}` : (err as Error).message,
						};
					}
				};

				const active = record.items.filter(
					(it): it is { label: string; narratorId: string } => !!it.narratorId,
				);

				let rows = await Promise.all(active.map((it) => snapshot(it.narratorId)));
				let timedOut = false;

				// 有 waitSeconds 就轮询到全部离开非终态或超时；否则只取一次快照
				while (waitSeconds > 0 && Date.now() < deadline) {
					const allSettled = rows.every((r) => TERMINAL_STATUS.has(String(r.status)));
					if (allSettled) break;
					await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(0, deadline - Date.now()))));
					rows = await Promise.all(active.map((it) => snapshot(it.narratorId)));
					if (Date.now() >= deadline) {
						timedOut = !rows.every((r) => TERMINAL_STATUS.has(String(r.status)));
						break;
					}
				}

				const byId = new Map(rows.map((r) => [r.id, r]));
				const items = record.items.map((it) => {
					if (!it.narratorId) return { label: it.label, failed: true, error: it.error };
					const snap = byId.get(it.narratorId);
					return { label: it.label, ...snap };
				});

				const done = rows.filter((r) => TERMINAL_STATUS.has(String(r.status))).length;
				const waiting = rows.filter((r) => r.waitingForHuman).length;
				return ok({
					dispatchId,
					total: items.length,
					done,
					waitingForHuman: waiting,
					stillRunning: Math.max(0, active.length - done),
					...(timedOut ? { timedOut: true } : {}),
					items,
					hint:
						waiting > 0
							? "有会话在等你回答：用 nf_questions 查看、nf_answer 作答，答完它自己继续。"
							: done === active.length
								? "全部已结束。要具体产出用 nf_search 或 nf_watch 按会话捞。"
								: "仍有会话在跑。可以再调 nf_collect 短等，或先去做别的事晚点再看。",
				});
			}

			default:
				return fail(`未知工具：${name}`);
		}
	} catch (err) {
		if (err instanceof ApiError) {
			return fail(`[${err.code}] ${err.message}`);
		}
		return fail((err as Error).message);
	}
}

/** 轮询会话状态直到它不再忙。比让模型自己写循环省 token。 */
async function waitIdle(
	cfg: Config,
	id: string,
	timeoutMs: number,
	pollMs: number,
): Promise<Record<string, unknown>> {
	const deadline = Date.now() + timeoutMs;
	let last: NarratorRow | null = null;
	for (;;) {
		const n = (await call(cfg, { path: `/api/narrators/${id}` })) as NarratorRow;
		last = n;
		const status = String(n.status ?? "").toLowerCase();
		if (TERMINAL_STATUS.has(status)) {
			return { id, status, idle: true, narrator: pickNarrator(n) };
		}
		if (Date.now() >= deadline) {
			return {
				id,
				status,
				idle: false,
				timedOut: true,
				hint: "还在跑。可以再调 nf_wait_idle 继续等，或 nf_messages 看中间进展。",
				narrator: last ? pickNarrator(last) : null,
			};
		}
		await new Promise((r) => setTimeout(r, pollMs));
	}
}
