import type { MiddlewareHandler } from "hono";
import type { Logger } from "../../application/ports/logger";
import type { UseCases } from "../../application/use-cases";
import type { AppEnv } from "../../interface-adapters/shared/http-context";

/**
 * Outermost HTTP boundary: generates exactly one UUIDv4 request_id per
 * inbound HTTP request, before routing (docs/development/observability.md).
 * The broker never adopts a caller-supplied request id. The use case bundle
 * is bound to the request-scoped logger so Application logs carry the same
 * request_id as controller logs. Every response carries X-Request-Id.
 */
export function requestContext(deps: {
  readonly loggerFor: (requestId: string) => Logger;
  readonly useCasesFor: (log: Logger) => UseCases;
}): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const requestId = crypto.randomUUID();
    const log = deps.loggerFor(requestId);
    c.set("requestId", requestId);
    c.set("actor", null);
    c.set("identity", null);
    c.set("log", log);
    c.set("useCases", deps.useCasesFor(log));
    await next();
    c.res.headers.set("X-Request-Id", requestId);
  };
}
