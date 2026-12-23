import { describe, expect, it } from "vitest";
import { randomDeliveryId, randomDestinationId, randomMessageId } from "../../testing/builders";
import type { Delivery } from "./delivery";
import { markDeliveryDelivered, markDeliveryFailed, markDeliveryRetrying } from "./delivery";

function makeDelivering(): Delivery {
  return {
    id: randomDeliveryId(),
    messageId: randomMessageId(),
    destinationId: randomDestinationId(),
    status: "delivering",
    attempts: 2,
    lastErrorCode: "http_503",
    createdAtMs: 1_000,
    updatedAtMs: 2_000,
    deliveredAtMs: null,
  };
}

describe("delivery state transitions", () => {
  it("markDeliveryDelivered sets delivered and stamps deliveredAtMs", () => {
    const before = makeDelivering();
    const after = markDeliveryDelivered(before, 3_000);

    expect(after).toEqual({
      ...before,
      status: "delivered",
      deliveredAtMs: 3_000,
      updatedAtMs: 3_000,
    });
    // Pure: the input is untouched.
    expect(before.status).toBe("delivering");
  });

  it("markDeliveryRetrying records the error code without touching deliveredAtMs", () => {
    const before = makeDelivering();
    const after = markDeliveryRetrying(before, 3_000, "http_429");

    expect(after).toEqual({
      ...before,
      status: "retrying",
      lastErrorCode: "http_429",
      updatedAtMs: 3_000,
    });
    expect(after.deliveredAtMs).toBeNull();
  });

  it("markDeliveryFailed is terminal with the final error code", () => {
    const before = makeDelivering();
    const after = markDeliveryFailed(before, 3_000, "retry_exhausted");

    expect(after).toEqual({
      ...before,
      status: "failed",
      lastErrorCode: "retry_exhausted",
      updatedAtMs: 3_000,
    });
    expect(after.deliveredAtMs).toBeNull();
  });
});
