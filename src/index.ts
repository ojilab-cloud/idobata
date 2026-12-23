import OAuthProvider, { OAuthError } from "@cloudflare/workers-oauth-provider";
import { Hono } from "hono";
import { resolveActorContext } from "./frameworks/cloudflare/actor";
import { type Container, getContainer } from "./frameworks/cloudflare/container";
import type { DeliveryQueueMessage } from "./frameworks/cloudflare/delivery-queue";
import type { Env } from "./frameworks/cloudflare/env";
import { type McpConfig, parseMcpConfig } from "./frameworks/cloudflare/mcp-config";
import {
  authorize,
  clientAllowed,
  MCP_SCOPES,
  mcpActor,
  policy,
} from "./frameworks/cloudflare/oauth";
import { createQueueMessageProcessor } from "./frameworks/cloudflare/queue-consumer";
import { requestContext } from "./frameworks/http/request-context";
import { createMcpHttpHandler } from "./interface-adapters/controllers/mcp/router";
import { createRestRouter } from "./interface-adapters/controllers/rest/router";
import { createWebIngressRouter } from "./interface-adapters/controllers/web/ingress";
import type { AppEnv } from "./interface-adapters/shared/http-context";

/**
 * Composition shell (docs/infrastructure/README.md): builds the object
 * graph, wires MCP / Web / REST controllers and the Queue consumer, and
 * creates the request execution context (request_id + request-scoped
 * logger + logger-bound use cases) before any routing. No business logic
 * lives here.
 */

// --- Default handler: Web UI + REST + OAuth authorize --------------------

function getDefaultApp(container: Container): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use(
    "*",
    requestContext({ loggerFor: container.loggerFor, useCasesFor: container.useCasesFor }),
  );

  // Ingress authentication: Cloudflare Access assertion -> ActorContext.
  app.use("*", async (c, next) => {
    const identity = await container.accessVerifier.verify(c.req.raw);
    if (identity !== null) {
      c.set("identity", identity);
      c.set("actor", await resolveActorContext(identity, container.scopeMapping));
    }
    return next();
  });

  app.on(["GET", "POST"], "/oauth/authorize", authorize);

  app.route("/api/v1", createRestRouter());
  app.route("/", createWebIngressRouter());

  return app;
}

// --- MCP API handler (behind OAuth bearer token) --------------------------

function withRequestId(response: Response, requestId: string): Response {
  const headers = new Headers(response.headers);
  headers.set("X-Request-Id", requestId);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function createOAuthProvider(mcp: McpConfig): OAuthProvider<Env> {
  return new OAuthProvider<Env>({
    apiRoute: "/mcp",
    apiHandler: {
      fetch: async (request, env, ctx) => {
        const actor = await mcpActor(env, ctx);
        if (!actor) return new Response("Authentication required", { status: 401 });
        const container = await getContainer(env);
        const requestId = crypto.randomUUID();
        const log = container.loggerFor(requestId);

        const handler = createMcpHttpHandler({
          actor,
          useCases: container.useCasesFor(log),
          log,
          allowedHostnames: mcp.allowedHostnames,
          allowedOriginHostnames: mcp.allowedHostnames,
        });
        return withRequestId(await handler.fetch(request as unknown as Request), requestId);
      },
    },
    defaultHandler: {
      fetch: async (request, env, ctx) => {
        const container = await getContainer(env);
        return getDefaultApp(container).fetch(
          request as unknown as Request,
          env,
          ctx as ExecutionContext,
        );
      },
    },
    authorizeEndpoint: "/oauth/authorize",
    tokenEndpoint: "/oauth/token",
    allowTokenExchangeGrant: false,
    tokenExchangeCallback: ({ grantType, props }) => {
      if (grantType !== "authorization_code" || props?.version !== 2)
        throw new OAuthError("invalid_grant", { description: "Reauthorization required" });
    },
    accessTokenTTL: 15 * 60,
    refreshTokenTTL: 0,
    scopesSupported: [...MCP_SCOPES],
    clientIdMetadataDocumentEnabled: true,
    clientIdMetadataDocumentFallback: false,
    resourceMetadata: {
      resource: mcp.resource,
      authorization_servers: [mcp.authorizationServer],
      scopes_supported: [...MCP_SCOPES],
      bearer_methods_supported: ["header"],
      resource_name: "idobata MCP",
    },
  });
}

// --- Worker entrypoints ----------------------------------------------------

async function handleQueueBatch(
  batch: MessageBatch<DeliveryQueueMessage>,
  env: Env,
): Promise<void> {
  const container = await getContainer(env);
  await createQueueMessageProcessor(container).processBatch(batch.messages);
}

async function handleScheduled(env: Env): Promise<void> {
  const container = await getContainer(env);
  const logger = container.loggerFor(crypto.randomUUID());
  const reconcile = container.reconcileFor(logger);
  const result = await reconcile.execute();
  if (result.requeued.length > 0) {
    logger.info("reconciled pending deliveries", {
      operation: "reconcile_pending_deliveries",
      requeued_count: result.requeued.length,
    });
  }
}

export default {
  fetch: async (request, env, ctx) => {
    const url = new URL(request.url);
    const config = parseMcpConfig(env);
    if (url.pathname.startsWith("/oauth/") && url.origin !== config.authorizationServer)
      return new Response(null, { status: 403 });
    // The provider still advertises and accepts previously issued refresh grants at TTL zero.
    if (url.pathname.startsWith("/oauth/token") && request.method !== "OPTIONS") {
      const body = await request
        .clone()
        .formData()
        .catch(() => null);
      const revocation =
        body?.getAll("grant_type").length === 0 &&
        body.getAll("token").length === 1 &&
        typeof body.get("token") === "string" &&
        body.get("token") !== "";
      if (
        request.method !== "POST" ||
        !body ||
        (!revocation &&
          (body.getAll("grant_type").length !== 1 ||
            body.get("grant_type") !== "authorization_code"))
      )
        return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
      if (
        body.getAll("client_id").length !== 1 ||
        !(revocation
          ? clientAllowed(env, String(body.get("client_id")))
          : body.getAll("redirect_uri").length === 1 &&
            policy(env, String(body.get("client_id")), String(body.get("redirect_uri"))))
      )
        return Response.json({ error: "invalid_client" }, { status: 400 });
    }
    const provider = createOAuthProvider(config);
    const response = await provider.fetch(
      request,
      { ...env, OAUTH_KV: env.OAUTH_KV_V2 } as Env,
      ctx,
    );
    if (
      request.method === "GET" &&
      url.pathname === "/.well-known/oauth-authorization-server" &&
      response.ok
    ) {
      const metadata = await response.json<Record<string, unknown>>();
      return Response.json(
        { ...metadata, grant_types_supported: ["authorization_code"] },
        { headers: response.headers },
      );
    }
    return response;
  },
  queue: (batch, env) => handleQueueBatch(batch as MessageBatch<DeliveryQueueMessage>, env),
  scheduled: (_controller, env) => handleScheduled(env),
} satisfies ExportedHandler<Env, DeliveryQueueMessage>;
