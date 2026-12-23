import { beforeEach, describe, expect, it } from "vitest";
import { InvalidIdError } from "../../domain/errors";
import { makeActor, randomDeliveryId, uniqueIdempotencyKey } from "../../testing/builders";
import {
  FakeClock,
  FakeDeliveryQueue,
  FakeRepositories,
  FakeTransport,
  repositoryDeps,
} from "../../testing/fakes";
import { createTransportDispatcher } from "../ports/delivery-transport";
import { createBackoffRetryPolicy } from "../ports/retry-policy";
import {
  createDisableDestinationInteractor,
  createRegisterDestinationInteractor,
} from "./destination-management";
import { createProcessDeliveryInteractor, DELIVERY_CLAIM_LEASE_MS } from "./process-delivery";
import { createPublishMessageInteractor } from "./publish-message";

function setup() {
  const repository = new FakeRepositories();
  const queue = new FakeDeliveryQueue();
  const clock = new FakeClock();
  const transport = new FakeTransport();
  const actor = makeActor();
  const publish = createPublishMessageInteractor({ ...repositoryDeps(repository), queue, clock });
  const register = createRegisterDestinationInteractor({
    destinationRepository: repository,
    clock,
  });
  const disable = createDisableDestinationInteractor({ destinationRepository: repository, clock });
  const process = createProcessDeliveryInteractor({
    ...repositoryDeps(repository),
    dispatcher: createTransportDispatcher([transport]),
    retryPolicy: createBackoffRetryPolicy(),
    clock,
  });
  return { repository, queue, clock, transport, actor, publish, register, disable, process };
}

describe("ProcessDeliveryInteractor", () => {
  let ctx: ReturnType<typeof setup>;

  beforeEach(() => {
    ctx = setup();
  });

  async function publishOne() {
    const destination = await ctx.register.execute(ctx.actor, {
      name: "dest",
      transportKind: "webhook",
      config: { url: "https://example.invalid/hook" },
    });
    const output = await ctx.publish.execute(ctx.actor, {
      target: { type: "destination", destinationId: destination.id },
      content: { text: "hi" },
      idempotencyKey: uniqueIdempotencyKey(),
    });
    return { destination, deliveryId: output.deliveryIds[0]! };
  }

  it("rejects a malformed raw delivery id", async () => {
    await expect(ctx.process.execute({ rawDeliveryId: "not-a-delivery-id" })).rejects.toThrow(
      InvalidIdError,
    );
  });

  it("no-ops for an unknown delivery id", async () => {
    const result = await ctx.process.execute({ rawDeliveryId: randomDeliveryId() });
    expect(result.disposition).toBe("noop");
  });

  it("delivers via the transport and records delivered state", async () => {
    const { deliveryId } = await publishOne();
    const result = await ctx.process.execute({ rawDeliveryId: deliveryId });

    expect(result.disposition).toBe("delivered");
    const delivery = await ctx.repository.describeDelivery(deliveryId);
    expect(delivery?.status).toBe("delivered");
    expect(delivery?.deliveredAtMs).not.toBeNull();
    expect(delivery?.attempts).toBe(1);
    expect(ctx.transport.calls).toHaveLength(1);
  });

  it("defers a duplicate queue message while another lease is active", async () => {
    const { deliveryId } = await publishOne();
    const firstClaim = await ctx.repository.claimDelivery(
      deliveryId,
      ctx.clock.nowMs(),
      DELIVERY_CLAIM_LEASE_MS,
    );
    expect(firstClaim.kind).toBe("claimed");

    const result = await ctx.process.execute({ rawDeliveryId: deliveryId });

    expect(result).toEqual({ disposition: "deferred", delaySeconds: 30 });
    expect(ctx.transport.calls).toHaveLength(0);
    expect((await ctx.repository.describeDelivery(deliveryId))?.attempts).toBe(1);
  });

  it("reclaims an expired delivery lease after a crashed worker", async () => {
    const { deliveryId } = await publishOne();
    await ctx.repository.claimDelivery(deliveryId, ctx.clock.nowMs(), DELIVERY_CLAIM_LEASE_MS);
    ctx.clock.advance(DELIVERY_CLAIM_LEASE_MS);

    const result = await ctx.process.execute({ rawDeliveryId: deliveryId });

    expect(result.disposition).toBe("delivered");
    expect(ctx.transport.calls).toHaveLength(1);
    expect((await ctx.repository.describeDelivery(deliveryId))?.attempts).toBe(2);
  });

  it("fails without sending after six crashed claims exhaust the delivery budget", async () => {
    const { deliveryId } = await publishOne();
    for (let attempt = 0; attempt < 6; attempt++) {
      const claim = await ctx.repository.claimDelivery(
        deliveryId,
        ctx.clock.nowMs(),
        DELIVERY_CLAIM_LEASE_MS,
      );
      expect(claim.kind).toBe("claimed");
      ctx.clock.advance(DELIVERY_CLAIM_LEASE_MS);
    }

    const result = await ctx.process.execute({ rawDeliveryId: deliveryId });

    expect(result).toEqual({ disposition: "failed", errorCode: "retry_exhausted" });
    expect(ctx.transport.calls).toHaveLength(0);
    const delivery = await ctx.repository.describeDelivery(deliveryId);
    expect(delivery?.status).toBe("failed");
    expect(delivery?.lastErrorCode).toBe("retry_exhausted");
    expect(delivery?.attempts).toBe(7);
  });

  it("still sends the final allowed attempt after five crashed claims", async () => {
    const { deliveryId } = await publishOne();
    for (let attempt = 0; attempt < 5; attempt++) {
      const claim = await ctx.repository.claimDelivery(
        deliveryId,
        ctx.clock.nowMs(),
        DELIVERY_CLAIM_LEASE_MS,
      );
      expect(claim.kind).toBe("claimed");
      ctx.clock.advance(DELIVERY_CLAIM_LEASE_MS);
    }

    const result = await ctx.process.execute({ rawDeliveryId: deliveryId });

    expect(result).toEqual({ disposition: "delivered" });
    expect(ctx.transport.calls).toHaveLength(1);
    const delivery = await ctx.repository.describeDelivery(deliveryId);
    expect(delivery?.status).toBe("delivered");
    expect(delivery?.attempts).toBe(6);
  });

  it("no-ops on redelivery of a terminal delivery (idempotent consumer)", async () => {
    const { deliveryId } = await publishOne();
    await ctx.process.execute({ rawDeliveryId: deliveryId });
    const result = await ctx.process.execute({ rawDeliveryId: deliveryId });

    expect(result.disposition).toBe("noop");
    expect(ctx.transport.calls).toHaveLength(1);
  });

  it("fails permanently with destination_disabled without calling the transport", async () => {
    const { destination, deliveryId } = await publishOne();
    await ctx.disable.execute(ctx.actor, destination.id);

    const result = await ctx.process.execute({ rawDeliveryId: deliveryId });

    expect(result).toEqual({ disposition: "failed", errorCode: "destination_disabled" });
    const delivery = await ctx.repository.describeDelivery(deliveryId);
    expect(delivery?.status).toBe("failed");
    expect(delivery?.lastErrorCode).toBe("destination_disabled");
    expect(ctx.transport.calls).toHaveLength(0);
  });

  it("marks a permanent transport failure as failed", async () => {
    const { deliveryId } = await publishOne();
    ctx.transport.result = { outcome: "failed", errorCode: "schema_mismatch" };

    const result = await ctx.process.execute({ rawDeliveryId: deliveryId });

    expect(result).toEqual({ disposition: "failed", errorCode: "schema_mismatch" });
    expect((await ctx.repository.describeDelivery(deliveryId))?.lastErrorCode).toBe(
      "schema_mismatch",
    );
  });

  it("schedules a retry with the policy delay on a retryable failure", async () => {
    const { deliveryId } = await publishOne();
    ctx.transport.result = { outcome: "retry", errorCode: "http_5xx" };

    const result = await ctx.process.execute({ rawDeliveryId: deliveryId });

    expect(result).toEqual({ disposition: "retry", errorCode: "http_5xx", delaySeconds: 1 });
    expect((await ctx.repository.describeDelivery(deliveryId))?.status).toBe("retrying");
  });

  it("prefers the transport retry hint over the initial interval", async () => {
    const { deliveryId } = await publishOne();
    ctx.transport.result = { outcome: "retry", errorCode: "http_429", retryAfterSeconds: 30 };

    const result = await ctx.process.execute({ rawDeliveryId: deliveryId });

    expect(result).toEqual({ disposition: "retry", errorCode: "http_429", delaySeconds: 30 });
  });

  it("fails after exhausting 5 retries (6 attempts total)", async () => {
    const { deliveryId } = await publishOne();
    ctx.transport.result = { outcome: "retry", errorCode: "http_5xx" };

    const dispositions: string[] = [];
    for (let attempt = 0; attempt < 6; attempt++) {
      const result = await ctx.process.execute({ rawDeliveryId: deliveryId });
      dispositions.push(result.disposition);
      if (result.disposition === "retry") ctx.clock.advance(result.delaySeconds * 1000);
    }

    expect(dispositions).toEqual(["retry", "retry", "retry", "retry", "retry", "failed"]);
    const delivery = await ctx.repository.describeDelivery(deliveryId);
    expect(delivery?.status).toBe("failed");
    expect(delivery?.attempts).toBe(6);
    expect(delivery?.lastErrorCode).toBe("http_5xx");
  });

  it("normalizes an unexpected transport exception to a retryable failure", async () => {
    const { deliveryId } = await publishOne();
    ctx.transport.throwNext = true;

    const result = await ctx.process.execute({ rawDeliveryId: deliveryId });

    expect(result).toEqual({ disposition: "retry", errorCode: "transport_error", delaySeconds: 1 });
  });
});
