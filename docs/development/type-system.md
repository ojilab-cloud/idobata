# TypeScript 型システム規約

この文書は idobata の TypeScript 型設計に関する規約を定義します。

Domain Model の意味論は [`../domain/properties.md`](../domain/properties.md)、全体アーキテクチャは [`../README.md`](../README.md) を参照してください。

## 1. Compiler configuration

TypeScript compiler configuration は `strict: true` を個別に指定するのではなく、**`@tsconfig/strictest` を base config として利用**します。

```json
{
  "extends": "@tsconfig/strictest/tsconfig.json"
}
```

runtime / module / JSX 等の project-specific option はその上に追加します。`@tsconfig/strictest` が有効化する strict option を無効化する場合は、具体的な incompatibility と理由を明示して例外として扱います。

## 2. `type` / `interface` と immutability

**値・data shape は `type`、振る舞いを実装する contract は `interface`** と使い分けます。

`type` を使うもの:

```text
Domain Entity / Value Object
DTO / Input / Output
discriminated union
Branded Type
plain record / persisted value shape
```

`interface` を使ってよいもの:

```text
Application Port
Repository Port
Interactor contract
Transport / Dispatcher contract
Framework / Adapter 間の behavioral contract
```

`interface` を object data model の declaration merging 用途には使いません。behavioral contract も member は原則 `readonly` とします。

field は原則 `readonly` とし、nested collection も `readonly T[]` / `Readonly<Record<...>>` 等で immutable にします。Domain value の状態変更は in-place mutation ではなく新しい値を返す operation として表現します。

## 3. Branded Type

Domain / Application の ID はすべて Branded Type とし、ID ごとに独立した非 export の symbol を使用します。

```ts
const destinationIdBrand = Symbol();

export type DestinationId = string & {
  readonly [destinationIdBrand]: unknown;
};
```

少なくとも以下を別々の Branded Type とします。

```ts
DestinationId
GroupId
MessageId
DeliveryId
ActorId
IdempotencyKey
```

## 4. ID format / generation

Broker が生成する Entity ID は **entity prefix + UUIDv7** とします。

```text
DestinationId = dst_<uuidv7>
GroupId       = grp_<uuidv7>
MessageId     = msg_<uuidv7>
DeliveryId    = del_<uuidv7>
```

UUIDv7 implementation は `uuid` package の `v7()` を使用します。Entity factory が ID minting を所有し、caller が任意 ID を注入する factory API は通常提供しません。

```ts
export function createDestination(input: CreateDestinationInput): Destination {
  return {
    id: asDestinationID(`dst_${uuidv7()}`),
    // ...
  };
}
```

ID generator / factory が生成した raw value も、brand module 内の対応する `as*ID` を通します。

`as*ID` は brand 付与だけでなく、対応 prefix と UUIDv7 format を runtime validation します。

`ActorId` はランダム生成しません。認証済み identity の stable `(issuer, subject)` から deterministic に導出します。

```text
ActorId = act_<base64url(sha256(issuer + "\0" + subject))>
```

同じ identity は MCP / Web ingress が違っても同じ `ActorId` に正規化できます。service identity も Access が検証した issuer / subject から同じ規則で導出します。

`IdempotencyKey` は Broker が生成しません。caller が publish operation ごとに Actor 内で一意な opaque value を生成します。Broker 固有 prefix は要求しません。

## 5. `as*ID` 変換関数

ID Branded Type への直接 cast は brand 定義モジュール以外では禁止します。

```ts
export function asDestinationID(raw: string): DestinationId {
  if (!isDestinationId(raw)) {
    throw new InvalidIdError("Invalid DestinationId");
  }
  return raw as DestinationId;
}
```

ID 用変換関数は `as` prefix + `ID` 表記へ統一します。

```ts
asDestinationID(raw)
asGroupID(raw)
asMessageID(raw)
asDeliveryID(raw)
asActorID(raw)
```

`parseDestinationId` / `createDestinationId` / `toDestinationId` 等は使用しません。

## 6. Time representation

Domain / Application / Persistence の時刻は Unix epoch milliseconds の `number` とします。

field name は単位を明示するため `*AtMs` とします。

```ts
type Example = {
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
};
```

ISO 8601 string への format や timezone 変換は human-facing Presenter / Web UI の責務です。

## 7. TransportKind

Transport kind の literal は各 implementation が export する `KIND_NAME` を single source of truth とします。

```ts
// webhook transport
export const KIND_NAME = "webhook" as const;
```

pure な Transport registry が implementation の `KIND_NAME` を tuple に集約し、その tuple から closed union を導出します。

```ts
import { KIND_NAME as WEBHOOK_KIND_NAME } from "./webhook/kind";

export const TRANSPORT_KINDS = [WEBHOOK_KIND_NAME] as const;
export type TransportKind = (typeof TRANSPORT_KINDS)[number];
```

MVP では `TransportKind` は実質 `"webhook"` のみです。`TransportType` という名称は使用しません。

この registry は I/O や delivery implementation に依存しない **compile-time vocabulary registry** として扱います。Domain Entity は `TransportKind` type を参照できますが、Transport Adapter 本体には依存しません。

Transport kind の string literal を Domain / persistence / Interface ごとに別々に手書きして union の source of truth を増やしません。

## 8. Entity

```ts
type Destination = {
  readonly id: DestinationId;
  readonly name: string;
  readonly transportKind: TransportKind;
  readonly disabledAtMs: number | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
};

type Message = {
  readonly id: MessageId;
  readonly actorId: ActorId;
  readonly target: PublishTarget;
  readonly content: unknown;
  readonly idempotencyKey: IdempotencyKey;
  readonly createdAtMs: number;
};
```

Destination の lifecycle は `disabledAtMs` で表現します。`enabled: boolean` は使用しません。`disabledAtMs` は一度 non-null になったら `null` に戻さず、再 enable operation は提供しません。

Transport-specific credential/configuration は Infrastructure の型です。

`Message.idempotencyKey` は nullable / optional にしません。

## 9. 外部境界

REST / MCP / D1 / Queue 上で ID が raw string になることは許容しますが、Application / Domain に入る前に対応する `as*ID` を通します。

```mermaid
flowchart LR
    EXT[REST / MCP / D1 / Queue] -->|raw string| AS[as*ID]
    AS -->|Branded ID| APP[Application / Domain]
```

D1 の `transport_kind` も Gateway boundary で registry-derived `TransportKind` として validation します。

## 10. Port / DTO

Application Port、Interactor input / output、Domain service の ID field に素の `string` を使用しません。

```ts
type GetDestinationInput = {
  readonly destinationId: DestinationId;
};

interface DestinationRepository {
  readonly describeDestination: (id: DestinationId) => Promise<Destination | null>;
}
```

## 11. Generic Brand Helper

単一の generic brand property ですべての ID を定義する方式は採用しません。

```ts
// 採用しない
declare const brand: unique symbol;
type Brand<T, Name> = T & { readonly [brand]: Name };
```

## 12. Compile-time test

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

## 13. 不変条件

1. TypeScript compiler config は `@tsconfig/strictest` を base とする。
2. data / value shape は `type`、behavioral contract は `interface` を使用できる。
3. field / contract member は原則 `readonly` とする。
4. Domain / Application の ID は Branded Type とする。
5. Branded Type は ID ごとに独立した非 export symbol を用いる。
6. brand への直接 cast は brand 定義モジュール内に限定する。
7. ID 変換関数名は `as*ID` に統一する。
8. Broker-generated Entity ID は entity prefix + UUIDv7 とし、Entity factory が mint する。
9. `ActorId` は認証済み issuer / subject から deterministic に導出する。
10. `IdempotencyKey` は caller-generated opaque unique value とする。
11. 内部時刻は Unix epoch milliseconds とし、field は `*AtMs` とする。
12. 外部境界の raw ID は `as*ID` を通してから Domain / Application へ渡す。
13. Transport kind は implementation の `KIND_NAME` から導出した closed `TransportKind` とする。
14. `Message.idempotencyKey` は必須とする。
15. Destination disable は `disabledAtMs` で表現し不可逆とする。
16. Infrastructure-only field を Domain 型へ持ち込まない。
17. negative type test で ID の取り違えを検出する。
