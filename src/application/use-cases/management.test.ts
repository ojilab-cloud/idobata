import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeActor, uniqueIdempotencyKey } from "../../testing/builders";
import {
  FakeClock,
  FakeDeliveryQueue,
  FakeRepositories,
  repositoryDeps,
} from "../../testing/fakes";
import { type Logger, NOOP_LOGGER } from "../ports/logger";
import { ConflictError } from "../ports/repositories/errors";
import { AuthorizationError } from "../security/actor-context";
import {
  createDisableDestinationInteractor,
  createGetDestinationInteractor,
  createListDestinationsInteractor,
  createRegisterDestinationInteractor,
} from "./destination-management";
import { ResourceNotFoundError } from "./errors";
import {
  createAddDestinationToGroupInteractor,
  createCreateGroupInteractor,
  createRemoveDestinationFromGroupInteractor,
} from "./group-management";
import { createPublishMessageInteractor } from "./publish-message";
import { createReconcilePendingDeliveriesInteractor } from "./reconcile-pending-deliveries";

function setup(logger: Logger = NOOP_LOGGER) {
  const repository = new FakeRepositories();
  const queue = new FakeDeliveryQueue();
  const clock = new FakeClock();
  const actor = makeActor();
  return {
    repository,
    queue,
    clock,
    actor,
    register: createRegisterDestinationInteractor({ destinationRepository: repository, clock }),
    disable: createDisableDestinationInteractor({ destinationRepository: repository, clock }),
    list: createListDestinationsInteractor({ destinationRepository: repository }),
    get: createGetDestinationInteractor({ destinationRepository: repository }),
    createGroup: createCreateGroupInteractor({ groupRepository: repository, clock }),
    addToGroup: createAddDestinationToGroupInteractor({
      groupRepository: repository,
      destinationRepository: repository,
      clock,
    }),
    removeFromGroup: createRemoveDestinationFromGroupInteractor({
      groupRepository: repository,
      destinationRepository: repository,
    }),
    publish: createPublishMessageInteractor({ ...repositoryDeps(repository), queue, clock }),
    reconcile: createReconcilePendingDeliveriesInteractor({
      deliveryRepository: repository,
      queue,
      clock,
      logger,
    }),
  };
}

describe("Destination management", () => {
  let ctx: ReturnType<typeof setup>;

  beforeEach(() => {
    ctx = setup();
  });

  function registerDestination(name = "dest") {
    return ctx.register.execute(ctx.actor, {
      name,
      transportKind: "webhook",
      config: { url: "https://example.invalid/hook" },
    });
  }

  it("registers an active destination and stores config outside the domain model", async () => {
    const destination = await registerDestination();

    expect(destination.disabledAtMs).toBeNull();
    expect(destination.transportKind).toBe("webhook");
    expect(destination.createdAtMs).toBeLessThanOrEqual(destination.updatedAtMs);
    expect("config" in destination).toBe(false);
    expect(ctx.repository.destinationConfigs.get(destination.id)).toEqual({
      url: "https://example.invalid/hook",
    });
  });

  it("disable is irreversible and destroys the stored config", async () => {
    const destination = await registerDestination();
    await ctx.disable.execute(ctx.actor, destination.id);

    const disabled = await ctx.get.execute(ctx.actor, destination.id);
    expect(disabled.disabledAtMs).not.toBeNull();
    expect(ctx.repository.destinationConfigs.has(destination.id)).toBe(false);
  });

  it("disable is idempotent on re-send", async () => {
    const destination = await registerDestination();
    await ctx.disable.execute(ctx.actor, destination.id);
    const firstDisabledAt = (await ctx.get.execute(ctx.actor, destination.id)).disabledAtMs;

    ctx.clock.advance(10_000);
    await expect(ctx.disable.execute(ctx.actor, destination.id)).resolves.toBeUndefined();
    expect((await ctx.get.execute(ctx.actor, destination.id)).disabledAtMs).toBe(firstDisabledAt);
  });

  it("throws ResourceNotFoundError when disabling an unknown destination", async () => {
    const destination = await registerDestination();
    await ctx.disable.execute(ctx.actor, destination.id);
    const unknown = { ...destination };
    ctx.repository.destinations.clear();

    await expect(ctx.disable.execute(ctx.actor, unknown.id)).rejects.toThrow(ResourceNotFoundError);
  });

  it("re-registering the same endpoint yields a new DestinationId", async () => {
    const first = await registerDestination("same-endpoint");
    await ctx.disable.execute(ctx.actor, first.id);
    const second = await registerDestination("same-endpoint");

    expect(second.id).not.toBe(first.id);
    expect(second.disabledAtMs).toBeNull();
  });

  it("list excludes disabled destinations by default and includes them on request", async () => {
    const active = await registerDestination("active");
    const disabled = await registerDestination("disabled");
    await ctx.disable.execute(ctx.actor, disabled.id);

    const defaultPage = await ctx.list.execute(ctx.actor, { after: null });
    expect(defaultPage.items.map((destination) => destination.id)).toEqual([active.id]);

    const fullPage = await ctx.list.execute(ctx.actor, { after: null, includeDisabled: true });
    expect(new Set(fullPage.items.map((destination) => destination.id))).toEqual(
      new Set([active.id, disabled.id]),
    );
  });

  it("requires destinations:manage scope for register and disable", async () => {
    const reader = makeActor(["destinations:read"]);
    await expect(
      ctx.register.execute(reader, { name: "x", transportKind: "webhook", config: {} }),
    ).rejects.toThrow(AuthorizationError);

    const destination = await registerDestination();
    await expect(ctx.disable.execute(reader, destination.id)).rejects.toThrow(AuthorizationError);
  });
});

describe("Group management", () => {
  let ctx: ReturnType<typeof setup>;

  beforeEach(() => {
    ctx = setup();
  });

  it("creates a valid empty group", async () => {
    const group = await ctx.createGroup.execute(ctx.actor, { name: "empty", description: null });
    expect(group.name).toBe("empty");
    expect(
      (await ctx.repository.scanActiveGroupMembers(group.id, { limit: 50, after: null })).items,
    ).toEqual([]);
  });

  it("rejects duplicate group names", async () => {
    await ctx.createGroup.execute(ctx.actor, { name: "dup", description: null });
    await expect(
      ctx.createGroup.execute(ctx.actor, { name: "dup", description: "other" }),
    ).rejects.toThrow(ConflictError);
  });

  it("adds membership idempotently (multiplicity <= 1)", async () => {
    const destination = await ctx.register.execute(ctx.actor, {
      name: "d",
      transportKind: "webhook",
      config: {},
    });
    const group = await ctx.createGroup.execute(ctx.actor, { name: "g", description: null });

    await ctx.addToGroup.execute(ctx.actor, group.id, destination.id);
    await ctx.addToGroup.execute(ctx.actor, group.id, destination.id);

    expect(
      (await ctx.repository.scanActiveGroupMembers(group.id, { limit: 50, after: null })).items,
    ).toHaveLength(1);
  });

  it("rejects membership operations on missing references", async () => {
    const destination = await ctx.register.execute(ctx.actor, {
      name: "d",
      transportKind: "webhook",
      config: {},
    });
    const group = await ctx.createGroup.execute(ctx.actor, { name: "g", description: null });
    ctx.repository.groups.clear();

    await expect(ctx.addToGroup.execute(ctx.actor, group.id, destination.id)).rejects.toThrow(
      ResourceNotFoundError,
    );
  });

  it("removes membership", async () => {
    const destination = await ctx.register.execute(ctx.actor, {
      name: "d",
      transportKind: "webhook",
      config: {},
    });
    const group = await ctx.createGroup.execute(ctx.actor, { name: "g", description: null });
    await ctx.addToGroup.execute(ctx.actor, group.id, destination.id);
    await ctx.removeFromGroup.execute(ctx.actor, group.id, destination.id);

    expect(
      (await ctx.repository.scanActiveGroupMembers(group.id, { limit: 50, after: null })).items,
    ).toEqual([]);
  });

  it("removes membership idempotently (absent member and repeated removal are no-ops)", async () => {
    const destination = await ctx.register.execute(ctx.actor, {
      name: "d",
      transportKind: "webhook",
      config: {},
    });
    const group = await ctx.createGroup.execute(ctx.actor, { name: "g", description: null });

    await expect(
      ctx.removeFromGroup.execute(ctx.actor, group.id, destination.id),
    ).resolves.toBeUndefined();

    await ctx.addToGroup.execute(ctx.actor, group.id, destination.id);
    await ctx.removeFromGroup.execute(ctx.actor, group.id, destination.id);
    await expect(
      ctx.removeFromGroup.execute(ctx.actor, group.id, destination.id),
    ).resolves.toBeUndefined();
    expect(
      (await ctx.repository.scanActiveGroupMembers(group.id, { limit: 50, after: null })).items,
    ).toEqual([]);
  });

  it("rejects removal when the group or the destination does not exist", async () => {
    const destination = await ctx.register.execute(ctx.actor, {
      name: "d",
      transportKind: "webhook",
      config: {},
    });
    const group = await ctx.createGroup.execute(ctx.actor, { name: "g", description: null });
    await ctx.addToGroup.execute(ctx.actor, group.id, destination.id);

    const groupsSnapshot = new Map(ctx.repository.groups);
    ctx.repository.groups.clear();
    await expect(ctx.removeFromGroup.execute(ctx.actor, group.id, destination.id)).rejects.toThrow(
      ResourceNotFoundError,
    );

    for (const [id, stored] of groupsSnapshot) {
      ctx.repository.groups.set(id, stored);
    }
    ctx.repository.destinations.clear();
    await expect(ctx.removeFromGroup.execute(ctx.actor, group.id, destination.id)).rejects.toThrow(
      ResourceNotFoundError,
    );
  });

  it("requires groups:manage scope for add and remove", async () => {
    const reader = makeActor(["groups:read"]);
    const destination = await ctx.register.execute(ctx.actor, {
      name: "d",
      transportKind: "webhook",
      config: {},
    });
    const group = await ctx.createGroup.execute(ctx.actor, { name: "g", description: null });

    await expect(ctx.addToGroup.execute(reader, group.id, destination.id)).rejects.toThrow(
      AuthorizationError,
    );
    await expect(ctx.removeFromGroup.execute(reader, group.id, destination.id)).rejects.toThrow(
      AuthorizationError,
    );
  });

  it("removing a member does not cancel its in-flight deliveries", async () => {
    const destination = await ctx.register.execute(ctx.actor, {
      name: "d",
      transportKind: "webhook",
      config: {},
    });
    const group = await ctx.createGroup.execute(ctx.actor, { name: "g", description: null });
    await ctx.addToGroup.execute(ctx.actor, group.id, destination.id);
    const output = await ctx.publish.execute(ctx.actor, {
      target: { type: "group", groupId: group.id },
      content: {},
      idempotencyKey: uniqueIdempotencyKey(),
    });
    const before = await ctx.repository.describeDelivery(output.deliveryIds[0]!);

    await ctx.removeFromGroup.execute(ctx.actor, group.id, destination.id);

    const after = await ctx.repository.describeDelivery(output.deliveryIds[0]!);
    expect(after).toEqual(before);
    expect(after?.status).toBe("queued");
  });
});

describe("Pending delivery reconciliation", () => {
  it("warns and still re-enqueues pending deliveries when recovery aggregates fail", async () => {
    const logger = { ...NOOP_LOGGER, warn: vi.fn(), info: vi.fn() };
    const ctx = setup(logger);
    const destination = await ctx.register.execute(ctx.actor, {
      name: "d",
      transportKind: "webhook",
      config: {},
    });
    ctx.queue.failNext = true;
    const output = await ctx.publish.execute(ctx.actor, {
      target: { type: "destination", destinationId: destination.id },
      content: {},
      idempotencyKey: uniqueIdempotencyKey(),
    });
    ctx.repository.recoveryStats = async () => {
      throw new Error("aggregate unavailable");
    };

    const result = await ctx.reconcile.execute();

    expect(result.requeued).toEqual(output.deliveryIds);
    expect(ctx.queue.enqueued).toEqual(output.deliveryIds);
    expect((await ctx.repository.describeDelivery(output.deliveryIds[0]!))?.status).toBe("queued");
    expect(logger.warn.mock.calls).toEqual([["delivery recovery aggregate unavailable"]]);
    expect(logger.info.mock.calls).toEqual([
      ["delivery recovery scan", { due_batch_count: 1, saturated: false }],
    ]);
  });

  it("logs full backlog aggregates even when the oldest delivery is outside the reserved batch", async () => {
    const logger = { ...NOOP_LOGGER, warn: vi.fn(), info: vi.fn() };
    const ctx = setup(logger);
    const destination = await ctx.register.execute(ctx.actor, {
      name: "d",
      transportKind: "webhook",
      config: {},
    });
    const oldestCreatedAtMs = ctx.clock.nowMs();
    const oldest = await ctx.publish.execute(ctx.actor, {
      target: { type: "destination", destinationId: destination.id },
      content: {},
      idempotencyKey: uniqueIdempotencyKey(),
    });
    ctx.clock.advance(1_000);
    for (let i = 0; i < 100; i++) {
      ctx.queue.failNext = true;
      await ctx.publish.execute(ctx.actor, {
        target: { type: "destination", destinationId: destination.id },
        content: {},
        idempotencyKey: uniqueIdempotencyKey(),
      });
    }
    // The older queued delivery has a later recovery deadline than the pending ones.
    ctx.clock.advance(300_000);
    ctx.queue.enqueued.length = 0;

    const result = await ctx.reconcile.execute();

    expect(result.requeued).toHaveLength(100);
    expect(result.requeued).not.toContain(oldest.deliveryIds[0]);
    expect(ctx.queue.enqueued).toEqual(result.requeued);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.info.mock.calls).toEqual([
      [
        "delivery recovery scan",
        {
          due_batch_count: 100,
          saturated: true,
          due_count: 101,
          oldest_created_at_ms: oldestCreatedAtMs,
        },
      ],
    ]);
  });

  it("re-enqueues pending deliveries and marks them queued", async () => {
    const ctx = setup();
    const destination = await ctx.register.execute(ctx.actor, {
      name: "d",
      transportKind: "webhook",
      config: {},
    });
    ctx.queue.failNext = true;
    const output = await ctx.publish.execute(ctx.actor, {
      target: { type: "destination", destinationId: destination.id },
      content: {},
      idempotencyKey: uniqueIdempotencyKey(),
    });
    expect((await ctx.repository.describeDelivery(output.deliveryIds[0]!))?.status).toBe("pending");

    const result = await ctx.reconcile.execute();

    expect(result.requeued).toEqual(output.deliveryIds);
    expect((await ctx.repository.describeDelivery(output.deliveryIds[0]!))?.status).toBe("queued");
    expect(ctx.queue.enqueued).toEqual(output.deliveryIds);
  });
});
