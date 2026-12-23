import type { DeliveryId } from "../../domain/entities/delivery";

/**
 * DeliveryQueue enqueues Delivery processing work items.
 * Duplicate enqueues are tolerated; the consumer is idempotent with
 * DeliveryId as the stable identity. Retry delays are applied by the
 * queue consumer, not at enqueue time.
 */
export interface DeliveryQueue {
  /**
   * Enqueues up to 100 Deliveries for at-least-once processing. Resolves once the
   * queue has accepted the batch. Safe to call again for the same
   * DeliveryId.
   * @throws {Error} when acceptance cannot be confirmed — the caller must
   * leave the Delivery `pending` so reconciliation can re-enqueue it.
   */
  readonly enqueueBatch: (deliveryIds: readonly DeliveryId[]) => Promise<void>;
}
