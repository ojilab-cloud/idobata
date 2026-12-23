import type { Clock } from "../ports/clock";
import type { DeliveryQueue } from "../ports/delivery-queue";
import type { Logger } from "../ports/logger";
import { NOOP_LOGGER } from "../ports/logger";
import type { DeliveryRepository } from "../ports/repositories/delivery";
import type { DestinationRepository } from "../ports/repositories/destination";
import type { GroupRepository } from "../ports/repositories/group";
import type { MessageRepository } from "../ports/repositories/message";
import {
  createDisableDestinationInteractor,
  createGetDestinationInteractor,
  createListDestinationsInteractor,
  createRegisterDestinationInteractor,
  type DisableDestinationInteractor,
  type GetDestinationInteractor,
  type ListDestinationsInteractor,
  type RegisterDestinationInteractor,
} from "./destination-management";
import {
  type AddDestinationToGroupInteractor,
  type CreateGroupInteractor,
  createAddDestinationToGroupInteractor,
  createCreateGroupInteractor,
  createGetGroupInteractor,
  createListGroupMembersInteractor,
  createListGroupsInteractor,
  createRemoveDestinationFromGroupInteractor,
  type GetGroupInteractor,
  type ListGroupMembersInteractor,
  type ListGroupsInteractor,
  type RemoveDestinationFromGroupInteractor,
} from "./group-management";
import {
  createGetDeliveryInteractor,
  createGetMessageInteractor,
  createListDeliveriesInteractor,
  createListMessagesInteractor,
  type GetDeliveryInteractor,
  type GetMessageInteractor,
  type ListDeliveriesInteractor,
  type ListMessagesInteractor,
} from "./message-queries";
import { createPublishMessageInteractor, type PublishMessageInteractor } from "./publish-message";

/**
 * The shared Application use case bundle. MCP / Web / REST controllers all
 * receive this same object; none of them talks to another adapter over HTTP.
 */
export type UseCases = {
  readonly publishMessage: PublishMessageInteractor;
  readonly registerDestination: RegisterDestinationInteractor;
  readonly disableDestination: DisableDestinationInteractor;
  readonly listDestinations: ListDestinationsInteractor;
  readonly getDestination: GetDestinationInteractor;
  readonly createGroup: CreateGroupInteractor;
  readonly addDestinationToGroup: AddDestinationToGroupInteractor;
  readonly removeDestinationFromGroup: RemoveDestinationFromGroupInteractor;
  readonly listGroups: ListGroupsInteractor;
  readonly getGroup: GetGroupInteractor;
  readonly listGroupMembers: ListGroupMembersInteractor;
  readonly listMessages: ListMessagesInteractor;
  readonly getMessage: GetMessageInteractor;
  readonly listDeliveries: ListDeliveriesInteractor;
  readonly getDelivery: GetDeliveryInteractor;
};

export function createUseCases(deps: {
  readonly destinationRepository: DestinationRepository;
  readonly groupRepository: GroupRepository;
  readonly messageRepository: MessageRepository;
  readonly deliveryRepository: DeliveryRepository;
  readonly queue: DeliveryQueue;
  readonly clock: Clock;
  readonly logger?: Logger;
}): UseCases {
  const { destinationRepository, groupRepository, messageRepository, deliveryRepository } = deps;
  const { queue, clock } = deps;
  return {
    publishMessage: createPublishMessageInteractor({
      destinationRepository,
      groupRepository,
      messageRepository,
      deliveryRepository,
      queue,
      clock,
      logger: deps.logger ?? NOOP_LOGGER,
    }),
    registerDestination: createRegisterDestinationInteractor({ destinationRepository, clock }),
    disableDestination: createDisableDestinationInteractor({ destinationRepository, clock }),
    listDestinations: createListDestinationsInteractor({ destinationRepository }),
    getDestination: createGetDestinationInteractor({ destinationRepository }),
    createGroup: createCreateGroupInteractor({ groupRepository, clock }),
    addDestinationToGroup: createAddDestinationToGroupInteractor({
      groupRepository,
      destinationRepository,
      clock,
    }),
    removeDestinationFromGroup: createRemoveDestinationFromGroupInteractor({
      groupRepository,
      destinationRepository,
    }),
    listGroups: createListGroupsInteractor({ groupRepository }),
    getGroup: createGetGroupInteractor({ groupRepository }),
    listGroupMembers: createListGroupMembersInteractor({ groupRepository }),
    listMessages: createListMessagesInteractor({ messageRepository }),
    getMessage: createGetMessageInteractor({ messageRepository }),
    listDeliveries: createListDeliveriesInteractor({ deliveryRepository }),
    getDelivery: createGetDeliveryInteractor({ deliveryRepository }),
  };
}
