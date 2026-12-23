import type { Delivery, DeliveryId } from "../../domain/entities/delivery";
import type { Message, MessageId } from "../../domain/entities/message";
import type { PagePosition, PageResult } from "../dto/pagination";
import { resolvePageLimit } from "../dto/pagination";
import type { DeliveryRepository } from "../ports/repositories/delivery";
import type { MessageRepository } from "../ports/repositories/message";
import type { ActorContext } from "../security/actor-context";
import { ensureScope } from "../security/actor-context";
import { ResourceNotFoundError } from "./errors";

export type ListMessagesInput = {
  readonly limit?: number;
  readonly after: PagePosition<MessageId> | null;
};

export interface ListMessagesInteractor {
  /**
   * Keyset-paginated Message list, newest first.
   * @throws {InvalidPageLimitError} for an out-of-range limit.
   * @throws {AuthorizationError} without the `messages:read` scope.
   */
  readonly execute: (
    actor: ActorContext,
    input: ListMessagesInput,
  ) => Promise<PageResult<Message, MessageId>>;
}

export function createListMessagesInteractor(deps: {
  readonly messageRepository: MessageRepository;
}): ListMessagesInteractor {
  return {
    execute: async (actor, input) => {
      ensureScope(actor, "messages:read");
      return deps.messageRepository.scanMessages({
        limit: resolvePageLimit(input.limit),
        after: input.after,
      });
    },
  };
}

export interface GetMessageInteractor {
  /**
   * Point read of one Message.
   * @throws {ResourceNotFoundError} when the Message is unknown.
   * @throws {AuthorizationError} without the `messages:read` scope.
   */
  readonly execute: (actor: ActorContext, messageId: MessageId) => Promise<Message>;
}

export function createGetMessageInteractor(deps: {
  readonly messageRepository: MessageRepository;
}): GetMessageInteractor {
  return {
    execute: async (actor, messageId) => {
      ensureScope(actor, "messages:read");
      const message = await deps.messageRepository.describeMessage(messageId);
      if (message === null) {
        throw new ResourceNotFoundError("Message not found");
      }
      return message;
    },
  };
}

export type ListDeliveriesInput = {
  readonly limit?: number;
  readonly after: PagePosition<DeliveryId> | null;
};

export interface ListDeliveriesInteractor {
  /**
   * Keyset-paginated Delivery list, newest first, all statuses.
   * @throws {InvalidPageLimitError} for an out-of-range limit.
   * @throws {AuthorizationError} without the `deliveries:read` scope.
   */
  readonly execute: (
    actor: ActorContext,
    input: ListDeliveriesInput,
  ) => Promise<PageResult<Delivery, DeliveryId>>;
}

export function createListDeliveriesInteractor(deps: {
  readonly deliveryRepository: DeliveryRepository;
}): ListDeliveriesInteractor {
  return {
    execute: async (actor, input) => {
      ensureScope(actor, "deliveries:read");
      return deps.deliveryRepository.scanDeliveries({
        limit: resolvePageLimit(input.limit),
        after: input.after,
      });
    },
  };
}

export interface GetDeliveryInteractor {
  /**
   * Point read of one Delivery.
   * @throws {ResourceNotFoundError} when the Delivery is unknown.
   * @throws {AuthorizationError} without the `deliveries:read` scope.
   */
  readonly execute: (actor: ActorContext, deliveryId: DeliveryId) => Promise<Delivery>;
}

export function createGetDeliveryInteractor(deps: {
  readonly deliveryRepository: DeliveryRepository;
}): GetDeliveryInteractor {
  return {
    execute: async (actor, deliveryId) => {
      ensureScope(actor, "deliveries:read");
      const delivery = await deps.deliveryRepository.describeDelivery(deliveryId);
      if (delivery === null) {
        throw new ResourceNotFoundError("Delivery not found");
      }
      return delivery;
    },
  };
}
