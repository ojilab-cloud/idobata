import type { Child } from "hono/jsx";
import type { WebText } from "./i18n/text";

const NAV_ITEMS = [
  ["/destinations", "destination"],
  ["/groups", "group"],
  ["/messages", "message"],
  ["/deliveries", "delivery"],
] as const;
export type NavSection = (typeof NAV_ITEMS)[number][1];

export function Layout(props: {
  readonly title: string;
  readonly text: WebText;
  readonly returnTo: string;
  readonly section?: NavSection;
  readonly children: Child;
}) {
  const { text } = props;
  return (
    <html lang={text.locale}>
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="color-scheme" content="dark" />
        <title>{props.title} · idobata</title>
        <link rel="stylesheet" href="/static/app.css" />
        <script src="/static/htmx.min.js" defer />
      </head>
      <body>
        <a class="skip-link" href="#main-content">
          {text.t("skip")}
        </a>
        <div class="console-shell">
          <header class="sidebar">
            <a href="/" class="brand">
              idobata
            </a>
            <nav class="console-nav" aria-label={text.t("nav.label")}>
              {NAV_ITEMS.map(([href, key]) => (
                <a href={href} aria-current={props.section === key ? "page" : undefined}>
                  {text.noun(key, "many")}
                </a>
              ))}
            </nav>
            <form
              method="post"
              action="/locale"
              class="locale-switch"
              aria-label={text.t("locale.label")}
            >
              <input type="hidden" name="return_to" value={props.returnTo} />
              {(
                [
                  ["ja", "日本語"],
                  ["en", "English"],
                ] as const
              ).map(([locale, label]) => (
                <button
                  type="submit"
                  name="locale"
                  value={locale}
                  lang={locale}
                  aria-current={text.locale === locale ? "true" : undefined}
                >
                  {label}
                </button>
              ))}
            </form>
          </header>
          <main class="console-content" id="main-content" tabindex={-1}>
            {props.children}
          </main>
        </div>
      </body>
    </html>
  );
}

type ErrorProps = { readonly message: string; readonly requestId: string; readonly text: WebText };
export function ErrorPage(props: ErrorProps & { readonly returnTo: string }) {
  return (
    <Layout title={props.text.t("error.heading")} text={props.text} returnTo={props.returnTo}>
      <div class="error-panel" role="alert">
        <h1>{props.text.t("error.heading")}</h1>
        <p class="mt-2 text-sm">{props.message}</p>
        <p class="mt-2 text-xs text-slate-500">
          {props.text.field("requestId")}: {props.requestId}
        </p>
      </div>
    </Layout>
  );
}

export function ErrorFragment(props: ErrorProps) {
  return (
    <div class="error-panel" role="alert">
      {props.message}{" "}
      <span class="text-xs text-slate-500">
        ({props.text.field("requestId")}: {props.requestId})
      </span>
    </div>
  );
}
