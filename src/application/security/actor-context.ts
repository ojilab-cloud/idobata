import type { ActorId } from "../../domain/entities/actor";
import { ExpectedError } from "../../domain/errors";

/**
 * Rejection of an operation by the scope check (ensureScope). Defined
 * beside the authorization contract that raises it.
 */
export class AuthorizationError extends ExpectedError {
  override readonly name = "AuthorizationError";
  readonly code = "authorization_failed";
}

export const BROKER_SCOPES = [
  "destinations:read",
  "destinations:manage",
  "groups:read",
  "groups:manage",
  "messages:publish",
  "messages:read",
  "deliveries:read",
] as const;

export type BrokerScope = (typeof BROKER_SCOPES)[number];

/**
 * ActorContext is the ingress-neutral authentication result handed to the
 * Application. The Application never sees OAuth tokens, Access sessions or
 * Service Tokens themselves.
 */
export type ActorContext = {
  readonly id: ActorId;
  readonly type: "user" | "service" | "agent";
  readonly scopes: readonly BrokerScope[];
};

/** Narrows arbitrary scope strings to the known broker scopes. */
export function toBrokerScopes(raw: readonly string[]): readonly BrokerScope[] {
  return raw.filter((scope): scope is BrokerScope =>
    (BROKER_SCOPES as readonly string[]).includes(scope),
  );
}

/**
 * Authorization boundary: passing Cloudflare Access alone never grants an
 * operation; every use case re-checks its required scope here.
 */
export function ensureScope(actor: ActorContext, scope: BrokerScope): void {
  if (!actor.scopes.includes(scope)) {
    throw new AuthorizationError(`Missing required scope: ${scope}`);
  }
}
