import { InvalidIdError } from "../errors";

const actorIdBrand = Symbol();
export type ActorId = string & {
  readonly [actorIdBrand]: unknown;
};

// act_<base64url(sha256(...))>: 43 base64url chars, no padding.
const ACTOR_ID_RE = /^act_[A-Za-z0-9_-]{43}$/;

export function asActorID(raw: string): ActorId {
  if (!ACTOR_ID_RE.test(raw)) {
    throw new InvalidIdError("Invalid ActorId");
  }
  return raw as ActorId;
}

// Local on purpose: the Domain layer stays dependency-free, so this tiny
// encoder is not shared with the adapters' wire-format helpers.
function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/**
 * ActorId is derived deterministically from the authenticated identity:
 * `act_<base64url(sha256(issuer + "\0" + subject))>`. The same identity
 * normalizes to the same ActorId across MCP / Web / REST ingress.
 */
export async function deriveActorID(issuer: string, subject: string): Promise<ActorId> {
  const data = new TextEncoder().encode(`${issuer}\0${subject}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return asActorID(`act_${bytesToBase64Url(new Uint8Array(digest))}`);
}
