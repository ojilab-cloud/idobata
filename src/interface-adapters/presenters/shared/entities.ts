import type { PageResult } from "../../../application/dto/pagination";
import type { Delivery } from "../../../domain/entities/delivery";
import type { Destination } from "../../../domain/entities/destination";
import type { Group } from "../../../domain/entities/group";
import type { Message } from "../../../domain/entities/message";
import type { CursorCodec } from "../../shared/cursor-codec";

/**
 * Entity -> wire-shape presenters shared by the REST and MCP surfaces.
 * Timestamps stay Unix epoch milliseconds; branded IDs serialize as plain
 * strings. Each surface owns only its page envelope on top of these.
 */

export function presentDestination(destination: Destination) {
  return {
    id: destination.id as string,
    name: destination.name,
    transport_kind: destination.transportKind,
    disabled_at_ms: destination.disabledAtMs,
    created_at_ms: destination.createdAtMs,
    updated_at_ms: destination.updatedAtMs,
  };
}

export function presentGroup(group: Group) {
  return {
    id: group.id as string,
    name: group.name,
    description: group.description,
    created_at_ms: group.createdAtMs,
    updated_at_ms: group.updatedAtMs,
  };
}

export function presentMessage(message: Message) {
  return {
    id: message.id as string,
    actor_id: message.actorId as string,
    target:
      message.target.type === "destination"
        ? { type: "destination" as const, id: message.target.destinationId as string }
        : { type: "group" as const, id: message.target.groupId as string },
    content: message.content,
    idempotency_key: message.idempotencyKey as string,
    created_at_ms: message.createdAtMs,
  };
}

export function presentDelivery(delivery: Delivery) {
  return {
    id: delivery.id as string,
    message_id: delivery.messageId as string,
    destination_id: delivery.destinationId as string,
    status: delivery.status,
    attempts: delivery.attempts,
    last_error_code: delivery.lastErrorCode,
    created_at_ms: delivery.createdAtMs,
    updated_at_ms: delivery.updatedAtMs,
    delivered_at_ms: delivery.deliveredAtMs,
  };
}

/** Flat cursor-page shape; surfaces wrap or use it as-is. */
export function presentCursorPage<T, Id extends string, Out>(
  page: PageResult<T, Id>,
  codec: CursorCodec<Id>,
  present: (item: T) => Out,
): {
  readonly items: readonly Out[];
  readonly next_cursor: string | null;
  readonly has_more: boolean;
} {
  return {
    items: page.items.map(present),
    next_cursor: page.next !== null ? codec.encode(page.next) : null,
    has_more: page.next !== null,
  };
}
