# Persistence

Metadata は Wrangler D1 migrations で管理します。D1 access は ORM を使用せず、Infrastructure Gateway / Repository 内の raw SQL とします。

Branded Type は TypeScript 内部の nominal distinction であり、D1 の ID column は `TEXT` とします。

## リリース時の schema migration

本番の D1 migration と Worker 公開は共通 CD が担当します。このリポジトリは検査済みの SQL migrations を Worker entry と同じ `release.tar` に含めます。migration は旧 Worker と互換な expand 変更に限定します。削除や非互換な contract 変更は、旧 schema を参照しない Worker を公開した後の別リリースで行います。

apply 前の D1 Time Travel bookmark、migration 失敗時の公開停止、Worker 公開失敗時や復元時の判断は共通 CD 側で管理します。アプリ側では配備を行いません。成果物の契約は [deployment.md](deployment.md) を参照してください。

## Time representation

D1 に保存する時刻はすべて **Unix epoch milliseconds の `INTEGER`** とします。

```text
created_at_ms
updated_at_ms
disabled_at_ms
delivered_at_ms
```

ISO 8601 string は persistence しません。

## Schema

MVP では Destination の Transport-specific configuration を `destinations` row に暗号化済み JSON として保持します。

初期 `TransportKind` は `webhook` のみです。

```sql
CREATE TABLE destinations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  transport_kind TEXT NOT NULL CHECK (
    transport_kind IN ('webhook')
  ),
  encrypted_config TEXT,
  disabled_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  CHECK (
    (disabled_at_ms IS NULL AND encrypted_config IS NOT NULL)
    OR
    (disabled_at_ms IS NOT NULL AND encrypted_config IS NULL)
  )
);

CREATE TABLE groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  description TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE group_members (
  group_id TEXT NOT NULL,
  destination_id TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  PRIMARY KEY (group_id, destination_id),
  FOREIGN KEY (group_id) REFERENCES groups(id),
  FOREIGN KEY (destination_id) REFERENCES destinations(id)
);

CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  target_type TEXT NOT NULL CHECK (target_type IN ('destination', 'group')),
  target_destination_id TEXT,
  target_group_id TEXT,
  content TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  UNIQUE (actor_id, idempotency_key),
  FOREIGN KEY (target_destination_id) REFERENCES destinations(id),
  FOREIGN KEY (target_group_id) REFERENCES groups(id),
  CHECK (
    (target_type = 'destination' AND target_destination_id IS NOT NULL AND target_group_id IS NULL)
    OR
    (target_type = 'group' AND target_group_id IS NOT NULL AND target_destination_id IS NULL)
  )
);

CREATE TABLE deliveries (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL,
  destination_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (
    status IN ('pending', 'queued', 'delivering', 'retrying', 'delivered', 'failed')
  ),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error_code TEXT,
  diagnostic_json TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  delivered_at_ms INTEGER,
  FOREIGN KEY (message_id) REFERENCES messages(id),
  FOREIGN KEY (destination_id) REFERENCES destinations(id),
  UNIQUE (message_id, destination_id),
  CHECK (
    (status = 'delivered' AND delivered_at_ms IS NOT NULL)
    OR
    (status != 'delivered' AND delivered_at_ms IS NULL)
  )
);

CREATE INDEX destinations_page_idx
  ON destinations (created_at_ms DESC, id DESC);

CREATE INDEX destinations_active_page_idx
  ON destinations (disabled_at_ms, created_at_ms DESC, id DESC);

CREATE INDEX groups_page_idx
  ON groups (created_at_ms DESC, id DESC);

CREATE INDEX messages_page_idx
  ON messages (created_at_ms DESC, id DESC);

CREATE INDEX deliveries_page_idx
  ON deliveries (created_at_ms DESC, id DESC);
```

## Domain / persistence model

`encrypted_config` は persistence-only field です。

```ts
type Destination = {
  readonly id: DestinationId;
  readonly name: string;
  readonly transportKind: TransportKind;
  readonly disabledAtMs: number | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
};
```

Repository mapping では config を Domain model から除外します。`transport_kind` は Transport registry 由来の closed `TransportKind` として runtime validation します。

Transport Adapter は配送時に active Destination の `DestinationId` から `encrypted_config` を取得し、Adapter 内で復号します。この取得 API は Application Port には公開しません。

## Destination configuration encryption

`encrypted_config` は authenticated encryption を使用します。MVP では Cloudflare Workers の Web Crypto API による **AES-256-GCM** を使用します。

保存 envelope は少なくとも次を持ちます。

```text
version
key_id
iv
ciphertext
```

- record ごとに cryptographically random な 96-bit IV を生成する。
- encryption key は D1 や repository に保存せず Workers Secret から取得する。
- `destination_id` と `transport_kind` を AAD に含め、ciphertext の別 Destination への付け替えを検出できるようにする。
- plaintext credential を log / diagnostics に出さない。
- `key_id` と `version` を持たせ、将来の key rotation / envelope migration を可能にする。
- 復号済み config は Transport Adapter の局所スコープに限定する。

## Destination registration / config update

Destination の登録・config 更新は REST / Web management surface から同じ Application use case を利用します。入力は `transport_kind` を discriminator とする union schema とし、各 branch の config schema は対応 Transport implementation が提供します。

MVP は `webhook` branch のみです。

## Destination disable / delete

physical delete は通常 operation として定義しません。

Web UI / REST API の delete は、D1 上では次の terminal state transition に写像します。

```sql
UPDATE destinations
SET disabled_at_ms = ?,
    encrypted_config = NULL,
    updated_at_ms = ?
WHERE id = ?
  AND disabled_at_ms IS NULL;
```

- `disabled_at_ms` は一度設定したら `NULL` に戻さない。
- secret-bearing `encrypted_config` は disable と同時に破棄する。
- Destination row 自体、Group membership、Message target、Delivery history は保持する。
- 同じ外部 endpoint を再利用する場合は新しい Destination row / `DestinationId` を作成する。
- 同一 endpoint / config に対する uniqueness constraint は設けない。Destination identity は `id` のみで決まる。

## Cursor pagination

Destination / Group / Message / Delivery のすべての list query は最初から **keyset cursor pagination** とします。offset pagination は使用しません。

既定順序:

```sql
ORDER BY created_at_ms DESC, id DESC
```

cursor position は直前 page の最後の row の `(created_at_ms, id)` です。

次 page は概念的に次の条件で取得します。

```sql
WHERE
  created_at_ms < ?
  OR (created_at_ms = ? AND id < ?)
ORDER BY created_at_ms DESC, id DESC
LIMIT ?;
```

同じ millisecond に複数 row が作成されても `id` を tie-breaker にするため順序が安定します。

Interface に返す cursor token 自体は opaque base64url value とし、SQL cursor tuple を caller に直接露出しません。

pagination 実装では `limit + 1` 件を取得し、追加 row の有無から `has_more` / `next_cursor` を決定します。

## PublishTarget

`messages` は `target_destination_id` / `target_group_id` の nullable FK を持ち、`CHECK` で XOR を保証します。

## D1 と Queue

D1 transaction と Queue enqueue は単一 atomic transaction にできないため、Delivery row を durable intent とします。

Message / Delivery 作成後、Queue enqueue 前に失敗しても `pending` Delivery を reconciliation で再 enqueue できる必要があります。
