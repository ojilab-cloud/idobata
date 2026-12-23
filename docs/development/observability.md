# Observability

この文書は idobata の logging と request correlation の規約を定義します。

## Logger

Logging library は **tslog v5** を使用します。

production:

```ts
new Logger({
  type: "json",
  json: {
    time: "epoch",
  },
});
```

log timestamp は Unix epoch milliseconds とします。

secret masking を logger configuration でも行います。ただし masking は最後の安全網であり、secret-bearing value を log call に渡さないことを第一原則とします。

mask 対象には少なくとも次を含めます。

```text
password
secret
client_secret
access_token
refresh_token
token
authorization
url query containing credentials
raw/decrypted destination config
```

## Request ID

`request_id` は Domain Entity ID ではなく、**1 inbound work item の実行を追跡する correlation identifier** です。

format は UUIDv4 とし、Web Crypto の `crypto.randomUUID()` で生成します。

```ts
const requestId = crypto.randomUUID();
```

external caller が送信した request ID を broker 自身の `request_id` として採用しません。broker が必ず生成します。

### HTTP

Web / REST / MCP の adapter ごとには生成しません。

Worker の HTTP `fetch` entrypoint の最外周で、routing より前に 1 回だけ生成します。

```mermaid
flowchart LR
    REQ[HTTP Request] --> RID[Generate UUIDv4 request_id]
    RID --> ROUTE{Route}
    ROUTE --> WEB[Web Adapter]
    ROUTE --> REST[REST Adapter]
    ROUTE --> MCP[MCP Adapter]
```

同じ HTTP request の controller / presenter / application / gateway / transport log は同じ `request_id` を使用します。

### Queue

Cloudflare Queues は batch delivery されても **Queue message ごとに別の `request_id`** を生成します。

Queue に enqueue する元 HTTP request の `request_id` をそのまま継承しません。非同期処理との相関は durable identity である `MessageId` / `DeliveryId` を使用します。

```text
publish request
  request_id = UUIDv4 A
  message_id = msg_...
  delivery_id = del_...

queue processing
  request_id = UUIDv4 B
  message_id = msg_...
  delivery_id = del_...
```

### Scheduled

Scheduled event は invocation ごとに `request_id` を 1 件生成します。scheduled reconciliation が複数 Delivery を処理する場合は invocation request ID に加えて各 `DeliveryId` を記録します。

## Logger binding

root logger から work-item-scoped child logger を作成し、`request_id` を static binding として付与します。

```ts
const requestLogger = logger.child({
  bindings: {
    request_id: requestId,
  },
});
```

この方式を default とし、request correlation のためだけに AsyncLocalStorage へ依存しません。

Application が logging を必要とする場合は tslog concrete type を直接参照せず、protocol-neutral な Logger Port を介します。request ID は child logger に既に bind されているため Domain / Application の business input には含めません。

## HTTP response

REST response には次を付与します。

```http
X-Request-Id: <uuid-v4>
```

REST error response にも `request_id` を含めます。

Web UI の error page / error fragment では、support/debugging 用に request ID を表示して構いません。

## Structured log fields

共通 field:

```text
request_id
actor_id
actor_type
operation
```

利用可能な場合:

```text
message_id
delivery_id
destination_id
group_id
transport_kind
delivery_status
attempts
retry_delay_ms
duration_ms
error_code
```

HTTP 固有 field:

```text
http_method
http_route
http_status
```

raw URL 全体は credential/query leakage を避けるため原則記録せず、parameterized route を記録します。

## Error logging

Application / Transport の expected failure は stable `error_code` と context field を記録します。

unexpected exception は stack を記録して構いませんが、exception object に secret-bearing provider response が混入していないことを確認します。

Transport provider の raw response body / Authorization header / decrypted config を log しません。
