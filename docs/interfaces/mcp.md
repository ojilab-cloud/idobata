# MCP Interface

MCP は ChatGPT から利用する first-class interface です。MCP session 自体を application state store にしません。

Server 実装は公式 `@modelcontextprotocol/server` v2 の Streamable HTTP handler を使用し、JSON-RPC framing / protocol version negotiation を手書きしません。Worker は request ごとに認証済み actor に束縛した `McpServer` を組み立て、SDK に渡す前に `Host` / `Origin` header を許可 hostname list で検証します (DNS rebinding 対策)。許可 hostname list は Worker var `MCP_ALLOWED_HOSTNAMES` (comma 区切り) から読み込み、source code に hostname を固定しません。

## Tool set

read-only:

```text
list_destinations(cursor?, limit?)
get_destination(destination)
list_groups(cursor?, limit?)
get_group(group)
list_group_members(group, cursor?, limit?)
list_messages(cursor?, limit?)
get_message(message_id)
list_deliveries(cursor?, limit?)
get_delivery(delivery_id)
```

write:

```text
publish_message(target, message, idempotency_key)
create_group(name, description?)
add_destination_to_group(group, destination_id)
remove_destination_from_group(group, destination_id)
```

Destination config の登録・更新は MCP tool では提供しません。REST / Web management surface が同じ Application management use case を利用します。

## Cursor pagination

Destination / Group / Message / Delivery のすべての list tool は cursor pagination を使用します。Group の member Destination も `get_group` の response に埋め込まず、`list_group_members` で明示的に pagination します。

```text
list_messages(cursor?, limit?)
```

初期 policy:

```text
default limit = 50
maximum limit = 100
order = createdAtMs DESC, id DESC
```

`cursor` は REST / Web と同じ codec semantics を持つ opaque token とし、ChatGPT 側は内部表現に依存しません。

概念 response:

```text
{
  items: [...],
  next_cursor: "..." | null,
  has_more: boolean
}
```

## Publish

```text
publish_message(
  target={ type: "destination", id: "dst_..." },
  message=...,
  idempotency_key=...
)
```

`message` は Broker 共通 schema を持ちません。具体 schema は対象 Destination の Transport が Delivery 時に validation します。

`idempotency_key` は必須かつ Actor 内で一意です。同じ key の再送は request body を再比較せず既存 Message / Delivery を返します。

MCP tool は HTTP primitive ではなく Broker の domain operation を公開します。

```text
# 提供しない
http_request(url, method, headers, body)
```

## Validation / ID boundary

MCP input の runtime validation は Zod を利用します。

MCP schema 上の ID は `string` ですが、Controller で対応する `as*ID` を通した後に Application へ渡します。

```ts
const destinationId = asDestinationID(input.destination_id);
```

cursor / limit も Interface boundary で validation して Application pagination contract へ変換します。

## Time representation

MCP structured output の entity timestamp は Unix epoch milliseconds を使用します。

```text
created_at_ms
updated_at_ms
disabled_at_ms
delivered_at_ms
```

human-readable datetime が必要な場合は ChatGPT が表示時に format し、Broker 内部表現は変更しません。

## Authentication

ChatGPT からの Remote MCP 接続は OAuth 2.1 Authorization Code + PKCE (`S256`) を使用します。

OAuth authorization server は Worker 内の `@cloudflare/workers-oauth-provider` で実装し、人間の identity authentication は Cloudflare Access に委譲します。

Cloudflare Access / Zero Trust の設定は idobata repository では管理せず、基盤側の Zero Trust 設定（非公開）を正とします。Access application / policy / IdP の追加・変更は基盤側で管理します。以下は配備時に満たす必要がある認証フローです。

認証フロー:

```mermaid
sequenceDiagram
    participant C as ChatGPT
    participant O as idobata OAuth
    participant A as Cloudflare Access
    participant I as Organization IdP

    C->>O: Authorization Code + PKCE
    O->>A: authenticate user
    A->>I: OIDC / Organization IdP login
    I-->>A: identity
    A-->>O: authenticated subject
    O-->>C: authorization code
    C->>O: code + verifier
    O-->>C: access token
```

MCP Actor は ChatGPT 自体ではなく、Cloudflare Access が認証した人間の subject から導出します。

```text
Cloudflare Access user subject
        ↓
      ActorId
        ↓
ActorContext { type: "user", scopes: [...] }
```

初期 token policy:

```text
access token  = 15 minutes
refresh token = disabled
PKCE          = S256 required
offline_access = disabled
```

OAuth resource / audience は MCP resource に固定して検証します。MCP resource は Worker var `MCP_RESOURCE` (絶対 URL) で指定し、その origin を `authorization_servers` として公開します。許可リストにある CIMD のみを使用し、DCR を提供しません。

`offline_access` は付与しません。`plain` PKCE は拒否し、Protected Resource Metadata で `resource` / `authorization_servers` / `scopes_supported` を公開します。

REST API はこの OAuth token を credential として使用せず、Cloudflare Access Service Token による別の ingress authentication scheme を持ちます。

## Authorization

すべての tool は必要 scope を明示します。

```text
groups:read
groups:manage
destinations:read
messages:publish
messages:read
deliveries:read
```

Destination config management は MCP では提供しないため MCP に `destinations:manage` tool は持たせません。

Tool annotation は UX hint であり authorization boundary ではありません。

## Presentation

Application output と MCP 固有表現を分離し、Branded ID は Presenter で wire-format string として serialize します。

### MCP 認可の設定と移行

MCP_CLIENTS_JSON は HTTPS の CIMD URL、完全一致する HTTPS 戻り先、許可 scope を組にした配列。例は以下の通り。

```json
[{"clientId":"https://client.example.com/metadata.json","redirectUri":"https://client.example.com/callback","scopes":["messages:read"]}]
```

ACTOR_SCOPES_JSON にも Access の subject ごとの許可が必要。未登録は拒否する。
要求、クライアント、本人の共通範囲を毎回表示し、同一ブラウザ・本人の明示的同意を求める。
MCP 呼び出しごとにトークンの権限を現在の両設定で制限する。Access 側のみで退職処理を行った場合は最大15分残るため、同時に subject を設定から外す。

公開時は旧 Worker への流入を停止し、未使用の専用 KV namespace を OAUTH_KV_V2 に割り当てる。
旧 OAUTH_KV はコピー・再接続しない。旧 Grant・コード・トークンは失効扱いとし、旧 namespace の所有者と専用利用を確認後に廃棄する。
実クライアントで旧コード、旧 Bearer、更新要求が拒否され、同意後に15分の資格のみが返り、期限切れで再認証できることを確認してから公開する。条件を満たさない場合は、基盤側の共通 CD が管理する非公開の公開停止手順に従う。確認記録は非公開の運用台帳で管理する。
