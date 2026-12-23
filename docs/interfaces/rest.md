# REST API

REST API は machine-to-machine / programmatic client 向けの独立した JSON Interface Adapter です。

すべての REST endpoint は **`/api/v1`** namespace 配下に置きます。

```text
/api/v1/...
```

Web UI はこの REST API の browser client ではありません。Hono JSX + htmx の Web Adapter が同じ Application Use Case を直接利用します。

## Publish API

```http
POST /api/v1/messages
CF-Access-Client-Id: <service-token-client-id>
CF-Access-Client-Secret: <service-token-client-secret>
Idempotency-Key: <actor-scoped-key>
Content-Type: application/json

{
  "target": {
    "type": "destination",
    "id": "dst_..."
  },
  "message": {
    "transport-specific": "payload"
  }
}
```

Group の場合は `target.type` を `group` にします。

`Idempotency-Key` は必須です。Actor 内で一意な publish operation identifier として扱います。同じ key が再送された場合は request body を再比較せず、既存 Message / Delivery を返します。

`message` は Broker 共通 schema を持ちません。REST boundary では JSON として受け取り、具体 schema は各 Transport が Delivery 時に validation します。

成功時:

```http
202 Accepted
X-Request-Id: <uuid-v4>
```

```json
{
  "message_id": "msg_...",
  "delivery_ids": ["del_..."],
  "status": "accepted"
}
```

## Query API

すべての resource list endpoint は cursor pagination を提供します。

```text
GET /api/v1/destinations
GET /api/v1/destinations/:id
GET /api/v1/groups
GET /api/v1/groups/:id
GET /api/v1/groups/:id/destinations
GET /api/v1/messages
GET /api/v1/messages/:id
GET /api/v1/deliveries
GET /api/v1/deliveries/:id
```

list query:

```http
GET /api/v1/messages?limit=50&cursor=<opaque-token>
```

```text
default limit = 50
maximum limit = 100
```

`cursor` は opaque base64url token とし、caller は token の内部表現に依存してはいけません。内部では `(created_at_ms, id)` の keyset position に復号します。

共通 response shape:

```json
{
  "data": [],
  "page": {
    "next_cursor": "opaque-token-or-null",
    "has_more": true
  }
}
```

`total_count` は pagination のためには返しません。必要な集計が将来発生した場合は別 query/use case として扱います。

既定 ordering は新しい順です。

```text
created_at_ms DESC, id DESC
```

Destination list は通常 active Destination のみを返します。履歴確認用途では disabled Destination を明示的に含められる filter を用意して構いません。filter 条件は cursor token に含めず、request parameters と cursor の組み合わせが一貫するよう Controller で検証します。

## Group membership

Group の member Destination は `GET /api/v1/groups/:id` の response に埋め込まず、独立した cursor pagination endpoint で返します。member 数が増えても Group 取得の response size を固定に保つためです。

```http
GET    /api/v1/groups/:id/destinations
POST   /api/v1/groups/:id/destinations
DELETE /api/v1/groups/:id/destinations/:destinationId
```

`GET` は active な member Destination のみを `created_at_ms DESC, id DESC` で返し、他の list endpoint と同じ `data` / `page` shape を使用します。`POST` / `DELETE` は idempotent です。

## Ingress actor type

`/api/v1/*` は Cloudflare Access Service Token で認証された `ActorContext(type = "service")` のみ受け付けます。human の Access session (`type = "user"`) で REST を呼んだ場合は `403` と `service_auth_required` error code を返します。Web UI はその逆で human actor のみを受け付けます (docs/infrastructure/security.md)。

## Destination Management

Destination の登録・Transport-specific config の更新は REST management endpoint から利用できます。Web UI も同じ Application management use case を直接利用しますが、REST endpoint を内部 HTTP で呼びません。

request body は `transport_kind` を discriminator とする union schema とします。各 branch の `config` schema は対応 Transport implementation が提供し、REST schema はそれらを合成します。

MVP は `webhook` のみです。

概念例:

```json
{
  "name": "ops-webhook",
  "transport_kind": "webhook",
  "config": {
    "url": "https://example.invalid/webhook"
  }
}
```

概念的な型:

```ts
type DestinationConfigRequest =
  | {
      readonly transport_kind: typeof WEBHOOK_KIND_NAME;
      readonly config: WebhookDestinationConfigInput;
    };
```

新しい Transport を実装すると、その implementation が export する `KIND_NAME` と config schema を union に追加します。

secret-bearing config は validation 後に暗号化して persistence へ保存し、read API には返しません。

## Destination deletion

REST では次を提供します。

```http
DELETE /api/v1/destinations/:id
```

ただしこれは physical delete ではありません。`DisableDestinationInteractor` を実行し、その Destination を terminal disable します。

意味論:

```text
DELETE
  -> disabledAtMs = nowMs
  -> encrypted config を破棄
  -> 新規 routing 対象から除外
  -> 再 enable 不可
  -> metadata / Group membership / Message / Delivery history は保持
```

同じ外部 endpoint / config を再び利用したい場合は `POST /api/v1/destinations` で新しい Destination を作成します。新しい registration は必ず新しい `DestinationId` を持ちます。

同一 endpoint / config に対する uniqueness は要求しません。Destination の identity は `DestinationId` のみで決まります。

`DELETE` の再送は idempotent とし、既に disabled の Destination に対しても成功扱いにして構いません。

## Validation

REST boundary の runtime validation は Zod に統一します。

対象:

```text
path/query parameters
request body
Idempotency-Key
cursor
limit
Transport-specific config union
```

Zod inferred type を Domain type の source of truth にはしません。validation 後に branded ID / Application DTO へ変換します。

## Error format

REST error は stable machine-readable code を持つ共通 shape に正規化します。

```json
{
  "error": {
    "code": "resource_not_found",
    "message": "Resource not found",
    "request_id": "550e8400-e29b-41d4-a716-446655440000"
  }
}
```

- `code` は client が分岐に利用できる stable identifier。
- `message` は secret を含まない human-readable summary。
- `request_id` は broker が生成した UUIDv4 correlation ID。
- provider raw response / stack / credential / Destination config は返さない。

すべての REST response に次を付与します。

```http
X-Request-Id: <uuid-v4>
```

## ID boundary

REST request の ID は wire format として `string` です。Controller で validation 後、対応する `as*ID` を通します。

```ts
const destinationId = asDestinationID(request.params.id);
```

## Time presentation

REST response の entity timestamp はシステム内部表現と同じ Unix epoch milliseconds を返します。

```json
{
  "created_at_ms": 1788235200123
}
```

ISO 8601 への format は programmatic API の責務にせず、human-facing Web UI で行います。

## Authentication / Authorization

REST の authentication perimeter は Cloudflare Access とし、machine-to-machine caller は **Cloudflare Access Service Token** を使用します。

Access application / policy / Service Token / 組織の IdP の設定は基盤側の Zero Trust 設定（非公開）が所有します。配備時は以下の認証条件を満たし、認証済み REST 操作と通知配送を確認します。確認記録は非公開の運用台帳で管理します。

```http
CF-Access-Client-Id: <service-token-client-id>
CF-Access-Client-Secret: <service-token-client-secret>
```

認証済み service identity は `ActorContext(type = "service")` へ変換します。

Cloudflare Access は authentication boundary、idobata は authorization boundary とします。Service Token ごとの `ActorId` と scope mapping は broker 側で明示的に定義し、Access を通過しただけで全 API 操作を許可しません。

MCP OAuth token は REST credential として使用しません。

## Presentation

Application output は REST Presenter が JSON + HTTP status へ変換します。Branded ID は response serialization 時には通常の string として出力して構いません。
