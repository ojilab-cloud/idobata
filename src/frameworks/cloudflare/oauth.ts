import type { AuthRequest } from "@cloudflare/workers-oauth-provider";
import type { Context } from "hono";
import { z } from "zod";
import { type ActorContext, BROKER_SCOPES } from "../../application/security/actor-context";
import { deriveActorID } from "../../domain/entities/actor";
import { consentPage } from "../../interface-adapters/presenters/web/consent";
import { webText } from "../../interface-adapters/presenters/web/i18n/text";
import type { AppEnv } from "../../interface-adapters/shared/http-context";
import { negotiateLocale } from "../../interface-adapters/shared/locale";
import { parseActorScopeMapping } from "./actor";
import type { Env } from "./env";

export const MCP_SCOPES = BROKER_SCOPES.filter((s) => s !== "destinations:manage");
const https = z.url({ protocol: /^https$/ }).refine((value) => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return !url.username && !url.password && !url.hash && url.href === value;
});
const clients = z.array(
  z.strictObject({
    clientId: https,
    redirectUri: https,
    scopes: z.array(z.enum(MCP_SCOPES)),
  }),
);
const grant = z.object({
  version: z.literal(2),
  issuer: z.string(),
  subject: z.string(),
  clientId: z.string(),
  redirectUri: z.string(),
  scopes: z.array(z.string()),
});

// Revocation has no redirect URI; the provider still checks token ownership.
export function clientAllowed(env: Env, clientId: string): boolean {
  return clients
    .parse(JSON.parse(env.MCP_CLIENTS_JSON ?? "[]"))
    .some((p) => p.clientId === clientId);
}

export function policy(env: Env, clientId: string, redirectUri: string) {
  return clients
    .parse(JSON.parse(env.MCP_CLIENTS_JSON ?? "[]"))
    .find((p) => p.clientId === clientId && p.redirectUri === redirectUri);
}

// Both consent and every MCP call consult the current deployment policy.
// No default human administrator permissions on the OAuth surface.
function allowed(
  env: Env,
  subject: string,
  request: Pick<AuthRequest, "clientId" | "redirectUri" | "scope">,
) {
  const client = policy(env, request.clientId, request.redirectUri);
  const people = parseActorScopeMapping(env.ACTOR_SCOPES_JSON);
  const current = Object.hasOwn(people, subject) ? people[subject] : undefined;
  return MCP_SCOPES.filter(
    (s) => request.scope.includes(s) && client?.scopes.includes(s) && current?.includes(s),
  );
}

export async function mcpActor(env: Env, context: unknown): Promise<ActorContext | null> {
  const { props, auth } = context as {
    props: unknown;
    auth?: { clientId: string; scope: string[]; userId: string };
  };
  const parsed = grant.safeParse(props);
  if (!parsed.success || !auth) return null;
  const g = parsed.data;
  if (g.issuer !== `https://${env.ACCESS_TEAM_DOMAIN}` || auth.clientId !== g.clientId) return null;
  const id = await deriveActorID(g.issuer, g.subject);
  const scopes = allowed(env, g.subject, {
    ...g,
    scope: g.scopes.filter((s) => auth.scope.includes(s)),
  });
  return auth.userId === id && scopes.length ? { id, type: "user", scopes } : null;
}

export async function authorize(c: Context<AppEnv>) {
  const env = c.env as unknown as Env;
  const helpers = env.OAUTH_PROVIDER;
  const actor = c.get("actor"),
    identity = c.get("identity");
  if (!helpers || !actor || actor.type !== "user" || !identity)
    return c.text("Authentication required", 401);
  const raw = c.req.raw;
  const url = new URL(raw.url);
  if (url.origin !== new URL(env.MCP_RESOURCE ?? "").origin) return c.text("Invalid origin", 403);
  try {
    if (raw.method === "GET") {
      if (
        !policy(
          env,
          url.searchParams.get("client_id") ?? "",
          url.searchParams.get("redirect_uri") ?? "",
        )
      )
        return c.text("Untrusted client", 403);
      const req = await helpers.parseAuthRequest(raw);
      if (
        req.responseType !== "code" ||
        req.codeChallengeMethod !== "S256" ||
        !req.codeChallenge ||
        req.resource !== env.MCP_RESOURCE
      )
        return c.text("Invalid request", 400);
      const scope = allowed(env, identity.subject, req);
      if (!scope.length) return c.text("No authorized scope", 403);
      const transaction = { ...req, scope, consentingActor: actor.id };
      const { handle, headers } = await helpers.beginConsent(transaction);
      headers.set("Referrer-Policy", "no-referrer");
      headers.set(
        "Content-Security-Policy",
        "default-src 'none'; frame-ancestors 'none'; form-action 'self' https:",
      );
      headers.set("Content-Type", "text/html; charset=utf-8");
      const text = webText(
        negotiateLocale({
          cookie: c.req.header("Cookie"),
          acceptLanguage: c.req.header("Accept-Language"),
        }),
      );
      headers.set("Content-Language", text.locale);
      headers.set("Vary", "Cookie, Accept-Language");
      return new Response(
        await consentPage({
          text,
          clientId: req.clientId,
          redirectUri: req.redirectUri,
          scopes: scope,
          handle,
        }),
        { headers },
      );
    }
    if (raw.headers.get("Origin") !== url.origin) return c.text("Invalid origin", 403);
    const form = await raw.formData();
    const handle = form.get("handle");
    if (typeof handle !== "string") return c.text("Invalid consent", 400);
    if (form.get("decision") !== "allow") {
      await helpers.denyConsent(raw, handle);
      return c.text("Access denied", 403);
    }
    const { request, headers } = await helpers.approveConsent(raw, handle);
    if (!("consentingActor" in request) || request.consentingActor !== actor.id)
      return c.text("Account changed", 403);
    const scope = allowed(env, identity.subject, request);
    if (!scope.length || request.resource !== env.MCP_RESOURCE)
      return c.text("Not authorized", 403);
    const { clientId, redirectUri } = request;
    const { redirectTo } = await helpers.completeAuthorization({
      request,
      scope,
      userId: actor.id,
      metadata: {},
      revokeExistingGrants: true,
      props: {
        version: 2,
        issuer: identity.issuer,
        subject: identity.subject,
        clientId,
        redirectUri,
        scopes: scope,
      },
    });
    headers.set("Location", redirectTo);
    return new Response(null, { status: 303, headers });
  } catch {
    return c.text("Invalid authorization request", 400);
  }
}
