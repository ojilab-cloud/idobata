# Infrastructure

idobata は Cloudflare 上へデプロイすることを前提としますが、Domain / Application は Cloudflare 固有 API に依存しません。

Production の canonical origin は利用者が配備先に合わせて設定します。

## Cloudflare components

| Service | 責務 |
|---|---|
| Workers | MCP / Web UI / REST / Queue Consumer / composition shell |
| D1 | Destination / Group / Message / Delivery metadata、暗号化済み Destination config |
| Queues | 非同期 Delivery processing / retry / DLQ |
| Workers Secrets | Destination config の暗号鍵等 |
| Static Assets | htmx bundle / Tailwind CSS / icons 等の静的 asset |
| R2 | 大きな Message content / generated artifact 等が必要な場合 |

```mermaid
flowchart TB
    BROWSER[Browser] --> ACCESS[Cloudflare Access]
    ACCESS --> W[Worker]
    W --> WEB[Hono JSX / htmx Web Adapter]

    SERVICE[REST Service] --> ACCESS
    ACCESS --> REST[REST Controllers /api/v1]

    CHATGPT[ChatGPT] --> MCP[MCP / OAuth]

    WEB --> APP[Application]
    REST --> APP
    MCP --> APP

    APP --> D1[D1 Gateway / raw SQL]
    APP --> Q[Queue Gateway]
    Q --> QC[Queue Consumer]
    QC --> DISP[Transport Dispatcher]
    DISP --> TA[Transport Adapter]
    TA --> CFG[(D1 encrypted config)]
    KEY[Workers Secret] --> TA
    TA --> EXT[External Destination / Artifact]
```

## Web hosting

Web UI は **Hono JSX による Worker-side SSR + htmx + Tailwind CSS** とします。React / SolidJS 等の client-side application framework は使用しません。

Vite と `@cloudflare/vite-plugin` は build / local development / static asset bundling に利用します。htmx、Tailwind CSS、icon 等は必要に応じて Static Assets として Worker と同じ deployment から配信します。

想定 routing:

```text
/                         -> Web UI (Hono JSX / htmx)
/destinations/*           -> Web UI
/groups/*                 -> Web UI
/messages/*               -> Web UI
/deliveries/*              -> Web UI
/api/v1/*                  -> REST JSON API
/mcp/*                     -> MCP resource
OAuth metadata/endpoints   -> MCP OAuth composition
```

Web UI と REST API は同一 Worker / origin に配置しますが、Web UI が REST API を内部 HTTP で呼ぶ構成にはしません。両者は同じ Application Use Case を直接利用します。

## Persistence implementation

D1 access は ORM を使わず、Infrastructure Gateway / Repository 内の **raw SQL** とします。

schema migration は Wrangler D1 migrations で管理します。

内部 timestamp は Unix epoch milliseconds の `INTEGER` とし、resource list は `(created_at_ms, id)` の keyset cursor pagination を使います。

## Observability composition

root logger は tslog v5 を利用します。HTTP / Queue / Scheduled の最外周で work-item-scoped child logger を生成し、UUIDv4 `request_id` を static binding として付与します。

Application が logging を必要とする場合は protocol-neutral Logger Port を介し、tslog concrete type は Framework / Infrastructure に閉じ込めます。

詳細は [`../development/observability.md`](../development/observability.md) を参照してください。

## Canonical domain

Production hostname は利用者が配備先に合わせて設定します。

アプリ用ホスト名の DNS レコードは 基盤側の DNS 設定（非公開） が所有します。通常の A / CNAME record を idobata repository から直接管理しません。

Worker の deploy と Workers Custom Domain の紐付けも 基盤側の共通 CD（設定は非公開） が担当します。Custom Domain は DNS レコードを自動作成するため、導入前に基盤側と所有を確認し、同じレコードを二重管理しません。

Cloudflare Access application / policy は 基盤側の Zero Trust 設定（非公開） が所有します。

`wrangler.jsonc` はローカル開発専用で、本番設定は共通 CD 側で合成します。基盤とアプリの責任分担は [security.md](security.md#responsibility-boundary)、配備時の確認条件は [deployment.md](deployment.md#配備時の受入れ条件) を参照してください。個別環境の稼働・受入れ記録は非公開の運用台帳で管理します。

### MCP deployment vars

MCP が依存する origin / hostname は vars (non-secret) で与え、source code には固定しません。ローカル用は `wrangler.jsonc`、本番用は共通 CD 側で設定します。

- `MCP_RESOURCE`: OAuth Protected Resource identifier となる MCP endpoint の絶対 URL。origin が Protected Resource Metadata の `authorization_servers` になります。
- `MCP_ALLOWED_HOSTNAMES`: MCP request の `Host` / `Origin` header に許可する hostname の comma 区切り list。前後の空白は除去し、空要素は設定 error として扱います。loopback entry は `wrangler dev` 用です。

どちらかが未設定・空・不正な場合、Worker は最初の request で error を送出し、全 host を許可する fallback にはなりません。preview / staging deployment は `vars` を差し替えて別 origin に束縛します。

## Composition Shell

`src/index.ts` は object graph の組み立てと Worker entrypoint に徹します。Business Logic は置きません。

Cloudflare bindings から Gateway / Transport Adapter を生成し、Application Use Case、MCP / Web / REST Controller、Queue Consumer を結線します。

HTTP routing より前に request execution context を作り、`request_id` と request-scoped Logger を downstream へ渡します。

## レイヤ構成

```text
src/
├── index.ts
├── domain/
│   ├── entities/
│   ├── value-objects/
│   └── errors/
├── application/
│   ├── dto/
│   ├── ports/
│   ├── security/
│   └── use-cases/
├── interface-adapters/
│   ├── controllers/
│   │   ├── mcp/
│   │   ├── web/
│   │   └── rest/
│   ├── presenters/
│   │   ├── mcp/
│   │   ├── web/
│   │   └── rest/
│   └── gateways/
└── frameworks/
    ├── cloudflare/
    ├── http/
    ├── mcp/
    ├── observability/
    └── web/
```

Application は集約別 Repository (`DestinationRepository`, `GroupRepository`, `MessageRepository`, `DeliveryRepository`), `DeliveryQueue`, `DeliveryTransport`, `Clock`, `Logger` 等の Port に依存し、D1 / Queue / Worker runtime / tslog の concrete type を直接参照しません。

Transport-specific credential/configuration の persistence と復号は Infrastructure Adapter 内部に閉じ込めます。MVP では dedicated config-reference abstraction を持ちません。

## 詳細

- [`persistence.md`](./persistence.md): D1 schema、Repository mapping、cursor pagination、暗号化 config、D1/Queue boundary
- [`security.md`](./security.md): credential isolation、認証・認可、secret redaction
- [`../delivery/README.md`](../delivery/README.md): Queue consumer、retry、Transport
- [`../interfaces/web.md`](../interfaces/web.md): Hono JSX + htmx Web UI
- [`../interfaces/rest.md`](../interfaces/rest.md): `/api/v1/*` REST API
- [`../development/technology-stack.md`](../development/technology-stack.md): implementation stack
- [`../development/observability.md`](../development/observability.md): tslog / request correlation

## 将来拡張

Destination 単位の厳密な rate limit / ordering が必要になった場合のみ Durable Objects 等を検討します。

Message content が Queue 上限等を超える場合は、content を R2 へ退避して D1 / Queue には reference を持たせる構成へ拡張できます。

Destination config の保存方式が複雑化した場合にのみ、Infrastructure 内で dedicated repository / store abstraction を追加します。

### リリースの検証

Node は `.node-version`、pnpm は `packageManager` に合わせ、`pnpm install --frozen-lockfile` 後に CI と同じ検査を行う。`pnpm build` 後に `pnpm release:pack` と `pnpm release:check` で Worker entry、静的資産、SQL migrations だけの `release.tar` を検査する。生成設定や制御ファイル、ローカル機密情報は配布しない。

CI は GitHub-hosted の `ubuntu-24.04` で動作し、権限は `contents: read` のみとする。main push の Release workflow は、固定した builder で生成・署名した `release.tar` と `release.tar.sigstore.json` を GitHub Release `sha-<source SHA 先頭 12 桁>` に公開する。tar の上限は 128 MiB で、Actions artifact はジョブ間の一時転送だけに使う。利用者と共通 CD は [署名と来歴の検証](deployment.md#利用者による署名と来歴の検証) を行ってから payload を扱う。このリポジトリには本番への配備 workflow はない。成果物形式とローカル検査は [deployment.md](deployment.md)、配備時の受入れ条件は [配備時の受入れ条件](deployment.md#配備時の受入れ条件) を参照する。
