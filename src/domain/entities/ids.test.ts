import { describe, expect, it } from "vitest";
import { InvalidIdError } from "../errors";
import { asActorID, deriveActorID } from "./actor";
import { asDeliveryID, createPendingDelivery } from "./delivery";
import { asDestinationID, createDestination } from "./destination";
import { asGroupID, createGroup } from "./group";
import { asIdempotencyKey, asMessageID, createMessage } from "./message";

const UUID_V7 = "01941f5c-7d3a-7b9a-8f36-1b16bbd6770f";
const UUID_V4 = "550e8400-e29b-41d4-a716-446655440000";
const NOW_MS = 1_756_684_800_000;

const actorId = asActorID(`act_${"A".repeat(43)}`);

function newDestination() {
  return createDestination({ name: "d", transportKind: "webhook", nowMs: NOW_MS });
}

function newMessage() {
  return createMessage({
    actorId,
    target: { type: "destination", destinationId: newDestination().id },
    content: null,
    idempotencyKey: asIdempotencyKey("key"),
    nowMs: NOW_MS,
  });
}

describe("as*ID converters", () => {
  it("accepts prefix + UUIDv7 values", () => {
    expect(asDestinationID(`dst_${UUID_V7}`)).toBe(`dst_${UUID_V7}`);
    expect(asGroupID(`grp_${UUID_V7}`)).toBe(`grp_${UUID_V7}`);
    expect(asMessageID(`msg_${UUID_V7}`)).toBe(`msg_${UUID_V7}`);
    expect(asDeliveryID(`del_${UUID_V7}`)).toBe(`del_${UUID_V7}`);
  });

  it("rejects a mismatched prefix", () => {
    expect(() => asDestinationID(`grp_${UUID_V7}`)).toThrow(InvalidIdError);
    expect(() => asGroupID(`dst_${UUID_V7}`)).toThrow(InvalidIdError);
    expect(() => asMessageID(`del_${UUID_V7}`)).toThrow(InvalidIdError);
    expect(() => asDeliveryID(`msg_${UUID_V7}`)).toThrow(InvalidIdError);
  });

  it("rejects non-UUIDv7 payloads", () => {
    expect(() => asDestinationID(`dst_${UUID_V4}`)).toThrow(InvalidIdError);
    expect(() => asDestinationID("dst_not-a-uuid")).toThrow(InvalidIdError);
    expect(() => asDestinationID("")).toThrow(InvalidIdError);
  });
});

describe("entity factories", () => {
  it("mint IDs with the documented prefixes that pass the corresponding as*ID", () => {
    const destination = newDestination();
    const group = createGroup({ name: "g", description: null, nowMs: NOW_MS });
    const message = newMessage();
    const delivery = createPendingDelivery({
      messageId: message.id,
      destinationId: destination.id,
      nowMs: NOW_MS,
    });

    expect(destination.id).toMatch(/^dst_/);
    expect(group.id).toMatch(/^grp_/);
    expect(message.id).toMatch(/^msg_/);
    expect(delivery.id).toMatch(/^del_/);

    expect(() => asDestinationID(destination.id)).not.toThrow();
    expect(() => asGroupID(group.id)).not.toThrow();
    expect(() => asMessageID(message.id)).not.toThrow();
    expect(() => asDeliveryID(delivery.id)).not.toThrow();
  });

  it("initializes Delivery in the pending state with zero attempts", () => {
    const delivery = createPendingDelivery({
      messageId: newMessage().id,
      destinationId: newDestination().id,
      nowMs: NOW_MS,
    });
    expect(delivery.status).toBe("pending");
    expect(delivery.attempts).toBe(0);
    expect(delivery.lastErrorCode).toBeNull();
    expect(delivery.deliveredAtMs).toBeNull();
  });

  it("does not collide across consecutive creations", () => {
    const ids = new Set(Array.from({ length: 1000 }, () => newDestination().id));
    expect(ids.size).toBe(1000);
  });
});

describe("deriveActorID", () => {
  it("derives the same ActorId for the same (issuer, subject)", async () => {
    const a = await deriveActorID("https://issuer.example", "user-1");
    const b = await deriveActorID("https://issuer.example", "user-1");
    expect(a).toBe(b);
  });

  it("derives different ActorIds when issuer or subject differ", async () => {
    const base = await deriveActorID("https://issuer.example", "user-1");
    expect(await deriveActorID("https://other.example", "user-1")).not.toBe(base);
    expect(await deriveActorID("https://issuer.example", "user-2")).not.toBe(base);
  });

  it("does not conflate issuer/subject boundary ambiguity", async () => {
    const a = await deriveActorID("iss", "ueruser");
    const b = await deriveActorID("issuer", "user");
    expect(a).not.toBe(b);
  });

  it("produces values accepted by asActorID", async () => {
    const id = await deriveActorID("https://issuer.example", "user-1");
    expect(() => asActorID(id)).not.toThrow();
  });
});

describe("asIdempotencyKey", () => {
  it("accepts an opaque caller-generated value without broker prefix", () => {
    expect(asIdempotencyKey("caller-generated-unique-key")).toBe("caller-generated-unique-key");
  });

  it("rejects empty and oversized values", () => {
    expect(() => asIdempotencyKey("")).toThrow(InvalidIdError);
    expect(() => asIdempotencyKey("x".repeat(256))).toThrow(InvalidIdError);
  });
});
