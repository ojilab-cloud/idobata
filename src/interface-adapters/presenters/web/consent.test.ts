import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { consentPage } from "./consent";
import { webText } from "./i18n/text";

describe("OAuth consent presentation", () => {
  it.each(["ja", "en"] as const)("renders %s with native dark controls only", async (locale) => {
    const text = webText(locale);
    const rendered = await consentPage({
      text,
      clientId: "https://client.example.com/metadata.json",
      redirectUri: "https://client.example.com/callback",
      scopes: ["messages:read"],
      handle: "opaque-handle",
    });
    const page = String(rendered);
    expect(page).toContain(`<html lang="${locale}">`);
    expect(page).toContain(text.t("consent.question"));
    expect(page).toContain('<meta name="color-scheme" content="dark">');
    expect(page).toContain('<meta name="viewport" content="width=device-width, initial-scale=1">');
    expect(page).toContain('method="post" action="/oauth/authorize"');
    expect(page).toContain('name="handle" value="opaque-handle"');
    expect(page).toContain("messages:read");
    expect(page).not.toMatch(/<style|<script|<link|style=/);
    const directory = process.env["UI_SNAPSHOT_DIR"];
    if (directory) {
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, `${locale}-consent.html`), page);
    }
  });

  it("escapes values in whole messages and hidden attributes", async () => {
    const rendered = await consentPage({
      text: webText("ja"),
      clientId: '<script>alert("client")</script>',
      redirectUri: '<img src=x onerror="alert(1)">',
      scopes: ["<scope>"],
      handle: '" autofocus onfocus="alert(1)',
    });
    const page = String(rendered);
    expect(page).not.toContain("<script>");
    expect(page).not.toContain("<img");
    expect(page).toContain("&lt;script&gt;");
    expect(page).toContain("&lt;scope&gt;");
    expect(page).toContain('value="&quot; autofocus onfocus=&quot;alert(1)"');
  });
});
