import { TOOL_DEFS } from "./tools/index.ts";

/**
 * 聚合层：把 52 个精确工具收成 8 个按功能域划分的大工具。
 *
 * ## 为什么这么做
 *
 * 52 个工具序列化后约 30K 字符。很多客户端（Devin 之类）不会把它整体塞进
 * 上下文，而是写到文件里让模型按需读——每用一个工具都要先读文件确认签名。
 * 真正的成本不是字符数，是**工具槽位的数量**：一半工具只占 200-500 字符，
 * 却各自占用一个需要被认识的条目。
 *
 * 收成 8 个以后，调用方扫一眼就能记住全部能力边界，不必再"探索"。
 *
 * ## 权衡（必须如实告知）
 *
 * - 参数变宽：一个工具十几个可选参数，每个只对某几个 action 有效
 * - schema 校验变弱：原来 nf_create 缺 title 会被 Zod 当场拦下，
 *   现在要到 handler 里才报错
 *
 * 因此每个 action 的必填参数都在 handler 里显式校验，错误信息指出
 * "哪个 action 缺哪个参数"，而不是笼统地说参数非法。
 *
 * ## 不重写实现
 *
 * 聚合层只做分派：把 (聚合工具, action) 翻译成内部工具名，再调用原有的
 * handle。原有 52 个工具的实现逻辑一行不动——那些路径构造是逐个调过的，
 * 重写一遍只会引入新 bug。
 */

/** 聚合后的 8 个工具 */ export interface AggregateDef {
	name: string;
	description: string;
	/** action → 内部工具名 */
	actions: Record<string, string>;
	/** 该聚合工具共享的参数（action 之外的），用于生成 schema */
	sharedProps: Record<string, { type: string; description?: string; items?: { type: string } }>;
	/** 每个 action 额外需要的参数说明，仅用于文档展示 */
	actionOptions?: Record<string, string>;
}

/**
 * 8 个功能域。
 *
 * 划分依据是「调用方脑子里想的是什么」，不是「源码在哪个文件」。
 * 想的是"让它干活"，就该在 nf_session 里找，而不是在 session.ts 里找。
 */
export const AGGREGATES: AggregateDef[] = [
	{
		name: "nf_session",
		description:
			"会话与消息。action=create 建会话 | send 发任务 | say 发消息并等回复 | " +
			"stop 打断 | continue 继续 | retry 重试 | get 查详情 | list 列会话 | " +
			"set_model 换模型 | set_permission 换权限模式 | reflection 设危险反思级别 | " +
			"fork 分叉 | fork_messages 按消息分叉。",
		actions: {
			create: "nf_create",
			send: "nf_send",
			say: "nf_say",
			stop: "nf_stop",
			continue: "nf_continue",
			retry: "nf_retry",
			get: "nf_get",
			list: "nf_list",
			set_model: "nf_set_model",
			set_permission: "nf_set_permission",
			reflection: "nf_reflection",
			fork: "nf_fork",
			fork_messages: "nf_fork_messages",
		},
		sharedProps: {
			id: { type: "string", description: "会话 id（多数 action 需要）" },
			title: { type: "string", description: "create/fork 用：会话标题" },
			message: { type: "string", description: "send/say 用：消息正文" },
			model: { type: "string", description: "set_model 用，或 create 时指定模型" },
			permissionMode: { type: "string", description: "set_permission 用；create 时可带" },
			dangerReflection: {
				type: "string",
				description: "reflection 用，必填：light | standard | strict（不接受 inherit/off）",
			},
			queueMode: { type: "string", description: "send 用：tool | turn | interrupt" },
			systemPrompt: { type: "string", description: "create 用" },
			deviceId: { type: "string", description: "create 用：在哪个设备上执行" },
			contextProjectId: { type: "string", description: "create 用：绑定项目" },
			forkMessageUuid: { type: "string", description: "fork 用" },
			forkMessageId: { type: "string", description: "fork 用" },
			messageIds: { type: "array", items: { type: "string" }, description: "fork_messages 用" },
			limit: { type: "number", description: "list 用" },
		},
		actionOptions: {
			reflection: "必须显式给 dangerReflection，不接受 inherit/off",
			create: "title 必填；建出来的会话危险反思自动为 light",
			send: "id + message 必填",
		},
	},
	{
		name: "nf_monitor",
		description:
			"看状态与结果。action=status 轻量查进度 | state 完整状态 | wait_idle 等它空闲 | " +
			"watch 订阅一段时间收推送 | messages 读消息 | search 在单会话历史搜 | " +
			"search_all 跨会话全局搜 | tool_call 看某次工具调用 | subagents 列子代理 | " +
			"questions 列出待答项 | question 看选项 | answer 作答 | question_dismiss 忽略。",
		actions: {
			status: "nf_status",
			state: "nf_state",
			wait_idle: "nf_wait_idle",
			watch: "nf_watch",
			messages: "nf_messages",
			search: "nf_search",
			search_all: "nf_search_all",
			tool_call: "nf_tool_call",
			subagents: "nf_subagents",
			questions: "nf_questions",
			question: "nf_question",
			answer: "nf_answer",
			question_dismiss: "nf_question_dismiss",
		},
		sharedProps: {
			id: { type: "string", description: "会话 id；questions 不传则跨全部会话列" },
			query: { type: "string", description: "search / search_all 用：搜索词" },
			questionId: { type: "string", description: "question/answer/dismiss 用" },
			answers: { type: "object", description: "answer 用：{问题键: 答案文本}" },
			seconds: { type: "number", description: "watch/say 用：等多少秒" },
			timeout_seconds: { type: "number", description: "wait_idle 用" },
			types: { type: "array", items: { type: "string" }, description: "watch 用：要收的事件类型" },
			limit: { type: "number", description: "search/messages 用" },
			parentId: { type: "string", description: "subagents 用：父会话 id" },
			toolUseId: { type: "string", description: "tool_call 用" },
		},
		actionOptions: {
			search_all: "不需要 id，传 query 即可",
			questions: "不传 id 时跨全部会话列出待答项——这是查「哪些会话卡住了」的正确方式",
		},
	},
	{
		name: "nf_batch",
		description:
			"并行编排。action=dispatch 一次把多条任务派给多个会话（立即返回 dispatchId）| " +
			"collect 汇总各会话进度与结论。一次只能推进一件事的客户端必须用这个，否则会退化成串行等待。",
		actions: { dispatch: "nf_dispatch", collect: "nf_collect" },
		sharedProps: {
			tasks: {
				type: "array",
				items: { type: "string" },
				description:
					'dispatch 用：任务数组，每项形如 {"title":"...","message":"..."} 或 {"id":"已有会话","message":"..."}',
			},
			dispatchId: { type: "string", description: "collect 用：dispatch 返回的 id" },
			waitSeconds: { type: "number", description: "collect 用：在时限内轮询到全部结束" },
		},
	},
	{
		name: "nf_files",
		description:
			"文件操作，两套语义分开。" +
			"【本机 · 不需要会话】list 列目录 | read 读全文 | readRange 按行读 | stat 元信息 | " +
			"grep 搜内容（支持 contextLines）| glob 按名找 | write 覆盖写 | append 追加 | " +
			"edit 精确替换（edits 支持批量原子应用）| delete | mkdir | rename。" +
			"限定用户主目录内，拒绝凭证类路径。" +
			"【会话级 · 需 narratorId】sessBrowse | sessPreview | sessWrite | sessEdit | sessDelete | " +
			"sessMkdir | sessRename —— 有快照可回溯，适合大改。" +
			"另有 git 执行 git 操作。本机写需 allowFsWrite。",
		actions: {
			list: "nf_fs",
			read: "nf_fs",
			readRange: "nf_fs",
			stat: "nf_fs",
			grep: "nf_fs",
			glob: "nf_fs",
			write: "nf_fs",
			append: "nf_fs",
			edit: "nf_fs",
			delete: "nf_fs",
			mkdir: "nf_fs",
			rename: "nf_fs",
			sessBrowse: "nf_fs",
			sessPreview: "nf_fs",
			sessWrite: "nf_fs",
			sessEdit: "nf_fs",
			sessDelete: "nf_fs",
			sessMkdir: "nf_fs",
			sessRename: "nf_fs",
			download_ticket: "nf_fs",
			git: "nf_git",
		},
		sharedProps: {
			path: { type: "string", description: "路径；本机级可用 ~，会话级用绝对路径" },
			pattern: { type: "string", description: "grep 的正则，或 glob 的文件名模式" },
			content: { type: "string", description: "write/append 用" },
			oldString: { type: "string", description: "edit 用：被替换的原文，须唯一" },
			newString: { type: "string", description: "edit 用：替换文本" },
			edits: { type: "array", items: { type: "string" }, description: "edit 批量：全部成功才落盘" },
			name: { type: "string", description: "mkdir/rename 用" },
			narratorId: { type: "string", description: "会话级动作必填" },
			extensions: { type: "array", items: { type: "string" }, description: "grep 用" },
			exclude: { type: "array", items: { type: "string" }, description: "grep 用：排除路径片段" },
			contextLines: { type: "number", description: "grep 用：上下文行数" },
			literal: { type: "boolean", description: "grep 用" },
			ignoreCase: { type: "boolean", description: "grep 用" },
			showHidden: { type: "boolean", description: "list 用" },
			recursive: { type: "boolean", description: "list/delete 用" },
			offset: { type: "number", description: "readRange 用" },
			length: { type: "number", description: "readRange 用" },
			limit: { type: "number", description: "grep/glob 用：最多返回条数" },
			maxBytes: { type: "number", description: "read 用：字节上限，默认 1MB" },
			action2: { type: "string", description: "git 用：status/diff/log/commit/push/reset 等" },
			body: { type: "object", description: "git 用：该子操作的请求体" },
		},
		actionOptions: {
			git: "id 必填，子操作用 action2 指定",
			edit: "path + oldString + newString；或 path + edits 数组做批量替换",
			write: "path + content；本机级不需要 narratorId",
		},
	},
	{
		name: "nf_shell",
		description:
			"本机命令执行与进程管理（需 allowShell）。" +
			"action=exec 同步跑命令（返回退出码与输出）| bgStart 后台启动长驻进程 | " +
			"bgList 列出本服务拉起的进程 | bgOutput 回读某进程输出 | kill 结束进程。" +
			"exec 默认不经 shell，需要管道/重定向时显式 shell:true。工作目录限定用户主目录内。",
		actions: {
			exec: "nf_shell",
			bgStart: "nf_shell",
			bgList: "nf_shell",
			bgOutput: "nf_shell",
			kill: "nf_shell",
		},
		sharedProps: {
			command: { type: "string", description: "exec/bgStart 用：命令或可执行文件名" },
			args: { type: "array", items: { type: "string" }, description: "exec/bgStart 用：参数数组" },
			cwd: { type: "string", description: "工作目录，须在主目录内" },
			timeoutMs: { type: "number", description: "exec 超时毫秒，默认 60000" },
			shell: { type: "boolean", description: "exec 时经 /bin/sh -c" },
			env: { type: "object", description: "额外环境变量" },
			maxBytes: { type: "number", description: "输出上限字节，默认 262144" },
			pid: { type: "number", description: "bgOutput/kill 用" },
			lines: { type: "number", description: "bgOutput 尾部行数" },
			force: { type: "boolean", description: "kill 用 SIGKILL" },
		},
	},
	{
		name: "nf_ui",
		description:
			"界面与交互。" +
			"工作区/文件夹/浏览器/大纲/上下文：action=workspace | folder | browser | outline | context；" +
			"端口预览：previewExpose 暴露本机端口 | previewList | previewClose；" +
			"附件：attachSave | attachAdopt | attachList | attachGet | attachRemove | attachClear；" +
			"GUI 桌面（Xvfb 虚拟显示）：guiStart | guiStop | guiStatus | guiScreenshot | " +
			"guiClick | guiType | guiKey | guiOpen | guiWindows。" +
			"GUI 需 allowShell；附件写需 allowFsWrite；端口预览需先 expose。",
		actions: {
			// 界面布局
			workspace: "nf_workspace",
			folder: "nf_folder",
			browser: "nf_browser",
			outline: "nf_outline",
			context: "nf_context",
			// 端口预览
			previewExpose: "nf_preview",
			previewList: "nf_preview",
			previewClose: "nf_preview",
			// 附件
			attachSave: "nf_attachment",
			attachAdopt: "nf_attachment",
			attachList: "nf_attachment",
			attachGet: "nf_attachment",
			attachRemove: "nf_attachment",
			attachClear: "nf_attachment",
			// GUI
			guiStart: "nf_gui",
			guiStop: "nf_gui",
			guiStatus: "nf_gui",
			guiScreenshot: "nf_gui",
			guiClick: "nf_gui",
			guiType: "nf_gui",
			guiKey: "nf_gui",
			guiOpen: "nf_gui",
			guiWindows: "nf_gui",
		},
		sharedProps: {
			id: { type: "string", description: "目标 id（会话/工作区/文件夹/附件）" },
			action2: { type: "string", description: "内层子操作：workspace/folder/browser 各自的动作" },
			title: { type: "string" },
			detail: { type: "boolean", description: "workspace list 用" },
			sessionId: { type: "string", description: "browser 用" },
			workspaceId: { type: "string" },
			narratorId: { type: "string" },
			panelId: { type: "string" },
			folderId: { type: "string" },
			sourceKey: { type: "string" },
			targetKey: { type: "string" },
			// 预览
			port: { type: "number", description: "previewExpose 用：要暴露的端口" },
			prefix: { type: "string", description: "previewClose 用" },
			label: { type: "string", description: "previewExpose 用：说明" },
			ttlMs: { type: "number", description: "previewExpose 用：存活毫秒" },
			// 附件
			name: { type: "string", description: "attachSave 用：附件名" },
			content: { type: "string", description: "attachSave 用：内容" },
			path: { type: "string", description: "attachAdopt / guiScreenshot 用：路径" },
			// GUI
			display: { type: "string", description: "gui 用：显示号，默认 :99" },
			width: { type: "number", description: "guiStart 用" },
			height: { type: "number", description: "guiStart 用" },
			base64: { type: "boolean", description: "guiScreenshot 直接返回 base64" },
			x: { type: "number", description: "guiClick 用" },
			y: { type: "number", description: "guiClick 用" },
			button: { type: "number", description: "guiClick 用：1左 2中 3右" },
			text: { type: "string", description: "guiType 用" },
			key: { type: "string", description: "guiKey 用，如 ctrl+c" },
			target: { type: "string", description: "guiOpen 用：http/https 链接" },
		},
	},
	{
		name: "nf_env",
		description:
			"环境与元信息（全部只读）。action=sysinfo 探本机 | ping 探活 | whoami | " +
			"settings 读配置 | models 列模型 | projects 列项目 | devices 列设备 | " +
			"usage 用量花费 | notifications 通知 | prompts 提示词库 | " +
			"reasoning_effort 改推理强度。",
		actions: {
			sysinfo: "nf_sysinfo",
			ping: "nf_ping",
			whoami: "nf_whoami",
			settings: "nf_settings",
			models: "nf_models",
			projects: "nf_projects",
			devices: "nf_devices",
			usage: "nf_usage",
			notifications: "nf_notifications",
			prompts: "nf_prompts",
			reasoning_effort: "nf_reasoning_effort",
		},
		sharedProps: {
			action2: {
				type: "string",
				description:
					"内层子操作：settings 用 overview/runtime/providers，usage 用 stats/balances，notifications 用 list/unread-count",
			},
			id: { type: "string", description: "reasoning_effort 用：会话 id" },
			model: { type: "string", description: "settings 用：context-thresholds 时指定模型" },
			effort: { type: "string", description: "reasoning_effort 用" },
			limit: { type: "number" },
		},
	},
	{
		name: "nf_admin",
		description:
			"登录、知识库、定时任务、帮助。action=help 看能力地图 | login 登录 | " +
			"mfa_verify 补验证码 | knowledge 查知识库 | schedule 定时任务与例程。" +
			"远程 HTTP 模式下 login/mfa_verify 被禁用。",
		actions: {
			help: "nf_help",
			login: "nf_login",
			mfa_verify: "nf_mfa_verify",
			knowledge: "nf_knowledge",
			schedule: "nf_schedule",
		},
		sharedProps: {
			topic: { type: "string", description: "help 用：工具名/分组名/关键词；省略给全景" },
			action2: {
				type: "string",
				description:
					"内层子操作：knowledge 用 list-collections/search/tags 等，schedule 用 list-tasks/toggle-task 等",
			},
			id: { type: "string" },
			query: { type: "string", description: "knowledge search 用" },
			username: { type: "string", description: "login 用" },
			password: { type: "string", description: "login 用（远程模式禁用）" },
			code: { type: "string", description: "mfa_verify 用" },
			limit: { type: "number" },
		},
	},
	{
		name: "nf_agent",
		description:
			"子代理模型控制。action=set_subagent_model 限制子代理可用模型 | " +
			"set_subagent_model 之外的能力在 nf_session 里。",
		actions: { set_subagent_model: "nf_set_subagent_model" },
		sharedProps: {
			id: { type: "string", description: "子代理会话 id" },
			model: { type: "string", description: "要限制到的模型" },
		},
	},
];

/** 聚合工具名集合，用于注册时判断 */
export const AGGREGATE_NAMES = new Set(AGGREGATES.map((a) => a.name));

/**
 * 判断某个内部工具自己是否用 `action` 字段区分子操作。
 *
 * 不写死名单，而是看它的 inputSchema 里有没有 action 属性——这样新增
 * action 式工具时自动生效，不会因为漏改名单而静默出错。
 */
function consumesAction(tool: string): boolean {
	const def = TOOL_DEFS.find((t) => t.name === tool);
	if (!def) return false;
	const shape = (def.inputSchema as unknown as { shape?: Record<string, unknown> }).shape;
	return !!shape && Object.hasOwn(shape, "action");
}

/**
 * 解析一次聚合调用：把 (聚合工具, action) 还原成内部工具调用。
 *
 * 返回 null 表示这个 action 不认识，调用方应回一个列出可用 action 的错误。
 */
/**
 * 带前缀的 action → 内层真实 action。
 *
 * nf_ui 把端口预览、附件、GUI 都挂了进来，为了不产生歧义用了前缀
 * （`guiStart` 而不是 `start`——后者与 workspace 的 action 撞名）。
 * 前缀只是工具面上的区分，落到内层工具时必须还原成它自己的 action 名。
 */
const ACTION_PREFIX_MAP: Record<string, Record<string, string>> = {
	nf_ui: {
		previewExpose: "expose",
		previewList: "list",
		previewClose: "close",
		attachSave: "save",
		attachAdopt: "adopt",
		attachList: "list",
		attachGet: "get",
		attachRemove: "remove",
		attachClear: "clear",
		guiStart: "start",
		guiStop: "stop",
		guiStatus: "status",
		guiScreenshot: "screenshot",
		guiClick: "click",
		guiType: "type",
		guiKey: "key",
		guiOpen: "open",
		guiWindows: "windows",
	},
};

export function resolveAggregate(
	name: string,
	args: Record<string, unknown>,
): { tool: string; args: Record<string, unknown> } | null {
	const def = AGGREGATES.find((a) => a.name === name);
	if (!def) return null;

	const action = typeof args.action === "string" ? args.action : "";
	const target = def.actions[action];
	if (!target) return null;

	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(args)) {
		if (k === "action") continue;
		// action2 是给内层工具用的子操作名，还原成它原本的字段名
		if (k === "action2") {
			out.action = v;
			continue;
		}
		out[k] = v;
	}

	/*
	 * 带前缀的 action 要还原成内层工具认识的写法。
	 *
	 * 例如 nf_ui 的 `guiStart` 落到 nf_gui 时必须是 `action:"start"`。
	 * 不还原的话内层会收到 `guiStart` 并按未知 action 报错。
	 */
	const mapped = ACTION_PREFIX_MAP[name]?.[action];
	if (mapped !== undefined && out.action === undefined) {
		out.action = mapped;
	}

	/*
	 * 内层工具自己也吃 action 时，把外层的 action 透传下去。
	 *
	 * 典型是 nf_files：它的 browse/grep/glob 都落到 nf_fs，而 nf_fs 正是用
	 * action 区分这几件事。若在这里把外层 action 消费掉，内层就收到一个
	 * 没有 action 的调用，会走它自己的默认值（browse）——于是 grep 静默
	 * 变成列目录。这类错误不会报错，只会给出错误的结果，必须显式处理。
	 */
	if (out.action === undefined && consumesAction(target)) {
		out.action = action;
	}
	return { tool: target, args: out };
}
