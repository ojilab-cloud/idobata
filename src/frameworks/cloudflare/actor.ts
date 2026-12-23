import { z } from "zod";
import type { ActorContext } from "../../application/security/actor-context";
import { BROKER_SCOPES, toBrokerScopes } from "../../application/security/actor-context";
import { deriveActorID } from "../../domain/entities/actor";
import type { AccessIdentity } from "./access";

/**
 * Access identity -> ActorContext mapping. Passing Access alone grants no
 * scopes to a service: Service Token subjects must be explicitly listed in
 * ACTOR_SCOPES_JSON. Human users default to the full scope set (internal
 * management tool); an explicit entry can narrow them.
 */

const scopesJsonSchema = z.record(z.string(), z.array(z.string()));

export function parseActorScopeMapping(
  json: string | undefined,
): Readonly<Record<string, readonly string[]>> {
  if (json === undefined || json === "") {
    return {};
  }
  const parsed = scopesJsonSchema.safeParse(JSON.parse(json));
  if (!parsed.success) {
    throw new Error("ACTOR_SCOPES_JSON must map subjects to scope arrays");
  }
  return parsed.data;
}

export async function resolveActorContext(
  identity: AccessIdentity,
  scopeMapping: Readonly<Record<string, readonly string[]>>,
): Promise<ActorContext> {
  const id = await deriveActorID(identity.issuer, identity.subject);
  const explicit = scopeMapping[identity.subject];
  const scopes =
    explicit !== undefined
      ? toBrokerScopes(explicit)
      : identity.kind === "user"
        ? BROKER_SCOPES
        : [];
  return { id, type: identity.kind, scopes };
}
