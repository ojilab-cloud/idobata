# idobata

idobata は Cloudflare 上で動作する汎用 Notification Broker です。名前は、一人が得た情報が井戸端会議を通じて瞬く間に各所へ伝わる様子に由来します。

Production の canonical origin は利用者が配備先に合わせて設定します。

caller は実際の配送先 URL、credential、配送方式を直接扱わず、**Destination または Group に対して Message を publish** します。Broker は Message を Delivery に展開し、Destination ごとの Transport を通じて非同期に反映します。

```mermaid
flowchart LR
    CHATGPT[ChatGPT / MCP] --> B[idobata]
    WEB[Hono JSX + htmx Web UI] --> B
    REST[REST /api/v1 Client] --> B
    B --> D[Destination]
    B --> G[Group]
    G --> D2[Destination]
    D --> T[Transport]
    D2 --> T2[Transport]
```

主な性質:

- MCP、Web UI、REST API を独立した Interface Adapter として提供する。
- Web UI は Hono JSX + htmx + Tailwind CSS の server-rendered UI とする。
- REST API は `/api/v1/*` の machine-to-machine / programmatic JSON API とする。
- TypeScript は `@tsconfig/strictest` を base config とする。
- runtime validation は Zod、D1 access は raw SQL、logging は tslog v5 を使用する。
- Destination / Group / Message / Delivery の list はすべて cursor pagination とする。
- 内部 timestamp は Unix epoch milliseconds とする。
- Destination は単体で publish できる。
- Group は任意であり、0 件でもシステムは正常に動作する。
- Group publish は複数 Destination へ fan-out する。
- Message content は generic に保持し、具体 schema は各 Transport が検証する。
- Transport の種類は closed `TransportKind` で管理する。
- 配送先 credential を caller から隔離する。
- 非同期 Delivery、retry、idempotency、delivery tracking を前提とする。
- Destination の delete は physical delete ではなく不可逆な disable とする。
- disabled Destination の履歴は保持し、同じ配送対象を再利用する場合は新しい `DestinationId` で登録する。

## Documentation

設計の全体像と詳細ドキュメントへの導線は [`docs/README.md`](./docs/README.md) を参照してください。

## Development

- 依存関係: `pnpm install`
- 単体・adapter テスト: `pnpm test:unit`
- D1 integration テスト (Workers runtime): `pnpm test:d1`
- 型検査: `pnpm typecheck`
- lint / format: `pnpm lint` / `pnpm lint:fix`
- ローカル開発: `pnpm dev`
- ビルド: `pnpm build`(Tailwind CSS 生成 + Vite build)
- 配布用 payload: `pnpm release:pack` / `pnpm release:check`（ビルド後に実行。[成果物の契約](docs/infrastructure/deployment.md) を参照）

`wrangler.jsonc` はローカル開発専用です。実 account / binding ID と本番認証設定はビルドに不要で、ローカルの秘密情報は `.dev.vars` に置きます。本番設定の合成、D1 migration、Worker deploy、Custom Domain、DNS、Access は 基盤側の共通 CD（設定は非公開） が担当します。このリポジトリから本番へ配備する workflow / script はありません。

## Status

MVP 実装済み(Domain / Application / D1 persistence / Queue consumer / Webhook Transport / REST / Web UI / MCP + OAuth composition)。配備時の確認条件は [配備文書](docs/infrastructure/deployment.md) を参照してください。個別環境の稼働・受入れ記録は非公開の運用台帳で管理します。

## ライセンス

OJILab が作成したコードと文書には [MIT No Attribution（MIT-0）](LICENSE) を適用します。第三者コードには各権利者のライセンスが適用され、ルートの LICENSE で再許諾するものではありません。

main push の Release workflow は、GitHub Release `sha-<source SHA 先頭 12 桁>` に `release.tar` と `release.tar.sigstore.json` の二つを公開します。利用時は [署名と来歴の検証手順](docs/infrastructure/deployment.md#利用者による署名と来歴の検証) に従い、展開前に signer、source、repository ID を照合してください。tar は最大 128 MiB の無圧縮 ustar で、Worker entry、静的資産、SQL migrations のみを含み、生成 Wrangler 設定や assets 制御ファイルは含みません。CI は GitHub-hosted の `ubuntu-24.04` で動作し、権限は `contents: read` のみです。共通 CD の有効化と本番受入れは別途確認が必要です。アプリ側の 24 時間上限と refresh 禁止は変更しません。

公開・運用の必須条件は [資格台帳](docs/infrastructure/security.md) と [MCP 移行手順](docs/interfaces/mcp.md) を参照してください。
Access の team domain / AUD の設定と、`OAUTH_KV_V2` に割り当てた namespace が移行時に未使用・専用であることは、引き続き受入れの確認対象です。MCP 権限は MCP_CLIENTS_JSON と ACTOR_SCOPES_JSON の両方で明示します。
