# idobata 設計ドキュメント

このディレクトリは idobata の設計ドキュメントの入口です。

idobata は、通知の発信元と実際の配送先・credential・配送方式を分離し、**Destination または Group に対する Message publish** を Delivery として非同期処理する汎用 Broker です。

Production の canonical origin は利用者が配備先に合わせて設定します。

配備と受入れの必須条件は [配備文書](./infrastructure/deployment.md) を参照してください。個別環境の稼働・受入れ記録は非公開の運用台帳で管理します。

## 全体像

```mermaid
flowchart TB
    CHATGPT[ChatGPT] --> MCP[MCP Adapter]
    BROWSER[Browser] --> WEB[Web Adapter<br/>Hono JSX + htmx]
    SERVICE[Programmatic Client] --> REST[REST Adapter /api/v1]

    MCP --> APP[Application Layer]
    WEB --> APP
    REST --> APP

    APP --> TARGET{PublishTarget}
    TARGET -->|Destination| D1[Destination]
    TARGET -->|Group| G[Group]
    G -->|fan-out| D2[Destination]
    G -->|fan-out| D3[Destination]

    D1 --> L1[Delivery]
    D2 --> L2[Delivery]
    D3 --> L3[Delivery]

    L1 --> Q[Delivery Queue]
    L2 --> Q
    L3 --> Q
    Q --> DISP[Transport Dispatcher]
    DISP --> T1[Webhook Transport]
```

MCP、Web UI、REST API は独立した Interface Adapter とし、同じ Application Use Case に収束させます。Web UI は REST API を内部 HTTP 経由で呼ばず、Application Use Case を直接利用します。MVP の Transport implementation は Webhook のみです。

## 実装スタック要約

```text
TypeScript + @tsconfig/strictest
pnpm
Vite + @cloudflare/vite-plugin
Hono + Hono JSX + htmx + Tailwind CSS
Zod
raw SQL + Wrangler D1 migrations
tslog v5
Biome
Vitest
Cloudflare Workers / D1 / Queues / Access
```

詳細は [`development/technology-stack.md`](./development/technology-stack.md) を正とします。

## 主要概念

- **Message**: 1 回の論理的な publish。`content` は generic。
- **PublishTarget**: `Destination` または `Group` のどちらか一方。
- **Destination**: 配送対象を Broker に登録した 1 回の identity。Group に属さなくても直接 publish できる。
- **Group**: 0 個以上の Destination を束ねる任意の routing 集合。
- **Delivery**: 1 Message を 1 Destination へ反映する処理単位。
- **TransportKind**: Transport implementation の `KIND_NAME` から導出する closed union。
- **Transport**: payload schema、protocol、認証方法を所有する Adapter。

Destination は `disabledAtMs` で lifecycle を表現します。disable は不可逆であり、Web UI / REST API の delete は physical delete ではなく terminal disable を意味します。同じ外部 endpoint を再利用する場合は新しい `DestinationId` で再登録します。

## 横断規約

- Broker-generated Entity ID は prefix + UUIDv7。
- `request_id` は inbound work item ごとに broker が生成する UUIDv4。
- 内部 timestamp は Unix epoch milliseconds の `number` / D1 `INTEGER`。
- timestamp field は `createdAtMs` 等の `*AtMs` 命名。
- Web UI だけが human-readable datetime へ format する。
- Destination / Group / Message / Delivery のすべての list は cursor pagination。
- pagination ordering は `createdAtMs DESC, id DESC`。
- REST cursor は opaque base64url token。
- REST error は `code / message / request_id` の共通 format。
- production logging は tslog v5 の structured JSON。

## 設計原則

1. MCP、Web UI、REST は同じ Application Use Case を利用する。
2. Interface Adapter 間を内部 HTTP で接続しない。
3. Web UI は Hono JSX による server-rendered HTML を htmx で progressively enhance する。
4. REST API は `/api/v1/*` の programmatic / machine-to-machine JSON API とする。
5. canonical origin は利用者が配備先に合わせて設定する。
6. Cloudflare Access / Zero Trust を human / service identity perimeter とする。
7. MCP は ChatGPT 向け OAuth 2.1 + PKCE、Web UI は Access human session、M2M REST は Access Service Token を使う。
8. Domain / Application は Cloudflare API や個別 protocol の詳細に依存しない。
9. Destination は first-class publish target とし、Group を必須 routing layer にしない。
10. Destination delete は irreversible disable とし、physical delete / re-enable を通常 operation として持たない。
11. Message content の具体 schema は各 Transport が Delivery 時に validation する。
12. Transport kind は各 implementation の `KIND_NAME` を source of truth とし、closed `TransportKind` を registry から導出する。
13. caller は publish 時に URL / credential / arbitrary header を指定できない。
14. Message と Delivery を分離し、at-least-once processing を前提にする。
15. retry は `RetryPolicy` として抽象化し、MVP は 1・2・4・8・16 秒の最大 5 retry とする。
16. `idempotencyKey` は必須かつ Actor 内で一意。同じ key の再送は既存 Message を返す。
17. Destination config の登録・更新は REST / Web management surface から同じ use case を利用し、Transport-specific union schema で検証する。
18. TypeScript compiler config は `@tsconfig/strictest` をベースとする。
19. TypeScript の object shape は `type`、field は原則 `readonly` とする。
20. Domain / Application の ID は Branded Type とし、外部境界では `as*ID` で変換する。
21. D1 access は raw SQL + Repository/Gateway とし ORM を導入しない。
22. runtime validation は Zod に統一する。
23. resource list は offset ではなく cursor/keyset pagination を使用する。
24. logging implementation は tslog v5 とし、secret-bearing value を記録しない。

## 読み進め方

| 関心事 | 文書 |
|---|---|
| Core Domain と routing model | [`domain/README.md`](./domain/README.md) |
| Domain の形式的不変条件 | [`domain/properties.md`](./domain/properties.md) |
| Application Use Case / Error Model | [`application.md`](./application.md) |
| Interface Adapter の境界 | [`interfaces/README.md`](./interfaces/README.md) |
| MCP tool 設計 | [`interfaces/mcp.md`](./interfaces/mcp.md) |
| Web UI / htmx 設計 | [`interfaces/web.md`](./interfaces/web.md) |
| REST API 設計 | [`interfaces/rest.md`](./interfaces/rest.md) |
| Delivery / Queue / retry / Transport | [`delivery/README.md`](./delivery/README.md) |
| Cloudflare / hosting 構成 | [`infrastructure/README.md`](./infrastructure/README.md) |
| D1 schema と persistence | [`infrastructure/persistence.md`](./infrastructure/persistence.md) |
| 認証・secret・credential isolation | [`infrastructure/security.md`](./infrastructure/security.md) |
| 実装技術スタック | [`development/technology-stack.md`](./development/technology-stack.md) |
| Logging / request correlation | [`development/observability.md`](./development/observability.md) |
| TypeScript 型規約 | [`development/type-system.md`](./development/type-system.md) |
| テスト方針 | [`development/testing.md`](./development/testing.md) |

## 対象外

MVP では、汎用 Workflow Engine、arbitrary HTTP client、exactly-once delivery、高度な ETL / template engine、Destination ごとの厳密な ordering / stateful rate limiting は対象外です。
