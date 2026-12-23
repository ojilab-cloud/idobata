import type { PageRequest, PageResult } from "../application/dto/pagination";
import type { Clock } from "../application/ports/clock";
import type { DeliveryQueue } from "../application/ports/delivery-queue";
import type {
  DeliveryTransport,
  TransportDeliveryResult,
} from "../application/ports/delivery-transport";
import type {
  DeliveryClaimResult,
  DeliveryRepository,
} from "../application/ports/repositories/delivery";
import type { DestinationRepository } from "../application/ports/repositories/destination";
import { ConflictError } from "../application/ports/repositories/errors";
import type {
  GroupMember,
  GroupMembership,
  GroupRepository,
} from "../application/ports/repositories/group";
import type { MessageRepository } from "../application/ports/repositories/message";
import type { Delivery, DeliveryId } from "../domain/entities/delivery";
import { isTerminalDeliveryStatus } from "../domain/entities/delivery";
import type { Destination, DestinationId } from "../domain/entities/destination";
import type { Group, GroupId } from "../domain/entities/group";
import type { IdempotencyKey, Message, MessageId } from "../domain/entities/message";
import { KIND_NAME as WEBHOOK_KIND_NAME } from "../transports/webhook/kind";

export class FakeClock implements Clock {
  #nowMs: number;

  constructor(startMs = 1_788_235_200_000) {
    this.#nowMs = startMs;
  }

  nowMs = (): number => this.#nowMs;

  advance(ms: number): void {
    this.#nowMs += ms;
  }
}

function paginate<
  T extends { readonly createdAtMs: number; readonly id: string },
  Id extends string,
>(rows: readonly T[], page: PageRequest<Id>): PageResult<T, Id> {
  const sorted = [...rows].sort((a, b) =>
    b.createdAtMs !== a.createdAtMs ? b.createdAtMs - a.createdAtMs : b.id.localeCompare(a.id),
  );
  const after = page.after;
  const afterFiltered =
    after === null
      ? sorted
      : sorted.filter(
          (row) =>
            row.createdAtMs < after.createdAtMs ||
            (row.createdAtMs === after.createdAtMs && row.id < after.id),
        );
  const items = afterFiltered.slice(0, page.limit);
  const hasMore = afterFiltered.length > page.limit;
  const last = items[items.length - 1];
  return {
    items,
    next:
      hasMore && last !== undefined
        ? { createdAtMs: last.createdAtMs, id: last.id as unknown as Id }
        : null,
  };
}

/**
 * In-memory implementation of all four repository ports over one shared
 * store, mirroring the D1 gateway semantics (uniqueness conflicts, lease
 * claims, keyset ordering). Pass the same instance for each repository dep
 * so cross-aggregate reads see the same data.
 */
export class FakeRepositories
  implements DestinationRepository, GroupRepository, MessageRepository, DeliveryRepository
{
  readonly destinations = new Map<string, Destination>();
  readonly destinationConfigs = new Map<string, unknown>();
  readonly groups = new Map<string, Group>();
  /** Membership pair key `${groupId}\0${destinationId}` → createdAtMs. */
  readonly memberships = new Map<string, number>();
  readonly messages = new Map<string, Message>();
  readonly deliveries = new Map<string, Delivery>();
  readonly recoveryAt = new Map<string, number>();
  readonly retryAt = new Map<string, number>();
  readonly deliveryLeaseExpiresAtMs = new Map<string, number>();

  createDestination = async (input: {
    readonly destination: Destination;
    readonly config: unknown;
  }): Promise<Destination> => {
    this.destinations.set(input.destination.id, input.destination);
    this.destinationConfigs.set(input.destination.id, input.config);
    return input.destination;
  };

  describeDestination = async (id: DestinationId): Promise<Destination | null> =>
    this.destinations.get(id) ?? null;

  scanDestinations = async (
    page: PageRequest<DestinationId>,
    filter: { readonly includeDisabled: boolean },
  ): Promise<PageResult<Destination, DestinationId>> =>
    paginate(
      [...this.destinations.values()].filter(
        (destination) => filter.includeDisabled || destination.disabledAtMs === null,
      ),
      page,
    );

  disableDestination = async (id: DestinationId, nowMs: number): Promise<Destination | null> => {
    const destination = this.destinations.get(id);
    if (destination === undefined) {
      return null;
    }
    if (destination.disabledAtMs !== null) {
      // Idempotent: already disabled, returned unchanged.
      return destination;
    }
    const disabled: Destination = { ...destination, disabledAtMs: nowMs, updatedAtMs: nowMs };
    this.destinations.set(id, disabled);
    this.destinationConfigs.delete(id);
    return disabled;
  };

  createGroup = async (group: Group): Promise<Group> => {
    for (const existing of this.groups.values()) {
      if (existing.name === group.name) {
        throw new ConflictError("Group name already exists");
      }
    }
    this.groups.set(group.id, group);
    return group;
  };

  describeGroup = async (id: GroupId): Promise<Group | null> => this.groups.get(id) ?? null;

  scanGroups = async (page: PageRequest<GroupId>): Promise<PageResult<Group, GroupId>> =>
    paginate([...this.groups.values()], page);

  addDestinationToGroup = async (
    groupId: GroupId,
    destinationId: DestinationId,
    nowMs: number,
  ): Promise<GroupMembership> => {
    const key = `${groupId}\0${destinationId}`;
    if (!this.memberships.has(key)) {
      this.memberships.set(key, nowMs);
    }
    return { destinationId, createdAtMs: this.memberships.get(key) as number };
  };

  removeDestinationFromGroup = async (
    groupId: GroupId,
    destinationId: DestinationId,
  ): Promise<void> => {
    this.memberships.delete(`${groupId}\0${destinationId}`);
  };

  scanActiveGroupMembers = async (
    groupId: GroupId,
    page: PageRequest<DestinationId>,
  ): Promise<PageResult<GroupMember, DestinationId>> => {
    // Mirrors the D1 INNER JOIN with the active filter: disabled members
    // are excluded in the "query", not by the caller.
    const rows = [...this.memberships.entries()]
      .filter(([key]) => key.startsWith(`${groupId}\0`))
      .flatMap(([key, createdAtMs]) => {
        const destination = this.destinations.get(key.split("\0")[1] as string);
        return destination === undefined || destination.disabledAtMs !== null
          ? []
          : [{ id: destination.id, createdAtMs, destination }];
      });
    const result = paginate(rows, page);
    return {
      items: result.items.map((row) => ({
        destination: row.destination,
        createdAtMs: row.createdAtMs,
      })),
      next: result.next,
    };
  };

  describeMessage = async (id: MessageId): Promise<Message | null> => this.messages.get(id) ?? null;

  findMessageByIdempotencyKey = async (
    actorId: Message["actorId"],
    key: IdempotencyKey,
  ): Promise<Message | null> =>
    [...this.messages.values()].find(
      (message) => message.actorId === actorId && message.idempotencyKey === key,
    ) ?? null;

  scanMessages = async (page: PageRequest<MessageId>): Promise<PageResult<Message, MessageId>> =>
    paginate([...this.messages.values()], page);

  createMessageWithDeliveries = async (
    message: Message,
    deliveries: readonly Delivery[],
  ): Promise<{ readonly message: Message; readonly deliveries: readonly Delivery[] }> => {
    if (
      (await this.findMessageByIdempotencyKey(message.actorId, message.idempotencyKey)) !== null
    ) {
      throw new ConflictError("Idempotency key already exists");
    }
    for (const delivery of deliveries) {
      for (const existing of this.deliveries.values()) {
        if (
          existing.messageId === delivery.messageId &&
          existing.destinationId === delivery.destinationId
        ) {
          throw new ConflictError("Delivery already exists for message/destination");
        }
      }
    }
    this.messages.set(message.id, message);
    for (const delivery of deliveries) {
      this.deliveries.set(delivery.id, delivery);
    }
    return { message, deliveries };
  };

  describeDelivery = async (id: DeliveryId): Promise<Delivery | null> =>
    this.deliveries.get(id) ?? null;

  scanDeliveries = async (
    page: PageRequest<DeliveryId>,
  ): Promise<PageResult<Delivery, DeliveryId>> => paginate([...this.deliveries.values()], page);

  listDeliveriesByMessageId = async (messageId: MessageId): Promise<readonly Delivery[]> =>
    [...this.deliveries.values()].filter((delivery) => delivery.messageId === messageId);

  saveDeliveriesQueued = async (
    ids: readonly DeliveryId[],
    nowMs: number,
  ): Promise<readonly Delivery[]> => {
    const transitioned: Delivery[] = [];
    for (const id of ids) {
      const delivery = this.deliveries.get(id);
      if (delivery !== undefined && delivery.status === "pending") {
        const queued: Delivery = { ...delivery, status: "queued", updatedAtMs: nowMs };
        this.deliveries.set(id, queued);
        this.recoveryAt.set(id, nowMs + 300000);
        transitioned.push(queued);
      }
    }
    return transitioned;
  };

  claimDelivery = async (
    id: DeliveryId,
    nowMs: number,
    leaseDurationMs: number,
  ): Promise<DeliveryClaimResult> => {
    const delivery = this.deliveries.get(id);
    if (delivery === undefined || isTerminalDeliveryStatus(delivery.status)) {
      return { kind: "terminal_or_missing" };
    }
    const due = this.retryAt.get(id) ?? 0;
    if (delivery.status === "retrying" && due > nowMs)
      return { kind: "busy", retryAfterSeconds: Math.ceil((due - nowMs) / 1000) };
    if (delivery.status === "delivering") {
      const leaseExpiresAtMs = this.deliveryLeaseExpiresAtMs.get(id);
      if (leaseExpiresAtMs !== undefined && leaseExpiresAtMs > nowMs) {
        return {
          kind: "busy",
          retryAfterSeconds: Math.max(1, Math.ceil((leaseExpiresAtMs - nowMs) / 1000)),
        };
      }
    }
    const claimed: Delivery = {
      ...delivery,
      status: "delivering",
      attempts: delivery.attempts + 1,
      updatedAtMs: nowMs,
    };
    this.deliveries.set(id, claimed);
    this.recoveryAt.set(id, nowMs + leaseDurationMs);
    this.deliveryLeaseExpiresAtMs.set(id, nowMs + leaseDurationMs);
    return { kind: "claimed", delivery: claimed };
  };

  saveDelivery = async (delivery: Delivery, retryAtMs?: number): Promise<Delivery | null> => {
    const current = this.deliveries.get(delivery.id);
    if (
      current?.status !== "delivering" ||
      current.attempts !== delivery.attempts ||
      (this.deliveryLeaseExpiresAtMs.get(delivery.id) ?? 0) <= delivery.updatedAtMs
    ) {
      return null;
    }
    this.deliveries.set(delivery.id, delivery);
    if (retryAtMs !== undefined) {
      this.retryAt.set(delivery.id, retryAtMs);
      this.recoveryAt.set(delivery.id, retryAtMs);
    }
    this.deliveryLeaseExpiresAtMs.delete(delivery.id);
    return delivery;
  };

  recoveryStats = async (nowMs: number) => {
    const due = [...this.deliveries.values()].filter(
      (d) => !isTerminalDeliveryStatus(d.status) && (this.recoveryAt.get(d.id) ?? 0) <= nowMs,
    );
    return {
      due_count: due.length,
      oldest_created_at_ms: due.length ? Math.min(...due.map((d) => d.createdAtMs)) : null,
    };
  };
  reserveDueDeliveries = async (limit: number, nowMs: number): Promise<readonly Delivery[]> => {
    const due = [...this.deliveries.values()]
      .filter(
        (d) => !isTerminalDeliveryStatus(d.status) && (this.recoveryAt.get(d.id) ?? 0) <= nowMs,
      )
      .sort((a, b) => (this.recoveryAt.get(a.id) ?? 0) - (this.recoveryAt.get(b.id) ?? 0))
      .slice(0, limit);
    for (const d of due) this.recoveryAt.set(d.id, nowMs + 300000);
    return due;
  };
}

/** Spreads one FakeRepositories instance into the four named repository deps. */
export function repositoryDeps(repositories: FakeRepositories): {
  readonly destinationRepository: DestinationRepository;
  readonly groupRepository: GroupRepository;
  readonly messageRepository: MessageRepository;
  readonly deliveryRepository: DeliveryRepository;
} {
  return {
    destinationRepository: repositories,
    groupRepository: repositories,
    messageRepository: repositories,
    deliveryRepository: repositories,
  };
}

export class FakeDeliveryQueue implements DeliveryQueue {
  readonly enqueued: DeliveryId[] = [];
  failNext = false;

  readonly batchSizes: number[] = [];
  enqueueBatch = async (ids: readonly DeliveryId[]): Promise<void> => {
    this.batchSizes.push(ids.length);
    if (this.failNext) {
      this.failNext = false;
      throw new Error("enqueue failed");
    }
    this.enqueued.push(...ids);
  };
}

export class FakeTransport implements DeliveryTransport {
  readonly kind = WEBHOOK_KIND_NAME;
  readonly calls: { readonly deliveryId: string; readonly destinationId: string }[] = [];
  result: TransportDeliveryResult = { outcome: "delivered" };
  throwNext = false;

  deliver = async (input: {
    readonly destination: Destination;
    readonly message: Message;
    readonly delivery: Delivery;
  }): Promise<TransportDeliveryResult> => {
    this.calls.push({ deliveryId: input.delivery.id, destinationId: input.destination.id });
    if (this.throwNext) {
      this.throwNext = false;
      throw new Error("boom");
    }
    return this.result;
  };
}
