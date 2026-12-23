import type { Delivery } from "../../domain/entities/delivery";
import {
  asDeliveryID,
  markDeliveryDelivered,
  markDeliveryFailed,
  markDeliveryRetrying,
} from "../../domain/entities/delivery";
import { isActiveDestination } from "../../domain/entities/destination";
import type { Clock } from "../ports/clock";
import type { TransportDeliveryResult, TransportDispatcher } from "../ports/delivery-transport";
import { type Logger, NOOP_LOGGER } from "../ports/logger";
import type { DeliveryRepository } from "../ports/repositories/delivery";
import type { DestinationRepository } from "../ports/repositories/destination";
import type { MessageRepository } from "../ports/repositories/message";
import type { RetryPolicy } from "../ports/retry-policy";

export type ProcessDeliveryInput = {
  /** Raw delivery id from the queue payload; converted via asDeliveryID(). */
  readonly rawDeliveryId: string;
};

export type ProcessDeliveryOutput =
  | { readonly disposition: "noop" }
  | { readonly disposition: "deferred"; readonly delaySeconds: number }
  | { readonly disposition: "delivered" }
  | { readonly disposition: "failed"; readonly errorCode: string }
  | { readonly disposition: "retry"; readonly errorCode: string; readonly delaySeconds: number };

export interface ProcessDeliveryInteractor {
  /**
   * Queue-consumer entry point (system authority, no actor): acquires an
   * exclusive Delivery processing lease, executes one transport attempt, and
   * records the outcome. A concurrent lease holder yields `deferred`; a
   * terminal or unknown Delivery yields `noop`. Expired leases are reclaimable
   * so Worker crashes do not strand `delivering` rows indefinitely.
   *
   * A disabled Destination fails permanently (`destination_disabled`)
   * without calling the transport. Transport exceptions are normalized to
   * a retryable result and never propagate.
   * @throws {InvalidIdError} for a malformed raw id — a poison message the
   * consumer must not retry.
   */
  readonly execute: (input: ProcessDeliveryInput) => Promise<ProcessDeliveryOutput>;
}

type Deps = {
  readonly destinationRepository: DestinationRepository;
  readonly messageRepository: MessageRepository;
  readonly deliveryRepository: DeliveryRepository;
  readonly dispatcher: TransportDispatcher;
  readonly retryPolicy: RetryPolicy;
  readonly clock: Clock;
  readonly logger?: Logger;
};

/** Longer than the Webhook Transport's 10-second request timeout. */
export const DELIVERY_CLAIM_LEASE_MS = 30_000;

export function createProcessDeliveryInteractor({
  destinationRepository,
  messageRepository,
  deliveryRepository,
  dispatcher,
  retryPolicy,
  clock,
  logger = NOOP_LOGGER,
}: Deps): ProcessDeliveryInteractor {
  async function fail(delivery: Delivery, errorCode: string): Promise<ProcessDeliveryOutput> {
    if (
      !(await deliveryRepository.saveDelivery(
        markDeliveryFailed(delivery, clock.nowMs(), errorCode),
      ))
    )
      return { disposition: "noop" };
    logger.warn("delivery failed", {
      delivery_id: delivery.id,
      message_id: delivery.messageId,
      destination_id: delivery.destinationId,
      error_code: errorCode,
      attempts: delivery.attempts,
    });
    return { disposition: "failed", errorCode };
  }

  return {
    execute: async ({ rawDeliveryId }) => {
      const deliveryId = asDeliveryID(rawDeliveryId);
      const claim = await deliveryRepository.claimDelivery(
        deliveryId,
        clock.nowMs(),
        DELIVERY_CLAIM_LEASE_MS,
      );
      if (claim.kind === "terminal_or_missing") {
        return { disposition: "noop" };
      }
      if (claim.kind === "busy") {
        logger.debug("delivery lease busy; deferring duplicate queue message", {
          delivery_id: deliveryId,
          retry_delay_ms: claim.retryAfterSeconds * 1000,
        });
        return { disposition: "deferred", delaySeconds: claim.retryAfterSeconds };
      }
      const delivery = claim.delivery;
      // A crash after each claim must not reset the application budget.
      if (
        delivery.attempts > 1 &&
        retryPolicy.nextDelaySeconds({ retryCount: delivery.attempts - 2 }) === null
      )
        return fail(delivery, "retry_exhausted");

      const destination = await destinationRepository.describeDestination(delivery.destinationId);
      if (destination === null) {
        return fail(delivery, "destination_not_found");
      }
      if (!isActiveDestination(destination)) {
        // Terminal disable must stop external side effects permanently.
        return fail(delivery, "destination_disabled");
      }

      const transport = dispatcher.resolve(destination.transportKind);
      if (transport === null) {
        return fail(delivery, "unsupported_transport");
      }

      const message = await messageRepository.describeMessage(delivery.messageId);
      if (message === null) {
        return fail(delivery, "message_not_found");
      }

      let result: TransportDeliveryResult;
      try {
        result = await transport.deliver({ destination, message, delivery });
      } catch {
        // Unexpected transport exceptions are normalized to a retryable result;
        // raw provider errors must never propagate to callers or logs.
        result = { outcome: "retry", errorCode: "transport_error" };
      }

      if (result.outcome === "delivered") {
        if (
          !(await deliveryRepository.saveDelivery(markDeliveryDelivered(delivery, clock.nowMs())))
        )
          return { disposition: "noop" };
        logger.info("delivery delivered", {
          delivery_id: deliveryId,
          message_id: delivery.messageId,
          destination_id: delivery.destinationId,
          transport_kind: destination.transportKind,
          attempts: delivery.attempts,
        });
        return { disposition: "delivered" };
      }

      if (result.outcome === "failed") {
        return fail(delivery, result.errorCode);
      }

      const delaySeconds = retryPolicy.nextDelaySeconds({
        // attempts already includes the attempt just made; completed retries
        // are everything after the initial attempt.
        retryCount: delivery.attempts - 1,
        ...(result.retryAfterSeconds !== undefined
          ? { transportHintSeconds: result.retryAfterSeconds }
          : {}),
      });
      if (delaySeconds === null) {
        return fail(delivery, result.errorCode);
      }

      const nowMs = clock.nowMs();
      if (
        !(await deliveryRepository.saveDelivery(
          markDeliveryRetrying(delivery, nowMs, result.errorCode),
          nowMs + delaySeconds * 1000,
        ))
      )
        return { disposition: "noop" };
      logger.info("delivery scheduled for retry", {
        delivery_id: deliveryId,
        message_id: delivery.messageId,
        destination_id: delivery.destinationId,
        error_code: result.errorCode,
        attempts: delivery.attempts,
        retry_delay_ms: delaySeconds * 1000,
      });
      return { disposition: "retry", errorCode: result.errorCode, delaySeconds };
    },
  };
}
