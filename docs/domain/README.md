# Core Domain

この文書は idobata の Domain Model と routing の意味論を定義します。形式的不変条件は [`properties.md`](./properties.md) を正とします。

## Time representation

システム内部の時刻は **Unix epoch milliseconds (`number`)** に統一します。

Domain / Application / Persistence では ISO 8601 string や秒単位 Unix timestamp を保持しません。人間向けの日時 format は Web / Presenter の責務です。

時刻 field は単位を明示するため `*AtMs` とします。

## PublishTarget

1 回の publish は **Destination または Group のどちらか一方**を target とします。

```ts
type PublishTarget =
  | {
      readonly type: "destination";
      readonly destinationId: DestinationId;
    }
  | {
      readonly type: "group";
      readonly groupId: GroupId;
    };
```

## Message

Message は 1 回の論理的な publish を表します。

```ts
type Message = {
  readonly id: MessageId;
  readonly actorId: ActorId;
  readonly target: PublishTarget;
  readonly content: unknown;
  readonly idempotencyKey: IdempotencyKey;
  readonly createdAtMs: number;
};
```

Broker は `content` に canonical schema を持ちません。具体的な payload schema と validation は各 Transport が所有します。

Group に異なる `TransportKind` の Destination が含まれる場合も、同じ `content` から Delivery を生成し、各 Transport が Delivery 単位で validation します。そのため一部 Delivery のみ schema mismatch で失敗することを許容します。

`idempotencyKey` は publish ごとに必須かつ Actor 内で一意です。同じ key が再度渡された場合は、その key に対応する既存 Message を返します。key は publish operation の identity であり、caller は異なる operation に同じ key を再利用しない責務を持ちます。

## TransportKind

Transport の種類は closed union とします。ただし kind 文字列を複数箇所へ手書きしません。

各 Transport implementation は自身の kind を literal constant として export します。

```ts
// webhook transport
export const KIND_NAME = "webhook" as const;
```

Transport registry が implementation の `KIND_NAME` から union を構成します。

```ts
import { KIND_NAME as WEBHOOK_KIND_NAME } from "./webhook";

export const TRANSPORT_KINDS = [WEBHOOK_KIND_NAME] as const;

export type TransportKind = (typeof TRANSPORT_KINDS)[number];
```

MVP の初期 `TransportKind` は **`"webhook"` のみ**です。新しい Transport を実装したときに registry へ追加することで union を拡張します。

## Destination

Destination は個別の配送対象です。より正確には、**ある配送先を Broker に登録した 1 回の identity** を表します。同じ外部 endpoint / config を後から再登録しても、別の `DestinationId` を持つ別 Entity です。

```ts
type Destination = {
  readonly id: DestinationId;
  readonly name: string;
  readonly transportKind: TransportKind;
  readonly disabledAtMs: number | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
};
```

`disabledAtMs = null` の Destination だけが新規 routing の対象です。disable は不可逆とし、再 enable operation は提供しません。

Web UI / REST API 上の「削除」は physical delete ではなく Destination の terminal disable を意味します。disable 後も Destination metadata、過去 Message、過去 Delivery は履歴として保持します。同じ配送対象を再び使いたい場合は、新しい `DestinationId` で Destination を登録し直します。

URL、token、header 等の Transport-specific configuration は Domain Model に含めず、Infrastructure の persistence model にのみ保持します。disable 時には配送 capability を失わせるため secret-bearing config を破棄します。

## Group

Group は 0 個以上の Destination を束ねる任意の routing Entity です。

```ts
type Group = {
  readonly id: GroupId;
  readonly name: string;
  readonly description: string | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
};
```

Group と Destination は many-to-many です。membership 自体は disabled Destination も参照できますが、新規 publish の routing では `disabledAtMs = null` の member だけを解決します。

空 Group、または active member を持たない Group は有効な Entity ですが publish は失敗します。

## Delivery

Delivery は 1 Message を 1 Destination へ反映する処理単位です。

```ts
type Delivery = {
  readonly id: DeliveryId;
  readonly messageId: MessageId;
  readonly destinationId: DestinationId;
  readonly status: DeliveryStatus;
  readonly attempts: number;
  readonly lastErrorCode: string | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly deliveredAtMs: number | null;
};
```

Destination target では active なら 1 Delivery、Group target では publish 時点の active member ごとに 1 Delivery を materialize します。Group membership や Destination state の後日変更は過去 Delivery 集合へ遡及させません。

既に作成済みで未完了の Delivery の Destination が disable された場合、その Delivery は `destination_disabled` として permanent failure にします。

## Branded ID

Domain / Application の ID はすべて Branded Type とします。

```ts
DestinationId
GroupId
MessageId
DeliveryId
ActorId
IdempotencyKey
```

型システムの詳細は [`../development/type-system.md`](../development/type-system.md) を参照してください。
