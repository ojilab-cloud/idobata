import { createExecutionContext, env } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import type { Env } from "./frameworks/cloudflare/env";
import worker from "./index";
import {
  bytesToBase64,
  bytesToBase64Url,
  stringToBase64Url,
} from "./interface-adapters/shared/base64url";

type SigningKey = {
  readonly kid: string;
  readonly privateKey: CryptoKey;
  readonly jwk: Readonly<Record<string, unknown>>;
};

async function generateSigningKey(kid: string): Promise<SigningKey> {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const exported = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  return {
    kid,
    privateKey: pair.privateKey,
    jwk: { kid, kty: "RSA", alg: "RS256", use: "sig", n: exported.n, e: exported.e },
  };
}

async function signToken(
  key: SigningKey,
  payload: Readonly<Record<string, unknown>>,
): Promise<string> {
  const header = stringToBase64Url(JSON.stringify({ alg: "RS256", kid: key.kid }));
  const body = stringToBase64Url(JSON.stringify(payload));
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key.privateKey,
    new TextEncoder().encode(`${header}.${body}`),
  );
  return `${header}.${body}.${bytesToBase64Url(new Uint8Array(signature))}`;
}

afterEach(() => vi.unstubAllGlobals());
it("issues consent-bound short-lived tokens, checks client, actor and current scopes, and rejects renewal", async () => {
  const origin = "https://broker.example.com";
  const clientId = "https://client.example.com/metadata.json";
  const redirectUri = "https://client.example.com/callback";
  const team = "team.cloudflareaccess.com";
  const key = await generateSigningKey("test");
  const assertion = await signToken(key, {
    iss: `https://${team}`,
    aud: "app",
    sub: "user",
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 300,
  });
  vi.stubGlobal("fetch", async (input: string | URL) => {
    if (String(input) === clientId)
      return Response.json({
        client_id: clientId,
        client_name: "test",
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code"],
        response_types: ["code"],
      });
    if (String(input) === `https://${team}/cdn-cgi/access/certs`)
      return Response.json({ keys: [key.jwk] });
    throw new Error("Unexpected network request");
  });
  const bindings = {
    ...env,
    DB: env.DB,
    OAUTH_KV_V2: env.OAUTH_KV_V2,
    ACCESS_TEAM_DOMAIN: team,
    ACCESS_AUD: "app",
    CONFIG_ENCRYPTION_KEY_ID: "test",
    CONFIG_ENCRYPTION_KEY: bytesToBase64(crypto.getRandomValues(new Uint8Array(32))),
    MCP_ALLOWED_HOSTNAMES: "broker.example.com",
    MCP_RESOURCE: `${origin}/mcp`,
    MCP_CLIENTS_JSON: JSON.stringify([
      { clientId, redirectUri, scopes: ["messages:read", "groups:read"] },
    ]),
    ACTOR_SCOPES_JSON: JSON.stringify({ user: ["messages:read", "deliveries:read"] }),
  };
  const call = (path: string, init: RequestInit = {}) =>
    worker.fetch(
      new Request(origin + path, init) as Parameters<typeof worker.fetch>[0],
      bindings as unknown as Env,
      createExecutionContext(),
    );
  const discovery = await call("/.well-known/oauth-authorization-server");
  expect(await discovery.json()).toMatchObject({
    grant_types_supported: ["authorization_code"],
    code_challenge_methods_supported: ["S256"],
    revocation_endpoint: `${origin}/oauth/token`,
  });
  const resource = await call("/.well-known/oauth-protected-resource/mcp");
  expect(await resource.json()).toMatchObject({
    resource: `${origin}/mcp`,
    resource_name: "idobata MCP",
  });
  const headers = { "Cf-Access-Jwt-Assertion": assertion };
  const verifier = stringToBase64Url("test-code-verifier-long-enough-to-be-used-for-s256");
  const challenge = bytesToBase64Url(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))),
  );
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    state: "test",
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    scope: "messages:read groups:read deliveries:read offline_access",
    resource: `${origin}/mcp`,
  });
  const path = "/oauth/authorize";
  expect((await call(`${path}?${params}`)).status).toBe(401);
  expect(
    (await call(`${path}?${params.toString().replace("callback", "unknown")}`, { headers })).status,
  ).toBe(403);
  const plain = new URLSearchParams(params);
  plain.set("code_challenge_method", "plain");
  expect((await call(`${path}?${plain}`, { headers })).status).toBe(400);
  for (const [locale, preference] of [
    ["en", { "Accept-Language": "en" }],
    ["ja", { "Accept-Language": "ja-JP,en;q=0.5" }],
    ["ja", { "Accept-Language": "en", Cookie: "__Host-locale=ja" }],
  ] as const) {
    const res = await call(`${path}?${params}`, { headers: { ...headers, ...preference } });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Language")).toBe(locale);
    expect(res.headers.get("Vary")).toContain("Cookie");
    expect(res.headers.get("Content-Security-Policy")).toBe(
      "default-src 'none'; frame-ancestors 'none'; form-action 'self' https:",
    );
    const text = await res.text();
    expect(text).toContain(`<html lang="${locale}">`);
    expect(text).toContain('<meta name="color-scheme" content="dark">');
    expect(text).toContain('<meta name="viewport" content="width=device-width, initial-scale=1">');
    expect(text).toContain(
      `<title>${locale === "ja" ? "MCP 連携の確認" : "Confirm MCP connection"} · idobata</title>`,
    );
    expect(text).toContain("<p>idobata</p>");
    expect(text).not.toContain("notification-broker");
    expect(text).toContain(
      locale === "ja" ? "15 分間のアクセスを許可しますか？" : "Allow access for 15 minutes?",
    );
    expect(text).toContain('name="decision" value="deny"');
    expect(text).toContain('name="decision" value="allow"');
    expect(text).not.toMatch(/<style|<script|style=|groups:read|deliveries:read|offline_access/);
  }
  const get = async () => {
    const res = await call(`${path}?${params}`, { headers });
    const text = await res.text();
    expect(res.status, text.slice(0, 160)).toBe(200);
    expect(text).toContain("messages:read");
    expect(text).not.toMatch(/groups:read|deliveries:read|offline_access/);
    const handle = text.match(/name="handle" value="([^"]+)"/)?.[1] ?? "";
    const cookie = res.headers.get("set-cookie")?.split(";")[0] ?? "";
    return (decision: string, override: Record<string, string | undefined> = {}) => {
      const consentHeaders = new Headers({ ...headers, origin, cookie });
      for (const [name, value] of Object.entries(override)) {
        if (value === undefined) consentHeaders.delete(name);
        else consentHeaders.set(name, value);
      }
      return call(path, {
        method: "POST",
        headers: consentHeaders,
        body: new URLSearchParams({ handle, decision }),
      });
    };
  };
  expect((await (await get())("deny")).status).toBe(403);
  expect((await (await get())("allow", { cookie: undefined })).status).toBe(400);
  expect((await (await get())("allow", { origin: undefined })).status).toBe(403);
  const otherAssertion = await signToken(key, {
    iss: `https://${team}`,
    aud: "app",
    sub: "other-user",
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 300,
  });
  const changedAccount = await (await get())("allow", {
    "Cf-Access-Jwt-Assertion": otherAssertion,
  });
  expect(changedAccount.status).toBe(403);
  expect(await changedAccount.text()).toBe("Account changed");
  const approve = await get();
  const consent = await approve("allow");
  expect(consent.status).toBe(303);
  expect((await approve("allow")).status).toBe(400);
  const code = new URL(consent.headers.get("location")!).searchParams.get("code")!;
  const token = (grant_type: string, authorizationCode = code) =>
    call("/oauth/token", {
      method: "POST",
      body: new URLSearchParams({
        grant_type,
        client_id: clientId,
        redirect_uri: redirectUri,
        code: authorizationCode,
        code_verifier: verifier,
        resource: `${origin}/mcp`,
      }),
    });
  expect((await token("refresh_token")).status).toBe(400);
  expect((await token("urn:ietf:params:oauth:grant-type:token-exchange")).status).toBe(400);
  const res = await token("authorization_code");
  const json = await res.json<{ access_token: string }>();
  expect(json).toMatchObject({ expires_in: 900, scope: "messages:read" });
  expect(json).not.toHaveProperty("refresh_token");
  const mcp = (accessToken = json.access_token) =>
    call("/mcp", {
      method: "POST",
      headers: {
        Host: "broker.example.com",
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
  const authorized = await mcp();
  expect(authorized.status).toBe(200);
  expect(await authorized.text()).toContain("list_messages");
  const future = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 901000);
  try {
    expect((await mcp()).status).toBe(401);
  } finally {
    future.mockRestore();
  }
  const people = bindings.ACTOR_SCOPES_JSON;
  bindings.ACTOR_SCOPES_JSON = "{}";
  expect((await mcp()).status).toBe(401);
  bindings.ACTOR_SCOPES_JSON = people;
  const clients = bindings.MCP_CLIENTS_JSON;
  bindings.MCP_CLIENTS_JSON = "[]";
  expect((await mcp()).status).toBe(401);
  bindings.MCP_CLIENTS_JSON = clients;
  const reconsent = await (await get())("allow");
  expect(reconsent.status).toBe(303);
  expect((await mcp()).status).toBe(401);
  const newCode = new URL(reconsent.headers.get("location")!).searchParams.get("code")!;
  const renewed = await token("authorization_code", newCode);
  expect(renewed.status).toBe(200);
  const newToken = await renewed.json<{ access_token: string }>();
  expect(newToken).toMatchObject({ expires_in: 900 });
  expect(newToken).not.toHaveProperty("refresh_token");
  expect((await mcp(newToken.access_token)).status).toBe(200);
  const revoke = (body: URLSearchParams) => call("/oauth/token", { method: "POST", body });
  const revocationBody = new URLSearchParams({
    client_id: clientId,
    token: newToken.access_token,
    token_type_hint: "access_token",
  });
  for (const field of ["client_id", "token"]) {
    const duplicate = new URLSearchParams(revocationBody);
    duplicate.append(field, duplicate.get(field)!);
    expect((await revoke(duplicate)).status).toBe(400);
  }
  const missingClient = new URLSearchParams(revocationBody);
  missingClient.delete("client_id");
  expect((await revoke(missingClient)).status).toBe(400);
  const untrustedClient = new URLSearchParams(revocationBody);
  untrustedClient.set("client_id", "https://untrusted.example.com/metadata.json");
  expect((await revoke(untrustedClient)).status).toBe(400);
  const refresh = new URLSearchParams(revocationBody);
  refresh.set("grant_type", "refresh_token");
  expect((await revoke(refresh)).status).toBe(400);
  expect((await mcp(newToken.access_token)).status).toBe(200);
  expect((await revoke(revocationBody)).status).toBe(200);
  expect((await mcp(newToken.access_token)).status).toBe(401);
});
