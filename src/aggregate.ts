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

/**
 * 一个 action 的分派目标。
 *
 * `action` 省略时表示内层工具不需要 action 参数（如 nf_create）；
 * 给出时表示内层工具自己是 action 式的，要把这个值透传下去
 * （如 nf_context 的 composition）。
 */
export interface ActionTarget {
	tool: string;
	action?: string;
}

/** 聚合后的 9 个工具 */
export interface AggregateDef {
	name: string;
	description: string;
	/**
	 * 单一词表：action 名 → 分派目标。
	 *
	 * 刻意**不引入第二级参数**。调用方只需记住一个词表，
	 * `{action:"composition"}` 就是它该有的样子——不必知道
	 * 内部还存在一层 context 工具。
	 */
	actions: Record<string, ActionTarget>;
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
			"fork 分叉 | fork_messages 按消息分叉 | archive 归档/取消归档。" +
			"建会话时可按任务自选模型与思考强度：机械改动用轻量模型 + low，" +
			"架构/疑难排查用强模型 + high，确有极致要求才 max。" +
			"权限模式默认 bypassPermissions（无人值守会话的正确选择）。" +
			"任务是探索性且改动面大时可给 startInPlanMode 先规划。",
		actions: {
			create: { tool: "nf_create" },
			send: { tool: "nf_send" },
			say: { tool: "nf_say" },
			stop: { tool: "nf_stop" },
			continue: { tool: "nf_continue" },
			retry: { tool: "nf_retry" },
			get: { tool: "nf_get" },
			list: { tool: "nf_list" },
			set_model: { tool: "nf_set_model" },
			set_permission: { tool: "nf_set_permission" },
			reflection: { tool: "nf_reflection" },
			fork: { tool: "nf_fork" },
			fork_messages: { tool: "nf_fork_messages" },
			archive: { tool: "nf_archive" },
			plan_mode: { tool: "nf_intervene", action: "planMode" },
			plan_enter: { tool: "nf_intervene", action: "planEnter" },
			plan_exit: { tool: "nf_intervene", action: "planExit" },
			compact: { tool: "nf_intervene", action: "compact" },
			compact_cancel: { tool: "nf_intervene", action: "compactCancel" },
			compact_undo: { tool: "nf_intervene", action: "compactUndo" },
			compact_retry: { tool: "nf_intervene", action: "compactRetry" },
			segment_compact: { tool: "nf_intervene", action: "segmentCompact" },
			revert_plans: { tool: "nf_intervene", action: "revertList" },
			revert_plan: { tool: "nf_intervene", action: "revertDetail" },
			revert_apply: { tool: "nf_intervene", action: "revertApply" },
			draft: { tool: "nf_intervene", action: "draftGet" },
			draft_save: { tool: "nf_intervene", action: "draftSave" },
		},
		sharedProps: {
			id: { type: "string", description: "会话 id（多数 action 需要）" },
			title: { type: "string", description: "create/fork 用：会话标题" },
			message: { type: "string", description: "send/say 用：消息正文" },
			model: { type: "string", description: "set_model 用，或 create 时指定模型" },
			permissionMode: {
				type: "string",
				description:
					"create/set_permission 用，默认 bypassPermissions。区别：" +
					"readOnly 只读 | dontAsk 需确认的直接拒 | acceptEdits 自动接受编辑（远程会话别用，会卡死）| " +
					"default 跟全局 | bypassPermissions 危险操作交反思循环自决（远程会话的正确选择）",
			},
			reasoningEffort: {
				type: "string",
				description:
					"create 用：none | low | medium | high | xhigh | max。自行判断——" +
					"机械操作用 low 更快，架构/排查用 high，确有极致要求才 max",
			},
			startInPlanMode: {
				type: "string",
				description: "create 用：true/false 是否以规划模式启动。任务是探索性且改动面大时值得规划",
			},
			dangerReflection: {
				type: "string",
				description: "reflection 用，必填：light | standard | strict（不接受 inherit/off）",
			},
			queueMode: { type: "string", description: "send 用（必填）：tool | turn | interrupt" },
			systemPrompt: { type: "string", description: "create 用" },
			deviceId: { type: "string", description: "create 用：在哪个设备上执行" },
			contextProjectId: { type: "string", description: "create 用：绑定项目" },
			forkMessageUuid: { type: "string", description: "fork 用" },
			forkMessageId: { type: "string", description: "fork 用" },
			messageIds: { type: "array", items: { type: "string" }, description: "fork_messages 用" },
			limit: { type: "number", description: "list 用" },
			compactMessageId: { type: "string", description: "compact* 用：压缩记录的消息 id" },
			revertPlanId: { type: "string", description: "revert_* 用：回滚方案 id" },
			draftText: { type: "string", description: "draft_save 用：草稿正文" },
		},
		actionOptions: {
			reflection: "必须显式给 dangerReflection，不接受 inherit/off",
			create: "title 必填；建出来的会话危险反思自动为 light",
			send: "id + message + queueMode 必填。queueMode 决定会话忙时何时插入，省略会报错",
			archive: "归档不等于删除，历史仍可读；默认拒绝归档仍在跑的会话，确需强行传 force",
			plan_enter: "进去后只允许写计划文件、不允许改源码——派复杂任务前的安全前置",
			compact: "上下文快满时压缩，不必重建会话。compact_cancel 可中止进行中的压缩",
			segment_compact: "只压指定几条消息，messageIds 必填",
			revert_plans: "只能按已知 planId 查，NarraFork 没有枚举全部方案的接口",
			revert_apply: "会把文件恢复到该方案时的状态，属于破坏性操作，先 revert_plan 看清涉及哪些文件",
		},
	},
	{
		name: "nf_monitor",
		description:
			"看状态与结果。action=inbox **一次看清全部待处理事项**（提问/权限/卡死/报错）| " +
			"status 轻量查进度 | state 完整状态 | wait_idle 等它空闲 | " +
			"watch 订阅一段时间收推送 | messages 读消息 | search 在单会话历史搜 | " +
			"search_all 跨会话全局搜 | tool_call 看某次工具调用 | subagents 列子代理 | " +
			"questions 列出待答项 | question 看选项 | answer 作答 | question_dismiss 忽略 | " +
			"queue 看消息队列里排了什么 | queue_mode 改某条的发送方式 | " +
			"queue_reorder 调顺序 | queue_remove 删掉排错的 | queue_clear 清空队列。",
		actions: {
			status: { tool: "nf_status" },
			state: { tool: "nf_state" },
			inbox: { tool: "nf_inbox" },
			wait_idle: { tool: "nf_wait_idle" },
			watch: { tool: "nf_watch" },
			messages: { tool: "nf_messages" },
			search: { tool: "nf_search" },
			search_all: { tool: "nf_search_all" },
			tool_call: { tool: "nf_tool_call" },
			subagents: { tool: "nf_subagents" },
			questions: { tool: "nf_questions" },
			question: { tool: "nf_question" },
			answer: { tool: "nf_answer" },
			question_dismiss: { tool: "nf_question_dismiss", action: "dismiss" },
			queue: { tool: "nf_queue", action: "list" },
			queue_mode: { tool: "nf_queue", action: "setMode" },
			queue_reorder: { tool: "nf_queue", action: "reorder" },
			queue_remove: { tool: "nf_queue", action: "remove" },
			queue_clear: { tool: "nf_queue", action: "clear" },
			bgtasks: { tool: "nf_bgtask", action: "list" },
			bgtask_output: { tool: "nf_bgtask", action: "output" },
			bgtask_tail: { tool: "nf_bgtask", action: "tail" },
			bgtask_cancel: { tool: "nf_bgtask", action: "cancel" },
			bgtask_resolve: { tool: "nf_bgtask", action: "resolve" },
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
			messageId: { type: "string", description: "queue_mode/queue_remove 用：队列里的消息 id" },
			mode: { type: "string", description: "queue_mode 用：turn | tool | interrupt" },
			orderedIds: {
				type: "array",
				items: { type: "string" },
				description: "queue_reorder 用：队列全部消息的完整顺序",
			},
			taskId: { type: "string", description: "bgtask_* 用：后台任务 id 或别名" },
			cursor: { type: "string", description: "bgtasks 用：分页游标" },
		},
		actionOptions: {
			search_all: "不需要 id，传 query 即可",
			questions: "不传 id 时跨全部会话列出待答项——这是查「哪些会话卡住了」的正确方式",
			queue: "看 nf_send 发出去的消息排在第几、什么时候会被处理",
			queue_mode: "同一条消息可以用 turn→tool→interrupt 改紧迫程度，消息不会重发",
			queue_reorder: "orderedIds 必须是队列里全部消息的完整顺序，缺一条会报错",
			bgtasks: "会话内部起的子代理任务，与 nf_shell 的 bgList（本机进程）不是一回事",
			bgtask_output: "读完整输出；只看进度用 bgtask_tail",
			bgtask_resolve: "把任务 id / 别名 / 子代理 narrator id 解析成子代理 narrator id",
		},
	},
	{
		name: "nf_batch",
		description:
			"并行编排。action=dispatch 一次把多条任务派给多个会话（立即返回 dispatchId）| " +
			"collect 汇总各会话进度与结论。一次只能推进一件事的客户端必须用这个，否则会退化成串行等待。",
		actions: {
			dispatch: { tool: "nf_dispatch" },
			collect: { tool: "nf_collect" },
		},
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
			"文件与 git。同一个 action 词表，本机动作不需要会话：\n" +
			"  读  list | read | readRange | stat | grep | glob\n" +
			"  写  write | append | edit（edits 支持批量原子替换）| delete | mkdir | rename\n" +
			"  会话级（需 narratorId，有快照可回溯，适合大改）" +
			"  sessBrowse | sessPreview | sessWrite | sessEdit | sessDelete | sessMkdir | sessRename\n" +
			"  git  gitStatus | gitDiff | gitLog | gitBranches | gitCommit | gitPush | gitPull | " +
			"gitReset | gitStash | gitStashList | gitStage | gitUnstage | gitDiscard | gitCheckout | " +
			"gitFetch | gitAdd | gitWorkspace\n" +
			"本机动作限定用户主目录内且拒绝凭证路径；写动作需 allowFsWrite。",
		actions: {
			// 本机读
			list: { tool: "nf_fs", action: "list" },
			read: { tool: "nf_fs", action: "read" },
			readRange: { tool: "nf_fs", action: "readRange" },
			stat: { tool: "nf_fs", action: "stat" },
			grep: { tool: "nf_fs", action: "grep" },
			glob: { tool: "nf_fs", action: "glob" },
			// 本机写
			write: { tool: "nf_fs", action: "write" },
			append: { tool: "nf_fs", action: "append" },
			edit: { tool: "nf_fs", action: "edit" },
			delete: { tool: "nf_fs", action: "delete" },
			mkdir: { tool: "nf_fs", action: "mkdir" },
			rename: { tool: "nf_fs", action: "rename" },
			// 会话级
			sessBrowse: { tool: "nf_fs", action: "sessBrowse" },
			sessPreview: { tool: "nf_fs", action: "sessPreview" },
			sessWrite: { tool: "nf_fs", action: "sessWrite" },
			sessEdit: { tool: "nf_fs", action: "sessEdit" },
			sessDelete: { tool: "nf_fs", action: "sessDelete" },
			sessMkdir: { tool: "nf_fs", action: "sessMkdir" },
			sessRename: { tool: "nf_fs", action: "sessRename" },
			downloadTicket: { tool: "nf_fs", action: "download-ticket" },
			// git
			gitStatus: { tool: "nf_git", action: "status" },
			gitDiff: { tool: "nf_git", action: "diff" },
			gitLog: { tool: "nf_git", action: "log" },
			gitBranches: { tool: "nf_git", action: "branches" },
			gitCommit: { tool: "nf_git", action: "commit" },
			gitPush: { tool: "nf_git", action: "push" },
			gitPull: { tool: "nf_git", action: "pull" },
			gitReset: { tool: "nf_git", action: "reset" },
			gitStash: { tool: "nf_git", action: "stash" },
			gitStashList: { tool: "nf_git", action: "stash-list" },
			gitStage: { tool: "nf_git", action: "stage" },
			gitUnstage: { tool: "nf_git", action: "unstage" },
			gitDiscard: { tool: "nf_git", action: "discard" },
			gitCheckout: { tool: "nf_git", action: "checkout" },
			gitFetch: { tool: "nf_git", action: "fetch" },
			gitAdd: { tool: "nf_git", action: "stage" },
			gitWorkspace: { tool: "nf_git", action: "workspace" },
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
			body: { type: "object", description: "git 用：该子操作的请求体" },
		},
		actionOptions: {
			gitStatus: "id 必填（哪个会话的工作区）",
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
			// 自映射：聚合工具名与内层工具名相同，必须显式登记子操作，
			// 否则被剥掉的 action 不会再被填回去，内层会走它自己的默认分支
			exec: { tool: "nf_shell", action: "exec" },
			bgStart: { tool: "nf_shell", action: "bgStart" },
			bgList: { tool: "nf_shell", action: "bgList" },
			bgOutput: { tool: "nf_shell", action: "bgOutput" },
			kill: { tool: "nf_shell", action: "kill" },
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
			"界面与交互。全部用同一个 action 词表，不需要二级参数：\n" +
			"  工作区   workspaceList | workspaceGet | workspaceCreate | workspaceRename | " +
			"workspaceDelete | workspaceAdd | workspaceRemove\n" +
			"  文件夹   folderList | folderCreate | folderUpdate | folderDissolve | folderMove\n" +
			"  浏览器   browserList | browserScreenshot | browserInteract | browserTtl | browserClose\n" +
			"  大纲     outlineSpaces | outlinePages | outlineTree | outlineSearch | " +
			"outlineResolve | outlineBlocks | outlineBacklinks | outlineHistory\n" +
			"  上下文   **contextComposition**（上下文构成）| **contextDirs**（工作目录白名单）| " +
			"contextDevices | contextBrowse\n" +
			"  端口预览 previewExpose | previewList | previewClose\n" +
			"  附件     attachSave | attachAdopt | attachList | attachGet | attachRemove | attachClear\n" +
			"  GUI      guiStart | guiStop | guiStatus | guiScreenshot | guiClick | guiType | " +
			"guiKey | guiOpen | guiWindows\n" +
			"GUI 需 allowShell；附件写需 allowFsWrite；端口预览需先 expose。",
		actions: {
			// 工作区
			workspaceList: { tool: "nf_workspace", action: "list" },
			workspaceGet: { tool: "nf_workspace", action: "get" },
			workspaceCreate: { tool: "nf_workspace", action: "create" },
			workspaceRename: { tool: "nf_workspace", action: "rename" },
			workspaceDelete: { tool: "nf_workspace", action: "delete" },
			workspaceAdd: { tool: "nf_workspace", action: "add" },
			workspaceRemove: { tool: "nf_workspace", action: "remove" },
			// 文件夹
			folderList: { tool: "nf_folder", action: "list" },
			folderCreate: { tool: "nf_folder", action: "create" },
			folderUpdate: { tool: "nf_folder", action: "update" },
			folderDissolve: { tool: "nf_folder", action: "dissolve" },
			folderMove: { tool: "nf_folder", action: "move" },
			// 浏览器
			browserList: { tool: "nf_browser", action: "list" },
			browserScreenshot: { tool: "nf_browser", action: "screenshot" },
			browserInteract: { tool: "nf_browser", action: "interact" },
			browserTtl: { tool: "nf_browser", action: "ttl" },
			browserClose: { tool: "nf_browser", action: "close" },
			// 大纲
			outlineSpaces: { tool: "nf_outline", action: "spaces" },
			outlinePages: { tool: "nf_outline", action: "pages" },
			outlineTree: { tool: "nf_outline", action: "tree" },
			outlineSearch: { tool: "nf_outline", action: "search" },
			outlineResolve: { tool: "nf_outline", action: "resolve" },
			outlineBlocks: { tool: "nf_outline", action: "blocks" },
			outlineBacklinks: { tool: "nf_outline", action: "backlinks" },
			outlineHistory: { tool: "nf_outline", action: "history" },
			// 上下文
			contextComposition: { tool: "nf_context", action: "composition" },
			contextDirs: { tool: "nf_context", action: "dirs" },
			contextDevices: { tool: "nf_context", action: "devices" },
			contextBrowse: { tool: "nf_context", action: "browse" },
			// 端口预览
			previewExpose: { tool: "nf_preview", action: "expose" },
			previewList: { tool: "nf_preview", action: "list" },
			previewClose: { tool: "nf_preview", action: "close" },
			// 附件
			attachSave: { tool: "nf_attachment", action: "save" },
			attachAdopt: { tool: "nf_attachment", action: "adopt" },
			attachList: { tool: "nf_attachment", action: "list" },
			attachGet: { tool: "nf_attachment", action: "get" },
			attachRemove: { tool: "nf_attachment", action: "remove" },
			attachClear: { tool: "nf_attachment", action: "clear" },
			// GUI
			guiStart: { tool: "nf_gui", action: "start" },
			guiStop: { tool: "nf_gui", action: "stop" },
			guiStatus: { tool: "nf_gui", action: "status" },
			guiScreenshot: { tool: "nf_gui", action: "screenshot" },
			guiClick: { tool: "nf_gui", action: "click" },
			guiType: { tool: "nf_gui", action: "type" },
			guiKey: { tool: "nf_gui", action: "key" },
			guiOpen: { tool: "nf_gui", action: "open" },
			guiWindows: { tool: "nf_gui", action: "windows" },
		},
		sharedProps: {
			id: { type: "string", description: "目标 id（会话/工作区/文件夹/附件）" },
			title: { type: "string", description: "workspace/folder 的 create/rename 用" },
			detail: { type: "boolean", description: "workspace list 用" },
			sessionId: { type: "string", description: "browser 用" },
			workspaceId: { type: "string" },
			narratorId: { type: "string" },
			panelId: { type: "string" },
			folderId: { type: "string" },
			sourceKey: { type: "string" },
			targetKey: { type: "string" },
			query: { type: "object", description: "context browse 用" },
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
			"环境与元信息（全部只读）。同一个 action 词表：\n" +
			"  sysinfo（本机 CPU/内存/磁盘/已装运行时）| ping | whoami | projects | devices\n" +
			"  配置  settingsOverview | settingsRuntime | settingsContextThresholds | " +
			"settingsSearchProtocols | settingsProviders\n" +
			"  模型  modelsStatus | modelsAuto | modelsCard | modelsAnthropic | modelsGemini | modelsProvider\n" +
			"  用量  usageStats | usageTimeseries | usageBreakdown | usageProviders | " +
			"usageUserTotals | usageCredentialTotals | usageBalances\n" +
			"  其它  notificationsList | notificationsUnreadCount | promptsList | promptsGet | " +
			"reasoningEffort（改推理强度）",
		actions: {
			sysinfo: { tool: "nf_sysinfo" },
			ping: { tool: "nf_ping" },
			whoami: { tool: "nf_whoami" },
			projects: { tool: "nf_projects" },
			devices: { tool: "nf_devices" },
			// 配置
			settingsOverview: { tool: "nf_settings", action: "overview" },
			settingsRuntime: { tool: "nf_settings", action: "runtime" },
			settingsContextThresholds: { tool: "nf_settings", action: "context-thresholds" },
			settingsSearchProtocols: { tool: "nf_settings", action: "search-protocols" },
			settingsProviders: { tool: "nf_settings", action: "providers" },
			// 模型
			modelsStatus: { tool: "nf_models", action: "status" },
			modelsAuto: { tool: "nf_models", action: "auto" },
			modelsCard: { tool: "nf_models", action: "card" },
			modelsAnthropic: { tool: "nf_models", action: "anthropic" },
			modelsGemini: { tool: "nf_models", action: "gemini" },
			modelsProvider: { tool: "nf_models", action: "provider-models" },
			// 用量
			usageStats: { tool: "nf_usage", action: "stats" },
			usageTimeseries: { tool: "nf_usage", action: "timeseries" },
			usageBreakdown: { tool: "nf_usage", action: "breakdown" },
			usageProviders: { tool: "nf_usage", action: "providers" },
			usageUserTotals: { tool: "nf_usage", action: "user-totals" },
			usageCredentialTotals: { tool: "nf_usage", action: "credential-totals" },
			usageBalances: { tool: "nf_usage", action: "balances" },
			// 其它
			notificationsList: { tool: "nf_notifications", action: "list" },
			notificationsUnreadCount: { tool: "nf_notifications", action: "unread-count" },
			promptsList: { tool: "nf_prompts", action: "list" },
			promptsGet: { tool: "nf_prompts", action: "get" },
			reasoningEffort: { tool: "nf_reasoning_effort" },
		},
		sharedProps: {
			id: { type: "string", description: "reasoning_effort 用：会话 id" },
			model: { type: "string", description: "settings 用：context-thresholds 时指定模型" },
			effort: { type: "string", description: "reasoning_effort 用" },
			limit: { type: "number" },
		},
	},
	{
		name: "nf_admin",
		description:
			"登录、知识库、定时任务、帮助。同一个 action 词表：\n" +
			"  help（能力地图，传 topic 查细节）| login | mfaVerify\n" +
			"  知识库 knowledgeListCollections | knowledgeListEntries | knowledgeGetEntry | " +
			"knowledgeSearch | knowledgeRevisions | knowledgeGraph | knowledgeTags | knowledgeInboxCount\n" +
			"  定时任务 scheduleListTasks | scheduleGetTask | scheduleToggleTask | scheduleRunTask | " +
			"scheduleListRoutines | scheduleToggleRoutine | scheduleGlobalPrompt\n" +
			"  skill 读写 skillList | skillGet | skillCreate | skillUpdate | skillDelete | skillToggle | skillImport\n" +
			"  内置 skill（随本包分发的调度说明）skillBundled 列出 | skillBundledGet 读正文 | " +
			"skillInstall 装进 NarraFork（覆盖旧版）| skillInstallClient 装进 Claude Code 等客户端\n" +
			"远程 HTTP 模式下 login / mfaVerify 被禁用。",
		actions: {
			help: { tool: "nf_help" },
			login: { tool: "nf_login" },
			mfaVerify: { tool: "nf_mfa_verify" },
			// 知识库
			knowledgeListCollections: { tool: "nf_knowledge", action: "list-collections" },
			knowledgeListEntries: { tool: "nf_knowledge", action: "list-entries" },
			knowledgeGetEntry: { tool: "nf_knowledge", action: "get-entry" },
			knowledgeSearch: { tool: "nf_knowledge", action: "search" },
			knowledgeRevisions: { tool: "nf_knowledge", action: "revisions" },
			knowledgeGraph: { tool: "nf_knowledge", action: "graph" },
			knowledgeTags: { tool: "nf_knowledge", action: "tags" },
			knowledgeInboxCount: { tool: "nf_knowledge", action: "inbox-count" },
			// 定时任务
			scheduleListTasks: { tool: "nf_schedule", action: "list-tasks" },
			scheduleGetTask: { tool: "nf_schedule", action: "get-task" },
			scheduleToggleTask: { tool: "nf_schedule", action: "toggle-task" },
			scheduleRunTask: { tool: "nf_schedule", action: "run-task" },
			scheduleListRoutines: { tool: "nf_schedule", action: "list-routines" },
			scheduleToggleRoutine: { tool: "nf_schedule", action: "toggle-routine" },
			scheduleGlobalPrompt: { tool: "nf_schedule", action: "get-global-prompt" },
			// 会话级限制（禁用工具、屏蔽 skill、目录/命令黑白名单、grants）
			traits: { tool: "nf_traits", action: "list" },
			disableTools: { tool: "nf_traits", action: "setDisabledTools" },
			clearDisabledTools: { tool: "nf_traits", action: "clearDisabledTools" },
			blockSkills: { tool: "nf_traits", action: "setBlockedSkills" },
			clearBlockedSkills: { tool: "nf_traits", action: "clearBlockedSkills" },
			subagentModelRestriction: { tool: "nf_traits", action: "setSubagentModel" },
			clearSubagentModelRestriction: { tool: "nf_traits", action: "clearSubagentModel" },
			whitelistDirs: { tool: "nf_traits", action: "listWhitelistDirs" },
			blacklistDirs: { tool: "nf_traits", action: "listBlacklistDirs" },
			cmdWhitelist: { tool: "nf_traits", action: "listCmdWhitelist" },
			cmdBlacklist: { tool: "nf_traits", action: "listCmdBlacklist" },
			removePolicyEntry: { tool: "nf_traits", action: "removePolicyEntry" },
			grants: { tool: "nf_traits", action: "listGrants" },
			revokeGrant: { tool: "nf_traits", action: "revokeGrant" },
			// skill 读写与内置 skill 安装
			skillList: { tool: "nf_skill", action: "list" },
			skillGet: { tool: "nf_skill", action: "get" },
			skillCreate: { tool: "nf_skill", action: "create" },
			skillUpdate: { tool: "nf_skill", action: "update" },
			skillDelete: { tool: "nf_skill", action: "delete" },
			skillToggle: { tool: "nf_skill", action: "toggle" },
			skillImport: { tool: "nf_skill", action: "import" },
			skillBundled: { tool: "nf_skill", action: "bundled" },
			skillBundledGet: { tool: "nf_skill", action: "bundledGet" },
			skillInstall: { tool: "nf_skill", action: "install" },
			skillInstallClient: { tool: "nf_skill", action: "installClient" },
		},
		sharedProps: {
			topic: { type: "string", description: "help 用：工具名/分组名/关键词；省略给全景" },
			id: { type: "string" },
			query: { type: "string", description: "knowledge search 用" },
			username: { type: "string", description: "login 用" },
			password: { type: "string", description: "login 用（远程模式禁用）" },
			code: { type: "string", description: "mfa_verify 用" },
			limit: { type: "number" },
			tools: {
				type: "array",
				items: { type: "string" },
				description: "disableTools 用：要禁用的工具名（全量替换）",
			},
			skills: {
				type: "array",
				items: { type: "string" },
				description: "blockSkills 用：要屏蔽的 skill 名（全量替换）",
			},
			restriction: {
				type: "object",
				description: "subagentModelRestriction 用：子代理模型限制对象",
			},
			policyKind: {
				type: "string",
				description:
					"removePolicyEntry 用：whitelist-dirs | blacklist-dirs | cmd-whitelist | cmd-blacklist",
			},
			entryId: { type: "string", description: "removePolicyEntry / revokeGrant 用" },
			grantId: { type: "string", description: "revokeGrant 用" },
			name: { type: "string", description: "skill* 用：skill 名" },
			description: { type: "string", description: "skillCreate/skillUpdate 必填" },
			content: { type: "string", description: "skillCreate/skillUpdate 用：正文，不含 frontmatter" },
			enabled: { type: "boolean", description: "skillToggle 用" },
			url: { type: "string", description: "skillImport 用（需管理员）" },
			client: {
				type: "string",
				description: "skillInstallClient 用：claude | cursor | codex | vscode",
			},
		},
		actionOptions: {
			disableTools: "只接受可配置工具名，无效名被服务端静默丢弃；先 traits 看当前值",
			whitelistDirs: "这些是 NarraFork 会话内部的策略，不影响 MCP 自己的本机 shell 限制",
			removePolicyEntry: "删条目需要 policyKind + entryId，先对应的 list 动作拿到 entryId",
			skillBundled: "看随包内置的调度 skill 与 NarraFork 里已装版本的对照",
			skillInstall: "把内置版本覆盖进 NarraFork，不必再手动跑 install 命令",
			skillInstallClient: "写客户端目录（整份文件），与 skillInstall 写 NarraFork 源不同",
			skillUpdate: "content 只传正文，不含 frontmatter；不存在会 404，不会误建",
		},
	},
	{
		name: "nf_agent",
		description:
			"子代理模型控制。action=set_subagent_model 限制子代理可用模型 | " +
			"set_subagent_model 之外的能力在 nf_session 里。",
		actions: { setSubagentModel: { tool: "nf_set_subagent_model" } },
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
 * 解析一次聚合调用。
 *
 * 单一词表：action 直接映射到 (内层工具, 内层 action)。
 * 没有第二级参数——调用方只需记住一个词，不必知道内部还存在一层。
 *
 * 返回 null 表示这个 action 不认识，调用方应回一个列出可用 action 的错误。
 */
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
		// 外层 action 词是聚合层自己的词汇，必须消费掉；
		// 内层需要 action 时用映射表里登记的值，不用这个。
		if (k === "action") continue;
		out[k] = v;
	}

	// 内层工具是 action 式时，填入映射表登记的子操作名
	if (target.action !== undefined) {
		out.action = target.action;
	}

	return { tool: target.tool, args: out };
}

/**
 * 列出某个聚合工具的可用 action，按语义分组展示。
 *
 * 用于错误提示与 nf_help：调用方看到的不该是一串乱序的键名，
 * 而是"这类能做什么"。
 */
export function describeActions(name: string): string {
	const def = AGGREGATES.find((a) => a.name === name);
	if (!def) return "";
	return Object.keys(def.actions).join(" | ");
}

/**
 * 自检：每个聚合 action 的目标内层工具必须存在，且内层是 action 式时
 * 必须显式登记子操作名，否则会静默走到内层的默认分支。
 *
 * 这不是可选的健壮性检查——漏登记的表现是"调用成功但结果不对"，
 * 比直接报错难查得多。测试会调用它。
 */
export function validateAggregates(): string[] {
	const problems: string[] = [];
	const known = new Set(TOOL_DEFS.map((t) => t.name));

	for (const agg of AGGREGATES) {
		for (const [act, target] of Object.entries(agg.actions)) {
			if (!known.has(target.tool)) {
				problems.push(`${agg.name}.${act} → ${target.tool} 不存在`);
				continue;
			}
			if (consumesAction(target.tool) && target.action === undefined) {
				problems.push(
					`${agg.name}.${act} → ${target.tool} 需要 action 子操作，但未登记（会静默走默认分支）`,
				);
			}
		}
	}
	return problems;
}
