import { v7 as uuidv7 } from "uuid";
import type { TransportKind } from "../../transports/registry";
import { InvalidIdError } from "../errors";
import { UUID_V7_PATTERN } from "../shared/id-scheme";

const destinationIdBrand = Symbol();
export type DestinationId = string & {
  readonly [destinationIdBrand]: unknown;
};

const DESTINATION_ID_RE = new RegExp(`^dst_${UUID_V7_PATTERN}$`);

export function asDestinationID(raw: string): DestinationId {
  if (!DESTINATION_ID_RE.test(raw)) {
    throw new InvalidIdError("Invalid DestinationId");
  }
  return raw as DestinationId;
}

/**
 * Destination is one registration identity of a delivery target.
 * Transport-specific configuration / credentials are persistence-only
 * state and never appear on this domain model.
 *
 * `disabledAtMs` is irreversible: once non-null it never returns to null,
 * and no re-enable operation exists.
 */
export type Destination = {
  readonly id: DestinationId;
  readonly name: string;
  readonly transportKind: TransportKind;
  readonly disabledAtMs: number | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
};

export function isActiveDestination(destination: Destination): boolean {
  return destination.disabledAtMs === null;
}

/**
 * Mints a new active Destination. ID generation (`dst_` + UUIDv7) is a
 * domain-internal concern and never leaves this module.
 */
export function createDestination(input: {
  readonly name: string;
  readonly transportKind: TransportKind;
  readonly nowMs: number;
}): Destination {
  return {
    id: asDestinationID(`dst_${uuidv7()}`),
    name: input.name,
    transportKind: input.transportKind,
    disabledAtMs: null,
    createdAtMs: input.nowMs,
    updatedAtMs: input.nowMs,
  };
}
