import type { Delivery, DeliveryId } from "../../domain/entities/delivery";
import { createPendingDelivery } from "../../domain/entities/delivery";
import type { Destination, DestinationId } from "../../domain/entities/destination";
import { isActiveDestination } from "../../domain/entities/destination";
import type { IdempotencyKey, Message, MessageId } from "../../domain/entities/message";
import { createMessage } from "../../domain/entities/message";
import type { PublishTarget } from "../../domain/entities/publish-target";
import { ExpectedError } from "../../domain/errors";
import type { PagePosition } from "../dto/pagination";
import type { Clock } from "../ports/clock";
import type { DeliveryQueue } from "../ports/delivery-queue";
import { type Logger, NOOP_LOGGER } from "../ports/logger";
import type { DeliveryRepository } from "../ports/repositories/delivery";
import type { DestinationRepository } from "../ports/repositories/destination";
import { ConflictError } from "../ports/repositories/errors";
import type { GroupRepository } from "../ports/repositories/group";
import type { MessageRepository } from "../ports/repositories/message";
import type { ActorContext } from "../security/actor-context";
import { ensureScope } from "../security/actor-context";
import { enqueueDeliveries } from "./enqueue-deliveries";
import { ResourceNotFoundError } from "./errors";

const ROUTING_MEMBER_PAGE_LIMIT = 100;

/**
 * Rejection of a direct publish to a terminally disabled Destination.
 * Defined beside the publish contract that raises it.
 */
export class DestinationDisabledError extends ExpectedError {
  override readonly name = "DestinationDisabledError";
  readonly code = "destination_disabled";
}

/**
 * Rejection of a publish whose target resolves to no active Destination
 * (empty Group, or all members disabled). Defined beside the publish
 * contract that raises it.
 */
export class NoDestinationError extends ExpectedError {
  override readonly name = "NoDestinationError";
  readonly code = "no_destination";
}

export type PublishMessageInput = {
  readonly target: PublishTarget;
  readonly content: unknown;
  readonly idempotencyKey: IdempotencyKey;
};

export type PublishMessageOutput = {
  readonly messageId: MessageId;
  readonly deliveryIds: readonly DeliveryId[];
  readonly reused: boolean;
};

export interface PublishMessageInteractor {
  /**
   * Publishes one Message and fans it out as Deliveries to the resolved
   * active Destinations, atomically persisted before any enqueue. A reused
   * Idempotency-Key returns the existing Message (`reused: true`) without
   * comparing bodies. Enqueue failures do not fail the publish: those
   * Deliveries stay `pending` for reconciliation.
   * @throws {ResourceNotFoundError} for an unknown publish target.
   * @throws {DestinationDisabledError} for a direct publish to a disabled Destination.
   * @throws {NoDestinationError} when a Group resolves to no active member.
   * @throws {AuthorizationError} without the `messages:publish` scope.
   */
  readonly execute: (
    actor: ActorContext,
    input: PublishMessageInput,
  ) => Promise<PublishMessageOutput>;
}

type Deps = {
  readonly destinationRepository: DestinationRepository;
  readonly groupRepository: GroupRepository;
  readonly messageRepository: MessageRepository;
  readonly deliveryRepository: DeliveryRepository;
  readonly queue: DeliveryQueue;
  readonly clock: Clock;
  readonly logger?: Logger;
};

export function createPublishMessageInteractor({
  destinationRepository,
  groupRepository,
  messageRepository,
  deliveryRepository,
  queue,
  clock,
  logger = NOOP_LOGGER,
}: Deps): PublishMessageInteractor {
  async function reuseExisting(message: Message): Promise<PublishMessageOutput> {
    const deliveries = await deliveryRepository.listDeliveriesByMessageId(message.id);
    return {
      messageId: message.id,
      deliveryIds: deliveries.map((delivery) => delivery.id),
      reused: true,
    };
  }

  async function resolveTarget(target: PublishTarget): Promise<readonly Destination[]> {
    if (target.type === "destination") {
      const destination = await destinationRepository.describeDestination(target.destinationId);
      if (destination === null) {
        throw new ResourceNotFoundError("Destination not found");
      }
      if (!isActiveDestination(destination)) {
        throw new DestinationDisabledError("Destination is disabled");
      }
      return [destination];
    }
    const group = await groupRepository.describeGroup(target.groupId);
    if (group === null) {
      throw new ResourceNotFoundError("Group not found");
    }
    // Fan-out must see every active member, so walk the whole scan.
    const destinations: Destination[] = [];
    let after: PagePosition<DestinationId> | null = null;
    do {
      const page = await groupRepository.scanActiveGroupMembers(group.id, {
        limit: ROUTING_MEMBER_PAGE_LIMIT,
        after,
      });
      destinations.push(...page.items.map((member) => member.destination));
      after = page.next;
    } while (after !== null);
    return destinations;
  }

  return {
    execute: async (actor, input) => {
      ensureScope(actor, "messages:publish");

      const existing = await messageRepository.findMessageByIdempotencyKey(
        actor.id,
        input.idempotencyKey,
      );
      if (existing !== null) {
        return reuseExisting(existing);
      }

      const destinations = await resolveTarget(input.target);
      if (destinations.length === 0) {
        throw new NoDestinationError("Publish target resolves to no active destination");
      }

      const nowMs = clock.nowMs();
      const message = createMessage({
        actorId: actor.id,
        target: input.target,
        content: input.content,
        idempotencyKey: input.idempotencyKey,
        nowMs,
      });
      const deliveries: readonly Delivery[] = destinations.map((destination) =>
        createPendingDelivery({ messageId: message.id, destinationId: destination.id, nowMs }),
      );

      let persisted: { readonly message: Message; readonly deliveries: readonly Delivery[] };
      try {
        persisted = await messageRepository.createMessageWithDeliveries(message, deliveries);
      } catch (error) {
        if (error instanceof ConflictError) {
          // Concurrent publish with the same idempotency key won the race.
          const winner = await messageRepository.findMessageByIdempotencyKey(
            actor.id,
            input.idempotencyKey,
          );
          if (winner !== null) {
            return reuseExisting(winner);
          }
        }
        throw error;
      }

      await enqueueDeliveries(
        { queue, deliveryRepository, clock, logger },
        persisted.deliveries,
        "delivery enqueue failed; left pending for reconciliation",
      );

      return {
        messageId: persisted.message.id,
        deliveryIds: persisted.deliveries.map((delivery) => delivery.id),
        reused: false,
      };
    },
  };
}
