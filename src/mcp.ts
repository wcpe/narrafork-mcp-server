import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { type Config, resolveToken, tokenLifetime } from "./config.ts";
import { callTool, TOOL_DEFS } from "./tools/index.ts";

/**
 * McpServer 工厂。
 *
 * stdio 模式下全进程只需要一个实例，但 HTTP 模式下每个会话各需要一个：
 * SDK 的 McpServer 一个实例只能挂一个 transport，多会话共用会互相串消息。
 * 因此把建实例的逻辑抽到这里，两种模式都从这里取。
 */

export const VERSION = "0.2.0";

/**
 * 远程（HTTP）模式下默认禁用的工具。
 *
 * nf_login / nf_mfa_verify 在 stdio 下是有意义的——令牌写到本机
 * tokenFile，后续请求都复用它。但 HTTP 服务是多客户端共享一个进程，
 * 谁连上来都能调用这两个工具：
 *
 *   - 会把"某个客户端传的账号密码"登录出的令牌写到服务端宿主机磁盘，
 *     覆盖部署者预置的那份，等于让任意客户端改掉服务端身份；
 *   - 密码会经过公网和调用方日志，比在本地终端输入危险得多。
 *
 * 远程部署的正确做法是部署时用 NARRAFORK_TOKEN 预置令牌，
 * 需要换账号就重启服务，而不是让客户端在线登录。
 */
export const REMOTE_DISABLED_TOOLS = ["nf_login", "nf_mfa_verify"] as const;

export interface CreateServerOptions {
	cfg: Config;
	/** 额外禁用的工具名（--disable-tools），与远程默认禁用项合并 */
	disabledTools?: readonly string[];
	/** 是否为远程（HTTP）模式：影响 instructions 文案与默认禁用项 */
	remote?: boolean;
}

/**
 * 生成 instructions。
 *
 * 这段文本会作为会话上下文交给调用方模型，因此必须反映**当前**配置：
 * 令牌有没有、写开关开没开、令牌还要多久到期。
 */
export function buildInstructions(cfg: Config, remote: boolean): string {
	const hasToken = resolveToken(cfg) !== "";
	const writeState = cfg.allowWrite
		? "已允许"
		: "被禁用（在服务端运行 narrafork-mcp set allowWrite true 才可创建/发消息/停止/改模型）";
	const tokenState = hasToken ? "已配置" : "缺失（服务端未预置 NARRAFORK_TOKEN）";

	// 令牌寿命提醒：30 天绝对上限是服务端硬规则，续期也突破不了。
	// 提前告知调用方，避免长任务跑到一半突然全部失败。
	let expiryNote = "";
	if (hasToken) {
		const life = tokenLifetime(cfg);
		if (life.expired) {
			expiryNote = "\n⚠ 登录令牌已超过 30 天上限，任何调用都会失败。需要服务端重新登录。";
		} else if (life.shouldRelogin) {
			const days = Math.max(0, Math.floor((life.remainingMs ?? 0) / 86_400_000));
			expiryNote = `\n⚠ 登录令牌将在约 ${days} 天后到达 30 天上限，需要服务端重新登录，避免任务中途中断。`;
		}
	}

	// 远程模式下不能自助登录，必须明确告诉调用方别去找登录工具
	const loginNote = remote
		? "\n令牌由服务端运维方预置；若返回 NO_TOKEN 或 TOKEN_EXPIRED，请让部署者重新配置，不要尝试在线登录。"
		: "";

	// 长耗时工具在公网隧道下更容易被中间层超时切断，提前给出替代路径
	const timeoutNote = remote
		? "\n注意：nf_wait_idle / nf_watch 会同步等待任务跑完，经由公网隧道可能被中间层超时中断。长任务建议改用 nf_status / nf_messages 轮询。"
		: "";

	return `控制 NarraFork 会话。常用流程：nf_ping 探活 → nf_list 找会话 → nf_questions（不传 id）查哪些会话卡在提问 → nf_answer 作答；发任务用 nf_send，nf_wait_idle 等跑完，nf_watch 读结果。其它：nf_create 建会话、nf_stop 打断、nf_set_model 换模型、nf_subagents 看子代理。
当前 baseUrl=${cfg.baseUrl}；写操作${writeState}；令牌${tokenState}。${loginNote}${timeoutNote}${expiryNote}`;
}

/**
 * 建一个绑定好全部工具的 McpServer 实例。
 *
 * 每次调用返回全新实例，可安全地供多个会话各自持有。
 */
export function createMcpServer(opts: CreateServerOptions): McpServer {
	const { cfg, remote = false } = opts;
	const disabled = new Set<string>([
		...(remote ? REMOTE_DISABLED_TOOLS : []),
		...(opts.disabledTools ?? []),
	]);

	const server = new McpServer(
		{ name: "narrafork-mcp", title: "NarraFork 控制台", version: VERSION },
		{ instructions: buildInstructions(cfg, remote) },
	);

	/*
	 * 注册工具。
	 *
	 * 工具的 inputSchema 已经是 Zod 对象（见 tools.ts 的 S），SDK 会据此
	 * 生成 tools/list 需要的 JSON Schema，并在 tools/call 时先做一次校验。
	 * 校验失败时 SDK 自行返回协议级错误，因此这里的 handler 只需处理业务异常。
	 */
	for (const def of TOOL_DEFS) {
		// 被禁用的工具干脆不注册：tools/list 里看不到，调用会走 SDK 的"工具不存在"
		if (disabled.has(def.name)) continue;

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

	return server;
}

/** 实际注册的工具数（用于启动日志，避免打印与实际不符的数量） */
export function enabledToolCount(opts: CreateServerOptions): number {
	const disabled = new Set<string>([
		...(opts.remote ? REMOTE_DISABLED_TOOLS : []),
		...(opts.disabledTools ?? []),
	]);
	return TOOL_DEFS.filter((d) => !disabled.has(d.name)).length;
}
