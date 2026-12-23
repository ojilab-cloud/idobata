import { html } from "hono/html";
import type { WebText } from "./i18n/text";

// Native break opportunities prevent long client URLs overflowing narrow screens without CSS.
function breakable(message: string) {
  return html`${(message.match(/[\s\S]{1,16}/gu) ?? []).map((part) => html`${part}<wbr>`)}`;
}

/** No external resources or inline styles: the consent CSP remains default-src 'none'. */
export function consentPage(props: {
  readonly text: WebText;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly scopes: readonly string[];
  readonly handle: string;
}) {
  const { text } = props;
  return html`<!doctype html><html lang="${text.locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="dark"><title>${text.t("consent.title")} · idobata</title></head><body>
   <p>idobata</p>
   <h1>${text.t("consent.question")}</h1>
   <p>${breakable(text.t("consent.client", props.clientId))}</p><p>${breakable(text.t("consent.redirect", props.redirectUri))}</p><p>${text.t("consent.scope", props.scopes.join(" "))}</p>
   <form method="post" action="/oauth/authorize"><input type="hidden" name="handle" value="${props.handle}">
   <button name="decision" value="deny">${text.t("consent.deny")}</button><button name="decision" value="allow">${text.t("consent.allow")}</button></form></body></html>`;
}
