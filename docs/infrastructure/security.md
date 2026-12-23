# Security / Credential Isolation

idobata の主要な security goal は、**配送先 credential を caller から隔離し、caller に必要最小限の publish capability だけを与えること**です。

## Trust boundary

```mermaid
flowchart LR
    C[Caller<br/>MCP / Web / REST service] --> B[idobata]
    B -->|resolve| D[Destination]
    D -->|DestinationId| T[Transport Adapter]
    T --> P[(Infrastructure persistence<br/>encrypted config)]
    P --> T
    T --> E[External Destination]
```

caller は Destination の実 URL、API token、Authorization header 等を知りません。Domain / Application もこれらの secret-bearing configuration を保持しません。

## Arbitrary HTTP client にしない

publish API / MCP tool で caller に以下を指定させません。

```text
url
HTTP method
Authorization header
arbitrary static headers
provider token
```

caller が指定するのは原則として次だけです。

```text
target + message + idempotency key
```

Destination の登録・secret 更新は publish と分離した management use case とします。REST / Web Adapter は同じ management use case を利用します。

## Authentication ownership

認証を伴う配送では責務を次のように分けます。

| Concern | 所有者 |
|---|---|
| Bearer / OAuth / HMAC 等の認証手順 | Transport Adapter |
| token / refresh token / client secret 等の具体値 | Infrastructure persistence |
| どの credential を使うか | `DestinationId` で解決 |
| credential の暗号化・復号 | Infrastructure / Transport Adapter |

同一認証情報を複数 Destination で共有する実要件が出た場合のみ、将来 `Connection` 等の共有認証モデルを導入します。MVP では `DestinationId -> encrypted config` を維持します。

## Destination configuration encryption

MVP では URL / token / static headers / Transport-specific config を暗号化して Infrastructure persistence に保存します。Domain の `Destination` に config や config reference は持たせません。

暗号化は Cloudflare Workers の Web Crypto API を利用した **AES-256-GCM** とします。

保存 envelope:

```text
version
key_id
iv
ciphertext
```

要件:

- record ごとに cryptographically random な 96-bit IV を生成する
- `destination_id` と `transport_kind` を AAD として認証する
- encryption key を D1 / repository に保存せず Workers Secret から取得する
- `version` / `key_id` を保存し、将来の key rotation と envelope migration を可能にする
- secret-bearing config を Domain model / Application DTO / public read model に含めない
- application log に plaintext secret を出さない
- error message に URL query / token / header value を含めない
- 復号済み secret の lifetime / scope を Transport Adapter 内に限定する

## Ingress Authentication

Cloudflare Access / Zero Trust を共通の identity perimeter として利用します。ただし MCP、human Web UI、machine-to-machine REST では credential flow を分離します。

Access application / policy / Service Token / 組織の IdP 等の Zero Trust 設定は基盤側（設定は非公開）が所有します。以下は配備時に満たす必要がある認証構成です。個別環境の受入れ記録は非公開の運用台帳で管理します。

Production origin は利用者が配備先に合わせて設定します。

```mermaid
flowchart TB
    CHATGPT[ChatGPT] --> OAUTH[MCP OAuth 2.1]
    OAUTH --> HUMAN[Access + 組織の IdP]

    WEB[Browser Web UI] --> HUMAN
    SERVICE[REST Service /api/v1] --> ST[Access Service Token]

    HUMAN --> B[idobata]
    ST --> B

    B --> USER[ActorContext: user]
    B --> SVC[ActorContext: service]
```

### MCP / ChatGPT

ChatGPT からの Remote MCP 接続は OAuth 2.1 Authorization Code + PKCE (`S256`) を使用します。OAuth authorization server は idobata Worker 内の `@cloudflare/workers-oauth-provider` で実装します。

OAuth authorization 時の human identity authentication を Cloudflare Access + 組織の IdP に委譲します。

MCP Actor は ChatGPT ではなく Cloudflare Access が認証した human subject です。

初期 token policy:

```text
Authorization Code + PKCE S256
access token  = 15 minutes
refresh token = disabled
offline_access = disabled
```

OAuth resource / audience は MCP resource に固定して検証します。許可リストにある CIMD のみを使用し、DCR を提供しません。

### Web UI

Hono JSX + htmx Web UI は Cloudflare Access の interactive login を使用し、組織の IdP による identity を認証します。

Browser の Access application session を利用し、idobata は Access の JWT assertion を検証して human subject を `ActorContext(type = "user")` へ変換します。Web UI は `type = "user"` のみ受け付け、Service Token 由来の `type = "service"` は `403` で拒否します。

Access の署名鍵 (JWKS) は 10 分間 cache します。assertion の `kid` が cache 内に存在しない場合は鍵 rotation とみなして一度だけ JWKS を再取得し、それでも未知なら fail closed で拒否します。

Web UI の mutation は same-origin を前提とし、authorization は UI 表示制御ではなく Application boundary で必ず再確認します。

### Machine-to-machine REST

`/api/v1/*` への自動化・batch・外部 service request は Cloudflare Access Service Token を使用します。

```text
CF-Access-Client-Id
CF-Access-Client-Secret
```

Access の `Service Auth` policy で認証し、service identity を `ActorContext(type = "service")` へ変換します。REST は `type = "service"` のみ受け付け、human の Access session は `403` (`service_auth_required`) で拒否します。

MCP OAuth token や Web UI の browser session を programmatic REST credential として扱いません。

### Responsibility boundary

```text
Infrastructure (configuration is private)
  - Cloudflare Access application / policy
  - Organization IdP
  - Service Token lifecycle
  - Zero Trust configuration
  - Application hostname DNS records
  - Worker deployment / Workers Custom Domain binding
  - Deployment credentials / activation checks

Application (this repository)
  - MCP OAuth authorization server / token lifecycle
  - Access JWT validation
  - Access identity -> ActorId mapping
  - Actor -> broker scope mapping
  - application authorization
```

Cloudflare Access は **authentication**、idobata は **authorization** を担当します。Access を通過したことだけを根拠に全 operation を許可しません。

## ActorContext

Ingress ごとの authentication 結果は Application へ共通の `ActorContext` として渡します。

```ts
type ActorContext = {
  readonly id: ActorId;
  readonly type: "user" | "service" | "agent";
  readonly scopes: readonly string[];
};
```

現時点では MCP / Web human は `user`、M2M REST は `service` を使用します。

Application は OAuth token / Access session / Service Token 自体を扱いません。

## Authorization

- すべての MCP tool / Web mutation / REST route に明示的な authorization policy を持たせる。
- MCP annotation や Web UI の表示状態を authorization boundary とみなさない。
- read / manage / publish の capability を分離する。
- Destination credential を登録・更新する capability は通常の publish capability より強い権限として扱う。

## Observability / Redaction

Logging implementation は tslog v5 を使用し、production では structured JSON とします。詳細は [`../development/observability.md`](../development/observability.md) を参照してください。

各 inbound work item は broker-generated UUIDv4 `request_id` を持ちます。external caller supplied value を broker request ID として信用しません。

記録してよいもの:

- request_id
- MessageId / DeliveryId / DestinationId / ActorId
- actor type
- target type / target ID
- transport kind
- state transition
- attempts / retry delay / processing duration
- parameterized HTTP route
- allow-list した protocol-neutral diagnostic metadata

記録しないもの:

- secret-bearing URL / raw query string
- Authorization header
- Access Service Token secret
- API token
- refresh token
- raw / decrypted destination config
- provider raw response body containing unknown data

secret masking は tslog の mask 設定でも行いますが、masking を理由に secret-bearing object を積極的に log してはいけません。

Transport-specific raw error を caller へそのまま返しません。Application へは normalized error code と secret-redacted metadata のみ返します。

## 公開前の資格台帳と運用手順

以下は採用条件。実環境で未確認の項目は有効化しない。各条件は個別の証拠で確認する。アプリ側の資格は発行経路を含め最短の寿命を選び、上限は24時間とする。自動延長と固定資格による短期資格の発行を禁止する。アプリ repository の CI は本番資格を取得しない。共通 CD の配備資格は基盤側の非公開運用手順で管理し、アプリの認証、24時間上限、refresh 禁止とは分離する。

| 方向 | 発行元と実効寿命 | 停止・確認方法 |
|---|---|---|
| ブラウザ → Access | IdP と Cloudflare。双方の再認証間隔と Access の全セッションを24時間以内に制限。Worker は iat から exp まで最大24時間 | IdP と Access でセッション失効、MCP subject の許可も削除 |
| 自動処理 → REST | Cloudflare Service Token 自体と assertion の両方が対象。前者は Worker から確認できず、発行側の証跡がない限り利用不可 | Token を削除し policy と scope から外す。同一アカウントなら Service Bindings、外部なら発行元に応じ OIDC / WIF を評価 |
| MCP → Broker | 公開 CIMD、S256 と本人同意。Broker が15分の Access Token のみ発行 | MCP_CLIENTS_JSON から削除し Grant を失効。移行手順は docs/interfaces/mcp.md |
| Broker → Webhook | 宛先管理者が発行。固定 Bearer と URL userinfo は拒否。URL 自体が資格の場合、パスや query だけで寿命を検証できないため登録前に発行元と期限を確認し、固定 URL 資格を登録しない | 発行元で無効化し Destination を disable。HTTPS のみ、redirect は追従しない。旧 HTTP / Bearer 設定は配送失敗になるため切替前に棚卸しする |
| 共通 CD → Cloudflare | この repository は本番資格を持たず CI 成果物だけを生成する。配備資格の取得先、TTL、ローテーション、D1 migration と Worker 公開の権限分離は基盤側の共通 CD（設定は非公開）が管理する。GitHub に token を複製しない | 共通 CD の運用手順に従い Cloudflare で token を失効し、進行中の配備 run を取り消す。destination の限定条件と有効化前の実アカウント確認も共通 CD 側で管理する |

workers.dev と preview URL は無効。Custom Domain の Access 保護と直接到達不能を実際に確認する。
Worker コンテナ初期化時に ACCESS_TEAM_DOMAIN（単一の team 名と .cloudflareaccess.com）と空でない ACCESS_AUD が必要。
Web の変更操作は Origin 完全一致を要求する。ローカルの認証テストには pnpm test:d1 の模擬 IdP を使う。

### 閲覧・保存・削除

単一組織内で messages:read は全 Actor の本文、deliveries:read は全配送履歴を読める権限とする。
公開前に既定で全権限を得る人間の Access 対象を管理者に限定し、他の subject は明示的に絞る。
Actor 単位の冪等性は閲覧制御を兼ねない。別組織とデータを共有しない。

本文・履歴は全配送の終端から30日間保持する。未終端は削除せず滞留を調査する。
毎日、運用担当が D1 上で次の候補を読み取り、対象の ID・件数を照合する。cutoff は現在時刻から30日を引いた Unix ミリ秒。
空の配送集合は Message 作成時刻を基準にする。

```sql
SELECT m.id FROM messages m
WHERE m.created_at_ms < :cutoff AND NOT EXISTS (
  SELECT 1 FROM deliveries d WHERE d.message_id = m.id
    AND (d.status NOT IN ('delivered','failed') OR d.updated_at_ms >= :cutoff)
) ORDER BY m.created_at_ms, m.id LIMIT 100;
```

対象ごとに同一 D1 batch で ID を bind し deliveries、messages の順に削除する。
削除後は当該キーで再送できるため、送信元の再送期間も30日以内にする。監査には件数・実行時刻だけを残す。
復元時は期限切れ行の削除を再適用する。この手順は自動実行されない。

### 保存用鍵の切替

保存用 AES 鍵は認証資格と別管理する。新しい CONFIG_ENCRYPTION_KEY と未使用の CONFIG_ENCRYPTION_KEY_ID を用意し、
直前の鍵と ID を PREVIOUS_CONFIG_ENCRYPTION_KEY と PREVIOUS_CONFIG_ENCRYPTION_KEY_ID に設定して同時に切り替える。
新規書き込みは新鍵限定。旧 ID の読み取りを検証後、旧設定を安全な管理経路で再登録し、Group 参照と送信元を移す。
未完了配送がなくなってから旧 Destination を disable する。旧 ID の暗号文が残らないことを確認して旧鍵の binding を外す。
バックアップの復元期間中は復元専用の保管先に旧鍵を保持する。2世代以上の切替を重ねない。

### 受信機能の着手条件

受信は未実装。Endpoint ごとの不変 ID に発行元を結び、専用 Actor として扱う。Access 例外は受信 POST のみ。
入力は暫定 1 MiB を上限にストリームで計測し、超過時は 413。Takumi の実際の最大サイズ、署名方式、
署名鍵の有効期間・ローテーション・失効と Standard Webhooks 互換性は未確認。
24時間以内の失効を満たせない場合は採用を保留する。
