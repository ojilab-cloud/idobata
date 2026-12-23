import type { PageRequest, PageResult } from "../../application/dto/pagination";
import type { DeliveryRepository } from "../../application/ports/repositories/delivery";
import type {
  DestinationRepository,
  ListDestinationsFilter,
} from "../../application/ports/repositories/destination";
import { ConflictError } from "../../application/ports/repositories/errors";
import type { GroupRepository } from "../../application/ports/repositories/group";
import type { MessageRepository } from "../../application/ports/repositories/message";
import { asActorID } from "../../domain/entities/actor";
import type { Delivery, DeliveryStatus } from "../../domain/entities/delivery";
import { asDeliveryID, DELIVERY_STATUSES, type DeliveryId } from "../../domain/entities/delivery";
import type { Destination } from "../../domain/entities/destination";
import { asDestinationID, type DestinationId } from "../../domain/entities/destination";
import type { Group } from "../../domain/entities/group";
import { asGroupID, type GroupId } from "../../domain/entities/group";
import type { Message } from "../../domain/entities/message";
import {
  asIdempotencyKey,
  asMessageID,
  type IdempotencyKey,
  type MessageId,
} from "../../domain/entities/message";
import type { PublishTarget } from "../../domain/entities/publish-target";
import { asTransportKind, type TransportKind } from "../../transports/registry";
import type { ConfigCrypto } from "./config-crypto";
import type { DestinationConfigSource } from "./destination-config-source";

/**
 * D1 Gateways: raw SQL persistence for broker metadata
 * (docs/infrastructure/persistence.md). One factory per repository port,
 * all sharing the same D1 database. No ORM; every row is validated at this
 * boundary (as*ID, registry-derived TransportKind) before it enters the
 * Domain / Application.
 */

type DestinationRow = {
  readonly id: string;
  readonly name: string;
  readonly transport_kind: string;
  readonly disabled_at_ms: number | null;
  readonly created_at_ms: number;
  readonly updated_at_ms: number;
};

type GroupRow = {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly created_at_ms: number;
  readonly updated_at_ms: number;
};

type MessageRow = {
  readonly id: string;
  readonly actor_id: string;
  readonly target_type: string;
  readonly target_destination_id: string | null;
  readonly target_group_id: string | null;
  readonly content: string;
  readonly idempotency_key: string;
  readonly created_at_ms: number;
};

type DeliveryRow = {
  readonly id: string;
  readonly message_id: string;
  readonly destination_id: string;
  readonly status: string;
  readonly attempts: number;
  readonly last_error_code: string | null;
  readonly created_at_ms: number;
  readonly updated_at_ms: number;
  readonly delivered_at_ms: number | null;
};

type DeliveryClaimStateRow = {
  readonly retry_at_ms: number | null;
  readonly status: string;
  readonly lease_expires_at_ms: number | null;
};

function toDestination(row: DestinationRow): Destination {
  return {
    id: asDestinationID(row.id),
    name: row.name,
    transportKind: asTransportKind(row.transport_kind),
    disabledAtMs: row.disabled_at_ms,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

function toGroup(row: GroupRow): Group {
  return {
    id: asGroupID(row.id),
    name: row.name,
    description: row.description,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

function toTarget(row: MessageRow): PublishTarget {
  if (row.target_type === "destination" && row.target_destination_id !== null) {
    return { type: "destination", destinationId: asDestinationID(row.target_destination_id) };
  }
  if (row.target_type === "group" && row.target_group_id !== null) {
    return { type: "group", groupId: asGroupID(row.target_group_id) };
  }
  throw new Error("Corrupt message target row");
}

function toMessage(row: MessageRow): Message {
  return {
    id: asMessageID(row.id),
    actorId: asActorID(row.actor_id),
    target: toTarget(row),
    content: JSON.parse(row.content) as unknown,
    idempotencyKey: asIdempotencyKey(row.idempotency_key),
    createdAtMs: row.created_at_ms,
  };
}

function asDeliveryStatus(raw: string): DeliveryStatus {
  if (!(DELIVERY_STATUSES as readonly string[]).includes(raw)) {
    throw new Error(`Corrupt delivery status: ${raw}`);
  }
  return raw as DeliveryStatus;
}

function toDelivery(row: DeliveryRow): Delivery {
  return {
    id: asDeliveryID(row.id),
    messageId: asMessageID(row.message_id),
    destinationId: asDestinationID(row.destination_id),
    status: asDeliveryStatus(row.status),
    attempts: row.attempts,
    lastErrorCode: row.last_error_code,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
    deliveredAtMs: row.delivered_at_ms,
  };
}

function isUniqueConstraintError(error: unknown): boolean {
  return error instanceof Error && error.message.includes("UNIQUE constraint failed");
}

/** Keyset predicate + ordering shared by every list query. */
const keysetSuffix = "ORDER BY created_at_ms DESC, id DESC LIMIT ?";
const keysetWhere = "(created_at_ms < ? OR (created_at_ms = ? AND id < ?))";

function pageResult<Row, T extends { readonly createdAtMs: number; readonly id: Id }, Id>(
  rows: readonly Row[],
  limit: number,
  map: (row: Row) => T,
): PageResult<T, Id> {
  const hasMore = rows.length > limit;
  const items = rows.slice(0, limit).map(map);
  const last = items[items.length - 1];
  return {
    items,
    next: hasMore && last !== undefined ? { createdAtMs: last.createdAtMs, id: last.id } : null,
  };
}

async function listWithKeyset<Row, T extends { readonly createdAtMs: number; readonly id: Id }, Id>(
  db: D1Database,
  baseSelect: string,
  baseWhere: string | null,
  page: PageRequest<Id & string>,
  map: (row: Row) => T,
): Promise<PageResult<T, Id>> {
  const clauses = [baseWhere, page.after !== null ? keysetWhere : null].filter(
    (clause): clause is string => clause !== null,
  );
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const bindings =
    page.after !== null
      ? [page.after.createdAtMs, page.after.createdAtMs, page.after.id, page.limit + 1]
      : [page.limit + 1];
  const { results } = await db
    .prepare(`${baseSelect} ${where} ${keysetSuffix}`)
    .bind(...bindings)
    .all<Row>();
  return pageResult(results, page.limit, map);
}

export function createD1DestinationRepository(
  db: D1Database,
  crypto: ConfigCrypto,
): DestinationRepository {
  return {
    createDestination: async ({ destination, config }) => {
      const encrypted = await crypto.encrypt({
        destinationId: destination.id,
        transportKind: destination.transportKind,
        config,
      });
      await db
        .prepare(
          `INSERT INTO destinations
             (id, name, transport_kind, encrypted_config, disabled_at_ms, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, NULL, ?, ?)`,
        )
        .bind(
          destination.id,
          destination.name,
          destination.transportKind,
          encrypted,
          destination.createdAtMs,
          destination.updatedAtMs,
        )
        .run();
      // Unconditional insert of exactly these values: the input is the row.
      return destination;
    },

    describeDestination: async (id) => {
      const row = await db
        .prepare(
          `SELECT id, name, transport_kind, disabled_at_ms, created_at_ms, updated_at_ms
           FROM destinations WHERE id = ?`,
        )
        .bind(id)
        .first<DestinationRow>();
      return row === null ? null : toDestination(row);
    },

    scanDestinations: async (page: PageRequest<DestinationId>, filter: ListDestinationsFilter) =>
      listWithKeyset<DestinationRow, Destination, DestinationId>(
        db,
        `SELECT id, name, transport_kind, disabled_at_ms, created_at_ms, updated_at_ms
         FROM destinations`,
        filter.includeDisabled ? null : "disabled_at_ms IS NULL",
        page,
        toDestination,
      ),

    disableDestination: async (id, nowMs) => {
      const transitioned = await db
        .prepare(
          `UPDATE destinations
           SET disabled_at_ms = ?, encrypted_config = NULL, updated_at_ms = ?
           WHERE id = ? AND disabled_at_ms IS NULL
           RETURNING id, name, transport_kind, disabled_at_ms, created_at_ms, updated_at_ms`,
        )
        .bind(nowMs, nowMs, id)
        .first<DestinationRow>();
      if (transitioned !== null) {
        return toDestination(transitioned);
      }
      // Not transitioned: either already disabled (idempotent, return as-is)
      // or unknown (null).
      const row = await db
        .prepare(
          `SELECT id, name, transport_kind, disabled_at_ms, created_at_ms, updated_at_ms
           FROM destinations WHERE id = ?`,
        )
        .bind(id)
        .first<DestinationRow>();
      return row === null ? null : toDestination(row);
    },
  };
}

export function createD1GroupRepository(db: D1Database): GroupRepository {
  return {
    createGroup: async (group) => {
      try {
        await db
          .prepare(
            `INSERT INTO groups (id, name, description, created_at_ms, updated_at_ms)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .bind(group.id, group.name, group.description, group.createdAtMs, group.updatedAtMs)
          .run();
      } catch (error) {
        if (isUniqueConstraintError(error)) {
          throw new ConflictError("Group name already exists");
        }
        throw error;
      }
      return group;
    },

    describeGroup: async (id) => {
      const row = await db
        .prepare(
          `SELECT id, name, description, created_at_ms, updated_at_ms FROM groups WHERE id = ?`,
        )
        .bind(id)
        .first<GroupRow>();
      return row === null ? null : toGroup(row);
    },

    scanGroups: async (page: PageRequest<GroupId>) =>
      listWithKeyset<GroupRow, Group, GroupId>(
        db,
        "SELECT id, name, description, created_at_ms, updated_at_ms FROM groups",
        null,
        page,
        toGroup,
      ),

    addDestinationToGroup: async (groupId, destinationId, nowMs) => {
      // The no-op upsert makes RETURNING yield the existing row on
      // conflict, so an idempotent re-add echoes the original created_at_ms.
      const row = await db
        .prepare(
          `INSERT INTO group_members (group_id, destination_id, created_at_ms) VALUES (?, ?, ?)
           ON CONFLICT (group_id, destination_id) DO UPDATE SET destination_id = destination_id
           RETURNING created_at_ms`,
        )
        .bind(groupId, destinationId, nowMs)
        .first<{ readonly created_at_ms: number }>();
      if (row === null) {
        throw new Error("Membership upsert returned no row");
      }
      return { destinationId, createdAtMs: row.created_at_ms };
    },

    removeDestinationFromGroup: async (groupId, destinationId) => {
      await db
        .prepare("DELETE FROM group_members WHERE group_id = ? AND destination_id = ?")
        .bind(groupId, destinationId)
        .run();
    },

    scanActiveGroupMembers: async (groupId, page) => {
      const afterWhere =
        page.after !== null
          ? "AND (gm.created_at_ms < ? OR (gm.created_at_ms = ? AND gm.destination_id < ?))"
          : "";
      const bindings =
        page.after !== null
          ? [groupId, page.after.createdAtMs, page.after.createdAtMs, page.after.id, page.limit + 1]
          : [groupId, page.limit + 1];
      const { results } = await db
        .prepare(
          `SELECT gm.created_at_ms AS member_since_ms,
                  d.id, d.name, d.transport_kind, d.disabled_at_ms, d.created_at_ms, d.updated_at_ms
           FROM group_members gm
           INNER JOIN destinations d ON d.id = gm.destination_id AND d.disabled_at_ms IS NULL
           WHERE gm.group_id = ? ${afterWhere}
           ORDER BY gm.created_at_ms DESC, gm.destination_id DESC LIMIT ?`,
        )
        .bind(...bindings)
        .all<DestinationRow & { readonly member_since_ms: number }>();
      const hasMore = results.length > page.limit;
      const items = results.slice(0, page.limit).map((row) => ({
        destination: toDestination(row),
        createdAtMs: row.member_since_ms,
      }));
      const last = items[items.length - 1];
      return {
        items,
        next:
          hasMore && last !== undefined
            ? { createdAtMs: last.createdAtMs, id: last.destination.id }
            : null,
      };
    },
  };
}

export function createD1MessageRepository(db: D1Database): MessageRepository {
  return {
    describeMessage: async (id) => {
      const row = await db
        .prepare(
          `SELECT id, actor_id, target_type, target_destination_id, target_group_id,
                  content, idempotency_key, created_at_ms
           FROM messages WHERE id = ?`,
        )
        .bind(id)
        .first<MessageRow>();
      return row === null ? null : toMessage(row);
    },

    findMessageByIdempotencyKey: async (actorId: Message["actorId"], key: IdempotencyKey) => {
      const row = await db
        .prepare(
          `SELECT id, actor_id, target_type, target_destination_id, target_group_id,
                  content, idempotency_key, created_at_ms
           FROM messages WHERE actor_id = ? AND idempotency_key = ?`,
        )
        .bind(actorId, key)
        .first<MessageRow>();
      return row === null ? null : toMessage(row);
    },

    scanMessages: async (page: PageRequest<MessageId>) =>
      listWithKeyset<MessageRow, Message, MessageId>(
        db,
        `SELECT id, actor_id, target_type, target_destination_id, target_group_id,
                content, idempotency_key, created_at_ms
         FROM messages`,
        null,
        page,
        toMessage,
      ),

    createMessageWithDeliveries: async (message, deliveries) => {
      const statements = [
        db
          .prepare(
            `INSERT INTO messages
               (id, actor_id, target_type, target_destination_id, target_group_id,
                content, idempotency_key, created_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            message.id,
            message.actorId,
            message.target.type,
            message.target.type === "destination" ? message.target.destinationId : null,
            message.target.type === "group" ? message.target.groupId : null,
            JSON.stringify(message.content ?? null),
            message.idempotencyKey,
            message.createdAtMs,
          ),
        ...deliveries.map((delivery) =>
          db
            .prepare(
              `INSERT INTO deliveries
                 (id, message_id, destination_id, status, attempts, last_error_code,
                  lease_expires_at_ms, created_at_ms, updated_at_ms, delivered_at_ms)
               VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?, NULL)`,
            )
            .bind(
              delivery.id,
              delivery.messageId,
              delivery.destinationId,
              delivery.status,
              delivery.attempts,
              delivery.createdAtMs,
              delivery.updatedAtMs,
            ),
        ),
      ];
      try {
        // D1 batch runs as one implicit transaction.
        await db.batch(statements);
      } catch (error) {
        if (isUniqueConstraintError(error)) {
          throw new ConflictError("Duplicate idempotency key or delivery pair");
        }
        throw error;
      }
      // Unconditional inserts of exactly these values: the inputs are the rows.
      return { message, deliveries };
    },
  };
}

export function createD1DeliveryRepository(db: D1Database): DeliveryRepository {
  return {
    describeDelivery: async (id) => {
      const row = await db
        .prepare(
          `SELECT id, message_id, destination_id, status, attempts, last_error_code,
                  created_at_ms, updated_at_ms, delivered_at_ms
           FROM deliveries WHERE id = ?`,
        )
        .bind(id)
        .first<DeliveryRow>();
      return row === null ? null : toDelivery(row);
    },

    scanDeliveries: async (page: PageRequest<DeliveryId>) =>
      listWithKeyset<DeliveryRow, Delivery, DeliveryId>(
        db,
        `SELECT id, message_id, destination_id, status, attempts, last_error_code,
                created_at_ms, updated_at_ms, delivered_at_ms
         FROM deliveries`,
        null,
        page,
        toDelivery,
      ),

    listDeliveriesByMessageId: async (messageId) => {
      const { results } = await db
        .prepare(
          `SELECT id, message_id, destination_id, status, attempts, last_error_code,
                  created_at_ms, updated_at_ms, delivered_at_ms
           FROM deliveries WHERE message_id = ?
           ORDER BY created_at_ms DESC, id DESC`,
        )
        .bind(messageId)
        .all<DeliveryRow>();
      return results.map(toDelivery);
    },

    saveDeliveriesQueued: async (ids, nowMs) => {
      if (ids.length === 0) {
        return [];
      }
      const results = await db.batch<DeliveryRow>(
        ids.map((id) =>
          db
            .prepare(
              `UPDATE deliveries SET status = 'queued', updated_at_ms = ?, recovery_at_ms = ? + 300000
               WHERE id = ? AND status = 'pending'
               RETURNING id, message_id, destination_id, status, attempts, last_error_code,
                         created_at_ms, updated_at_ms, delivered_at_ms`,
            )
            .bind(nowMs, nowMs, id),
        ),
      );
      return results.flatMap((result) => result.results.map(toDelivery));
    },

    claimDelivery: async (id, nowMs, leaseDurationMs) => {
      const leaseExpiresAtMs = nowMs + leaseDurationMs;
      const row = await db
        .prepare(
          `UPDATE deliveries
           SET status = 'delivering', attempts = attempts + 1,
               lease_expires_at_ms = ?, recovery_at_ms = ?, retry_at_ms = NULL, updated_at_ms = ?
           WHERE id = ?
             AND (
               status IN ('pending', 'queued') OR (status = 'retrying' AND COALESCE(retry_at_ms,0) <= ?)
               OR (
                 status = 'delivering'
                 AND lease_expires_at_ms IS NOT NULL
                 AND lease_expires_at_ms <= ?
               )
             )
           RETURNING id, message_id, destination_id, status, attempts, last_error_code,
                     created_at_ms, updated_at_ms, delivered_at_ms`,
        )
        .bind(leaseExpiresAtMs, leaseExpiresAtMs, nowMs, id, nowMs, nowMs)
        .first<DeliveryRow>();
      if (row !== null) {
        return { kind: "claimed", delivery: toDelivery(row) };
      }

      const current = await db
        .prepare("SELECT status, lease_expires_at_ms, retry_at_ms FROM deliveries WHERE id = ?")
        .bind(id)
        .first<DeliveryClaimStateRow>();
      const until =
        current?.status === "retrying" ? current.retry_at_ms : current?.lease_expires_at_ms;
      if (until != null && until > nowMs) {
        return {
          kind: "busy",
          retryAfterSeconds: Math.max(1, Math.ceil((until - nowMs) / 1000)),
        };
      }
      return { kind: "terminal_or_missing" };
    },

    saveDelivery: async (delivery, retryAtMs) => {
      if ((delivery.status === "retrying") !== (retryAtMs !== undefined))
        throw new Error("retry deadline mismatch");
      // Identity and provenance columns are immutable; only state moves.
      const row = await db
        .prepare(
          `UPDATE deliveries
           SET status = ?, attempts = ?, last_error_code = ?, lease_expires_at_ms = NULL,
               updated_at_ms = ?, delivered_at_ms = ?, retry_at_ms = ?, recovery_at_ms = ?
           WHERE id = ? AND status = 'delivering' AND attempts = ? AND lease_expires_at_ms > ?
           RETURNING id, message_id, destination_id, status, attempts, last_error_code,
                     created_at_ms, updated_at_ms, delivered_at_ms`,
        )
        .bind(
          delivery.status,
          delivery.attempts,
          delivery.lastErrorCode,
          delivery.updatedAtMs,
          delivery.deliveredAtMs,
          retryAtMs ?? null,
          retryAtMs ?? 0,
          delivery.id,
          delivery.attempts,
          delivery.updatedAtMs,
        )
        .first<DeliveryRow>();
      // A stale attempt cannot overwrite a newer result.
      return row === null ? null : toDelivery(row);
    },

    recoveryStats: async (nowMs) => {
      const row = await db
        .prepare(`SELECT count(*) AS due_count,min(created_at_ms) AS oldest_created_at_ms
        FROM deliveries WHERE status IN ('pending','queued','delivering','retrying') AND recovery_at_ms <= ?`)
        .bind(nowMs)
        .first<{ due_count: number; oldest_created_at_ms: number | null }>();
      if (!row) throw new Error("Missing recovery aggregate");
      return row;
    },
    reserveDueDeliveries: async (limit, nowMs) => {
      const { results } = await db
        .prepare(
          `UPDATE deliveries SET recovery_at_ms = ? + 300000 WHERE id IN (
            SELECT id FROM deliveries
            WHERE status IN ('pending','queued','delivering','retrying') AND recovery_at_ms <= ?
            ORDER BY recovery_at_ms, id LIMIT ?
          ) RETURNING id, message_id, destination_id, status, attempts, last_error_code,
                  created_at_ms, updated_at_ms, delivered_at_ms`,
        )
        .bind(nowMs, nowMs, limit)
        .all<DeliveryRow>();
      return results.map(toDelivery);
    },
  };
}

/**
 * Decrypted-config source for Transport Adapters. Only active Destinations
 * still hold an encrypted_config; disable destroys it, so this returns null
 * for disabled or unknown Destinations.
 */
export function createD1DestinationConfigSource(
  db: D1Database,
  crypto: ConfigCrypto,
): DestinationConfigSource {
  return {
    load: async (destinationId: DestinationId, transportKind: TransportKind) => {
      const row = await db
        .prepare(
          `SELECT encrypted_config FROM destinations
           WHERE id = ? AND transport_kind = ? AND disabled_at_ms IS NULL`,
        )
        .bind(destinationId, transportKind)
        .first<{ readonly encrypted_config: string | null }>();
      if (row === null || row.encrypted_config === null) {
        return null;
      }
      return crypto.decrypt({
        destinationId,
        transportKind,
        envelopeJson: row.encrypted_config,
      });
    },
  };
}
