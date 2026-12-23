import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NOOP_LOGGER } from "../../../application/ports/logger";
import type { ActorContext } from "../../../application/security/actor-context";
import { createUseCases } from "../../../application/use-cases";
import { ExpectedError } from "../../../domain/errors";
import { requestContext } from "../../../frameworks/http/request-context";
import { makeActor, randomDeliveryId, uniqueIdempotencyKey } from "../../../testing/builders";
import {
  FakeClock,
  FakeDeliveryQueue,
  FakeRepositories,
  repositoryDeps,
} from "../../../testing/fakes";
import { webText } from "../../presenters/web/i18n/text";
import type { AppEnv } from "../../shared/http-context";
import { createWebIngressRouter } from "./ingress";

function setup(actor: ActorContext | null = makeActor()) {
  const repository = new FakeRepositories();
  const queue = new FakeDeliveryQueue();
  const clock = new FakeClock();
  const useCases = createUseCases({ ...repositoryDeps(repository), queue, clock });
  const app = new Hono<AppEnv>();
  app.use("*", requestContext({ loggerFor: () => NOOP_LOGGER, useCasesFor: () => useCases }));
  app.use("*", async (c, next) => {
    c.set("actor", actor);
    return next();
  });
  app.route("/", createWebIngressRouter());
  return { app, repository, useCases, clock };
}

async function registerViaForm(app: Hono<AppEnv>, name = "ops-hook") {
  const body = new URLSearchParams({
    name,
    url: "https://example.invalid/hook",
    bearer_token: "",
    transport_kind: "webhook",
  });
  const response = await app.request("/destinations", {
    method: "POST",
    headers: { Origin: "http://localhost", "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  expect(response.status).toBe(303);
}

describe("Web UI", () => {
  let ctx: ReturnType<typeof setup>;

  beforeEach(() => {
    ctx = setup();
  });

  it("negotiates and persists locale with a small same-origin full-page switch", async () => {
    const response = await ctx.app.request("/destinations?include_disabled=true", {
      headers: { "Accept-Language": "ja" },
    });
    const html = await response.text();
    expect(response.headers.get("Content-Language")).toBe("ja");
    expect(response.headers.get("Vary")).toContain("Cookie");
    expect(response.headers.get("Vary")).toContain("Accept-Language");
    expect(response.headers.get("Vary")).toContain("HX-Request");
    expect(html).toContain('<html lang="ja">');
    expect(html).toContain('<th scope="col">名前</th>');
    expect(html).toContain('action="/locale"');
    expect(html).toContain('name="return_to" value="/destinations?include_disabled=true"');
    expect(html).toContain('value="ja" lang="ja" aria-current="true"');
    expect(html).toContain('value="en" lang="en"');
    expect(html).toContain('href="/destinations" aria-current="page"');
    const overridden = await ctx.app.request("/groups", {
      headers: { Cookie: "__Host-locale=en", "Accept-Language": "ja" },
    });
    expect(await overridden.text()).toContain('<html lang="en">');
    for (const [locale, status] of [
      ["ja", 303],
      ["en", 303],
      ["fr", 400],
    ] as const) {
      const switched = await ctx.app.request("/locale", {
        method: "POST",
        headers: { Origin: "http://localhost", "Accept-Language": "ja" },
        body: new URLSearchParams({ locale, return_to: "/deliveries?cursor=abc" }),
      });
      expect(switched.status).toBe(status);
      if (status === 303) {
        expect(switched.headers.get("Location")).toBe("/deliveries?cursor=abc");
        expect(switched.headers.get("Set-Cookie")).toBe(
          `__Host-locale=${locale}; Path=/; Max-Age=31536000; Secure; HttpOnly; SameSite=Lax`,
        );
      } else {
        expect(switched.headers.get("Set-Cookie")).toBeNull();
        expect(await switched.text()).toContain("入力内容が正しくありません。");
      }
    }
  });

  it("does not make the language form an open redirect or a CSRF exception", async () => {
    for (const return_to of [
      "https://evil.test",
      "//evil.test",
      "/\\\\evil.test",
      "/\n/evil.test",
    ]) {
      const response = await ctx.app.request("/locale", {
        method: "POST",
        headers: { Origin: "http://localhost" },
        body: new URLSearchParams({ locale: "ja", return_to }),
      });
      expect(response.status).toBe(303);
      expect(response.headers.get("Location")).toBe("/");
    }
    for (const headers of [
      undefined,
      { Origin: "https://evil.test" },
      { Origin: "http://localhost", "Sec-Fetch-Site": "cross-site" },
    ]) {
      const response = await ctx.app.request("/locale", {
        method: "POST",
        ...(headers ? { headers } : {}),
        body: new URLSearchParams({ locale: "ja" }),
      });
      expect(response.status).toBe(403);
      expect(response.headers.get("Set-Cookie")).toBeNull();
    }
  });

  it("localizes htmx rows, pagination and mutation replacements without changing the protocol", async () => {
    await registerViaForm(ctx.app, "通知");
    const destination = [...ctx.repository.destinations.values()][0]!;
    const headers = {
      Cookie: "__Host-locale=ja",
      "Accept-Language": "en",
      "HX-Request": "true",
      Origin: "http://localhost",
    };
    const fragment = await ctx.app.request("/destinations", { headers });
    expect(fragment.headers.get("Content-Language")).toBe("ja");
    const html = await fragment.text();
    expect(html).not.toContain("<html");
    expect(html).toContain('data-label="名前"');
    expect(html).toContain(
      'hx-confirm="この配信先を恒久的に無効にしますか？ この操作は取り消せません。"',
    );
    expect(html).toContain('hx-swap-oob="true"');
    const disabled = await ctx.app.request(`/destinations/${destination.id}`, {
      method: "DELETE",
      headers,
    });
    expect(disabled.status).toBe(200);
    const row = await disabled.text();
    expect(row).toContain("に無効化");
    expect(row).not.toContain("disabled at");
    expect(row).not.toContain("hx-delete");
    expect(ctx.repository.destinationConfigs.has(destination.id)).toBe(false);
  });

  it("presents errors by code in the requested language, including htmx errors", async () => {
    for (const htmx of [false, true]) {
      const response = await ctx.app.request(
        "/destinations/dst_01941f5c-7d3a-7b9a-8f36-1b16bbd6770f",
        {
          headers: { "Accept-Language": "ja", ...(htmx ? { "HX-Request": "true" } : {}) },
        },
      );
      expect(response.status).toBe(404);
      expect(response.headers.get("Content-Language")).toBe("ja");
      const html = await response.text();
      expect(html).toContain("指定された項目が見つかりません。");
      expect(html).toContain("resource_not_found");
      expect(html).toContain("リクエスト ID");
      expect(html).not.toContain("Destination not found");
      expect(html.includes("<html")).toBe(!htmx);
    }
    const actor = makeActor();
    await ctx.useCases.createGroup.execute(actor, { name: "重複", description: null });
    const conflict = await ctx.app.request("/groups", {
      method: "POST",
      headers: { Origin: "http://localhost", "Accept-Language": "ja" },
      body: new URLSearchParams({ name: "重複" }),
    });
    expect(conflict.status).toBe(409);
    expect(await conflict.text()).toContain("この変更は既存の項目と競合します。");
  });

  it("does not expose internal prose for unexpected or unmapped errors", async () => {
    class UnmappedError extends ExpectedError {
      readonly code = "new_unmapped_code";
    }
    for (const error of [
      new Error("internal secret detail"),
      new UnmappedError("internal secret detail"),
    ]) {
      vi.spyOn(ctx.useCases.listDestinations, "execute").mockRejectedValue(error);
      for (const htmx of [false, true]) {
        const response = await ctx.app.request("/destinations", {
          headers: { "Accept-Language": "ja", ...(htmx ? { "HX-Request": "true" } : {}) },
        });
        expect(response.status).toBe(500);
        const html = await response.text();
        expect(html).toContain("予期しないエラーが発生しました。");
        expect(html).not.toContain("internal secret detail");
        expect(html).toContain("リクエスト ID");
        if (error instanceof ExpectedError) expect(html).toContain("new_unmapped_code");
      }
    }
  });

  it("has no untranslated UI text on Japanese pages or list fragments", async () => {
    await registerViaForm(ctx.app, "通知");
    const destination = [...ctx.repository.destinations.values()][0]!;
    const actor = makeActor();
    const group = await ctx.useCases.createGroup.execute(actor, {
      name: "運用",
      description: "担当者",
    });
    await ctx.useCases.addDestinationToGroup.execute(actor, group.id, destination.id);
    const idempotencyKey = uniqueIdempotencyKey();
    const published = await ctx.useCases.publishMessage.execute(actor, {
      target: { type: "destination", destinationId: destination.id },
      content: { text: "復旧しました" },
      idempotencyKey,
    });
    const delivery = [...ctx.repository.deliveries.values()][0]!;
    for (const status of [
      "pending",
      "queued",
      "delivering",
      "retrying",
      "delivered",
      "failed",
    ] as const) {
      const id = randomDeliveryId();
      ctx.repository.deliveries.set(id, { ...delivery, id, status, lastErrorCode: "http_503" });
    }
    const paths = [
      ["home", "/"],
      ["destinations", "/destinations"],
      ["destination", `/destinations/${destination.id}`],
      ["groups", "/groups"],
      ["group", `/groups/${group.id}`],
      ["messages", "/messages"],
      ["message", `/messages/${published.messageId}`],
      ["deliveries", "/deliveries"],
      ["delivery", `/deliveries/${delivery.id}`],
      ["error", "/destinations/invalid"],
    ] as const;
    const artifactDir = process.env["UI_SNAPSHOT_DIR"];
    if (artifactDir) await mkdir(artifactDir, { recursive: true });
    const check = (html: string) => {
      // User content and protocol identifiers are not translated; inspect text nodes and human-facing attributes only.
      const content = html
        .replace(/<pre\b[^>]*>[\s\S]*?<\/pre>/g, "")
        .replaceAll(idempotencyKey, "");
      const visible = [
        ...[...content.matchAll(/>([^<>]+)</g)].map((match) => match[1]!),
        ...[
          ...content.matchAll(/(?:aria-label|placeholder|title|hx-confirm|data-label)="([^"]*)"/g),
        ].map((match) => match[1]!),
      ]
        .join(" ")
        .replace(/https:\/\/example\.com\/hook/g, "")
        .replace(/(?:dst|grp|msg|del)_[a-z0-9-]+/g, "")
        .replace(/\b[a-f0-9]{8}-[a-f0-9-]{27,}\b/g, "")
        .replace(
          /resource_not_found|invalid_id|http_\d+|idobata|Webhook|UTC|English|REST|MCP|URL|ID/g,
          "",
        );
      expect(visible).not.toMatch(/[A-Za-z]{3,}/);
    };
    for (const [name, path] of paths) {
      const response = await ctx.app.request(path, { headers: { "Accept-Language": "ja" } });
      const html = await response.text();
      check(html);
      expect(html).toContain('<html lang="ja">');
      expect(html).toMatch(/<title>[^<]+ · idobata<\/title>/);
      expect(html).not.toContain("notification-broker");
      if (artifactDir) await writeFile(join(artifactDir, `ja-${name}.html`), html);
    }
    for (const path of ["destinations", "groups", "messages", "deliveries"]) {
      const html = await (
        await ctx.app.request(`/${path}`, {
          headers: { Cookie: "__Host-locale=ja", "HX-Request": "true" },
        })
      ).text();
      check(html);
      expect(html).not.toContain("<html");
      const empty = await (
        await setup().app.request(`/${path}`, { headers: { "Accept-Language": "ja" } })
      ).text();
      check(empty);
      if (artifactDir) await writeFile(join(artifactDir, `ja-empty-${path}.html`), empty);
    }
    const empty = setup();
    const emptyGroup = await empty.useCases.createGroup.execute(actor, {
      name: "空",
      description: null,
    });
    const html = await (
      await empty.app.request(`/groups/${emptyGroup.id}`, { headers: { "Accept-Language": "ja" } })
    ).text();
    check(html);
    expect(html).toContain('aria-label="配信先"');
    expect(html).toContain(webText("ja").t("group.registerFirst"));
    if (artifactDir) await writeFile(join(artifactDir, "ja-empty-group.html"), html);
  });

  it("returns 401 without an authenticated actor", async () => {
    const { app } = setup(null);
    const response = await app.request("/destinations");
    expect(response.status).toBe(401);
  });

  it("rejects a service identity on the human Web surface", async () => {
    const { app } = setup({ ...makeActor(), type: "service" });
    const response = await app.request("/destinations");
    expect(response.status).toBe(403);
  });

  it("requires an exact Origin for mutations even without Fetch Metadata", async () => {
    for (const headers of [
      new Headers(),
      new Headers({ Origin: "null" }),
      new Headers({ Origin: "https://other.example" }),
    ]) {
      expect((await ctx.app.request("/destinations", { method: "POST", headers })).status).toBe(
        403,
      );
    }
  });

  it("rejects cross-origin mutations", async () => {
    const response = await ctx.app.request("/destinations", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: "http://localhost",
        "Sec-Fetch-Site": "cross-site",
      },
      body: "name=x&url=https%3A%2F%2Fx.invalid&transport_kind=webhook",
    });
    expect(response.status).toBe(403);
  });

  it("renders the destinations page as a full HTML document", async () => {
    await registerViaForm(ctx.app);
    const response = await ctx.app.request("/destinations");
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("<html");
    expect(html).toContain("ops-hook");
    expect(html).toContain("htmx.min.js");
    // Secret config never reaches the page.
    expect(html).not.toContain("example.invalid");
  });

  it("exposes a skip link and identifies the current section on list and detail pages", async () => {
    await registerViaForm(ctx.app);
    const [destination] = [...ctx.repository.destinations.values()];
    for (const path of ["/destinations", `/destinations/${destination!.id}`]) {
      const html = await (await ctx.app.request(path)).text();
      expect(html).toContain('href="#main-content"');
      expect(html).toContain('id="main-content"');
      expect(html).toContain('aria-label="Main navigation"');
      expect(html).toContain('href="/destinations" aria-current="page"');
      expect(html.match(/aria-current="page"/g)).toHaveLength(1);
    }
  });

  it("keeps mobile field labels and scoped column headings on destination rows", async () => {
    await registerViaForm(ctx.app);
    const html = await (await ctx.app.request("/destinations")).text();
    for (const label of ["ID", "Name", "Transport", "State", "Created", "Actions"]) {
      expect(html).toContain(`<th scope="col">${label}</th>`);
      expect(html).toContain(`data-label="${label}"`);
    }
    expect(html).toContain('hx-swap="outerHTML"');
    expect(html).toContain(
      'hx-confirm="Disable this destination permanently? This cannot be undone."',
    );
  });

  it("formats timestamps as human-readable datetimes, not raw milliseconds", async () => {
    await registerViaForm(ctx.app);
    const html = await (await ctx.app.request("/destinations")).text();
    expect(html).toContain("UTC");
    expect(html).not.toContain("1788235200000");
  });

  it("returns a fragment (not a full document) for htmx list requests", async () => {
    await registerViaForm(ctx.app);
    const response = await ctx.app.request("/destinations", {
      headers: { Origin: "http://localhost", "HX-Request": "true" },
    });
    const html = await response.text();
    expect(html).not.toContain("<html");
    expect(html).toContain("ops-hook");
    expect(html).toContain("load-more-slot");
  });

  it("maps the delete button to disable and re-renders the row", async () => {
    await registerViaForm(ctx.app);
    const [destination] = [...ctx.repository.destinations.values()];

    const response = await ctx.app.request(`/destinations/${destination!.id}`, {
      method: "DELETE",
      headers: { Origin: "http://localhost", "HX-Request": "true" },
    });
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("disabled at");

    const stored = ctx.repository.destinations.get(destination!.id);
    expect(stored?.disabledAtMs).not.toBeNull();
    expect(ctx.repository.destinationConfigs.has(destination!.id)).toBe(false);
  });

  it("creates a group via form and shows active members on the detail page", async () => {
    await registerViaForm(ctx.app);
    const [destination] = [...ctx.repository.destinations.values()];

    const create = await ctx.app.request("/groups", {
      method: "POST",
      headers: { Origin: "http://localhost", "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ name: "ops", description: "team" }).toString(),
    });
    expect(create.status).toBe(303);
    const [group] = [...ctx.repository.groups.values()];

    const add = await ctx.app.request(`/groups/${group!.id}/destinations`, {
      method: "POST",
      headers: { Origin: "http://localhost", "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ destination_id: destination!.id }).toString(),
    });
    expect(add.status).toBe(303);

    const detail = await (await ctx.app.request(`/groups/${group!.id}`)).text();
    expect(detail).toContain("ops-hook");
    expect(detail).toContain("Members (active)");
  });

  it("keeps one page heading, dark defaults and essential navigation on every page", async () => {
    await registerViaForm(ctx.app);
    const destination = [...ctx.repository.destinations.values()][0]!;
    const actor = makeActor();
    const group = await ctx.useCases.createGroup.execute(actor, {
      name: "Operations",
      description: "On-call notifications",
    });
    await ctx.useCases.addDestinationToGroup.execute(actor, group.id, destination.id);
    const published = await ctx.useCases.publishMessage.execute(actor, {
      target: { type: "destination", destinationId: destination.id },
      content: { text: "Service restored", details: "x".repeat(180) },
      idempotencyKey: uniqueIdempotencyKey(),
    });
    const delivery = [...ctx.repository.deliveries.values()][0]!;
    for (const status of ["pending", "delivering", "retrying", "delivered", "failed"] as const) {
      // The presentation must keep every status readable in the dark palette.
      const id = randomDeliveryId();
      ctx.repository.deliveries.set(id, {
        ...delivery,
        id,
        status,
        attempts: 3,
        lastErrorCode: status === "failed" ? "destination_disabled" : null,
      });
    }
    const paths = [
      ["home", "/"],
      ["destinations", "/destinations"],
      ["destination", `/destinations/${destination.id}`],
      ["groups", "/groups"],
      ["group", `/groups/${group.id}`],
      ["messages", "/messages"],
      ["message", `/messages/${published.messageId}`],
      ["deliveries", "/deliveries"],
      ["delivery", `/deliveries/${delivery.id}`],
      ["error", "/destinations/dst_01941f5c-7d3a-7b9a-8f36-1b16bbd6770f"],
    ];
    const artifactDir = process.env["UI_SNAPSHOT_DIR"];
    if (artifactDir) await mkdir(artifactDir, { recursive: true });
    for (const [name, path] of paths) {
      const html = await (await ctx.app.request(path!)).text();
      expect(html.match(/<h1[ >]/g)).toHaveLength(1);
      expect(html).toContain('<meta name="color-scheme" content="dark"');
      expect(html).toContain("idobata");
      expect(html).toMatch(/<title>[^<]+ · idobata<\/title>/);
      expect(html).not.toContain("notification-broker");
      expect(html).toContain('aria-label="Main navigation"');
      for (const removed of [
        "OPERATOR CONSOLE",
        "Workspace",
        "topbar",
        "brand-mark",
        "End of list",
        "Follow each delivery",
      ]) {
        expect(html).not.toContain(removed);
      }
      if (artifactDir) await writeFile(join(artifactDir, `${name}.html`), html);
    }
    const empty = setup();
    for (const path of ["destinations", "groups", "messages", "deliveries"]) {
      const html = await (await empty.app.request(`/${path}`)).text();
      expect(html).toContain(`No ${path}.`);
      if (artifactDir) await writeFile(join(artifactDir, `empty-${path}.html`), html);
    }
    const emptyGroup = await empty.useCases.createGroup.execute(actor, {
      name: "Empty",
      description: null,
    });
    const emptyHtml = await (await empty.app.request(`/groups/${emptyGroup.id}`)).text();
    expect(emptyHtml).toContain('aria-label="Destination"');
    expect(emptyHtml).toContain("Register a destination");
    expect(emptyHtml).toContain("disabled");
    if (artifactDir) await writeFile(join(artifactDir, "empty-group.html"), emptyHtml);
  });

  it("shows the request id on error pages", async () => {
    const response = await ctx.app.request(
      "/destinations/dst_01941f5c-7d3a-7b9a-8f36-1b16bbd6770f",
    );
    expect(response.status).toBe(404);
    const html = await response.text();
    expect(html).toContain("Request ID:");
  });
});
