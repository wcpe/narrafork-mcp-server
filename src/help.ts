import { AGGREGATES } from "./aggregate.ts";
import { TOOL_DEFS } from "./tools/index.ts";

/**
 * 能力地图：让调用方先"看清有什么"，再决定调哪个。
 *
 * 为什么需要这个工具：工具集已经到 59 个、序列化后约 26K 字符。很多客户端
 * （例如 Devin）不会把整个目录塞进上下文，而是写到临时文件里让模型按需去读——
 * 每用一个工具就得先读一次文件确认签名，往返成本高，而且模型很容易漏掉
 * 它不知道存在的工具。
 *
 * `nf_help` 把「有哪些工具、各自能干什么、常见意图该用哪个」压缩成较短的文本，
 * 一次调用即可建立全局认识。它不替代 tools/list（协议层的东西还在），
 * 而是补上协议层给不了的"该用哪个"。
 */

/** 工具分组。分组是给人/模型看的，不影响实际注册。 */
export interface HelpGroup {
	/** 分组名（中文，直接展示） */
	title: string;
	/** 一句话说明这组解决什么问题 */
	purpose: string;
	/** 组内工具名 */
	tools: string[];
}

/**
 * 分组定义。
 *
 * 按"使用意图"分而不是按源码模块分：调用方想的是"我要派活"，
 * 不是"我要找 session.ts 里的东西"。
 */
export const HELP_GROUPS: HelpGroup[] = [
	{
		title: "探活与环境",
		purpose: "派活前先确认这台机器有什么、NarraFork 能不能连上",
		tools: [
			"nf_help",
			"nf_ping",
			"nf_sysinfo",
			"nf_settings",
			"nf_models",
			"nf_projects",
			"nf_devices",
			"nf_whoami",
		],
	},
	{
		title: "派活与编排",
		purpose: "建会话、发任务、并行调度、收货",
		tools: [
			"nf_create",
			"nf_send",
			"nf_dispatch",
			"nf_collect",
			"nf_say",
			"nf_fork",
			"nf_fork_messages",
		],
	},
	{
		title: "看状态与结果",
		purpose: "它跑到哪了、说了什么、产出在哪",
		tools: [
			"nf_list",
			"nf_get",
			"nf_status",
			"nf_state",
			"nf_wait_idle",
			"nf_watch",
			"nf_messages",
			"nf_search",
			"nf_search_all",
			"nf_tool_call",
			"nf_subagents",
			"nf_inbox",
			"nf_queue",
			"nf_bgtask",
		],
	},
	{
		title: "它卡住时",
		purpose: "会话停在提问或权限确认上，需要人给答案",
		tools: ["nf_questions", "nf_question", "nf_answer", "nf_question_dismiss"],
	},
	{
		title: "干预",
		purpose: "打断、重试、换模型、改权限、改反思级别、规划模式、压缩上下文、回滚、会话限制",
		tools: [
			"nf_stop",
			"nf_continue",
			"nf_retry",
			"nf_archive",
			"nf_set_model",
			"nf_set_permission",
			"nf_reflection",
			"nf_set_subagent_model",
			"nf_reasoning_effort",
			"nf_intervene",
			"nf_traits",
			"nf_skill",
		],
	},
	{
		title: "文件",
		purpose: "浏览、读、搜、写这台机器上的文件",
		tools: ["nf_fs", "nf_shell"],
	},
	{
		title: "工程操作",
		purpose: "git、浏览器、大纲、上下文",
		tools: [
			"nf_git",
			"nf_browser",
			"nf_outline",
			"nf_context",
			"nf_preview",
			"nf_attachment",
			"nf_gui",
		],
	},
	{
		title: "工作区与侧栏",
		purpose: "界面布局：工作区面板、文件夹归类",
		tools: ["nf_workspace", "nf_folder"],
	},
	{
		title: "登录",
		purpose: "换取与刷新令牌（远程 HTTP 模式下这两个工具被禁用）",
		tools: ["nf_login", "nf_mfa_verify"],
	},
	{
		title: "资源与元信息",
		purpose: "通知、提示词库、用量、知识库、定时任务",
		tools: ["nf_notifications", "nf_prompts", "nf_usage", "nf_knowledge", "nf_schedule"],
	},
];

/**
 * 意图 → 工具。
 *
 * 这是本工具最有价值的部分：调用方通常带着一个模糊念头（"我想看看它有没有跑完"）
 * 而来，而不是一个工具名。列出常见意图可以直接省掉一轮搜索。
 */
export interface HelpRecipe {
	intent: string;
	steps: string;
}

export const HELP_RECIPES: HelpRecipe[] = [
	{
		intent: "我不知道这台机器能做什么",
		steps: "nf_sysinfo → 看 CPU/内存/磁盘与已装运行时；nf_projects → 看有哪些项目",
	},
	{
		intent: "我想让它干活",
		steps: "nf_create({title}) 建会话 → nf_send({id, message}) 派任务 → nf_status 看进度",
	},
	{
		intent: "我有多件事要并行",
		steps: "nf_dispatch({tasks:[{title, message}, ...]}) 一次派完 → nf_collect({dispatchId}) 收货",
	},
	{
		intent: "它跑完了吗",
		steps: "nf_status({id}) 轻量查询；需等它结束用 nf_wait_idle；要看实时输出用 nf_watch",
	},
	{
		intent: "它说了什么 / 产出在哪",
		steps: "nf_search({id, query}) 在单个会话历史里搜；nf_search_all({query}) 跨会话搜",
	},
	{
		intent: "我现在该做什么 / 有没有卡住的会话",
		steps:
			"nf_inbox() 一次看清：会话提问、权限确认、暂停等人、报错中断。按阻塞优先排序，每项带下一步",
	},
	{
		intent: "它卡住不动了",
		steps:
			"nf_questions() 不传 id 列出全部待答项 → nf_question({questionId}) 看选项 → nf_answer 作答",
	},
	{
		intent: "我想在代码库里找东西",
		steps:
			'nf_fs({action:"grep", path, pattern}) 或 {action:"glob", pattern:"*.ts"} —— 本机执行，不消耗会话回合',
	},
	{
		intent: "我想改文件",
		steps:
			"优先 nf_send 派给会话（它有结构化编辑能跑测试）；确认唯一替换时用 nf_fs({action:'edit', narratorId, path, oldString, newString})",
	},
	{
		intent: "它做危险操作前有反思吗",
		steps:
			'nf_reflection({id, dangerReflection:"light"|"standard"|"strict"})。只能显式选级别，不接受 inherit/off',
	},
	{
		intent: "不知道该用什么权限模式 / 模型 / 思考强度",
		steps:
			"权限模式默认 bypassPermissions（无人值守的正确选择）；只读探索用 readOnly；" +
			"acceptEdits 在远程会话会卡死，别用。" +
			"模型与思考强度按任务定：机械活 low + 轻量模型，架构/疑难排查 high + 强模型，max 只在确有极致要求时",
	},
	{
		intent: "还剩多少额度",
		steps: "nf_usage({action:'stats'}) 汇总；{action:'balances'} 看供应商余额",
	},
];

/** 生成 nf_help 的文本输出 */
export function buildHelp(topic?: string): string {
	const lines: string[] = [];

	// topic 为空：给全景。聚合模式下先说 8 个大工具，再说意图。
	if (!topic) {
		lines.push(`当前暴露 ${AGGREGATES.length} 个工具，每个用 action 分派子操作。`);
		lines.push("");
		lines.push("## 工具与它们的 action");
		for (const a of AGGREGATES) {
			lines.push(`${a.name}`);
			lines.push(`  ${Object.keys(a.actions).join(" · ")}`);
		}
		lines.push("");
		lines.push("## 常见意图 → 该做什么");
		for (const r of HELP_RECIPES) {
			lines.push(`- ${r.intent}`);
			lines.push(`  ${r.steps}`);
		}
		lines.push("");
		lines.push(
			'查看某个工具或 action 的细节：nf_help 或 nf_admin({action:"help", topic:"nf_session"})',
		);
		return lines.join("\n");
	}

	// topic 命中聚合工具名：给它的 action 表与共享参数
	const agg = AGGREGATES.find((a) => a.name === topic);
	if (agg) {
		lines.push(`${agg.name}`);
		lines.push("");
		lines.push(agg.description);
		lines.push("");
		lines.push("action 一览：");
		for (const [act, target] of Object.entries(agg.actions)) {
			const hint = agg.actionOptions?.[act];
			lines.push(`  ${act.padEnd(18)} → ${target}${hint ? `（${hint}）` : ""}`);
		}
		lines.push("");
		lines.push("可用参数：");
		for (const [k, v] of Object.entries(agg.sharedProps)) {
			lines.push(`  ${k.padEnd(18)} ${v.description ?? ""}`);
		}
		return lines.join("\n");
	}

	// topic 命中内部工具名：给完整签名（保留原有能力，便于按需要精确查）
	const def = TOOL_DEFS.find((t) => t.name === topic);
	if (def) {
		lines.push(`${def.name}`);
		lines.push("");
		lines.push(def.description);
		lines.push("");
		lines.push("参数 schema（JSON Schema）：");
		try {
			const schema = (def.inputSchema as unknown as { toJSONSchema?: () => unknown }).toJSONSchema?.();
			lines.push(JSON.stringify(schema ?? {}, null, 2));
		} catch {
			lines.push("（无法序列化该 schema）");
		}
		return lines.join("\n");
	}

	// topic 是分组名：只列这组
	const group = HELP_GROUPS.find((g) => g.title === topic || g.title.includes(topic));
	if (group) {
		lines.push(`${group.title} —— ${group.purpose}`);
		lines.push("");
		for (const t of group.tools) {
			const d = TOOL_DEFS.find((x) => x.name === t);
			if (!d) continue;
			lines.push(`${t}`);
			lines.push(`  ${d.description.slice(0, 160)}`);
		}
		return lines.join("\n");
	}

	// 兜底：按关键词模糊找（聚合工具名 + 内部工具名都参与匹配）
	const q = topic.toLowerCase();
	const aggHits = AGGREGATES.filter(
		(a) => a.name.includes(q) || Object.keys(a.actions).some((k) => k.includes(q)),
	);
	if (aggHits.length > 0) {
		lines.push(`没找到名为「${topic}」的工具，但以下聚合工具的 action 匹配：`);
		lines.push("");
		for (const a of aggHits) {
			const acts = Object.keys(a.actions).filter((k) => k.includes(q));
			lines.push(`${a.name} → ${acts.join(" · ")}`);
		}
		return lines.join("\n");
	}

	const hits = TOOL_DEFS.filter(
		(t) => t.name.includes(q) || t.description.toLowerCase().includes(q),
	);
	if (hits.length > 0) {
		lines.push(`没找到名为「${topic}」的工具或分组，但以下 ${hits.length} 个内部工具匹配关键词：`);
		lines.push("");
		for (const t of hits.slice(0, 15)) {
			lines.push(`${t.name} —— ${t.description.slice(0, 100)}`);
		}
		if (hits.length > 15) lines.push(`... 还有 ${hits.length - 15} 个`);
		return lines.join("\n");
	}

	return `没找到「${topic}」。\n\n先调 nf_help（不传 topic）看全部工具与常见意图，再缩小范围。`;
}
