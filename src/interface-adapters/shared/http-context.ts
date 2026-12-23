import type { Context } from "hono";
import type { Logger } from "../../application/ports/logger";
import type { ActorContext } from "../../application/security/actor-context";
import type { UseCases } from "../../application/use-cases";

/**
 * Protocol-neutral authenticated identity as seen by the HTTP surface.
 * Concrete verifiers (e.g. Cloudflare Access in frameworks/) produce a
 * structurally compatible value; no framework type leaks inward.
 */
export type IngressIdentity = {
  readonly issuer: string;
  readonly subject: string;
};

/**
 * Hono context variables shared across adapters. `requestId` is generated
 * once at the outermost Worker boundary before routing; adapters never
 * regenerate it. `actor` / `identity` are set by the ingress authentication
 * middleware; `useCases` is bound to the request-scoped logger.
 *
 * This contract lives in interface-adapters so the dependency points
 * inward: frameworks middleware imports it, never the other way around.
 */
export type AppEnv = {
  readonly Variables: {
    requestId: string;
    actor: ActorContext | null;
    identity: IngressIdentity | null;
    log: Logger;
    useCases: UseCases;
  };
};

/**
 * Reads the authenticated actor after the auth guard middleware has
 * established it; routes behind the guard use this instead of casting.
 */
export function actorOf(c: Context<AppEnv>): ActorContext {
  const actor = c.get("actor");
  if (actor === null) {
    throw new Error("actorOf() called on an unauthenticated request");
  }
  return actor;
}
