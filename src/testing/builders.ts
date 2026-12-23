import { v7 as uuidv7 } from "uuid";
import type { ActorContext, BrokerScope } from "../application/security/actor-context";
import { BROKER_SCOPES } from "../application/security/actor-context";
import { asActorID } from "../domain/entities/actor";
import type { DeliveryId } from "../domain/entities/delivery";
import { asDeliveryID } from "../domain/entities/delivery";
import type { DestinationId } from "../domain/entities/destination";
import { asDestinationID } from "../domain/entities/destination";
import type { GroupId } from "../domain/entities/group";
import { asGroupID } from "../domain/entities/group";
import type { IdempotencyKey, MessageId } from "../domain/entities/message";
import { asIdempotencyKey, asMessageID } from "../domain/entities/message";

export function makeActor(scopes: readonly BrokerScope[] = BROKER_SCOPES): ActorContext {
  return {
    id: asActorID(`act_${"A".repeat(43)}`),
    type: "user",
    scopes,
  };
}

let keyCounter = 0;

export function uniqueIdempotencyKey(): IdempotencyKey {
  return asIdempotencyKey(`test-key-${Date.now()}-${keyCounter++}`);
}

// Production code mints IDs only through the domain entity factories;
// these helpers exist so tests can reference arbitrary valid IDs.
export function randomDestinationId(): DestinationId {
  return asDestinationID(`dst_${uuidv7()}`);
}

export function randomGroupId(): GroupId {
  return asGroupID(`grp_${uuidv7()}`);
}

export function randomMessageId(): MessageId {
  return asMessageID(`msg_${uuidv7()}`);
}

export function randomDeliveryId(): DeliveryId {
  return asDeliveryID(`del_${uuidv7()}`);
}
