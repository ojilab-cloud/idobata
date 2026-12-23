# Interfaces

idobata の外部 ingress / presentation surface は **MCP**, **Web UI**, **REST API** の 3 系統です。

3者は protocol・authentication・presentation を分離しますが、同一の Application Use Case を利用します。

```mermaid
flowchart LR
    MCP[MCP Client] --> MC[MCP Controller]
    WEB[Browser / htmx] --> WC[Web Controller]
    REST[REST Client /api/v1] --> RC[REST Controller]

    MC --> APP[Application Use Case]
    WC --> APP
    RC --> APP

    APP --> OUT[Application Output]
    OUT --> MP[MCP Presenter]
    OUT --> WP[Hono JSX / HTML Presenter]
    OUT --> RP[REST Presenter]
```

## 共通規約

- MCP / Web / REST Controller 間を内部 HTTP で接続しない。
- Web UI は JSON REST API の browser client とせず、Application Use Case を直接利用する。
- Web UI は Hono JSX で HTML / HTML fragment を生成し、htmx で progressively enhance する。
- REST API は `/api/v1/*` の machine-to-machine / programmatic JSON surface とする。
- runtime input validation は Zod を利用する。
- raw ID string は境界で `as*ID` を通してから Application へ渡す。
- Application は Access session、OAuth token、HTTP status、MCP structuredContent、HTML 等を知らない。
- write operation には明示的な authorization policy / scope を持たせる。
- publish 時に caller が URL / Authorization header / provider token を指定する API は提供しない。
- Destination secret の登録・管理と Message publish を別 use case とする。
- entity timestamp は Unix epoch milliseconds を wire format の基準とする。
- human-readable datetime への format は Web Presenter の責務とする。

## Pagination

Destination / Group / Message / Delivery のすべての list surface は同じ Application cursor pagination contract を利用します。

```text
default limit = 50
maximum limit = 100
order = createdAtMs DESC, id DESC
```

cursor は opaque token とし、各 Interface が共通 cursor codec を利用します。offset pagination は提供しません。

## Request correlation

HTTP ingress は Interface Adapter に入る前の Worker boundary で UUIDv4 `request_id` を生成します。

Web / REST / MCP が adapter ごとに request ID を生成し直しません。REST は `X-Request-Id` と error body に request ID を返し、Web は error presentation で必要に応じて表示します。

詳細は [`../development/observability.md`](../development/observability.md) を参照してください。

## 詳細

- [`mcp.md`](./mcp.md): ChatGPT 向け MCP tool 設計
- [`web.md`](./web.md): Hono JSX + htmx Web UI 設計
- [`rest.md`](./rest.md): programmatic client 向け REST API 設計
- [`../infrastructure/security.md`](../infrastructure/security.md): 認証・認可・secret isolation
