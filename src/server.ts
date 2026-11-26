import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig, resolveToken, tokenLifetime } from "./config.ts";
import { callTool, TOOL_DEFS } from "./tools.ts";

const VERSION = "0.2.0";

/**
 * MCP 服务端入口。
 *
 * 协议层交给官方 SDK（@modelcontextprotocol/sdk）：分帧、协议版本协商、
 * 生命周期、错误码、JSON-RPC 校验全部由它负责，本文件只做三件事：
 * 建 server、把 50 个工具注册进去、把 stdout/stderr 的分工交代清楚。
 *
 * 业务逻辑仍全部在 tools.ts 的 callTool 里，未做任何改动。
 */

const cfg = loadConfig();

/** 与 SDK 把日志写到 stderr 的做法一致；stdout 是协议通道，绝不能写日志 */
function log(...parts: unknown[]): void {
	process.stderr.write(
		`[narrafork-mcp ${new Date().toISOString()}] ${parts.map((p) => String(p)).join(" ")}\n`,
	);
}

function buildInstructions(): string {
	const hasToken = resolveToken(cfg) !== "";
	const writeState = cfg.allowWrite
		? "已允许"
		: "被禁用（运行 narrafork-mcp set allowWrite true 才可创建/发消息/停止/改模型）";
	const tokenState = hasToken ? "已配置" : "缺失（先运行 narrafork-mcp login）";

	// 令牌寿命提醒：30 天绝对上限是服务端硬规则，续期也突破不了。
	// 提前告知调用方，避免长任务跑到一半突然全部失败。
	let expiryNote = "";
	if (hasToken) {
		const life = tokenLifetime(cfg);
		if (life.expired) {
			expiryNote = "\n⚠ 登录令牌已超过 30 天上限，任何调用都会失败。让用户运行 narrafork-mcp login。";
		} else if (life.shouldRelogin) {
			const days = Math.max(0, Math.floor((life.remainingMs ?? 0) / 86_400_000));
			expiryNote = `\n⚠ 登录令牌将在约 ${days} 天后到达 30 天上限，建议提醒用户运行 narrafork-mcp login，避免任务中途中断。`;
		}
	}

	return `控制 NarraFork 会话。常用流程：nf_ping 探活 → nf_list 找会话 → nf_questions（不传 id）查哪些会话卡在提问 → nf_answer 作答；发任务用 nf_send，nf_wait_idle 等跑完，nf_watch 读结果。其它：nf_create 建会话、nf_stop 打断、nf_set_model 换模型、nf_subagents 看子代理。
当前 baseUrl=${cfg.baseUrl}；写操作${writeState}；令牌${tokenState}。${expiryNote}`;
}

const server = new McpServer(
	{ name: "narrafork-mcp", title: "NarraFork 控制台", version: VERSION },
	{ instructions: buildInstructions() },
);

/*
 * 注册全部工具。
 *
 * 工具的 inputSchema 已经是 Zod 对象（见 tools.ts 的 S），SDK 会据此
 * 生成 tools/list 需要的 JSON Schema，并在 tools/call 时先做一次校验。
 * 校验失败时 SDK 自行返回协议级错误，因此这里的 handler 只需处理业务异常。
 */
for (const def of TOOL_DEFS) {
	server.registerTool(
		def.name,
		{
			description: def.description,
			inputSchema: def.inputSchema,
			...(def.annotations ? { annotations: def.annotations as Record<string, unknown> } : {}),
		},
		async (args: Record<string, unknown>) => {
			const result = await callTool(def.name, args, { cfg });
			// callTool 返回的形态与 CallToolResult 一致，直接透传
			return result as { content: { type: "text"; text: string }[]; isError?: boolean };
		},
	);
}

const transport = new StdioServerTransport();

await server.connect(transport);

const hasToken = resolveToken(cfg) !== "";
log(
	`启动：baseUrl=${cfg.baseUrl} 工具=${TOOL_DEFS.length} 写=${cfg.allowWrite ? "开" : "关"} 令牌=${hasToken ? "已配置" : "缺失"}`,
);
if (!hasToken) {
	log("警告：没有登录令牌，任何调用都会返回 NO_TOKEN。先运行 `narrafork-mcp login`。");
}

/* stdin 关闭时干净退出；SDK 的 transport 会先处理完在飞请求 */
process.on("SIGINT", () => {
	void server.close().finally(() => process.exit(0));
});
process.on("SIGTERM", () => {
	void server.close().finally(() => process.exit(0));
});
