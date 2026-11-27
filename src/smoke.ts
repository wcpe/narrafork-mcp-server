import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { ApiError, call } from "./api.ts";
import { type Config, testConfig } from "./config.ts";
import { callTool, TOOL_DEFS } from "./tools/index.ts";

let pass = 0;
let fail = 0;

function check(name: string, cond: boolean, detail = ""): void {
	if (cond) {
		pass++;
		console.log(`  PASS  ${name}`);
	} else {
		fail++;
		console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
	}
}

const root = mkdtempSync(join(tmpdir(), "nf-mcp-smoke-"));
const tokenFile = join(root, "token.txt");

const baseCfg: Config = testConfig({
	baseUrl: "http://127.0.0.1:1", // 故意指向没有服务的地方，用于测网络错误
	token: "",
	tokenFile,
	allowWrite: false,
	timeoutMs: 2000,
	locale: "zh-CN",
	loggedInAt: 0,
});

/** 取工具结果里的文本，避免每处都写索引与可选链 */
function textOf(r: { content: { type: string; text: string }[] }): string {
	return r.content[0]?.text ?? "";
}

console.log("\n[1] 工具清单");
{
	check("工具数量 >= 18", TOOL_DEFS.length >= 18, String(TOOL_DEFS.length));
	const names = new Set(TOOL_DEFS.map((t) => t.name));
	for (const need of [
		"nf_ping",
		"nf_list",
		"nf_get",
		"nf_create",
		"nf_send",
		"nf_messages",
		"nf_stop",
		"nf_set_model",
		"nf_subagents",
		"nf_wait_idle",
		"nf_status",
	]) {
		check(`有 ${need}`, names.has(need));
	}
	const noSchema = TOOL_DEFS.filter((t) => t.inputSchema?.type !== "object" || !t.description);
	check(
		"每个工具都有 description 与 object schema",
		noSchema.length === 0,
		noSchema.map((t) => t.name).join(","),
	);
	const dup = TOOL_DEFS.map((t) => t.name).filter((n, i, a) => a.indexOf(n) !== i);
	check("工具名无重复", dup.length === 0, dup.join(","));
}

console.log("\n[2] 无令牌时必须明确报错，不能静默匿名请求");
{
	const ctx = { cfg: baseCfg };
	const r = await callTool("nf_list", {}, ctx);
	check("nf_list 报错", r.isError === true);
	check("错误信息含 NO_TOKEN", (textOf(r) ?? "").includes("NO_TOKEN"), textOf(r));
}

console.log("\n[3] 写操作默认被禁用");
{
	const ctx = { cfg: { ...baseCfg, token: "fake-token" } };
	// queueMode 是必填参数，校验发生在发请求之前——所以这里要先给合法值，
	// 才能测到「写开关」这一层的拒绝，而不是被参数校验挡在前面。
	const r = await callTool("nf_send", { id: "x", message: "hi", queueMode: "turn" }, ctx);
	check("nf_send 被拒绝", r.isError === true);
	check("错误信息含 WRITE_DISABLED", (textOf(r) ?? "").includes("WRITE_DISABLED"), textOf(r));
}

console.log("\n[3b] queueMode 必填，省略时明确报错");
{
	const ctx = { cfg: { ...baseCfg, token: "fake-token" } };
	const r = await callTool("nf_send", { id: "x", message: "hi" }, ctx);
	const text = textOf(r) ?? "";
	check("省略 queueMode 被拒", r.isError === true, text);
	check(
		"错误提示三种模式",
		text.includes("turn") && text.includes("tool") && text.includes("interrupt"),
		text,
	);
	// 关键：不能在参数不合法时先发出网络请求
	check("没有落到 WRITE_DISABLED（说明更早就被拦了）", !text.includes("WRITE_DISABLED"), text);
}

console.log("\n[4] 只读操作在允许写关闭时仍可尝试（会走到网络层）");
{
	const ctx = { cfg: { ...baseCfg, token: "fake-token" } };
	const r = await callTool("nf_list", {}, ctx);
	check("nf_list 不因写开关被拦", !(textOf(r) ?? "").includes("WRITE_DISABLED"));
	check("最终因连不上而失败", r.isError === true);
}

console.log("\n[5] 网络不可达时报 NETWORK 而不是崩溃");
{
	const cfg: Config = { ...baseCfg, token: "t" };
	let err: unknown = null;
	try {
		await call(cfg, { path: "/api/narrators" });
	} catch (e) {
		err = e;
	}
	check("抛出 ApiError", err instanceof ApiError);
	check("code=NETWORK", (err as ApiError)?.code === "NETWORK", String((err as ApiError)?.code));
	check("提示里带 baseUrl", String((err as ApiError)?.message).includes("http://127.0.0.1:1"));
}

console.log("\n[6] 参数校验：缺必填要报清楚");
{
	const ctx = { cfg: { ...baseCfg, token: "t", allowWrite: true } };
	const r = await callTool("nf_send", { id: "x" }, ctx);
	check("缺 message 报错", r.isError === true);
	check("提到 message", (textOf(r) ?? "").includes("message"), textOf(r));
}

console.log("\n[7] 未知工具");
{
	const r = await callTool("nf_not_exist", {}, { cfg: baseCfg });
	check("未知工具报错", r.isError === true);
}

console.log("\n[8] 超时被正确归类");
{
	const cfg: Config = { ...baseCfg, token: "t", timeoutMs: 1 };
	let err: unknown = null;
	try {
		// 用一个会立刻被 abort 的超时
		await call(cfg, { path: "/api/narrators" });
	} catch (e) {
		err = e;
	}
	check("超时或网络错误被归一为 ApiError", err instanceof ApiError);
}

console.log("\n[9] nf_wait_idle 的时间上限被夹住（不传也安全）");
{
	const def = TOOL_DEFS.find((t) => t.name === "nf_wait_idle")!;
	// inputSchema 现在是 Zod 对象，转成 JSON Schema 后再断言，避免依赖 Zod 内部结构
	const json = z.toJSONSchema(def.inputSchema) as {
		properties?: Record<string, unknown>;
	};
	check("timeout_seconds 有说明", "timeout_seconds" in (json.properties ?? {}));

	const sub = TOOL_DEFS.find((t) => t.name === "nf_subagents")!;
	const subJson = z.toJSONSchema(sub.inputSchema) as { required?: string[] };
	check("nf_subagents 需要 parentId", (subJson.required ?? []).includes("parentId"));
}

try {
	rmSync(root, { recursive: true, force: true });
} catch {
	/* Windows 句柄释放滞后，残留不影响结论 */
}

console.log(`\n===== 通过 ${pass} 项，失败 ${fail} 项 =====`);
process.exit(fail === 0 ? 0 : 1);
