# Web UI

Web UI は利用者が設定した Production origin で提供する human-facing management interface です。

## Stack

```text
Hono
Hono JSX
htmx
Tailwind CSS
Vite
@cloudflare/vite-plugin
Cloudflare Workers
```

React / SolidJS 等の client-side application framework は使用しません。HTML は Worker 上で server-side render し、htmx が必要な部分更新だけを行います。

## Boundary

Web UI は REST API の browser client ではありません。

```mermaid
flowchart LR
    B[Browser] --> W[Web Controller]
    W --> APP[Application Use Case]
    APP --> P[Web Presenter]
    P --> HTML[HTML / Fragment]
```

REST Controller と Web Controller は同じ Application Use Case を利用しますが、互いを HTTP 経由で呼びません。

## Routing convention

human-facing Web route は `/api/v1` namespace を使用しません。

初期 route:

```text
/
/destinations
/destinations/:id
/groups
/groups/:id
/messages
/messages/:id
/deliveries
/deliveries/:id
```

mutation は HTML semantics に対応する HTTP method を利用します。

```text
POST   /locale
POST   /destinations
DELETE /destinations/:id
POST   /groups
POST   /groups/:id/destinations
DELETE /groups/:id/destinations/:destinationId
```

Web route は presentation concern であり、REST `/api/v1/...` path と一致させる必要はありません。

## Rendering

通常 navigation は complete HTML document を返します。htmx request には対象領域だけの HTML fragment を返します。

```text
HX-Request absent/false -> full document or redirect
HX-Request true         -> fragment
```

例:

```html
<button
  hx-delete="/destinations/dst_..."
  hx-target="#destination-dst_..."
  hx-swap="outerHTML"
>
  Delete
</button>
```

この操作は Web Controller から `DisableDestinationInteractor` を実行し、更新後の fragment を返します。physical delete は行いません。

## Language

表示言語は日本語と英語に対応します。リクエストごとに、有効な `__Host-locale` Cookie、`Accept-Language`、英語の順に選びます。`Accept-Language` は `ja` / `en` の地域サブタグと q 値を解釈し、最大 512 文字・20 エントリを処理します。無効な設定は無視します。

ナビゲーションの `日本語` / `English` ボタンは、同一オリジンの `POST /locale` で設定を保存し、安全な相対パスへ 303 で戻ります。Cookie は `Path=/; Max-Age=31536000; Secure; HttpOnly; SameSite=Lax` とし、`Domain` を付けません。言語変更時はページ全体を読み直すため、その後の htmx 部分更新にも同じ設定が適用されます。Cookie が利用できない場合はブラウザーの言語設定に従います。

用語の定義元は `src/interface-adapters/presenters/web/i18n/vocabulary.ts`、文全体の翻訳は同ディレクトリの `messages.ts` です。配信ステータス、トランスポート種別、エラーコードを追加するときは型検査で翻訳の追加も要求します。エラー画面にはコードに対応する文とリクエスト ID を表示し、内部のエラーメッセージは表示しません。

ID、利用者が入力した名前や内容、OAuth スコープ、診断用エラーコード、製品名は翻訳しません。数字と日時は `Intl` で表示し、日時のタイムゾーンは UTC に固定します。HTML の `lang` と `Content-Language` は表示言語に一致させ、レスポンスに `Vary: Cookie, Accept-Language, HX-Request` を付けます。

OAuth 同意画面も Cookie とブラウザーの言語設定に従います。言語切り替えボタンは置かず、`color-scheme` と `viewport` の meta 要素でブラウザー標準のダーク表示を使います。CSP と認可処理、プロトコル違反に対する平文エラーは変更しません。

## Pagination

Destination / Group / Message / Delivery の list page はすべて cursor pagination を使用します。

```text
/destinations?cursor=<opaque-token>
/groups?cursor=<opaque-token>
/messages?cursor=<opaque-token>
/deliveries?cursor=<opaque-token>
```

Web と REST は同じ cursor codec / Application pagination contract を利用します。

htmx では `next_cursor` を次 page/load-more request に渡し、server が次の fragment を render します。offset pagination は使用しません。

初期 policy:

```text
default limit = 50
maximum limit = 100
order = createdAtMs DESC, id DESC
```

## Time presentation

Domain / Application / D1 から受け取る timestamp は Unix epoch milliseconds です。

Web Presenter だけが `Intl.DateTimeFormat` で human-readable datetime へ format します。表示言語はリクエストの設定に従い、timezone は UTC に固定します。内部 model へ formatted string を戻しません。

HTML の `<time>` element 等を使う場合も source value は millisecond timestamp から生成します。

## Validation

Web form / query / cursor の runtime validation は Zod を利用します。validation 後に Application DTO / branded ID へ変換します。

validation error は full request では page、htmx request では form/error fragment として render します。

## Error presentation

Web UI は Application error を HTML に正規化し、provider raw error / stack / secret-bearing value を表示しません。

unexpected error page / fragment では debugging 用に broker-generated `request_id` を表示して構いません。

```text
Request ID: 550e8400-e29b-41d4-a716-446655440000
```

## Authentication

Web UI は Cloudflare Access + 組織の IdP の human session で保護します。

Access が認証した identity を Worker で検証し、`ActorContext(type = "user")` へ変換します。UI 上で scope に応じて操作を非表示にしても、実際の authorization は必ず Application boundary で再確認します。

## Forms / CSRF

Web UI の mutation は same-origin request を前提とし、Cloudflare Access session に加えて Origin / Sec-Fetch-Site 等を検証します。必要に応じて CSRF token を追加できる境界を保持します。

## JavaScript policy

client-side JavaScript は htmx と局所的な UI behavior に限定します。Domain / Application state の authoritative copy を browser に持たせません。

複雑な client-side interaction が実需として発生した場合にのみ、局所 component や別 frontend framework の導入を再検討します。
