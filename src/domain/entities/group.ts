import { v7 as uuidv7 } from "uuid";
import { InvalidIdError } from "../errors";
import { UUID_V7_PATTERN } from "../shared/id-scheme";

const groupIdBrand = Symbol();
export type GroupId = string & {
  readonly [groupIdBrand]: unknown;
};

const GROUP_ID_RE = new RegExp(`^grp_${UUID_V7_PATTERN}$`);

export function asGroupID(raw: string): GroupId {
  if (!GROUP_ID_RE.test(raw)) {
    throw new InvalidIdError("Invalid GroupId");
  }
  return raw as GroupId;
}

/**
 * Group is an optional routing entity bundling zero or more Destinations.
 * Group and Destination are many-to-many; membership is stored separately.
 */
export type Group = {
  readonly id: GroupId;
  readonly name: string;
  readonly description: string | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
};

/**
 * Mints a new Group. ID generation (`grp_` + UUIDv7) is a domain-internal
 * concern and never leaves this module.
 */
export function createGroup(input: {
  readonly name: string;
  readonly description: string | null;
  readonly nowMs: number;
}): Group {
  return {
    id: asGroupID(`grp_${uuidv7()}`),
    name: input.name,
    description: input.description,
    createdAtMs: input.nowMs,
    updatedAtMs: input.nowMs,
  };
}
