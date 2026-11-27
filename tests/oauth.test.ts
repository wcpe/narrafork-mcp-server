import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { buildWwwAuthenticate, createOAuthServer, isOAuthPath } from "../src/oauth.ts";

/**
 * OAuth 授权服务器的行为测试。
 *
 * 这里不发真实网络请求：直接构造 req/res 桩件驱动 handle()，
 * 这样能精确断言状态码、头、响应体，且不需要起监听端口。
 *
 * 重点覆盖三类容易出错的地方：
 *   1. PKCE 必须是 S256，plain 要拒绝
 *   2. 授权码一次性，重放要失败
 *   3. refresh 轮换后旧值立即失效
 */

const API_KEY = "test-api-key-at-least-16-chars";
const ISSUER = "https://example.test";
const MCP_PATH = "/mcp";

/** 最小 req 桩件：只需异步产出 body */
function makeReq(method: string, body?: unknown): IncomingMessage {
	const raw =
		body === undefined
			? ""
			: typeof body === "string"
				? body
				: new URLSearchParams(body as Record<string, string>).toString();
	const req = {
		method,
		headers: { "content-type": "application/x-www-form-urlencoded" },
		async *[Symbol.asyncIterator]() {
			if (raw) yield Buffer.from(raw);
		},
	} as unknown as IncomingMessage;
	return req;
}

interface Captured {
	status: number;
	headers: Record<string, string>;
	body: string;
}

/** 最小 res 桩件：记录状态、头与 body */
function makeRes(): { res: ServerResponse; captured: Captured } {
	const captured: Captured = { status: 0, headers: {}, body: "" };
	const res = {
		writeHead(status: number, headers?: Record<string, string>) {
			captured.status = status;
			Object.assign(captured.headers, headers ?? {});
			return res;
		},
		setHeader(k: string, v: string) {
			captured.headers[k.toLowerCase()] = v;
		},
		end(chunk?: string) {
			if (chunk) captured.body += chunk;
		},
	} as unknown as ServerResponse;
	return { res, captured };
}

function b64url(buf: Buffer): string {
	return buf.toString("base64url");
}

const VERIFIER = "a".repeat(64);
const CHALLENGE = b64url(createHash("sha256").update(VERIFIER).digest());

function makeServer(log: string[] = []) {
	return createOAuthServer({
		issuer: ISSUER,
		mcpPath: MCP_PATH,
		apiKeys: [API_KEY],
		log: (m) => log.push(m),
	});
}

/** 走完 authorize → 拿授权码，返回 code */
async function getAuthCode(
	server: ReturnType<typeof makeServer>,
	clientId = "c1",
): Promise<string> {
	const { res, captured } = makeRes();
	await server.handle(
		makeReq("POST", {
			client_id: clientId,
			redirect_uri: "https://client.test/cb",
			code_challenge: CHALLENGE,
			code_challenge_method: "S256",
			state: "xyz",
			password: API_KEY,
		}),
		res,
		new URL(`${ISSUER}/oauth/authorize`),
	);
	expect(captured.status).toBe(302);
	const loc = new URL(captured.headers.location ?? "");
	return loc.searchParams.get("code") ?? "";
}

describe("路径归属", () => {
	it("认领 OAuth 与元数据路径", () => {
		for (const p of [
			"/.well-known/oauth-protected-resource",
			"/.well-known/oauth-authorization-server",
			"/oauth/authorize",
			"/oauth/token",
			"/oauth/register",
		]) {
			expect(isOAuthPath(p), p).toBe(true);
		}
	});

	it("不认领 MCP 端点与健康检查", () => {
		expect(isOAuthPath("/mcp")).toBe(false);
		expect(isOAuthPath("/healthz")).toBe(false);
	});
});

describe("元数据发现", () => {
	it("受保护资源元数据指向授权服务器", () => {
		const meta = makeServer().protectedResourceMetadata();
		expect(meta.resource).toBe(`${ISSUER}${MCP_PATH}`);
		expect(meta.authorization_servers).toEqual([ISSUER]);
	});

	it("授权服务器元数据给出三个端点", () => {
		const meta = makeServer().authorizationServerMetadata();
		expect(meta.authorization_endpoint).toBe(`${ISSUER}/oauth/authorize`);
		expect(meta.token_endpoint).toBe(`${ISSUER}/oauth/token`);
		expect(meta.registration_endpoint).toBe(`${ISSUER}/oauth/register`);
	});

	it("只声明 S256，不声明 plain", () => {
		const meta = makeServer().authorizationServerMetadata();
		expect(meta.code_challenge_methods_supported).toEqual(["S256"]);
		expect(meta.code_challenge_methods_supported).not.toContain("plain");
	});

	it("401 的 WWW-Authenticate 带 resource_metadata（缺了客户端就发现不了授权服务器）", () => {
		const h = buildWwwAuthenticate(ISSUER, MCP_PATH, "narrafork-mcp");
		expect(h).toContain("resource_metadata=");
		expect(h).toContain("/.well-known/oauth-protected-resource");
		expect(h).toContain("Bearer");
	});
});

describe("授权端点", () => {
	it("密钥正确时回跳并带 code 与 state", async () => {
		const { res, captured } = makeRes();
		await makeServer().handle(
			makeReq("POST", {
				client_id: "c1",
				redirect_uri: "https://client.test/cb",
				code_challenge: CHALLENGE,
				code_challenge_method: "S256",
				state: "xyz",
				password: API_KEY,
			}),
			res,
			new URL(`${ISSUER}/oauth/authorize`),
		);
		expect(captured.status).toBe(302);
		const loc = new URL(captured.headers.location ?? "");
		expect(loc.searchParams.get("code")).toBeTruthy();
		expect(loc.searchParams.get("state")).toBe("xyz");
	});

	it("密钥错误时拒绝，且不签发授权码", async () => {
		const { res, captured } = makeRes();
		await makeServer().handle(
			makeReq("POST", {
				client_id: "c1",
				redirect_uri: "https://client.test/cb",
				code_challenge: CHALLENGE,
				code_challenge_method: "S256",
				password: "wrong-key",
			}),
			res,
			new URL(`${ISSUER}/oauth/authorize`),
		);
		expect(captured.status).toBe(401);
		expect(captured.headers.location).toBeUndefined();
	});

	it("拒绝 plain PKCE", async () => {
		const { res, captured } = makeRes();
		await makeServer().handle(
			makeReq("GET"),
			res,
			new URL(
				`${ISSUER}/oauth/authorize?client_id=c1&redirect_uri=https%3A%2F%2Fc.test%2Fcb&code_challenge=x&code_challenge_method=plain`,
			),
		);
		expect(captured.status).toBe(400);
	});

	it("缺少 PKCE 参数时拒绝", async () => {
		const { res, captured } = makeRes();
		await makeServer().handle(
			makeReq("GET"),
			res,
			new URL(`${ISSUER}/oauth/authorize?client_id=c1&redirect_uri=https%3A%2F%2Fc.test%2Fcb`),
		);
		expect(captured.status).toBe(400);
	});
});

describe("令牌端点", () => {
	it("授权码换令牌成功", async () => {
		const server = makeServer();
		const code = await getAuthCode(server);
		const { res, captured } = makeRes();
		await server.handle(
			makeReq("POST", {
				grant_type: "authorization_code",
				code,
				redirect_uri: "https://client.test/cb",
				code_verifier: VERIFIER,
			}),
			res,
			new URL(`${ISSUER}/oauth/token`),
		);
		expect(captured.status).toBe(200);
		const body = JSON.parse(captured.body);
		expect(body.access_token).toBe(API_KEY);
		expect(body.token_type).toBe("Bearer");
		expect(body.refresh_token).toBeTruthy();
		expect(body.expires_in).toBe(3600);
	});

	it("PKCE 校验失败则不签发", async () => {
		const server = makeServer();
		const code = await getAuthCode(server);
		const { res, captured } = makeRes();
		await server.handle(
			makeReq("POST", {
				grant_type: "authorization_code",
				code,
				redirect_uri: "https://client.test/cb",
				code_verifier: "wrong-verifier",
			}),
			res,
			new URL(`${ISSUER}/oauth/token`),
		);
		expect(captured.status).toBe(400);
		expect(JSON.parse(captured.body).error).toBe("invalid_grant");
	});

	it("授权码只能用一次，重放被拒", async () => {
		const log: string[] = [];
		const server = makeServer(log);
		const code = await getAuthCode(server);

		const first = makeRes();
		await server.handle(
			makeReq("POST", {
				grant_type: "authorization_code",
				code,
				redirect_uri: "https://client.test/cb",
				code_verifier: VERIFIER,
			}),
			first.res,
			new URL(`${ISSUER}/oauth/token`),
		);
		expect(first.captured.status).toBe(200);

		const second = makeRes();
		await server.handle(
			makeReq("POST", {
				grant_type: "authorization_code",
				code,
				redirect_uri: "https://client.test/cb",
				code_verifier: VERIFIER,
			}),
			second.res,
			new URL(`${ISSUER}/oauth/token`),
		);
		expect(second.captured.status).toBe(400);
		expect(log.some((l) => l.includes("重放"))).toBe(true);
	});

	it("redirect_uri 与授权时不一致则拒绝", async () => {
		const server = makeServer();
		const code = await getAuthCode(server);
		const { res, captured } = makeRes();
		await server.handle(
			makeReq("POST", {
				grant_type: "authorization_code",
				code,
				redirect_uri: "https://attacker.test/cb",
				code_verifier: VERIFIER,
			}),
			res,
			new URL(`${ISSUER}/oauth/token`),
		);
		expect(captured.status).toBe(400);
	});

	it("不存在的授权码被拒", async () => {
		const { res, captured } = makeRes();
		await makeServer().handle(
			makeReq("POST", {
				grant_type: "authorization_code",
				code: "__nope__",
				redirect_uri: "https://client.test/cb",
				code_verifier: VERIFIER,
			}),
			res,
			new URL(`${ISSUER}/oauth/token`),
		);
		expect(captured.status).toBe(400);
	});

	it("refresh 换取新令牌，且旧 refresh 立即失效", async () => {
		const server = makeServer();
		const code = await getAuthCode(server);

		const t1 = makeRes();
		await server.handle(
			makeReq("POST", {
				grant_type: "authorization_code",
				code,
				redirect_uri: "https://client.test/cb",
				code_verifier: VERIFIER,
			}),
			t1.res,
			new URL(`${ISSUER}/oauth/token`),
		);
		const refresh1 = JSON.parse(t1.captured.body).refresh_token as string;

		const r1 = makeRes();
		await server.handle(
			makeReq("POST", { grant_type: "refresh_token", refresh_token: refresh1 }),
			r1.res,
			new URL(`${ISSUER}/oauth/token`),
		);
		expect(r1.captured.status).toBe(200);
		const refresh2 = JSON.parse(r1.captured.body).refresh_token as string;
		expect(refresh2).not.toBe(refresh1);

		// 旧值重放应失败（轮换的意义就在这里）
		const r2 = makeRes();
		await server.handle(
			makeReq("POST", { grant_type: "refresh_token", refresh_token: refresh1 }),
			r2.res,
			new URL(`${ISSUER}/oauth/token`),
		);
		expect(r2.captured.status).toBe(400);
	});

	it("不支持的 grant_type 明确报错", async () => {
		const { res, captured } = makeRes();
		await makeServer().handle(
			makeReq("POST", { grant_type: "password" }),
			res,
			new URL(`${ISSUER}/oauth/token`),
		);
		expect(captured.status).toBe(400);
		expect(JSON.parse(captured.body).error).toBe("unsupported_grant_type");
	});
});

describe("动态客户端注册", () => {
	it("注册返回 client_id 与回显的回调地址", async () => {
		const { res, captured } = makeRes();
		await makeServer().handle(
			makeReq("POST", {
				redirect_uris: ["https://chatgpt.com/connector/oauth/abc"],
				client_name: "ChatGPT",
			}),
			res,
			new URL(`${ISSUER}/oauth/register`),
		);
		expect(captured.status).toBe(201);
		const body = JSON.parse(captured.body);
		expect(body.client_id).toMatch(/^nf_/);
		expect(body.redirect_uris).toEqual(["https://chatgpt.com/connector/oauth/abc"]);
		expect(body.token_endpoint_auth_method).toBe("none");
	});

	it("没有 redirect_uris 则拒绝", async () => {
		const { res, captured } = makeRes();
		await makeServer().handle(makeReq("POST", {}), res, new URL(`${ISSUER}/oauth/register`));
		expect(captured.status).toBe(400);
	});

	it("注册后的客户端仍要过密钥门禁才能拿码", async () => {
		const server = makeServer();
		const reg = makeRes();
		await server.handle(
			makeReq("POST", { redirect_uris: ["https://c.test/cb"] }),
			reg.res,
			new URL(`${ISSUER}/oauth/register`),
		);
		const clientId = JSON.parse(reg.captured.body).client_id as string;

		// 不带正确密钥 → 401
		const bad = makeRes();
		await server.handle(
			makeReq("POST", {
				client_id: clientId,
				redirect_uri: "https://c.test/cb",
				code_challenge: CHALLENGE,
				code_challenge_method: "S256",
				password: "guess",
			}),
			bad.res,
			new URL(`${ISSUER}/oauth/authorize`),
		);
		expect(bad.captured.status).toBe(401);
	});

	it("已注册客户端使用未注册的回调地址被拒（防开放重定向）", async () => {
		const server = makeServer();
		const reg = makeRes();
		await server.handle(
			makeReq("POST", { redirect_uris: ["https://c.test/cb"] }),
			reg.res,
			new URL(`${ISSUER}/oauth/register`),
		);
		const clientId = JSON.parse(reg.captured.body).client_id as string;

		const { res, captured } = makeRes();
		await server.handle(
			makeReq("GET"),
			res,
			new URL(
				`${ISSUER}/oauth/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent("https://evil.test/cb")}&code_challenge=${CHALLENGE}&code_challenge_method=S256`,
			),
		);
		expect(captured.status).toBe(400);
	});
});

describe("方法限制", () => {
	it("令牌端点只接受 POST", async () => {
		const { res, captured } = makeRes();
		await makeServer().handle(makeReq("GET"), res, new URL(`${ISSUER}/oauth/token`));
		expect(captured.status).toBe(405);
	});

	it("注册端点只接受 POST", async () => {
		const { res, captured } = makeRes();
		await makeServer().handle(makeReq("GET"), res, new URL(`${ISSUER}/oauth/register`));
		expect(captured.status).toBe(405);
	});
});
