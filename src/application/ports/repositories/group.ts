import type { Destination, DestinationId } from "../../../domain/entities/destination";
import type { Group, GroupId } from "../../../domain/entities/group";
import type { PageRequest, PageResult } from "../../dto/pagination";

/** One (group, destination) membership pair; createdAtMs is when it was added. */
export type GroupMembership = {
  readonly destinationId: DestinationId;
  readonly createdAtMs: number;
};

/** A membership pair joined with its active Destination row, as scanned. */
export type GroupMember = {
  readonly destination: Destination;
  /** When the membership pair was added (not the Destination's createdAtMs). */
  readonly createdAtMs: number;
};

/**
 * Persistence port for the Group aggregate and its membership relation
 * (`member ⊆ G × D`, docs/domain/properties.md). Membership stores raw
 * (group, destination) pairs; referential checks, Destination state, and
 * the active-member routing predicate are the caller's concern.
 */
export interface GroupRepository {
  /**
   * Persists a new Group and returns it as persisted.
   * @throws {ConflictError} when the name is taken.
   */
  readonly createGroup: (group: Group) => Promise<Group>;
  /** Point read; null when unknown. */
  readonly describeGroup: (id: GroupId) => Promise<Group | null>;
  /** Keyset scan from the newest record (created_at_ms DESC, id DESC), resuming after the cursor position. */
  readonly scanGroups: (page: PageRequest<GroupId>) => Promise<PageResult<Group, GroupId>>;
  /**
   * Persists one membership pair and returns it as persisted. Idempotent:
   * adding an existing pair is a no-op whose result carries the original
   * createdAtMs, not nowMs.
   */
  readonly addDestinationToGroup: (
    groupId: GroupId,
    destinationId: DestinationId,
    nowMs: number,
  ) => Promise<GroupMembership>;
  /** Idempotent: removing an absent membership pair is a no-op. */
  readonly removeDestinationFromGroup: (
    groupId: GroupId,
    destinationId: DestinationId,
  ) => Promise<void>;
  /**
   * Keyset scan over the group's membership pairs joined with their
   * active (non-disabled) Destination rows — the exact set publish routing
   * fans out to. Newest membership first (created_at_ms DESC,
   * destination_id DESC), resuming after the cursor position; disabled
   * members are filtered in the query, so pages are full. Memberships of
   * disabled Destinations remain stored and reappear nowhere here.
   */
  readonly scanActiveGroupMembers: (
    groupId: GroupId,
    page: PageRequest<DestinationId>,
  ) => Promise<PageResult<GroupMember, DestinationId>>;
}
