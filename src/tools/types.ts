import { z } from "zod";
import type { Config } from "../config.ts";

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

export type Args = Record<string, unknown>;

/**
 * 一个模块的处理函数。
 *
 * 返回 ToolResult 表示"这个工具归我管，结果在此"；
 * 返回 null 表示"不是我的工具"，由调用方继续问下一个模块。
 * index.ts 会断言每个已声明工具都有归属，避免静默失效。
 */
export type ToolHandler = (name: string, args: Args, ctx: ToolCtx) => Promise<ToolResult | null>;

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
function propToZod(prop: PropSchema, zmod: typeof z): z.ZodType {
	let schema: z.ZodType;
	switch (prop.type) {
		case "string":
			schema = zmod.string();
			break;
		case "number":
			schema = zmod.number();
			break;
		case "boolean":
			schema = zmod.boolean();
			break;
		case "array":
			if (!prop.items) throw new Error("数组属性缺少 items 定义");
			schema = zmod.array(propToZod(prop.items, zmod));
			break;
		case "object":
			schema = zmod.record(zmod.string(), zmod.unknown());
			break;
		default:
			throw new Error(`不支持的属性类型：${String((prop as PropSchema).type)}`);
	}
	if (prop.description) schema = schema.describe(prop.description);
	if (prop.default !== undefined) schema = schema.default(prop.default);
	return schema;
}

/**
 * 构造工具参数 schema：同一份紧凑声明产出 Zod，供官方 SDK 使用。
 *
 * 所有模块共用这一个辅助函数，保证参数声明的形态一致。
 */
export function S(
	props: Record<string, PropSchema>,
	required?: string[],
): z.ZodObject<z.ZodRawShape> {
	const shape: Record<string, z.ZodType> = {};
	for (const [key, prop] of Object.entries(props)) {
		let field = propToZod(prop, z);
		if (!required?.includes(key)) field = field.optional();
		shape[key] = field;
	}
	return z.object(shape);
}

export function str(a: Args, k: string, required = true): string {
	const v = a[k];
	if (typeof v === "string") return v;
	if (required) throw new Error(`缺少字符串参数 ${k}`);
	return "";
}

export function optStr(a: Args, k: string): string | undefined {
	const v = a[k];
	return typeof v === "string" && v !== "" ? v : undefined;
}

export function num(a: Args, k: string, def?: number): number {
	const v = a[k];
	if (typeof v === "number" && Number.isFinite(v)) return v;
	if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
	if (def !== undefined) return def;
	throw new Error(`缺少数字参数 ${k}`);
}

export function optNum(a: Args, k: string): number | undefined {
	const v = a[k];
	return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

export function arr(a: Args, k: string): string[] | undefined {
	const v = a[k];
	return Array.isArray(v) ? v.map(String) : undefined;
}

export function ok(payload: unknown): ToolResult {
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

export function fail(message: string): ToolResult {
	return { content: [{ type: "text", text: `错误：${message}` }], isError: true };
}
