import type { Destination, DestinationId } from "../../domain/entities/destination";
import type { Group, GroupId } from "../../domain/entities/group";
import { createGroup } from "../../domain/entities/group";
import type { PagePosition, PageResult } from "../dto/pagination";
import { resolvePageLimit } from "../dto/pagination";
import type { Clock } from "../ports/clock";
import type { DestinationRepository } from "../ports/repositories/destination";
import type { GroupRepository } from "../ports/repositories/group";
import type { ActorContext } from "../security/actor-context";
import { ensureScope } from "../security/actor-context";
import { ResourceNotFoundError } from "./errors";

export type CreateGroupInput = {
  readonly name: string;
  readonly description: string | null;
};

export interface CreateGroupInteractor {
  /**
   * Creates a new Group and returns it as persisted.
   * @throws {ConflictError} when the name is already taken.
   * @throws {AuthorizationError} without the `groups:manage` scope.
   */
  readonly execute: (actor: ActorContext, input: CreateGroupInput) => Promise<Group>;
}

export function createCreateGroupInteractor(deps: {
  readonly groupRepository: GroupRepository;
  readonly clock: Clock;
}): CreateGroupInteractor {
  return {
    execute: async (actor, input) => {
      ensureScope(actor, "groups:manage");
      const group = createGroup({
        name: input.name,
        description: input.description,
        nowMs: deps.clock.nowMs(),
      });
      return deps.groupRepository.createGroup(group);
    },
  };
}

// NOTE: AddDestinationToGroupInteractor and RemoveDestinationFromGroupInteractor
// have identical signatures but are deliberately kept as two separate
// interfaces rather than one shared "membership" contract. Their contract
// text differs (what "idempotent" means: re-add keeps the original membership
// timestamp; removal leaves in-flight Deliveries untouched), and a shared
// definition forces one doc comment to describe both, which drifts from
// either. Keep them duplicated.

export interface AddDestinationToGroupInteractor {
  /**
   * Adds the Destination to the Group. Idempotent: re-adding an existing
   * member is a no-op that keeps the original membership timestamp.
   * Membership changes never affect past publishes.
   * @throws {ResourceNotFoundError} when the Group or the Destination does not exist.
   * @throws {AuthorizationError} without the `groups:manage` scope.
   */
  readonly execute: (
    actor: ActorContext,
    groupId: GroupId,
    destinationId: DestinationId,
  ) => Promise<void>;
}

export interface RemoveDestinationFromGroupInteractor {
  /**
   * Removes the Destination from the Group. Idempotent: removing an absent
   * member is a no-op. Membership changes never affect past publishes;
   * in-flight Deliveries of the removed member are not cancelled.
   * @throws {ResourceNotFoundError} when the Group or the Destination does not exist.
   * @throws {AuthorizationError} without the `groups:manage` scope.
   */
  readonly execute: (
    actor: ActorContext,
    groupId: GroupId,
    destinationId: DestinationId,
  ) => Promise<void>;
}

type MembershipDeps = {
  readonly groupRepository: GroupRepository;
  readonly destinationRepository: DestinationRepository;
};

async function resolveMembershipReferences(
  deps: MembershipDeps,
  groupId: GroupId,
  destinationId: DestinationId,
): Promise<{ readonly group: Group; readonly destination: Destination }> {
  const [group, destination] = await Promise.all([
    deps.groupRepository.describeGroup(groupId),
    deps.destinationRepository.describeDestination(destinationId),
  ]);
  if (group === null) {
    throw new ResourceNotFoundError("Group not found");
  }
  if (destination === null) {
    throw new ResourceNotFoundError("Destination not found");
  }
  return { group, destination };
}

export function createAddDestinationToGroupInteractor(
  deps: MembershipDeps & { readonly clock: Clock },
): AddDestinationToGroupInteractor {
  return {
    execute: async (actor, groupId, destinationId) => {
      ensureScope(actor, "groups:manage");
      const { group, destination } = await resolveMembershipReferences(
        deps,
        groupId,
        destinationId,
      );
      await deps.groupRepository.addDestinationToGroup(
        group.id,
        destination.id,
        deps.clock.nowMs(),
      );
    },
  };
}

export function createRemoveDestinationFromGroupInteractor(
  deps: MembershipDeps,
): RemoveDestinationFromGroupInteractor {
  return {
    execute: async (actor, groupId, destinationId) => {
      ensureScope(actor, "groups:manage");
      const { group, destination } = await resolveMembershipReferences(
        deps,
        groupId,
        destinationId,
      );
      await deps.groupRepository.removeDestinationFromGroup(group.id, destination.id);
    },
  };
}

export type ListGroupsInput = {
  readonly limit?: number;
  readonly after: PagePosition<GroupId> | null;
};

export interface ListGroupsInteractor {
  /**
   * Keyset-paginated Group list, newest first.
   * @throws {InvalidPageLimitError} for an out-of-range limit.
   * @throws {AuthorizationError} without the `groups:read` scope.
   */
  readonly execute: (
    actor: ActorContext,
    input: ListGroupsInput,
  ) => Promise<PageResult<Group, GroupId>>;
}

export function createListGroupsInteractor(deps: {
  readonly groupRepository: GroupRepository;
}): ListGroupsInteractor {
  return {
    execute: async (actor, input) => {
      ensureScope(actor, "groups:read");
      return deps.groupRepository.scanGroups({
        limit: resolvePageLimit(input.limit),
        after: input.after,
      });
    },
  };
}

export type ListGroupMembersInput = {
  readonly limit?: number;
  readonly after: PagePosition<DestinationId> | null;
};

export interface ListGroupMembersInteractor {
  /**
   * One page of the group's active members, newest membership first —
   * the same set publish routing resolves. Disabled members are excluded
   * by the scan itself, so pages are full.
   * @throws {ResourceNotFoundError} when the Group is unknown.
   * @throws {InvalidPageLimitError} for an out-of-range limit.
   * @throws {AuthorizationError} without the `groups:read` scope.
   */
  readonly execute: (
    actor: ActorContext,
    groupId: GroupId,
    input: ListGroupMembersInput,
  ) => Promise<PageResult<Destination, DestinationId>>;
}

export function createListGroupMembersInteractor(deps: {
  readonly groupRepository: GroupRepository;
}): ListGroupMembersInteractor {
  return {
    execute: async (actor, groupId, input) => {
      ensureScope(actor, "groups:read");
      const group = await deps.groupRepository.describeGroup(groupId);
      if (group === null) {
        throw new ResourceNotFoundError("Group not found");
      }
      const page = await deps.groupRepository.scanActiveGroupMembers(group.id, {
        limit: resolvePageLimit(input.limit),
        after: input.after,
      });
      return { items: page.items.map((member) => member.destination), next: page.next };
    },
  };
}

export interface GetGroupInteractor {
  /**
   * Point read of one Group.
   * @throws {ResourceNotFoundError} when the Group is unknown.
   * @throws {AuthorizationError} without the `groups:read` scope.
   */
  readonly execute: (actor: ActorContext, groupId: GroupId) => Promise<Group>;
}

export function createGetGroupInteractor(deps: {
  readonly groupRepository: GroupRepository;
}): GetGroupInteractor {
  return {
    execute: async (actor, groupId) => {
      ensureScope(actor, "groups:read");
      const group = await deps.groupRepository.describeGroup(groupId);
      if (group === null) {
        throw new ResourceNotFoundError("Group not found");
      }
      return group;
    },
  };
}
