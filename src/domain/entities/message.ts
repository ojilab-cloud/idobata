import { v7 as uuidv7 } from "uuid";
import { InvalidIdError } from "../errors";
import { UUID_V7_PATTERN } from "../shared/id-scheme";
import type { ActorId } from "./actor";
import type { PublishTarget } from "./publish-target";

const messageIdBrand = Symbol();
export type MessageId = string & {
  readonly [messageIdBrand]: unknown;
};

const MESSAGE_ID_RE = new RegExp(`^msg_${UUID_V7_PATTERN}$`);

export function asMessageID(raw: string): MessageId {
  if (!MESSAGE_ID_RE.test(raw)) {
    throw new InvalidIdError("Invalid MessageId");
  }
  return raw as MessageId;
}

const idempotencyKeyBrand = Symbol();
export type IdempotencyKey = string & {
  readonly [idempotencyKeyBrand]: unknown;
};

const IDEMPOTENCY_KEY_MAX_LENGTH = 255;

/**
 * IdempotencyKey is a caller-generated opaque value; the broker does not
 * require a broker-specific prefix, only a non-empty bounded string.
 */
export function asIdempotencyKey(raw: string): IdempotencyKey {
  if (raw.length === 0 || raw.length > IDEMPOTENCY_KEY_MAX_LENGTH) {
    throw new InvalidIdError("Invalid IdempotencyKey");
  }
  return raw as IdempotencyKey;
}

/**
 * Message is one logical publish. `content` has no canonical broker schema;
 * each Transport validates its own payload schema at delivery time.
 */
export type Message = {
  readonly id: MessageId;
  readonly actorId: ActorId;
  readonly target: PublishTarget;
  readonly content: unknown;
  readonly idempotencyKey: IdempotencyKey;
  readonly createdAtMs: number;
};

/**
 * Mints a new Message. ID generation (`msg_` + UUIDv7) is a domain-internal
 * concern and never leaves this module.
 */
export function createMessage(input: {
  readonly actorId: ActorId;
  readonly target: PublishTarget;
  readonly content: unknown;
  readonly idempotencyKey: IdempotencyKey;
  readonly nowMs: number;
}): Message {
  return {
    id: asMessageID(`msg_${uuidv7()}`),
    actorId: input.actorId,
    target: input.target,
    content: input.content,
    idempotencyKey: input.idempotencyKey,
    createdAtMs: input.nowMs,
  };
}
