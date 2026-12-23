import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import { randomDeliveryId } from "../../testing/builders";
import { createCloudflareDeliveryQueue } from "./delivery-queue";

it("submits a full batch of delivery IDs to the Workers Queue binding", async () => {
  const queue = createCloudflareDeliveryQueue(env.DELIVERY_QUEUE);
  await expect(
    queue.enqueueBatch(Array.from({ length: 100 }, () => randomDeliveryId())),
  ).resolves.toBeUndefined();
});
