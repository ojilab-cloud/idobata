import type { Delivery, DeliveryId } from "../../../domain/entities/delivery";
import type { MessageId } from "../../../domain/entities/message";
import type { PageRequest, PageResult } from "../../dto/pagination";

export type DeliveryClaimResult =
  | {
      readonly kind: "claimed";
      readonly delivery: Delivery;
    }
  | {
      readonly kind: "busy";
      readonly retryAfterSeconds: number;
    }
  | {
      readonly kind: "terminal_or_missing";
    };

/**
 * Persistence port for the Delivery state machine
 * (pending → queued → delivering → delivered | retrying | failed).
 * Rows are created through MessageRepository.createMessageWithDeliveries.
 * Transition decisions live in the domain (markDelivery* functions); this
 * port only reads rows, leases claims, and saves computed states.
 */
export interface DeliveryRepository {
  /** Point read; null when unknown. */
  readonly describeDelivery: (id: DeliveryId) => Promise<Delivery | null>;
  /** Keyset scan from the newest record (created_at_ms DESC, id DESC), resuming after the cursor position. */
  readonly scanDeliveries: (
    page: PageRequest<DeliveryId>,
  ) => Promise<PageResult<Delivery, DeliveryId>>;
  /** All fan-out Deliveries of one Message, regardless of status. */
  readonly listDeliveriesByMessageId: (messageId: MessageId) => Promise<readonly Delivery[]>;
  /**
   * Confirms successful enqueue: persists the `pending` → `queued`
   * transition for the given ids and returns the Deliveries actually
   * transitioned, as persisted. Conditional by design — rows no longer
   * `pending` (already claimed by a fast consumer) are untouched and
   * absent from the result, so this can never regress a later state.
   */
  readonly saveDeliveriesQueued: (
    ids: readonly DeliveryId[],
    nowMs: number,
  ) => Promise<readonly Delivery[]>;
  /**
   * Atomically acquires a processing lease. `pending`, `queued`, and
   * due `retrying` rows are immediately claimable; a `delivering` row is only
   * reclaimable after its lease expires. A concurrent holder returns `busy`
   * with the minimum delay before another claim should be attempted.
   * Terminal or unknown rows return `terminal_or_missing`.
   */
  readonly claimDelivery: (
    id: DeliveryId,
    nowMs: number,
    leaseDurationMs: number,
  ) => Promise<DeliveryClaimResult>;
  /**
   * Persists a state transition computed by the domain (markDelivery*):
   * overwrites the mutable columns (status, attempts, lastErrorCode,
   * updatedAtMs, deliveredAtMs) and releases the processing lease. Returns
   * the Delivery as persisted. Null if this attempt no longer owns a live lease.
   */
  readonly saveDelivery: (delivery: Delivery, retryAtMs?: number) => Promise<Delivery | null>;
  /** Snapshot of the entire due backlog before the bounded recovery reservation. */
  readonly recoveryStats: (
    nowMs: number,
  ) => Promise<{ due_count: number; oldest_created_at_ms: number | null }>;
  /** Reserve due rows for one cron interval without blocking Queue claims. */
  readonly reserveDueDeliveries: (limit: number, nowMs: number) => Promise<readonly Delivery[]>;
}
