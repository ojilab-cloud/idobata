# Technology Stack

この文書は idobata の実装技術スタックと、実装時にぶらさないための基本方針を定義します。

## Runtime / platform

```text
Cloudflare Workers
Cloudflare D1
Cloudflare Queues
Cloudflare Access
Workers Custom Domain
```

Production canonical origin は利用者が配備先に合わせて設定します。

## Language / build

```text
TypeScript
@tsconfig/strictest
Vite
@cloudflare/vite-plugin
pnpm
```

TypeScript の詳細規約は [`type-system.md`](./type-system.md) を参照してください。

## HTTP / Web UI

```text
Hono
Hono JSX
htmx
Tailwind CSS
```

Web UI は server-rendered HTML を基本とし、htmx で部分更新します。React / SolidJS 等の client-side application framework は使用しません。

Web UI は REST API を内部 HTTP で呼ばず、REST Adapter と同じ Application Use Case を直接利用します。

## REST API

REST JSON API は programmatic / machine-to-machine client 向けとし、すべて `/api/v1/...` 配下に置きます。

runtime validation は **Zod** に統一します。対象は少なくとも次です。

```text
REST request / response boundary
Web form input
MCP input
Queue payload
Transport-specific Destination config
Transport-specific Message content
D1 row -> Infrastructure model conversion
```

Zod schema や Zod inferred type を Core Domain の source of truth にはしません。Domain / Application の型は独立して定義します。

## Persistence

D1 access は **raw SQL + Repository/Gateway** とし、ORM は導入しません。

schema migration は Wrangler D1 migrations で管理します。

```text
Domain / Application
        |
Repository ports (Destination / Group / Message / Delivery)
        |
D1 Gateways
        |
raw SQL
```

SQL / D1 schema の詳細は [`../infrastructure/persistence.md`](../infrastructure/persistence.md) を参照してください。

## IDs

Broker-generated Entity ID の UUIDv7 implementation は **`uuid` package の `v7()`** を使用します。

```ts
import { v7 as uuidv7 } from "uuid";
```

`request_id` は Web Crypto の `crypto.randomUUID()` で UUIDv4 を生成します。

Entity ID の format / branding は [`type-system.md`](./type-system.md) を参照してください。

## Logging

Logging library は **tslog v5** を使用します。

production は structured JSON、local development は human-readable output を基本とします。secret masking が必要なため `tslog/slim` ではなく通常の `tslog` package を使用します。

詳細は [`observability.md`](./observability.md) を参照してください。

## Test

```text
Vitest
Cloudflare Workers integration test
compile-time @ts-expect-error tests
Fake Transport
D1 integration tests
```

property-based testing library (`fast-check` 等) は導入しません。

## Lint / format

**Biome** に統一します。ESLint / Prettier は併用しません。

現時点では `interface` 禁止等の project-specific rule のための custom static checker は導入しません。compiler / Biome / review / compile-time tests の範囲で運用し、実際に機械的 enforcement が必要になった時点で追加します。

## Package policy

依存関係は必要な責務に対して明確な価値があるものだけを追加します。特に Web UI では client-side framework / state management library を追加せず、server state を authoritative source とします。
