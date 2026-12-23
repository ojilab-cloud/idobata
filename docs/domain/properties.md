# Domain Properties

この文書は idobata の **Domain Model が常に満たすべき意味論上の不変条件**を定義します。

型システム上の規約は [`../development/type-system.md`](../development/type-system.md)、全体アーキテクチャは [`../README.md`](../README.md) を参照してください。

## 1. 記号

```text
D = Destination の集合
G = Group の集合
M = Message の集合
L = Delivery の集合
A = Actor の集合
K = TransportKind の閉じた集合
I = ID Branded Type の集合
```

```text
member ⊆ G × D
Members(g) = { d ∈ D | (g, d) ∈ member }
Active(d) ⇔ DisabledAtMs(d) = null
ActiveMembers(g) = { d ∈ Members(g) | Active(d) }
```

```text
Resolve(m) =
  { d }              if Target(m) = Destination(d) ∧ Active(d)
  ∅                  if Target(m) = Destination(d) ∧ ¬Active(d)
  ActiveMembers(g)   if Target(m) = Group(g)
```

すべての内部 timestamp は Unix epoch milliseconds です。

```text
∀ t ∈ InternalTimestamps : t ∈ IntegerMillisecondsSinceUnixEpoch
```

## 2. ID 型

```text
∀ I₁, I₂ ∈ I : I₁ ≠ I₂ ⇒ Assignable(I₁, I₂) = false
∀ f ∈ DomainIdFields : Type(f) ∈ I
```

外部境界の ID は対応する `as*ID` を通過します。

```text
ExternalString(x) ∧ UsedAsDomainId(x)
⇒ ∃ f : AsID(f, x) = BrandedId(x)
```

## 3. PublishTarget

```text
∀ m ∈ M : IsDestinationTarget(m) ⊕ IsGroupTarget(m)
```

```text
IsDestinationTarget(m) ⇒ TargetDestination(m) ∈ D
IsGroupTarget(m) ⇒ TargetGroup(m) ∈ G
```

## 4. Destination

Destination ID は一意です。

```text
∀ d1, d2 ∈ D : Id(d1) = Id(d2) ⇒ d1 = d2
```

外部 endpoint / config の同一性は Destination identity を決めません。同じ endpoint を複数回登録した場合も、それぞれ異なる `DestinationId` を持つ別 Entity です。

TransportKind は registry から導出される closed set に属します。

```text
∀ d ∈ D : TransportKind(d) ∈ K
```

MVP では:

```text
K = { webhook }
```

```text
∀ d ∈ D : CreatedAtMs(d) ≤ UpdatedAtMs(d)
```

Destination は Group membership を必要としません。

```text
∃ d ∈ D : ¬∃ g ∈ G : (g, d) ∈ member
```

### Disable

Destination の disable は不可逆です。

```text
DisabledAtMs(d, t1) ≠ null
⇒ ∀ t2 > t1 : DisabledAtMs(d, t2) ≠ null
```

再 enable operation は存在しません。

Web UI / REST API の delete operation は physical deletion ではなく disable を意味します。

```text
DeleteDestination(d) ⇒ DisabledAtMs(d) := NowMs()
```

同じ配送対象を再び利用する場合は、新しい Destination を生成します。

```text
Disabled(d1) ∧ ReRegisterSameExternalTarget(d1) = d2
⇒ Id(d1) ≠ Id(d2)
```

physical delete / cascade delete は通常 operation として定義しません。

## 5. Group

```text
∀ g1, g2 ∈ G : Id(g1) = Id(g2) ⇒ g1 = g2
∀ g1, g2 ∈ G : Name(g1) = Name(g2) ⇒ g1 = g2
```

空 Group は正当です。

```text
∀ g ∈ G : |Members(g)| ≥ 0
```

membership pair は重複しません。

```text
∀ g ∈ G, d ∈ D : multiplicity(member, (g, d)) ≤ 1
```

```text
D ≠ ∅ ∧ G = ∅
```

も正当な状態です。

Disabled Destination が membership に残ることは許容しますが、新規 routing からは除外されます。

## 6. Message

```text
∀ m1, m2 ∈ M : Id(m1) = Id(m2) ⇒ m1 = m2
∀ m ∈ M : ActorId(m) ∈ A
∀ m ∈ M : ValidTarget(Target(m))
```

publish の成立条件:

```text
Publishable(m) ⇔ |Resolve(m)| ≥ 1
```

したがって disabled Destination への direct publish、空 Group、active member を持たない Group への publish は成立しません。

`content` の具体 schema は Domain property としません。各 Transport が Delivery 時に validation します。

### Idempotency

すべての Message は idempotency key を持ちます。

```text
∀ m ∈ M : IdempotencyKey(m) ≠ null
```

`idempotencyKey` は Actor 内で一意です。

```text
∀ m1, m2 ∈ M :
  IdempotencyKey(m1) = IdempotencyKey(m2)
  ⇒ m1 = m2
```

同じ key を持つ publish request は、request body の内容にかかわらず既存 Message を返します。

```text
ExistingMessageForKey(k) = m
⇒ Publish(request, k) = Reuse(m)
```

idempotency key は publish operation の identity であり、異なる operation に同じ key を再利用しないことは caller の責務です。

## 7. Delivery

```text
∀ l1, l2 ∈ L : Id(l1) = Id(l2) ⇒ l1 = l2
∀ l ∈ L : MessageId(l) ∈ M ∧ DestinationId(l) ∈ D
```

同一 Message / Destination pair に Delivery は高々 1 件です。

```text
∀ l1, l2 ∈ L :
  MessageId(l1) = MessageId(l2)
  ∧ DestinationId(l1) = DestinationId(l2)
  ⇒ l1 = l2
```

publish 時の fan-out を履歴として固定します。

```text
SuccessfulPublish(m)
⇒ { DestinationId(l) | l ∈ L ∧ MessageId(l) = Id(m) }
   = ResolveAtPublishTime(m)
```

```text
SuccessfulPublish(m) ∧ IsDestinationTarget(m)
⇒ |{ l ∈ L | MessageId(l) = Id(m) }| = 1
```

```text
SuccessfulPublish(m) ∧ Target(m) = Group(g)
⇒ |{ l ∈ L | MessageId(l) = Id(m) }|
   = |ActiveMembersAtPublishTime(g)|
```

```text
∀ l ∈ L : Attempts(l) ≥ 0
Terminal = { delivered, failed }
∀ l ∈ L : Status(l) ∈ Terminal ⇒ AutomaticRetry(l) = false
```

```text
∀ l ∈ L : Status(l) = delivered ⇔ DeliveredAtMs(l) ≠ null
∀ l ∈ L : CreatedAtMs(l) ≤ UpdatedAtMs(l)
```

Transport schema mismatch は Delivery 単位の failure になり得るため、同一 Message の Delivery 間で terminal outcome が異なることを許容します。

Destination が disable された時点で未完了の Delivery は permanent failure にします。

```text
Disabled(d) ∧ PendingOrRetryableDelivery(l, d)
⇒ Process(l) = failed(destination_disabled)
```

## 8. Group membership と履歴

```text
Deliveries(m, t > t_publish) = DeliveriesCreatedAtPublish(m)
```

Group membership や Destination の disable は、過去 Message の Delivery 集合を遡及変更しません。

## 9. 実装への対応

| Property | 主な保証箇所 |
|---|---|
| PublishTarget XOR | discriminated union / D1 `CHECK` |
| TransportKind closed set | implementation constants / registry-derived union / D1 `CHECK` |
| ID 型の取り違え防止 | Branded Type / negative type test |
| timestamp unit | `*AtMs` field naming / D1 `INTEGER` / Clock contract |
| Destination disable irreversible | Application transition / D1 state |
| disabled Destination routing exclusion | `PublishMessageInteractor` |
| Message idempotency | Application / D1 `UNIQUE (actor_id, idempotency_key)` |
| Delivery uniqueness | Application / D1 unique constraint |
| Group membership uniqueness | D1 composite primary key |
| empty / inactive Group publish rejection | `PublishMessageInteractor` |
| Group routing snapshot | publish 時の Delivery materialization |
| Transport schema validation | DeliveryTransport contract test |
