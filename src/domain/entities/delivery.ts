import { v7 as uuidv7 } from "uuid";
import { InvalidIdError } from "../errors";
import { UUID_V7_PATTERN } from "../shared/id-scheme";
import type { DestinationId } from "./destination";
import type { MessageId } from "./message";

const deliveryIdBrand = Symbol();
export type DeliveryId = string & {
  readonly [deliveryIdBrand]: unknown;
};

const DELIVERY_ID_RE = new RegExp(`^del_${UUID_V7_PATTERN}$`);

export function asDeliveryID(raw: string): DeliveryId {
  if (!DELIVERY_ID_RE.test(raw)) {
    throw new InvalidIdError("Invalid DeliveryId");
  }
  return raw as DeliveryId;
}

export const DELIVERY_STATUSES = [
  "pending",
  "queued",
  "delivering",
  "retrying",
  "delivered",
  "failed",
] as const;

export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

export const TERMINAL_DELIVERY_STATUSES = [
  "delivered",
  "failed",
] as const satisfies readonly DeliveryStatus[];

export function isTerminalDeliveryStatus(status: DeliveryStatus): boolean {
  return (TERMINAL_DELIVERY_STATUSES as readonly DeliveryStatus[]).includes(status);
}

/**
 * Delivery is the unit of applying one Message to one Destination.
 * `(messageId, destinationId)` is unique across all deliveries.
 */
export type Delivery = {
  readonly id: DeliveryId;
  readonly messageId: MessageId;
  readonly destinationId: DestinationId;
  readonly status: DeliveryStatus;
  readonly attempts: number;
  readonly lastErrorCode: string | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly deliveredAtMs: number | null;
};

/**
 * Mints a new Delivery in its initial `pending` state. ID generation
 * (`del_` + UUIDv7) is a domain-internal concern and never leaves this
 * module.
 */
export function createPendingDelivery(input: {
  readonly messageId: MessageId;
  readonly destinationId: DestinationId;
  readonly nowMs: number;
}): Delivery {
  return {
    id: asDeliveryID(`del_${uuidv7()}`),
    messageId: input.messageId,
    destinationId: input.destinationId,
    status: "pending",
    attempts: 0,
    lastErrorCode: null,
    createdAtMs: input.nowMs,
    updatedAtMs: input.nowMs,
    deliveredAtMs: null,
  };
}

/**
 * Terminal success transition: sets `delivered` and stamps deliveredAtMs.
 * Pure — transition decisions live here; persistence is
 * DeliveryRepository.saveDelivery.
 */
export function markDeliveryDelivered(delivery: Delivery, nowMs: number): Delivery {
  return { ...delivery, status: "delivered", deliveredAtMs: nowMs, updatedAtMs: nowMs };
}

/** Scheduled-retry transition: sets `retrying` and records the error code. Pure. */
export function markDeliveryRetrying(
  delivery: Delivery,
  nowMs: number,
  errorCode: string,
): Delivery {
  return { ...delivery, status: "retrying", lastErrorCode: errorCode, updatedAtMs: nowMs };
}

/** Terminal failure transition: sets `failed` with the final error code. Pure. */
export function markDeliveryFailed(delivery: Delivery, nowMs: number, errorCode: string): Delivery {
  return { ...delivery, status: "failed", lastErrorCode: errorCode, updatedAtMs: nowMs };
}
