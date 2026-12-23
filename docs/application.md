# Application Layer

Application Layer は MCP / Web / REST / Cloudflare runtime / 個別 Transport protocol に依存せず、Domain Model と Port を組み合わせて use case を実行します。

## Ports

```mermaid
flowchart LR
    APP[Application]
    APP --> DREPO[DestinationRepository]
    APP --> GREPO[GroupRepository]
    APP --> MREPO[MessageRepository]
    APP --> LREPO[DeliveryRepository]
    APP --> QUEUE[DeliveryQueue]
    APP --> TRANSPORT[DeliveryTransport / Dispatcher]
    APP --> RETRY[RetryPolicy]
    APP --> CLOCK[Clock]
    APP --> LOG[Logger]
```

Repository Port は Entity 集約ごとに分割します。各 Interactor は必要な Repository だけに依存し、単一の broker-wide repository interface は定義しません。集約をまたぐ操作は書き込みの主語側に置きます: publish fan-out の atomic write (`createMessageWithDeliveries`) は `MessageRepository`、active member 解決 (`listActiveGroupMembers`) は `GroupRepository` の責務です。

配送先 URL、token、header 等の Transport-specific configuration は Application の concern にしません。Application は `DestinationId` と `TransportKind` までを扱い、credential の取得・復号は Transport Adapter / Infrastructure に閉じ込めます。

`Clock` は Unix epoch milliseconds を返します。

```ts
type Clock = {
  readonly nowMs: () => number;
};
```

Application が logging を行う場合は protocol-neutral な `Logger` Port を利用し、tslog concrete type や `request_id` を business input に持ち込みません。Infrastructure が work-item-scoped logger を bind して注入します。

## PublishMessageInteractor

```ts
type PublishMessageInput = {
  readonly target: PublishTarget;
  readonly content: unknown;
  readonly idempotencyKey: IdempotencyKey;
};

type PublishMessageOutput = {
  readonly messageId: MessageId;
  readonly deliveryIds: readonly DeliveryId[];
  readonly reused: boolean;
};
```

処理:

1. Actor の publish authorization を確認する。
2. Actor 内で一意な `idempotencyKey` を確認する。
3. 同一 key の既存 Message があれば、その Message / Delivery をそのまま返す。
4. PublishTarget の存在と参照整合性を確認する。
5. target を active Destination 集合へ解決する。
6. 解決結果が 0 件なら publish を失敗させる。
7. Message を作成する。
8. 解決済み Destination ごとの Delivery を `pending` で作成する。
9. Delivery を Queue へ enqueue する。
10. enqueue 成功した Delivery を `queued` に更新する。

`idempotencyKey` は publish operation の identity です。Broker は重複 key に対して request body の再比較を行わず、既存 Message を返します。caller は異なる publish operation に同じ key を再利用しない責務を持ちます。

## ProcessDeliveryInteractor

処理:

1. Queue の raw `delivery_id` を `asDeliveryID()` で変換する。
2. Delivery を取得する。
3. terminal state なら no-op する。
4. Delivery を claim する。
5. Destination を取得する。
6. Destination が disabled なら `destination_disabled` の permanent failure とする。
7. `transportKind` に対応する DeliveryTransport を解決する。
8. Transport Adapter を実行する。
9. `delivered / retrying / failed` に正規化して保存する。
10. retry の場合は `RetryPolicy` に従う。

Transport Adapter は必要な credential / configuration を `DestinationId` から Infrastructure 内部で取得します。

## Destination / Group management

初期 use case:

```text
RegisterDestinationInteractor
DisableDestinationInteractor
ListDestinationsInteractor
CreateGroupInteractor
AddDestinationToGroupInteractor
RemoveDestinationFromGroupInteractor
ListGroupsInteractor
ListMessagesInteractor
ListDeliveriesInteractor
```

Destination は `disabledAtMs: number | null` を持ちます。disable は不可逆であり、`EnableDestinationInteractor` は提供しません。

Web UI / REST API の delete operation は `DisableDestinationInteractor` に写像します。disable は次を atomic な論理操作として扱います。

```text
Destination.disabledAtMs = nowMs
+ secret-bearing Destination config を破棄
```

Destination metadata、Group membership、Message、Delivery は履歴として保持します。同じ外部 endpoint を再利用したい場合は `RegisterDestinationInteractor` で新しい `DestinationId` を発行します。

Destination の登録・config 更新は REST / Web management surface から同じ Application use case を利用します。外部 request schema は `transport_kind` を discriminator とする Transport-specific config の union とし、具体 branch は各 Transport implementation が提供する schema から構成します。

MVP では `webhook` branch だけを持ちます。config の validation 後、secret-bearing value の暗号化・persistence は Infrastructure に委譲します。

## Cursor pagination

すべての resource list use case は cursor pagination を前提とします。

対象:

```text
Destination
Group
Group membership
Message
Delivery
```

Group membership の一覧は active member の membership scan(disabled は query 側で除外、join 済み Destination を返す)上で paginate します。publish routing は同じ scan を全 page 走査して active member 全員を解決します。

Application / Repository 内部では keyset position を明示的な値として扱います。base64url の opaque cursor encoding は Interface Adapter 共通 utility の責務です。

```ts
type PagePosition<Id> = {
  readonly createdAtMs: number;
  readonly id: Id;
};

type PageRequest<Id> = {
  readonly limit: number;
  readonly after: PagePosition<Id> | null;
};

type PageResult<T, Id> = {
  readonly items: readonly T[];
  readonly next: PagePosition<Id> | null;
};
```

default ordering は `createdAtMs DESC, id DESC` とします。

Interface の cursor token は opaque であり、caller は中身に依存してはいけません。

初期 page size policy:

```text
default limit = 50
maximum limit = 100
```

範囲外の `limit` は validation error とします。

## Message content

Broker は `content` を generic value として保持し、共通 payload schema を定義しません。

schema validation と provider-specific transformation は DeliveryTransport の責務です。Group に異種 Transport が含まれる場合、Delivery ごとに validation 結果が異なり、一部だけ失敗することを許容します。

## Error Model

error は protocol-neutral に定義し、**それを契約として言及する層が所有します**。いずれも `ExpectedError` を基底とします。`ExpectedError` は taxonomy の根ではなく「意図的に投げられ、安定した `code` を持ち、boundary で提示可能な error」という横断機構で、全層から依存できるよう最内層(Domain)に置いています。boundary は `ExpectedError` を `code` により HTTP 投影し、未登録 code は warn ログ付きで 500 に、`ExpectedError` 以外の error は想定外として 500 に吸収してログのみ残します。

```text
domain/errors                        InvalidIdError (+ ExpectedError 基底)
application/security                 AuthorizationError
application/dto (pagination)         InvalidPageLimitError
application/use-cases                ResourceNotFoundError,
                                     NoDestinationError, DestinationDisabledError
application/ports/repositories       ConflictError
interface-adapters/shared            InvalidCursorError
transports (registry)                UnsupportedTransportError
```

Transport configuration の欠落、payload schema mismatch、認証失敗等は Transport Adapter が secret を除去した normalized result へ変換します。
