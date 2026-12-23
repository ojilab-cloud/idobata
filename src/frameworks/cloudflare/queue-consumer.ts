import type { Logger } from "../../application/ports/logger";
import type { ProcessDeliveryInteractor } from "../../application/use-cases/process-delivery";
import { InvalidIdError } from "../../domain/errors";
import { type DeliveryQueueMessage, deliveryQueueMessageSchema } from "./delivery-queue";

/** Subset of the composition container the queue consumer depends on. */
export type QueueConsumerDeps = {
  readonly loggerFor: (requestId: string) => Logger;
  readonly processDeliveryFor: (log: Logger) => ProcessDeliveryInteractor;
};

/**
 * Queue-side adapter around ProcessDeliveryInteractor: maps each use-case
 * disposition to a Cloudflare Queues ack / retry decision.
 */
export interface QueueMessageProcessor {
  /**
   * Processes one queue message and always disposes it exactly once.
   * Never throws: schema-invalid payloads and malformed Delivery IDs are
   * acknowledged as poison messages (retrying could never succeed);
   * `retry` and `deferred` dispositions re-queue with the requested delay;
   * any other exception re-queues after a short delay.
   */
  readonly process: (message: Message<DeliveryQueueMessage>) => Promise<void>;
  /**
   * Processes a whole batch concurrently. Messages ack / retry
   * independently, so one failing message never affects its siblings.
   */
  readonly processBatch: (messages: readonly Message<DeliveryQueueMessage>[]) => Promise<void>;
}

const UNEXPECTED_ERROR_RETRY_DELAY_SECONDS = 1;

export function createQueueMessageProcessor(deps: QueueConsumerDeps): QueueMessageProcessor {
  async function process(message: Message<DeliveryQueueMessage>): Promise<void> {
    // One request_id per queue message, never inherited from the publish
    // request; correlation uses MessageId / DeliveryId.
    const logger = deps.loggerFor(crypto.randomUUID());
    const parsed = deliveryQueueMessageSchema.safeParse(message.body);
    if (!parsed.success) {
      logger.error("invalid queue payload; acknowledging poison message", {
        operation: "process_delivery",
      });
      message.ack();
      return;
    }
    try {
      const processDelivery = deps.processDeliveryFor(logger);
      const result = await processDelivery.execute({ rawDeliveryId: parsed.data.delivery_id });
      if (result.disposition === "retry" || result.disposition === "deferred") {
        message.retry({ delaySeconds: result.delaySeconds });
      } else {
        message.ack();
      }
    } catch (error) {
      if (error instanceof InvalidIdError) {
        logger.error("invalid delivery id in queue payload; acknowledging poison message", {
          operation: "process_delivery",
        });
        message.ack();
        return;
      }
      logger.error("delivery processing threw; retrying via queue", {
        operation: "process_delivery",
        delivery_id: parsed.data.delivery_id,
        error_name: error instanceof Error ? error.name : typeof error,
      });
      message.retry({ delaySeconds: UNEXPECTED_ERROR_RETRY_DELAY_SECONDS });
    }
  }

  return {
    process,
    processBatch: async (messages) => {
      await Promise.all(messages.map(process));
    },
  };
}
