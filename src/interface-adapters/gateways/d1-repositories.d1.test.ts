import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { ConflictError } from "../../application/ports/repositories/errors";
import { asActorID } from "../../domain/entities/actor";
import type { Delivery } from "../../domain/entities/delivery";
import {
  markDeliveryDelivered,
  markDeliveryFailed,
  markDeliveryRetrying,
} from "../../domain/entities/delivery";
import type { Destination } from "../../domain/entities/destination";
import type { Group } from "../../domain/entities/group";
import type { Message } from "../../domain/entities/message";
import { asIdempotencyKey } from "../../domain/entities/message";
import {
  randomDeliveryId,
  randomDestinationId,
  randomGroupId,
  randomMessageId,
} from "../../testing/builders";
import type { ConfigCrypto } from "./config-crypto";
import {
  createD1DeliveryRepository,
  createD1DestinationConfigSource,
  createD1DestinationRepository,
  createD1GroupRepository,
  createD1MessageRepository,
} from "./d1-repositories";

/** Plaintext stand-in crypto: keeps these tests about SQL semantics. */
const passthroughCrypto: ConfigCrypto = {
  encrypt: async ({ config }) => JSON.stringify({ plain: config }),
  decrypt: async ({ envelopeJson }) =>
    (JSON.parse(envelopeJson) as { readonly plain: unknown }).plain,
};

const actorId = asActorID(`act_${"A".repeat(43)}`);
const CLAIM_LEASE_MS = 30_000;

function makeDestination(overrides?: Partial<Destination>): Destination {
  const nowMs = Date.now();
  return {
    id: randomDestinationId(),
    name: "dest",
    transportKind: "webhook",
    disabledAtMs: null,
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
    ...overrides,
  };
}

function makeGroup(name: string): Group {
  const nowMs = Date.now();
  return { id: randomGroupId(), name, description: null, createdAtMs: nowMs, updatedAtMs: nowMs };
}

function makeMessage(destination: Destination, overrides?: Partial<Message>): Message {
  return {
    id: randomMessageId(),
    actorId,
    target: { type: "destination", destinationId: destination.id },
    content: { text: "hello" },
    idempotencyKey: asIdempotencyKey(`key-${crypto.randomUUID()}`),
    createdAtMs: Date.now(),
    ...overrides,
  };
}

function makeDelivery(message: Message, destination: Destination): Delivery {
  const nowMs = Date.now();
  return {
    id: randomDeliveryId(),
    messageId: message.id,
    destinationId: destination.id,
    status: "pending",
    attempts: 0,
    lastErrorCode: null,
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
    deliveredAtMs: null,
  };
}

describe("D1 repositories", () => {
  // One merged view over the four gateways keeps the assertions terse.
  const repository = {
    ...createD1DestinationRepository(env.DB, passthroughCrypto),
    ...createD1GroupRepository(env.DB),
    ...createD1MessageRepository(env.DB),
    ...createD1DeliveryRepository(env.DB),
  };
  const configSource = createD1DestinationConfigSource(env.DB, passthroughCrypto);

  beforeEach(async () => {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM deliveries"),
      env.DB.prepare("DELETE FROM messages"),
      env.DB.prepare("DELETE FROM group_members"),
      env.DB.prepare("DELETE FROM groups"),
      env.DB.prepare("DELETE FROM destinations"),
    ]);
  });

  it("round-trips a destination without exposing config on the domain model", async () => {
    const destination = makeDestination();
    await repository.createDestination({ destination, config: { url: "https://x.invalid" } });

    const found = await repository.describeDestination(destination.id);
    expect(found).toEqual(destination);

    const config = await configSource.load(destination.id, "webhook");
    expect(config).toEqual({ url: "https://x.invalid" });
  });

  it("paginates with keyset ordering and id tie-breaker without duplicates", async () => {
    const sharedMs = Date.now();
    const destinations = [];
    for (let index = 0; index < 5; index++) {
      // Three rows share created_at_ms to exercise the tie-breaker.
      const createdAtMs = index < 3 ? sharedMs : sharedMs + index;
      const destination = makeDestination({ createdAtMs, updatedAtMs: createdAtMs });
      destinations.push(destination);
      await repository.createDestination({ destination, config: {} });
    }

    const seen: string[] = [];
    let after = null as Awaited<ReturnType<typeof repository.scanDestinations>>["next"];
    for (;;) {
      const page = await repository.scanDestinations(
        { limit: 2, after },
        { includeDisabled: false },
      );
      seen.push(...page.items.map((item) => item.id));
      if (page.next === null) {
        break;
      }
      after = page.next;
    }
    expect(new Set(seen).size).toBe(5);
    expect(new Set(seen)).toEqual(new Set(destinations.map((destination) => destination.id)));
  });

  it("disable is a terminal transition that destroys the config", async () => {
    const destination = makeDestination();
    await repository.createDestination({ destination, config: { url: "https://x.invalid" } });

    const disabled = await repository.disableDestination(destination.id, Date.now());
    expect(disabled?.disabledAtMs).not.toBeNull();
    // Idempotent: a second disable returns the row unchanged.
    const again = await repository.disableDestination(destination.id, Date.now());
    expect(again).toEqual(disabled);
    expect(await repository.disableDestination(randomDestinationId(), Date.now())).toBeNull();

    expect(await repository.describeDestination(destination.id)).toEqual(disabled);
    expect(await configSource.load(destination.id, "webhook")).toBeNull();

    const activeOnly = await repository.scanDestinations(
      { limit: 50, after: null },
      { includeDisabled: false },
    );
    expect(activeOnly.items).toHaveLength(0);
  });

  it("enforces group name uniqueness as ConflictError", async () => {
    await repository.createGroup(makeGroup("ops"));
    await expect(repository.createGroup(makeGroup("ops"))).rejects.toThrow(ConflictError);
  });

  it("keeps membership multiplicity at one and scans active members with a cursor", async () => {
    const first = makeDestination({ name: "first" });
    const second = makeDestination({ name: "second" });
    const disabled = makeDestination({ name: "disabled" });
    const group = makeGroup("g");
    await repository.createDestination({ destination: first, config: {} });
    await repository.createDestination({ destination: second, config: {} });
    await repository.createDestination({ destination: disabled, config: {} });
    await repository.createGroup(group);

    await repository.addDestinationToGroup(group.id, first.id, 1_000);
    // Idempotent re-add: the persisted result carries the original createdAtMs.
    expect(await repository.addDestinationToGroup(group.id, first.id, 9_999)).toEqual({
      destinationId: first.id,
      createdAtMs: 1_000,
    });
    await repository.addDestinationToGroup(group.id, second.id, 2_000);
    await repository.addDestinationToGroup(group.id, disabled.id, 3_000);
    // A disabled destination keeps its membership row but leaves the scan.
    await repository.disableDestination(disabled.id, Date.now());

    const firstPage = await repository.scanActiveGroupMembers(group.id, { limit: 1, after: null });
    expect(firstPage.items).toEqual([{ destination: second, createdAtMs: 2_000 }]);
    expect(firstPage.next).not.toBeNull();

    const secondPage = await repository.scanActiveGroupMembers(group.id, {
      limit: 1,
      after: firstPage.next,
    });
    expect(secondPage.items).toEqual([{ destination: first, createdAtMs: 1_000 }]);
    expect(secondPage.next).toBeNull();

    await repository.removeDestinationFromGroup(group.id, first.id);
    await repository.removeDestinationFromGroup(group.id, second.id);
    const emptied = await repository.scanActiveGroupMembers(group.id, { limit: 50, after: null });
    expect(emptied.items).toHaveLength(0);
  });

  it("creates message and deliveries atomically and enforces idempotency uniqueness", async () => {
    const destination = makeDestination();
    await repository.createDestination({ destination, config: {} });
    const message = makeMessage(destination);
    const delivery = makeDelivery(message, destination);

    await repository.createMessageWithDeliveries(message, [delivery]);

    const foundMessage = await repository.describeMessage(message.id);
    expect(foundMessage).toEqual(message);
    expect(
      await repository.findMessageByIdempotencyKey(message.actorId, message.idempotencyKey),
    ).toEqual(message);

    const other = makeMessage(destination, {
      actorId: asActorID(`act_${"B".repeat(43)}`),
      idempotencyKey: message.idempotencyKey,
    });
    expect(
      await repository.findMessageByIdempotencyKey(other.actorId, other.idempotencyKey),
    ).toBeNull();
    await repository.createMessageWithDeliveries(other, [makeDelivery(other, destination)]);
    for (const owner of [message, other]) {
      expect(
        await repository.findMessageByIdempotencyKey(owner.actorId, owner.idempotencyKey),
      ).toEqual(owner);
    }
    const duplicate = makeMessage(destination, {
      idempotencyKey: message.idempotencyKey,
    });
    await expect(
      repository.createMessageWithDeliveries(duplicate, [makeDelivery(duplicate, destination)]),
    ).rejects.toThrow(ConflictError);
    // Atomicity: the failed batch must not leave orphan deliveries behind.
    expect(await repository.listDeliveriesByMessageId(duplicate.id)).toHaveLength(0);
  });

  it("enforces (message_id, destination_id) delivery uniqueness", async () => {
    const destination = makeDestination();
    await repository.createDestination({ destination, config: {} });
    const message = makeMessage(destination);
    await repository.createMessageWithDeliveries(message, [makeDelivery(message, destination)]);

    const secondMessage = makeMessage(destination);
    await expect(
      repository.createMessageWithDeliveries(secondMessage, [
        { ...makeDelivery(secondMessage, destination), messageId: message.id },
      ]),
    ).rejects.toThrow(ConflictError);
  });

  it("counts the full backlog before limiting reservations", async () => {
    const dest = makeDestination();
    await repository.createDestination({ destination: dest, config: {} });
    for (const createdAtMs of [20, 10, 30]) {
      const message = makeMessage(dest);
      await repository.createMessageWithDeliveries(message, [
        { ...makeDelivery(message, dest), createdAtMs },
      ]);
    }
    expect(await repository.recoveryStats(100)).toEqual({ due_count: 3, oldest_created_at_ms: 10 });
    expect(await repository.reserveDueDeliveries(2, 100)).toHaveLength(2);
    expect((await repository.recoveryStats(100)).due_count).toBe(1);
  });

  it("recovers lost queued messages even after Queue exhausts its DLQ budget", async () => {
    const destination = makeDestination();
    await repository.createDestination({ destination, config: {} });
    const message = makeMessage(destination);
    const delivery = makeDelivery(message, destination);
    await repository.createMessageWithDeliveries(message, [delivery]);
    await repository.saveDeliveriesQueued([delivery.id], 1000);
    expect(await repository.reserveDueDeliveries(10, 300999)).toEqual([]);
    expect(await repository.reserveDueDeliveries(10, 301000)).toHaveLength(1);
    expect(await repository.reserveDueDeliveries(10, 301001)).toEqual([]);
    expect(await repository.reserveDueDeliveries(10, 601000)).toHaveLength(1);
    const claim = await repository.claimDelivery(delivery.id, 601001, CLAIM_LEASE_MS);
    if (claim.kind !== "claimed") throw new Error("expected claim");
    await repository.saveDelivery(markDeliveryDelivered(claim.delivery, 601002));
    expect(await repository.reserveDueDeliveries(10, 999999)).toEqual([]);
  });

  it("claims once, defers concurrent duplicates, and reclaims after lease expiry", async () => {
    const destination = makeDestination();
    await repository.createDestination({ destination, config: {} });
    const message = makeMessage(destination);
    const delivery = makeDelivery(message, destination);
    await repository.createMessageWithDeliveries(message, [delivery]);
    await repository.saveDeliveriesQueued([delivery.id], 1_000);

    const first = await repository.claimDelivery(delivery.id, 2_000, CLAIM_LEASE_MS);
    expect(first.kind).toBe("claimed");
    if (first.kind !== "claimed") throw new Error("expected claim");
    expect(first.delivery.status).toBe("delivering");
    expect(first.delivery.attempts).toBe(1);

    expect(await repository.claimDelivery(delivery.id, 2_001, CLAIM_LEASE_MS)).toEqual({
      kind: "busy",
      retryAfterSeconds: 30,
    });

    expect(await repository.reserveDueDeliveries(10, 31999)).toEqual([]);
    expect(await repository.reserveDueDeliveries(10, 32000)).toHaveLength(1);
    expect(
      await repository.saveDelivery(markDeliveryFailed(first.delivery, 32000, "late")),
    ).toBeNull();
    const reclaimed = await repository.claimDelivery(delivery.id, 32_000, CLAIM_LEASE_MS);
    expect(reclaimed.kind).toBe("claimed");
    if (reclaimed.kind !== "claimed") throw new Error("expected stale claim recovery");
    expect(reclaimed.delivery.attempts).toBe(2);

    await repository.saveDelivery(markDeliveryDelivered(reclaimed.delivery, 32_001));
    expect(
      await repository.saveDelivery(markDeliveryFailed(first.delivery, 32002, "late")),
    ).toBeNull();
    expect(await repository.claimDelivery(delivery.id, 40_000, CLAIM_LEASE_MS)).toEqual({
      kind: "terminal_or_missing",
    });
    expect((await repository.describeDelivery(delivery.id))?.deliveredAtMs).toBe(32_001);
  });

  it("tracks retrying/failed transitions and lists pending deliveries for reconciliation", async () => {
    const destination = makeDestination();
    await repository.createDestination({ destination, config: {} });
    const message = makeMessage(destination);
    const delivery = makeDelivery(message, destination);
    await repository.createMessageWithDeliveries(message, [delivery]);

    const pending = await repository.reserveDueDeliveries(10, 1000);
    expect(pending.map((item) => item.id)).toEqual([delivery.id]);

    const firstClaim = await repository.claimDelivery(delivery.id, 1_000, CLAIM_LEASE_MS);
    if (firstClaim.kind !== "claimed") throw new Error("expected claim");
    await repository.saveDelivery(
      markDeliveryRetrying(firstClaim.delivery, 1_001, "http_503"),
      2000,
    );
    expect((await repository.describeDelivery(delivery.id))?.lastErrorCode).toBe("http_503");

    expect(await repository.reserveDueDeliveries(10, 1999)).toEqual([]);
    expect(await repository.claimDelivery(delivery.id, 1999, CLAIM_LEASE_MS)).toEqual({
      kind: "busy",
      retryAfterSeconds: 1,
    });
    expect(await repository.reserveDueDeliveries(10, 2000)).toHaveLength(1);
    const secondClaim = await repository.claimDelivery(delivery.id, 2_000, CLAIM_LEASE_MS);
    if (secondClaim.kind !== "claimed") throw new Error("expected claim");
    await repository.saveDelivery(
      markDeliveryFailed(secondClaim.delivery, 2_001, "retry_exhausted"),
    );
    const failed = await repository.describeDelivery(delivery.id);
    expect(failed?.status).toBe("failed");
    expect(failed?.deliveredAtMs).toBeNull();
    expect(await repository.reserveDueDeliveries(10, 1000)).toHaveLength(0);
  });

  it("rejects an AAD-mismatched config load via transport kind filter", async () => {
    const destination = makeDestination();
    await repository.createDestination({ destination, config: { url: "https://x.invalid" } });
    // Loading with a non-matching transport kind must not return config.
    const loaded = await configSource.load(destination.id, "not-webhook" as unknown as "webhook");
    expect(loaded).toBeNull();
  });
});
