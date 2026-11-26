import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig, resolveToken } from "./config.ts";
import { createMcpServer, enabledToolCount } from "./mcp.ts";

/**
 * MCP 服务端入口（stdio 模式）。
 *
 * 协议层交给官方 SDK：分帧、协议版本协商、生命周期、错误码、JSON-RPC
 * 校验全部由它负责。本文件只做两件事：建好 server、把 stdio 接上去。
 *
 * 工具注册已抽到 mcp.ts，因为 HTTP 模式需要按会话建多个实例。
 * 业务逻辑仍全部在 tools.ts 的 callTool 里。
 */

const cfg = loadConfig();

/** 与 SDK 把日志写到 stderr 的做法一致；stdout 是协议通道，绝不能写日志 */
function log(...parts: unknown[]): void {
	process.stderr.write(
		`[narrafork-mcp ${new Date().toISOString()}] ${parts.map((p) => String(p)).join(" ")}\n`,
	);
}

// stdio 也支持 --profile：由 CLI 传下来，未指定时用 compact
const profileFlag = process.argv.includes("--profile=full")
	? ("full" as const)
	: ("compact" as const);
const server = createMcpServer({ cfg, profile: profileFlag });
const transport = new StdioServerTransport();

await server.connect(transport);

const hasToken = resolveToken(cfg) !== "";
log(
	`启动：模式=stdio baseUrl=${cfg.baseUrl} 工具=${enabledToolCount({ cfg, profile: profileFlag })} 写=${cfg.allowWrite ? "开" : "关"} 令牌=${hasToken ? "已配置" : "缺失"}`,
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
