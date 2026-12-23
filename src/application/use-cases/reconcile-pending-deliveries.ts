import type { DeliveryId } from "../../domain/entities/delivery";
import type { Clock } from "../ports/clock";
import type { DeliveryQueue } from "../ports/delivery-queue";
import { type Logger, NOOP_LOGGER } from "../ports/logger";
import type { DeliveryRepository } from "../ports/repositories/delivery";
import { enqueueDeliveries } from "./enqueue-deliveries";

export type ReconcilePendingDeliveriesOutput = {
  readonly requeued: readonly DeliveryId[];
};

export interface ReconcilePendingDeliveriesInteractor {
  /**
   * Scheduled system entry point (no actor): re-enqueues a bounded batch
   * of due nonterminal deliveries and reports which were requeued.
   * Duplicate enqueues are safe (idempotent consumer); enqueue failures
   * are logged and left recoverable for the next run — never thrown.
   */
  readonly execute: () => Promise<ReconcilePendingDeliveriesOutput>;
}

const RECONCILE_BATCH_LIMIT = 100;

/**
 * System-driven recovery for the D1/Queue non-atomicity gap: deliveries
 * with an expired recovery deadline are re-enqueued. Duplicate
 * enqueues are safe because the consumer is idempotent on DeliveryId.
 */
export function createReconcilePendingDeliveriesInteractor({
  deliveryRepository,
  queue,
  clock,
  logger = NOOP_LOGGER,
}: {
  readonly deliveryRepository: DeliveryRepository;
  readonly queue: DeliveryQueue;
  readonly clock: Clock;
  readonly logger?: Logger;
}): ReconcilePendingDeliveriesInteractor {
  return {
    execute: async () => {
      const nowMs = clock.nowMs();
      // Monitoring must never prevent the reservation and requeue.
      const stats = await deliveryRepository.recoveryStats(nowMs).catch(() => {
        logger.warn("delivery recovery aggregate unavailable");
        return null;
      });
      const pending = await deliveryRepository.reserveDueDeliveries(RECONCILE_BATCH_LIMIT, nowMs);
      logger.info("delivery recovery scan", {
        due_batch_count: pending.length,
        saturated: pending.length === RECONCILE_BATCH_LIMIT,
        ...stats,
      });
      const requeued = await enqueueDeliveries(
        { queue, deliveryRepository, clock, logger },
        pending,
        "reconciliation enqueue failed; will retry next run",
      );
      return { requeued };
    },
  };
}
