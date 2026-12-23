import type { Delivery, DeliveryId } from "../../domain/entities/delivery";
import type { Clock } from "../ports/clock";
import type { DeliveryQueue } from "../ports/delivery-queue";
import type { Logger } from "../ports/logger";
import type { DeliveryRepository } from "../ports/repositories/delivery";

/**
 * Enqueues deliveries in bounded batches and marks the successful ones `queued`.
 * Failures stay `pending`: the Delivery row is the durable intent and
 * scheduled reconciliation re-enqueues it later. Shared by publish and
 * reconciliation.
 */
export async function enqueueDeliveries(
  deps: {
    readonly queue: DeliveryQueue;
    readonly deliveryRepository: DeliveryRepository;
    readonly clock: Clock;
    readonly logger: Logger;
  },
  deliveries: readonly Delivery[],
  failureMessage: string,
): Promise<readonly DeliveryId[]> {
  const queuedIds: DeliveryId[] = [];
  // The Queue wire format contains only a fixed-size DeliveryId. A batch
  // of 100 fits both the Cloudflare message-count and payload limits.
  const batchSize = 100;
  for (let offset = 0; offset < deliveries.length; offset += batchSize) {
    const ids = deliveries.slice(offset, offset + batchSize).map((d) => d.id);
    try {
      await deps.queue.enqueueBatch(ids);
    } catch {
      for (const delivery_id of ids) deps.logger.warn(failureMessage, { delivery_id });
      continue;
    }
    await deps.deliveryRepository.saveDeliveriesQueued(ids, deps.clock.nowMs());
    queuedIds.push(...ids);
  }
  return queuedIds;
}
