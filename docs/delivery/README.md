# Delivery / Transport

この文書は Message の routing 後に生成された Delivery を、Transport を通じて Destination へ反映する処理を定義します。

## TransportKind

Transport の種類は closed union とします。kind の literal は Transport implementation が single source of truth として export します。

```ts
// webhook transport
export const KIND_NAME = "webhook" as const;
```

Transport registry は implementation の `KIND_NAME` から union を導出します。

```ts
import { KIND_NAME as WEBHOOK_KIND_NAME } from "./webhook";

export const TRANSPORT_KINDS = [WEBHOOK_KIND_NAME] as const;
export type TransportKind = (typeof TRANSPORT_KINDS)[number];
```

MVP の初期 Transport は `webhook` のみです。Transport Dispatcher は `Destination.transportKind` から対応 Adapter を選ぶ薄い registry とし、配送ロジック自体は持ちません。

## Transport Port

```ts
type DeliveryTransport = {
  readonly kind: TransportKind;
  readonly deliver: (input: {
    readonly destination: Destination;
    readonly message: Message;
    readonly delivery: Delivery;
  }) => Promise<TransportDeliveryResult>;
};

type TransportDeliveryResult =
  | {
      readonly outcome: "delivered";
      readonly metadata?: Readonly<Record<string, unknown>>;
    }
  | {
      readonly outcome: "retry";
      readonly retryAfterSeconds?: number;
      readonly errorCode: string;
      readonly metadata?: Readonly<Record<string, unknown>>;
    }
  | {
      readonly outcome: "failed";
      readonly errorCode: string;
      readonly metadata?: Readonly<Record<string, unknown>>;
    };
```

Application は HTTP status、provider-specific error、credential を直接解釈しません。Transport Adapter が protocol-specific result を正規化します。

## Message schema

Broker は `Message.content` に canonical schema を持ちません。各 Transport が自身の payload schema を定義し、`deliver()` の境界で validation します。

Group に異なる `TransportKind` が混在する場合も同じ Message から Delivery を fan-out します。validation は Delivery 単位なので、一部 Destination だけ schema mismatch で `failed` になることを許容します。

## Authentication responsibility

認証の方法は Transport、認証情報の具体値は Destination-scoped Infrastructure state として分離します。

```text
Transport
  = Bearer / OAuth / HMAC 等の認証手順

DestinationId
  = 具体的 credential / config を特定するキー
```

OAuth 対応 Transport は token refresh の方法を知りますが、refresh token や client secret は `DestinationId` に紐づく暗号化 config から配送時に取得します。

同一 credential を複数 Destination で共有する実要件が出た場合のみ、将来 `Connection` 等の共有認証モデルを導入します。

## Destination disable and delivery

Destination disable は不可逆です。disabled Destination は新規 routing 対象にならず、disable と同時に secret-bearing config を破棄します。

既に Delivery が作成されている場合も、処理時点で Destination が disabled なら Transport を呼ばず permanent failure とします。

```text
errorCode = destination_disabled
```

これにより Web/API の delete 後に外部副作用が発生し続けることを防ぎます。過去の Delivery record 自体は履歴として保持します。

## Delivery state

```mermaid
stateDiagram-v2
    [*] --> pending
    pending --> queued: enqueue success
    queued --> delivering: consumer claim
    delivering --> delivered: success
    delivering --> retrying: retryable failure
    retrying --> delivering: due
    delivering --> failed: permanent failure / destination disabled
    retrying --> failed: retry exhausted / destination disabled
    delivered --> [*]
    failed --> [*]
```

`delivered` と `failed` は terminal state です。

### Claim lease

Queue は at-least-once であり、同じ `DeliveryId` を複数 Consumer が同時に受け取ることがあります。`delivering` への遷移は単なる状態更新ではなく **排他 lease** として扱います。

```text
claim
  pending / queued / 期日到来済み retrying          -> claimed (lease_expires_at_ms = now + 30s)
  delivering かつ lease 有効           -> busy   (lease 満了までの秒数を返す)
  delivering かつ lease 満了           -> claimed (crash した Worker から回収、attempts + 1)
  delivered / failed / unknown         -> terminal_or_missing
```

`busy` の場合 Consumer は外部 Transport を呼ばず、lease 満了時刻まで Queue message を `retry(delaySeconds)` で遅延させます (`deferred`)。lease は `saveDelivery` で状態を確定した時点で解放します。lease 長 (30 秒) は Webhook Transport の request timeout (10 秒) より長く取ります。

## RetryPolicy

retry の判断と delay 計算は `RetryPolicy` として Application contract に分離し、具体値を後から変更できるようにします。

```ts
type RetryPolicy = {
  readonly nextDelaySeconds: (input: {
    readonly retryCount: number;
    readonly transportHintSeconds?: number;
  }) => number | null;
};
```

MVP の初期値:

```text
retry interval = 1, 2, 4, 8, 16 seconds
max retries     = 5
```

5 回の retry を使い切った後は `null` を返して `failed` にします。Transport が retry hint を返す場合の優先順位は RetryPolicy 内に閉じ込め、後から変更可能にします。

Webhook Transport は `Retry-After` header を delay-seconds 形式と HTTP-date 形式の両方で解釈し、秒数に正規化して `retryAfterSeconds` hint にします。過去の日時や解釈できない値は hint なしとして扱います。

Queue 等の実行基盤へ delay をどう写像するかは Infrastructure concern とします。

## D1 と Queue の非原子性

D1 transaction と Queue enqueue は単一 atomic transaction にできないため、Delivery を durable intent とします。

```mermaid
flowchart LR
    D1[D1: Message / Delivery created] --> X{enqueue succeeded?}
    X -->|yes| Q[Queue]
    X -->|no| P[pending Delivery]
    P --> R[Reconciliation]
    R --> Q
```

Queue へ重複 enqueue されても `DeliveryId` を stable identity とし、Consumer を冪等にします。

### Poison message

Queue payload が schema validation に失敗した場合、または `delivery_id` が `asDeliveryID()` を通らない場合は、retry しても成功しないため Consumer は message を `ack` して捨てます (structured log に記録)。それ以外の予期しない例外は短い delay で `retry` します。

## Idempotency

caller retry と internal retry は分離します。

- Message: `idempotencyKey` は必須かつ Actor 内で一意。
- 同一 Message idempotency key の再送は既存 Message / Delivery を返す。
- Delivery: `(message_id, destination_id)` を一意にする。
- Transport: 外部 protocol が対応する場合、`DeliveryId` / `MessageId` を idempotency key に利用する。

Message idempotency key は publish operation の identity であり、Broker は重複時に request body を再比較しません。

## ProcessDeliveryInteractor

1. `delivery_id` を `asDeliveryID()` で変換する (失敗は poison message)。
2. Delivery の claim lease を取得する。
3. terminal state / unknown なら no-op、他 Worker が lease 保持中なら deferred にする。
4. lease 満了済みの `delivering` は回収して処理を続ける。
5. Destination を取得する。
6. Destination が disabled なら `destination_disabled` で failed にする。
7. `transportKind` に対応する DeliveryTransport を解決する。
8. Adapter を実行する。
9. normalized result を保存する。
10. retry の場合は RetryPolicy に従う。

credential/configuration の取得・復号・認証処理・payload schema validation は Transport Adapter 内部に閉じ込めます。

### 配送復旧と重複

外部配送は at-least-once。受信側は X-Broker-Delivery-Id で重複排除する。外部成功直後の停止などで再送し得る。
D1 で attempts を lease 世代として扱い、現在の世代かつ期限内だけ結果を書き込む。
Retry-After は指数遅延以上、最大 12 時間。初回を含む 6 回の claim まで送信し、連続クラッシュ後の超過 claim は送信せず failed とする。
Queue の max_retries=10 は各 Queue メッセージの予算。DLQ は調査用で、復旧は Queue の状態を問わず D1 から行う。

0003 適用後、pending は即時、queued は確認から 5 分、retrying は retry_at_ms、delivering は lease 満了から復旧可能。
旧 retrying は期日情報がないため即時対象。5 分ごとの cron が recovery_at_ms 順に最大 100 件を原子的に予約し、5 分後に再び候補に戻す。
予約は通常の claim を妨げない。移行中は旧 consumer と新 consumer を混在させない。
delivery recovery scan の due_count（予約直前の全対象）、oldest_created_at_ms（全対象の最古作成時刻）、due_batch_count、saturated を監視し、連続飽和時は次の SQL で全件の滞留を確認する。

```sql
SELECT count(*), min(created_at_ms) FROM deliveries
WHERE status IN ('pending','queued','delivering','retrying')
  AND recovery_at_ms <= unixepoch() * 1000;
```

Group の fan-out は DeliveryId のみを 100 件ずつ順次 sendBatch する。成功した塊だけを queued にし、確認できなかった塊は cron の復旧対象に残す。
201 宛先の模擬テストでは 201 回の個別送信を 3 回にまとめ、先頭の 100 件のみ失敗させても後続 101 件を確認できる。
この値は境界条件の試験であり本番の処理能力を示さない。D1 の Message と Delivery の初回一括書き込みは従来通り単一トランザクションとする。
