import { beforeEach, describe, expect, it } from "vitest";
import { asActorID } from "../../domain/entities/actor";
import {
  makeActor,
  randomDestinationId,
  randomGroupId,
  uniqueIdempotencyKey,
} from "../../testing/builders";
import {
  FakeClock,
  FakeDeliveryQueue,
  FakeRepositories,
  repositoryDeps,
} from "../../testing/fakes";
import { AuthorizationError } from "../security/actor-context";
import {
  createDisableDestinationInteractor,
  createRegisterDestinationInteractor,
} from "./destination-management";
import { ResourceNotFoundError } from "./errors";
import {
  createAddDestinationToGroupInteractor,
  createCreateGroupInteractor,
} from "./group-management";
import {
  createPublishMessageInteractor,
  DestinationDisabledError,
  NoDestinationError,
} from "./publish-message";

function setup() {
  const repository = new FakeRepositories();
  const queue = new FakeDeliveryQueue();
  const clock = new FakeClock();
  const actor = makeActor();
  const publish = createPublishMessageInteractor({ ...repositoryDeps(repository), queue, clock });
  const register = createRegisterDestinationInteractor({
    destinationRepository: repository,
    clock,
  });
  const disable = createDisableDestinationInteractor({ destinationRepository: repository, clock });
  const createGroup = createCreateGroupInteractor({ groupRepository: repository, clock });
  const addToGroup = createAddDestinationToGroupInteractor({
    groupRepository: repository,
    destinationRepository: repository,
    clock,
  });
  return { repository, queue, clock, actor, publish, register, disable, createGroup, addToGroup };
}

describe("PublishMessageInteractor", () => {
  let ctx: ReturnType<typeof setup>;

  beforeEach(() => {
    ctx = setup();
  });

  async function registerDestination(name = "dest") {
    return ctx.register.execute(ctx.actor, {
      name,
      transportKind: "webhook",
      config: { url: "https://example.invalid/hook" },
    });
  }

  it("creates exactly one Delivery for an active Destination direct publish", async () => {
    const destination = await registerDestination();
    const output = await ctx.publish.execute(ctx.actor, {
      target: { type: "destination", destinationId: destination.id },
      content: { text: "hello" },
      idempotencyKey: uniqueIdempotencyKey(),
    });

    expect(output.reused).toBe(false);
    expect(output.deliveryIds).toHaveLength(1);
    const delivery = await ctx.repository.describeDelivery(output.deliveryIds[0]!);
    expect(delivery?.status).toBe("queued");
    expect(delivery?.destinationId).toBe(destination.id);
    expect(ctx.queue.enqueued).toEqual(output.deliveryIds);
  });

  it("fails direct publish to a disabled Destination", async () => {
    const destination = await registerDestination();
    await ctx.disable.execute(ctx.actor, destination.id);

    await expect(
      ctx.publish.execute(ctx.actor, {
        target: { type: "destination", destinationId: destination.id },
        content: {},
        idempotencyKey: uniqueIdempotencyKey(),
      }),
    ).rejects.toThrow(DestinationDisabledError);
  });

  it("fails direct publish to a missing Destination", async () => {
    await expect(
      ctx.publish.execute(ctx.actor, {
        target: { type: "destination", destinationId: randomDestinationId() },
        content: {},
        idempotencyKey: uniqueIdempotencyKey(),
      }),
    ).rejects.toThrow(ResourceNotFoundError);
  });

  it("bounds Group Queue batches and isolates an unconfirmed batch", async () => {
    const group = await ctx.createGroup.execute(ctx.actor, { name: "bulk", description: null });
    for (let i = 0; i < 201; i++) {
      const dest = await registerDestination(String(i));
      await ctx.addToGroup.execute(ctx.actor, group.id, dest.id);
    }
    ctx.queue.failNext = true;
    const output = await ctx.publish.execute(ctx.actor, {
      target: { type: "group", groupId: group.id },
      content: {},
      idempotencyKey: uniqueIdempotencyKey(),
    });
    expect(output.deliveryIds).toHaveLength(201);
    expect(ctx.queue.batchSizes).toEqual([100, 100, 1]);
    expect(ctx.queue.enqueued).toEqual(output.deliveryIds.slice(100));
    const due = await ctx.repository.reserveDueDeliveries(100, ctx.clock.nowMs());
    expect(new Set(due.map((d) => d.id))).toEqual(new Set(output.deliveryIds.slice(0, 100)));
  });

  it("fans out a Group publish to active members only", async () => {
    const active1 = await registerDestination("a");
    const active2 = await registerDestination("b");
    const disabled = await registerDestination("c");
    const group = await ctx.createGroup.execute(ctx.actor, { name: "g", description: null });
    for (const destination of [active1, active2, disabled]) {
      await ctx.addToGroup.execute(ctx.actor, group.id, destination.id);
    }
    await ctx.disable.execute(ctx.actor, disabled.id);

    const output = await ctx.publish.execute(ctx.actor, {
      target: { type: "group", groupId: group.id },
      content: { text: "fan-out" },
      idempotencyKey: uniqueIdempotencyKey(),
    });

    expect(output.deliveryIds).toHaveLength(2);
    const destinationIds = await Promise.all(
      output.deliveryIds.map(
        async (id) => (await ctx.repository.describeDelivery(id))?.destinationId,
      ),
    );
    expect(new Set(destinationIds)).toEqual(new Set([active1.id, active2.id]));
  });

  it("rejects publish to an empty Group", async () => {
    const group = await ctx.createGroup.execute(ctx.actor, { name: "empty", description: null });

    await expect(
      ctx.publish.execute(ctx.actor, {
        target: { type: "group", groupId: group.id },
        content: {},
        idempotencyKey: uniqueIdempotencyKey(),
      }),
    ).rejects.toThrow(NoDestinationError);
  });

  it("rejects publish to a Group with no active member", async () => {
    const destination = await registerDestination();
    const group = await ctx.createGroup.execute(ctx.actor, { name: "inactive", description: null });
    await ctx.addToGroup.execute(ctx.actor, group.id, destination.id);
    await ctx.disable.execute(ctx.actor, destination.id);

    await expect(
      ctx.publish.execute(ctx.actor, {
        target: { type: "group", groupId: group.id },
        content: {},
        idempotencyKey: uniqueIdempotencyKey(),
      }),
    ).rejects.toThrow(NoDestinationError);
  });

  it("rejects publish to a missing Group", async () => {
    await expect(
      ctx.publish.execute(ctx.actor, {
        target: { type: "group", groupId: randomGroupId() },
        content: {},
        idempotencyKey: uniqueIdempotencyKey(),
      }),
    ).rejects.toThrow(ResourceNotFoundError);
  });

  it("returns the existing Message for a duplicate idempotency key without comparing bodies", async () => {
    const destination = await registerDestination();
    const key = uniqueIdempotencyKey();
    const first = await ctx.publish.execute(ctx.actor, {
      target: { type: "destination", destinationId: destination.id },
      content: { text: "original" },
      idempotencyKey: key,
    });
    const second = await ctx.publish.execute(ctx.actor, {
      target: { type: "destination", destinationId: destination.id },
      content: { text: "completely different body" },
      idempotencyKey: key,
    });

    expect(second.reused).toBe(true);
    expect(second.messageId).toBe(first.messageId);
    expect([...second.deliveryIds].sort()).toEqual([...first.deliveryIds].sort());
    expect(ctx.repository.messages.size).toBe(1);
  });

  it("creates separate Messages for different Actors using the same idempotency key", async () => {
    const destination = await registerDestination();
    const otherActor = { ...ctx.actor, id: asActorID(`act_${"B".repeat(43)}`) };
    const input = {
      target: { type: "destination" as const, destinationId: destination.id },
      content: { text: "shared key" },
      idempotencyKey: uniqueIdempotencyKey(),
    };

    const first = await ctx.publish.execute(ctx.actor, input);
    const second = await ctx.publish.execute(otherActor, input);

    expect(first.reused).toBe(false);
    expect(second.reused).toBe(false);
    expect(second.messageId).not.toBe(first.messageId);
    expect(first.deliveryIds).toHaveLength(1);
    expect(second.deliveryIds).toHaveLength(1);
    expect(second.deliveryIds[0]).not.toBe(first.deliveryIds[0]);
    expect((await ctx.repository.describeMessage(first.messageId))?.actorId).toBe(ctx.actor.id);
    expect((await ctx.repository.describeMessage(second.messageId))?.actorId).toBe(otherActor.id);
    expect(ctx.queue.enqueued).toEqual([...first.deliveryIds, ...second.deliveryIds]);

    for (const [actor, original] of [
      [ctx.actor, first],
      [otherActor, second],
    ] as const) {
      const duplicate = await ctx.publish.execute(actor, input);
      expect(duplicate).toEqual({ ...original, reused: true });
    }
    expect(ctx.queue.enqueued).toEqual([...first.deliveryIds, ...second.deliveryIds]);
  });

  it("does not retroactively change past deliveries when membership changes later", async () => {
    const a = await registerDestination("a");
    const b = await registerDestination("b");
    const group = await ctx.createGroup.execute(ctx.actor, { name: "g", description: null });
    await ctx.addToGroup.execute(ctx.actor, group.id, a.id);

    const output = await ctx.publish.execute(ctx.actor, {
      target: { type: "group", groupId: group.id },
      content: {},
      idempotencyKey: uniqueIdempotencyKey(),
    });

    await ctx.addToGroup.execute(ctx.actor, group.id, b.id);
    await ctx.disable.execute(ctx.actor, a.id);

    const deliveries = await ctx.repository.listDeliveriesByMessageId(output.messageId);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.destinationId).toBe(a.id);
  });

  it("leaves deliveries pending when enqueue fails so reconciliation can pick them up", async () => {
    const destination = await registerDestination();
    ctx.queue.failNext = true;

    const output = await ctx.publish.execute(ctx.actor, {
      target: { type: "destination", destinationId: destination.id },
      content: {},
      idempotencyKey: uniqueIdempotencyKey(),
    });

    const delivery = await ctx.repository.describeDelivery(output.deliveryIds[0]!);
    expect(delivery?.status).toBe("pending");
  });

  it("requires the messages:publish scope", async () => {
    const destination = await registerDestination();
    const readOnlyActor = makeActor(["messages:read"]);

    await expect(
      ctx.publish.execute(readOnlyActor, {
        target: { type: "destination", destinationId: destination.id },
        content: {},
        idempotencyKey: uniqueIdempotencyKey(),
      }),
    ).rejects.toThrow(AuthorizationError);
  });
});
