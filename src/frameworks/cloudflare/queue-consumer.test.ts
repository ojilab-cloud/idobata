import { describe, expect, it } from "vitest";
import { NOOP_LOGGER } from "../../application/ports/logger";
import type {
  ProcessDeliveryInteractor,
  ProcessDeliveryOutput,
} from "../../application/use-cases/process-delivery";
import { InvalidIdError } from "../../domain/errors";
import { randomDeliveryId } from "../../testing/builders";
import type { DeliveryQueueMessage } from "./delivery-queue";
import { createQueueMessageProcessor } from "./queue-consumer";

type Disposal =
  | { readonly kind: "ack" }
  | { readonly kind: "retry"; readonly delaySeconds?: number };

function fakeMessage(body: unknown): Message<DeliveryQueueMessage> & {
  readonly disposals: Disposal[];
} {
  const disposals: Disposal[] = [];
  return {
    id: "queue-msg-1",
    timestamp: new Date(0),
    body: body as DeliveryQueueMessage,
    attempts: 1,
    ack: () => {
      disposals.push({ kind: "ack" });
    },
    retry: (options) => {
      disposals.push({
        kind: "retry",
        ...(options?.delaySeconds !== undefined ? { delaySeconds: options.delaySeconds } : {}),
      });
    },
    disposals,
  };
}

function processorFor(execute: ProcessDeliveryInteractor["execute"]) {
  const receivedIds: string[] = [];
  const processor = createQueueMessageProcessor({
    loggerFor: () => NOOP_LOGGER,
    processDeliveryFor: () => ({
      execute: (input) => {
        receivedIds.push(input.rawDeliveryId);
        return execute(input);
      },
    }),
  });
  return { processor, receivedIds };
}

function resolving(output: ProcessDeliveryOutput): ProcessDeliveryInteractor["execute"] {
  return () => Promise.resolve(output);
}

describe("Queue consumer", () => {
  it("acks a delivered outcome", async () => {
    const { processor } = processorFor(resolving({ disposition: "delivered" }));
    const message = fakeMessage({ delivery_id: randomDeliveryId() });
    await processor.process(message);
    expect(message.disposals).toEqual([{ kind: "ack" }]);
  });

  it("acks noop and failed outcomes because they are terminal for the queue", async () => {
    for (const output of [
      { disposition: "noop" },
      { disposition: "failed", errorCode: "http_400" },
    ] as const satisfies readonly ProcessDeliveryOutput[]) {
      const { processor } = processorFor(resolving(output));
      const message = fakeMessage({ delivery_id: randomDeliveryId() });
      await processor.process(message);
      expect(message.disposals).toEqual([{ kind: "ack" }]);
    }
  });

  it("retries with the use case delay on a retryable outcome", async () => {
    const { processor } = processorFor(
      resolving({ disposition: "retry", errorCode: "http_503", delaySeconds: 7 }),
    );
    const message = fakeMessage({ delivery_id: randomDeliveryId() });
    await processor.process(message);
    expect(message.disposals).toEqual([{ kind: "retry", delaySeconds: 7 }]);
  });

  it("defers a duplicate message while another worker holds the lease", async () => {
    const { processor } = processorFor(resolving({ disposition: "deferred", delaySeconds: 30 }));
    const message = fakeMessage({ delivery_id: randomDeliveryId() });
    await processor.process(message);
    expect(message.disposals).toEqual([{ kind: "retry", delaySeconds: 30 }]);
  });

  it("acks a payload that fails schema validation without invoking the use case", async () => {
    const { processor, receivedIds } = processorFor(resolving({ disposition: "delivered" }));
    const message = fakeMessage({ unexpected: "shape" });
    await processor.process(message);
    expect(message.disposals).toEqual([{ kind: "ack" }]);
    expect(receivedIds).toEqual([]);
  });

  it("acks a malformed delivery id as a poison message instead of retrying", async () => {
    const { processor } = processorFor(() =>
      Promise.reject(new InvalidIdError("Invalid DeliveryId")),
    );
    const message = fakeMessage({ delivery_id: "not-a-delivery-id" });
    await processor.process(message);
    expect(message.disposals).toEqual([{ kind: "ack" }]);
  });

  it("retries after one second when processing throws unexpectedly", async () => {
    const { processor } = processorFor(() => Promise.reject(new Error("D1 unavailable")));
    const message = fakeMessage({ delivery_id: randomDeliveryId() });
    await processor.process(message);
    expect(message.disposals).toEqual([{ kind: "retry", delaySeconds: 1 }]);
  });

  it("disposes every message of a batch independently", async () => {
    const good = randomDeliveryId();
    const { processor } = processorFor((input) =>
      input.rawDeliveryId === good
        ? Promise.resolve({ disposition: "delivered" })
        : Promise.reject(new Error("boom")),
    );
    const first = fakeMessage({ delivery_id: good });
    const second = fakeMessage({ delivery_id: randomDeliveryId() });
    await processor.processBatch([first, second]);
    expect(first.disposals).toEqual([{ kind: "ack" }]);
    expect(second.disposals).toEqual([{ kind: "retry", delaySeconds: 1 }]);
  });
});
