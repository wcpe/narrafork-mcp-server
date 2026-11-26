/**
 * 危险反思（danger reflection）的强制策略。
 *
 * 背景：NarraFork 的 `PATCH /api/narrators/:id/reflection-overrides` 允许把
 * `dangerReflectionOverride` 设成 `inherit`（跟随全局）甚至 `off`（彻底关闭）。
 * 对一个能被外部 AI 驱动的服务来说，这两条都是逃生口：
 *
 *   - `inherit` 看着无害，但全局一改，会话的防护就跟着消失，而调用方
 *     以为自己设过、不会再管；
 *   - `off` 直接关掉危险动作前的反思，等于允许 AI 不经思考就执行
 *     reset / push / 删除这类不可逆操作。
 *
 * 因此本包在**工具层**加一道前置拦截：凡是要触碰反思设置的地方，
 * 一律只接受显式级别（light / standard / strict），不接受跟随、不接受关闭。
 *
 * 注意这是**应用层约定**，不是安全边界。NarraFork 服务端仍接受 `inherit`
 * 与 `off`，任何绕过本包直接打 REST 的客户端都不受此约束。真正的硬约束
 * 必须在服务端实现（见 README 的安全说明）。
 */

/** 允许显式指定的反思级别，从宽松到严格 */
export const REFLECTION_LEVELS = ["light", "standard", "strict"] as const;

export type ReflectionLevel = (typeof REFLECTION_LEVELS)[number];

/**
 * 被刻意拒绝的取值。
 *
 * 单独列出来是为了在报错里说清"为什么不行"，而不是笼统地说参数非法——
 * 调用方（往往是模型）看到原因才可能换一个正确的值，否则只会反复重试。
 */
export const FORBIDDEN_REFLECTION_VALUES = ["inherit", "off"] as const;

const LEVEL_SET = new Set<string>(REFLECTION_LEVELS);

export function isReflectionLevel(v: unknown): v is ReflectionLevel {
	return typeof v === "string" && LEVEL_SET.has(v);
}

/**
 * 解析调用方给的反思级别，非法值直接抛错。
 *
 * 报错文案区分三种情况：缺失、被禁用的逃生口、拼错。三者的修复动作不同，
 * 混在一起会让调用方不知道该补参数还是换值。
 */
export function requireReflectionLevel(
	raw: unknown,
	field = "dangerReflectionOverride",
): ReflectionLevel {
	if (raw === undefined || raw === null || raw === "") {
		throw new Error(
			`必须显式指定 ${field}。可选：${REFLECTION_LEVELS.join(" | ")}。` +
				`本服务不接受 inherit（跟随全局）——全局一改，会话的防护会静默消失。`,
		);
	}
	if (typeof raw === "string" && (FORBIDDEN_REFLECTION_VALUES as readonly string[]).includes(raw)) {
		const why =
			raw === "off"
				? "off 会彻底关闭危险动作前的反思，等于允许不经思考执行不可逆操作"
				: "inherit 会让防护随全局漂移，调用方无法确认它仍生效";
		throw new Error(`拒绝 ${field}=${raw}：${why}。请改用 ${REFLECTION_LEVELS.join(" | ")} 之一。`);
	}
	if (!isReflectionLevel(raw)) {
		throw new Error(`未知的 ${field}=${String(raw)}。可选：${REFLECTION_LEVELS.join(" | ")}。`);
	}
	return raw;
}

/**
 * 新建会话时使用的默认反思级别。
 *
 * 用最宽松的 `light`：既不增加太多摩擦，又保证"开启且不可关闭"这条底线。
 * 没有提供关闭选项，是刻意的——这个参数不接受 undefined 以外的任何缺口。
 */
export const DEFAULT_REFLECTION_LEVEL: ReflectionLevel = "light";
