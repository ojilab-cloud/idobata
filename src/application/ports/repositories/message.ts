import type { Delivery } from "../../../domain/entities/delivery";
import type { IdempotencyKey, Message, MessageId } from "../../../domain/entities/message";
import type { PageRequest, PageResult } from "../../dto/pagination";

/**
 * Persistence port for the Message aggregate. Publish fan-out writes the
 * Message and its Deliveries here in one atomic operation because the
 * Delivery set is part of the publish result, not a later mutation.
 */
export interface MessageRepository {
  /** Point read; null when unknown. */
  readonly describeMessage: (id: MessageId) => Promise<Message | null>;
  /** Idempotency lookup: the Message this Actor already created with this key, or null. */
  readonly findMessageByIdempotencyKey: (
    actorId: Message["actorId"],
    key: IdempotencyKey,
  ) => Promise<Message | null>;
  /** Keyset scan from the newest record (created_at_ms DESC, id DESC), resuming after the cursor position. */
  readonly scanMessages: (page: PageRequest<MessageId>) => Promise<PageResult<Message, MessageId>>;
  /**
   * Creates the Message and its fan-out Deliveries in one atomic write and
   * returns them as persisted.
   * @throws {ConflictError} if the idempotency key already exists —
   * nothing is written then.
   */
  readonly createMessageWithDeliveries: (
    message: Message,
    deliveries: readonly Delivery[],
  ) => Promise<{ readonly message: Message; readonly deliveries: readonly Delivery[] }>;
}
