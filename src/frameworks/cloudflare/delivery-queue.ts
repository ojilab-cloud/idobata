import { z } from "zod";
import type { DeliveryQueue } from "../../application/ports/delivery-queue";

/** Queue payload wire schema; the consumer validates before processing. */
export const deliveryQueueMessageSchema = z.strictObject({
  delivery_id: z.string().min(1),
});

export type DeliveryQueueMessage = z.infer<typeof deliveryQueueMessageSchema>;

export function createCloudflareDeliveryQueue(queue: Queue<DeliveryQueueMessage>): DeliveryQueue {
  return {
    enqueueBatch: async (ids) => {
      await queue.sendBatch(ids.map((delivery_id) => ({ body: { delivery_id } })));
    },
  };
}
