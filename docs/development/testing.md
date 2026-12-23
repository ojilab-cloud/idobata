# Testing Strategy

テストは Domain semantics、Application behavior、Interface boundary、Transport contract、Infrastructure integration を分離します。

property-based testing library (`fast-check` 等) は現時点では導入しません。

## Domain / Application

[`../domain/properties.md`](../domain/properties.md) からテストケースを導出します。

最低限:

- active Destination direct publish は 1 Delivery を作る
- disabled Destination direct publish は失敗する
- Group publish は publish 時点の active member へだけ fan-out する
- disabled Destination が Group membership に残っていても routing から除外される
- Group が 0 件でも active Destination direct publish が成立する
- Destination が 0 件なら direct publish は成立しない
- 空 Group / active member なし Group は作成可能だが publish 不可
- PublishTarget XOR
- `idempotencyKey` は必須かつ Actor 内で一意
- 同一 key の再送は既存 Message / Delivery を再利用する
- 同一 key の再送では request body の差分を見ない
- Delivery uniqueness
- Group membership 変更が過去 Delivery を変更しない
- Destination disable が過去 Delivery 集合を変更しない
- pending / retrying Delivery の Destination が disable されたら `destination_disabled` で failed になる
- Destination disable は不可逆
- DELETE 再送は idempotent
- 同じ endpoint を再登録すると新しい `DestinationId` になる
- pending Delivery reconciliation
- RetryPolicy は 1・2・4・8・16 秒の最大 5 retry
- Clock は Unix epoch milliseconds を返す
- timestamp field は `*AtMs` で number を保持する

## ID generation / validation

- `DestinationId` は `dst_` + UUIDv7
- `GroupId` は `grp_` + UUIDv7
- `MessageId` は `msg_` + UUIDv7
- `DeliveryId` は `del_` + UUIDv7
- UUIDv7 generator は `uuid` package の `v7()` を使用する
- generator が生成した値は対応する `as*ID` を通過する
- prefix が異なる ID は runtime validation で拒否する
- UUIDv7 でない payload は runtime validation で拒否する
- 同種 generator の連続生成で衝突しない
- `ActorId` は同じ `(issuer, subject)` から常に同じ値を導出する
- issuer または subject が異なる場合は異なる `ActorId` になる
- MCP / Web が同一 Access identity を表す場合は同じ `ActorId` に正規化される
- `IdempotencyKey` は Broker-generated ID として生成しない

## Compile-time type test

型規約は [`type-system.md`](./type-system.md) を正とします。

```ts
const destinationId = asDestinationID(
  "dst_01941f5c-7d3a-7b9a-8f36-1b16bbd6770f",
);
const groupId = asGroupID(
  "grp_01941f5c-7d3a-7b9a-8f36-1b16bbd6770f",
);

const useDestination = (_id: DestinationId): void => {};

useDestination(destinationId);

// @ts-expect-error GroupId must not be accepted as DestinationId
useDestination(groupId);

// @ts-expect-error raw string must not be accepted as DestinationId
useDestination("dst_01941f5c-7d3a-7b9a-8f36-1b16bbd6770f");
```

`TransportKind` が implementation の `KIND_NAME` から導出される closed union であることも型検査します。MVP では `"webhook"` 以外を受け付けないことを確認します。

現時点では `interface` 禁止等のための custom static checker は追加しません。

## Cursor pagination

Destination / Group / Message / Delivery のすべてについて同じ pagination contract を検証します。

- default limit = 50
- maximum limit = 100
- limit 範囲外を拒否する
- ordering は `createdAtMs DESC, id DESC`
- 同一 `createdAtMs` の item が複数あっても重複 / 欠落しない
- cursor ありの次 page が直前 page の item を重複して返さない
- invalid / malformed cursor を拒否する
- cursor token は opaque である
- final page では `next_cursor = null`, `has_more = false`
- `limit + 1` query で has-more 判定が正しい

D1 integration test では実際の keyset SQL と index 前提の query behavior を確認します。

## Request correlation / logging

- HTTP request ごとに UUIDv4 `request_id` を 1 件だけ生成する
- Web / REST / MCP adapter ごとに別 request ID を生成しない
- Queue batch ではなく Queue message ごとに request ID を生成する
- Scheduled invocation ごとに request ID を生成する
- Queue processing が publish request ID を継承しない
- Queue processing は `MessageId` / `DeliveryId` で元 operation と相関できる
- REST success / error response に `X-Request-Id` が存在する
- REST error body の `request_id` と response header が一致する
- tslog structured record に bound `request_id` が存在する
- secret-bearing field が masking / redaction policy を突破しない

## Interface Adapter

- Zod schema validation
- scope enforcement
- auth result -> `ActorContext` conversion
- raw ID string -> Branded ID conversion via `as*ID`
- Presenter mapping
- Application error -> protocol-specific error mapping
- secret-bearing config が response に混入しないこと
- REST publish で `Idempotency-Key` が必須であること
- MCP publish で `idempotency_key` が必須であること
- Destination config management が REST / Web management surface に限定されること
- Destination config union が `transport_kind` で discriminate されること
- REST `DELETE /api/v1/destinations/:id` が physical delete ではなく disable に写像されること
- Web `DELETE /destinations/:id` が同じ `DisableDestinationInteractor` を利用すること
- REST error format が `code / message / request_id` に正規化されること
- REST timestamp が Unix epoch milliseconds で返ること
- Web Presenter だけが human-readable datetime に format すること

Broker ingress は Message content の Transport-specific schema validation を行いません。

## Web UI localization and browser checks

`shared/locale.test.ts` で Cookie の優先順位、`Accept-Language` の q 値と処理上限、無効な設定、安全なリダイレクト先を検証します。`presenters/web/i18n/catalog.test.ts` では翻訳の空欄・英語の残存・用語の不統一を検出し、翻訳漏れとメッセージ引数の型を compile-time test で検査します。

`controllers/web/router.test.ts` は日本語の全画面、空状態、各一覧の htmx fragment から、テキストノードと `aria-label` / `placeholder` / `title` / `hx-confirm` / `data-label` を抽出し、未翻訳の英単語を検出します。利用者の入力、ID、JSON 本文、診断コード、製品名、REST / MCP などの固定表記は対象から除外します。同じテストで Cookie の保存、CSRF 拒否、open redirect の拒否、エラー表示、更新後の行の言語も検証します。

ブラウザーで表示を確認するときは、Node.js 24 で次を順に実行します。

```sh
UI_SNAPSHOT_DIR=.ui-check pnpm test:unit
pnpm build:css
node scripts/verify-web-ui.mjs
```

スクリプトはローカルの Chrome を使い、日本語・英語の HTML fixture を 1440 / 390 / 320 px で表示します。横にはみ出さないこと、コントラスト、キーボードフォーカス、言語設定、切り替えフォーム、ステータスの表示を検査し、`.ui-check/` にスクリーンショットと `browser-results.json` を保存します。OAuth 同意画面は外部 CSS を読み込まず、標準のダーク表示で確認します。OAuth の認可処理と CSP の維持は `oauth.d1.test.ts` で別に検証します。

## Transport Adapter

Transport ごとに契約テストを分離します。

共通:

- Transport-specific content schema validation
- success / retry / failed の normalization
- credential loading / redaction
- provider authentication

異種 Transport を含む Group では、同一 Message から一部 Delivery のみ schema mismatch で失敗するケースを将来 Transport が増えた時点で検証します。

### Webhook

- config schema validation
- content schema validation
- success mapping
- retryable response
- permanent failure
- timeout
- secret redaction

## Encryption / disable

Destination config について次を検証します。

- AES-GCM round trip
- record ごとに IV が異なる
- AAD の `destination_id` / `transport_kind` が異なると復号に失敗する
- unknown `key_id` / unsupported envelope `version` を拒否する
- plaintext secret が persistence / log / diagnostics に出ない
- active Destination は `encrypted_config` を持つ
- disable と同時に `encrypted_config` が `NULL` になる
- disabled Destination の config を取得・復号できない

## Tooling

```text
Vitest
Cloudflare Workers integration test
compile-time @ts-expect-error tests
Fake Transport
D1 integration tests
```

## Local smoke test

実 provider を必要としない deterministic fake Transport を用意します。

```mermaid
flowchart LR
    IN[MCP / Web / REST publish] --> APP[Application]
    APP --> Q[Delivery Queue]
    Q --> F[Fake Transport]
    F --> OK[Delivery = delivered]
```
