import type { Context } from "hono";
import { Hono } from "hono";
import { z } from "zod";
import type { PagePosition } from "../../../application/dto/pagination";
import { asDeliveryID } from "../../../domain/entities/delivery";
import { asDestinationID } from "../../../domain/entities/destination";
import { asGroupID } from "../../../domain/entities/group";
import { asMessageID } from "../../../domain/entities/message";
import { ExpectedError } from "../../../domain/errors";
import {
  DeliveryRow,
  DeliveryStatus,
  DestinationRow,
  GroupRow,
  LoadMoreSlot,
  MessageRow,
  Table,
} from "../../presenters/web/components";
import { type WebText, webText } from "../../presenters/web/i18n/text";
import { ErrorFragment, ErrorPage, Layout } from "../../presenters/web/layout";
import type { CursorCodec } from "../../shared/cursor-codec";
import {
  deliveryCursorCodec,
  destinationCursorCodec,
  groupCursorCodec,
  messageCursorCodec,
} from "../../shared/cursors";
import { destinationConfigRequestSchema } from "../../shared/destination-config-request";
import { httpStatusForExpectedError } from "../../shared/error-status";
import type { AppEnv } from "../../shared/http-context";
import { actorOf } from "../../shared/http-context";
import { LOCALES, localeCookie, negotiateLocale, safeReturnPath } from "../../shared/locale";

type WebContext = Context<AppEnv>;

function localeOf(c: WebContext) {
  return negotiateLocale({
    cookie: c.req.header("Cookie"),
    acceptLanguage: c.req.header("Accept-Language"),
  });
}

function textOf(c: WebContext): WebText {
  return webText(localeOf(c));
}

function returnTo(c: WebContext): string {
  const url = new URL(c.req.url);
  return url.pathname + url.search;
}

function isHtmx(c: WebContext): boolean {
  return c.req.header("HX-Request") === "true";
}

function respondWebError(c: WebContext, error: unknown): Response | Promise<Response> {
  const requestId = c.get("requestId");
  const known = error instanceof ExpectedError;
  const text = textOf(c);
  const message = known
    ? text.errorMessage(error.code)
    : error instanceof z.ZodError
      ? text.t("error.invalidInput")
      : text.t("error.unexpected");
  const status = known
    ? httpStatusForExpectedError(error, c.get("log"))
    : error instanceof z.ZodError
      ? 400
      : 500;
  if (status === 500) {
    c.get("log").error("unexpected web error", {
      error_name: error instanceof Error ? error.name : typeof error,
    });
  }
  return isHtmx(c)
    ? c.html(<ErrorFragment text={text} message={message} requestId={requestId} />, status)
    : c.html(
        <ErrorPage text={text} returnTo={returnTo(c)} message={message} requestId={requestId} />,
        status,
      );
}

function decodeCursor<Id extends string>(
  c: WebContext,
  codec: CursorCodec<Id>,
): PagePosition<Id> | null {
  const cursor = c.req.query("cursor");
  return cursor !== undefined ? codec.decode(cursor) : null;
}

function nextHrefFor<Id extends string>(
  path: string,
  codec: CursorCodec<Id>,
  next: PagePosition<Id> | null,
  extraQuery = "",
): string | null {
  return next !== null ? `${path}?cursor=${codec.encode(next)}${extraQuery}` : null;
}

function ListFragment(props: {
  readonly text: WebText;
  readonly rows: unknown;
  readonly nextHref: string | null;
  readonly targetId: string;
}) {
  return (
    <>
      {props.rows}
      <LoadMoreSlot text={props.text} nextHref={props.nextHref} target={`#${props.targetId}`} oob />
    </>
  );
}

const registerFormSchema = z.object({
  name: z.string().min(1),
  url: z.string().min(1),
  bearer_token: z.literal("").optional(),
});

const groupFormSchema = z.object({
  name: z.string().min(1),
  description: z
    .string()
    .transform((value) => (value === "" ? null : value))
    .nullish(),
});

const memberFormSchema = z.object({
  destination_id: z.string().min(1),
});

/**
 * Human-facing Web UI (docs/interfaces/web.md): Hono JSX server-rendered
 * HTML progressively enhanced with htmx. Uses the same Application use
 * cases as REST/MCP (from the request context); never calls the REST API
 * over HTTP.
 */
export function createWebRouter(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.onError((error, c) => respondWebError(c, error));

  app.use("*", async (c, next) => {
    c.header("Content-Language", localeOf(c));
    const vary = new Set(
      (c.res.headers.get("Vary") ?? "")
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean),
    );
    for (const header of ["Cookie", "Accept-Language", "HX-Request"]) vary.add(header);
    c.header("Vary", [...vary].join(", "));
    await next();
  });

  app.use("*", async (c, next) => {
    if (c.get("actor") === null) {
      return c.text("Authentication required", 401);
    }
    // Same-origin enforcement for mutations, on top of the Access session.
    if (c.req.method !== "GET" && c.req.method !== "HEAD") {
      if (c.req.header("Origin") !== new URL(c.req.url).origin)
        return c.text("Invalid origin", 403);
      const secFetchSite = c.req.header("Sec-Fetch-Site");
      if (secFetchSite !== undefined && secFetchSite !== "same-origin" && secFetchSite !== "none") {
        return c.text("Cross-origin request rejected", 403);
      }
    }
    return next();
  });

  app.post("/locale", async (c) => {
    const form = z
      .object({ locale: z.enum(LOCALES), return_to: z.string().optional() })
      .parse(await c.req.parseBody());
    c.header("Set-Cookie", localeCookie(form.locale));
    return c.redirect(safeReturnPath(form.return_to, new URL(c.req.url).origin), 303);
  });

  app.get("/", (c) => {
    const text = textOf(c);
    return c.html(
      <Layout text={text} returnTo={returnTo(c)} title={text.t("home.title")}>
        <h1 class="text-xl font-semibold">idobata</h1>
        <p class="mt-2 text-sm text-slate-600">{text.t("home.description")}</p>
      </Layout>,
    );
  });

  // --- Destinations ------------------------------------------------------

  app.get("/destinations", async (c) => {
    const text = textOf(c);
    const includeDisabled = c.req.query("include_disabled") === "true";
    const page = await c.get("useCases").listDestinations.execute(actorOf(c), {
      after: decodeCursor(c, destinationCursorCodec),
      includeDisabled,
    });
    const nextHref = nextHrefFor(
      "/destinations",
      destinationCursorCodec,
      page.next,
      includeDisabled ? "&include_disabled=true" : "",
    );
    const rows = page.items.map((destination) => (
      <DestinationRow text={text} destination={destination} />
    ));
    if (isHtmx(c)) {
      return c.html(
        <ListFragment text={text} rows={rows} nextHref={nextHref} targetId="destination-rows" />,
      );
    }
    return c.html(
      <Layout
        text={text}
        returnTo={returnTo(c)}
        title={text.noun("destination", "many")}
        section="destination"
      >
        <div class="page-heading">
          <h1 class="text-xl font-semibold">{text.noun("destination", "many")}</h1>
          <a
            href={includeDisabled ? "/destinations" : "/destinations?include_disabled=true"}
            class="text-sm text-blue-700 hover:underline"
          >
            {text.t(includeDisabled ? "destinations.hideDisabled" : "destinations.showDisabled")}
          </a>
        </div>
        <form method="post" action="/destinations" class="mt-4">
          <h2 class="font-medium">{text.t("destinations.register")}</h2>
          <div class="form-grid">
            <label class="text-sm">
              {text.field("name")}
              <input name="name" required class="mt-1 w-full rounded border px-2 py-1" />
            </label>
            <label class="text-sm">
              {text.field("webhookUrl")}
              <input
                name="url"
                type="url"
                required
                placeholder="https://example.com/hook"
                class="mt-1 w-full rounded border px-2 py-1"
              />
            </label>
          </div>
          <input type="hidden" name="transport_kind" value="webhook" />
          <button type="submit" class="primary-button mt-3">
            {text.t("register")}
          </button>
        </form>
        <div class="mt-4">
          <Table
            headers={[
              text.field("id"),
              text.field("name"),
              text.field("transport"),
              text.field("state"),
              text.field("created"),
              text.field("actions"),
            ]}
            bodyId="destination-rows"
            emptyMessage={text.t("destinations.empty")}
            rows={rows}
          />
          <LoadMoreSlot text={text} nextHref={nextHref} target="#destination-rows" />
        </div>
      </Layout>,
    );
  });

  app.post("/destinations", async (c) => {
    const form = registerFormSchema.parse(await c.req.parseBody());
    const request = destinationConfigRequestSchema.parse({
      name: form.name,
      transport_kind: "webhook",
      config: {
        url: form.url,
      },
    });
    await c.get("useCases").registerDestination.execute(actorOf(c), {
      name: request.name,
      transportKind: request.transport_kind,
      config: request.config,
    });
    return c.redirect("/destinations", 303);
  });

  app.get("/destinations/:id", async (c) => {
    const text = textOf(c);
    const destination = await c
      .get("useCases")
      .getDestination.execute(actorOf(c), asDestinationID(c.req.param("id")));
    return c.html(
      <Layout text={text} returnTo={returnTo(c)} title={destination.name} section="destination">
        <h1 class="text-xl font-semibold">{text.t("destination.heading", destination.name)}</h1>
        <dl class="details mt-4">
          <dt class="font-medium">{text.field("id")}</dt>
          <dd class="font-mono text-xs">{destination.id}</dd>
          <dt class="font-medium">{text.field("transport")}</dt>
          <dd>{text.transportKind(destination.transportKind)}</dd>
          <dt class="font-medium">{text.field("state")}</dt>
          <dd>
            {destination.disabledAtMs === null
              ? text.destinationState("active")
              : text.t("destination.disabledAt", text.dateTime(destination.disabledAtMs))}
          </dd>
          <dt class="font-medium">{text.field("created")}</dt>
          <dd>{text.dateTime(destination.createdAtMs)}</dd>
          <dt class="font-medium">{text.field("updated")}</dt>
          <dd>{text.dateTime(destination.updatedAtMs)}</dd>
        </dl>
      </Layout>,
    );
  });

  app.delete("/destinations/:id", async (c) => {
    const destinationId = asDestinationID(c.req.param("id"));
    const useCases = c.get("useCases");
    await useCases.disableDestination.execute(actorOf(c), destinationId);
    const destination = await useCases.getDestination.execute(actorOf(c), destinationId);
    return c.html(<DestinationRow text={textOf(c)} destination={destination} />);
  });

  // --- Groups ------------------------------------------------------------

  app.get("/groups", async (c) => {
    const text = textOf(c);
    const page = await c.get("useCases").listGroups.execute(actorOf(c), {
      after: decodeCursor(c, groupCursorCodec),
    });
    const nextHref = nextHrefFor("/groups", groupCursorCodec, page.next);
    const rows = page.items.map((group) => <GroupRow text={text} group={group} />);
    if (isHtmx(c)) {
      return c.html(
        <ListFragment text={text} rows={rows} nextHref={nextHref} targetId="group-rows" />,
      );
    }
    return c.html(
      <Layout text={text} returnTo={returnTo(c)} title={text.noun("group", "many")} section="group">
        <h1 class="text-xl font-semibold">{text.noun("group", "many")}</h1>
        <form method="post" action="/groups" class="mt-4">
          <h2 class="font-medium">{text.t("groups.create")}</h2>
          <div class="form-grid">
            <label class="text-sm">
              {text.field("name")}
              <input name="name" required class="mt-1 w-full rounded border px-2 py-1" />
            </label>
            <label class="text-sm">
              {text.field("description")}
              <input name="description" class="mt-1 w-full rounded border px-2 py-1" />
            </label>
          </div>
          <button type="submit" class="primary-button mt-3">
            {text.t("create")}
          </button>
        </form>
        <div class="mt-4">
          <Table
            headers={[
              text.field("id"),
              text.field("name"),
              text.field("description"),
              text.field("created"),
            ]}
            bodyId="group-rows"
            emptyMessage={text.t("groups.empty")}
            rows={rows}
          />
          <LoadMoreSlot text={text} nextHref={nextHref} target="#group-rows" />
        </div>
      </Layout>,
    );
  });

  app.post("/groups", async (c) => {
    const form = groupFormSchema.parse(await c.req.parseBody());
    await c.get("useCases").createGroup.execute(actorOf(c), {
      name: form.name,
      description: form.description ?? null,
    });
    return c.redirect("/groups", 303);
  });

  app.get("/groups/:id", async (c) => {
    const text = textOf(c);
    const actor = actorOf(c);
    const useCases = c.get("useCases");
    const groupId = asGroupID(c.req.param("id"));
    const [group, destinations, members] = await Promise.all([
      useCases.getGroup.execute(actor, groupId),
      useCases.listDestinations.execute(actor, { after: null }),
      useCases.listGroupMembers.execute(actor, groupId, { after: null }),
    ]);
    return c.html(
      <Layout text={text} returnTo={returnTo(c)} title={group.name} section="group">
        <h1 class="text-xl font-semibold">{text.t("group.heading", group.name)}</h1>
        {group.description && <p class="mt-1 text-sm text-slate-600">{group.description}</p>}
        <div class="panel mt-4">
          <h2 class="font-medium">{text.t("group.addDestination")}</h2>
          <form
            method="post"
            action={`/groups/${group.id}/destinations`}
            class="member-form mt-2 flex gap-2"
          >
            <select
              name="destination_id"
              aria-label={text.noun("destination")}
              required
              disabled={destinations.items.length === 0}
              class="rounded border px-2 py-1 text-sm"
            >
              {destinations.items.map((destination) => (
                <option value={destination.id}>{destination.name}</option>
              ))}
            </select>
            <button type="submit" disabled={destinations.items.length === 0} class="primary-button">
              {text.t("add")}
            </button>
          </form>
          {destinations.items.length === 0 && (
            <p class="mt-2 text-sm">
              <a href="/destinations">{text.t("group.registerFirst")}</a>
            </p>
          )}
        </div>
        <div class="mt-4">
          <h2 class="font-medium">{text.t("group.members")}</h2>
          <ul id="member-list" class="mt-2 space-y-1">
            {members.items.length === 0 && (
              <li class="text-sm text-slate-500">{text.t("group.empty")}</li>
            )}
            {members.items.map((member) => (
              <li id={`member-${member.id}`} class="member-row">
                <span>
                  {member.name} <span class="font-mono text-xs text-slate-500">{member.id}</span>
                </span>
                <button
                  type="button"
                  class="danger-button"
                  hx-delete={`/groups/${group.id}/destinations/${member.id}`}
                  hx-target={`#member-${member.id}`}
                  hx-swap="outerHTML"
                >
                  {text.t("remove")}
                </button>
              </li>
            ))}
          </ul>
        </div>
      </Layout>,
    );
  });

  app.post("/groups/:id/destinations", async (c) => {
    const form = memberFormSchema.parse(await c.req.parseBody());
    const groupId = asGroupID(c.req.param("id"));
    await c
      .get("useCases")
      .addDestinationToGroup.execute(actorOf(c), groupId, asDestinationID(form.destination_id));
    return c.redirect(`/groups/${groupId}`, 303);
  });

  app.delete("/groups/:id/destinations/:destinationId", async (c) => {
    await c
      .get("useCases")
      .removeDestinationFromGroup.execute(
        actorOf(c),
        asGroupID(c.req.param("id")),
        asDestinationID(c.req.param("destinationId")),
      );
    return c.body(null, 200);
  });

  // --- Messages ----------------------------------------------------------

  app.get("/messages", async (c) => {
    const text = textOf(c);
    const page = await c.get("useCases").listMessages.execute(actorOf(c), {
      after: decodeCursor(c, messageCursorCodec),
    });
    const nextHref = nextHrefFor("/messages", messageCursorCodec, page.next);
    const rows = page.items.map((message) => <MessageRow text={text} message={message} />);
    if (isHtmx(c)) {
      return c.html(
        <ListFragment text={text} rows={rows} nextHref={nextHref} targetId="message-rows" />,
      );
    }
    return c.html(
      <Layout
        text={text}
        returnTo={returnTo(c)}
        title={text.noun("message", "many")}
        section="message"
      >
        <h1 class="text-xl font-semibold">{text.noun("message", "many")}</h1>
        <div class="mt-4">
          <Table
            headers={[text.field("id"), text.field("target"), text.field("created")]}
            bodyId="message-rows"
            emptyMessage={text.t("messages.empty")}
            rows={rows}
          />
          <LoadMoreSlot text={text} nextHref={nextHref} target="#message-rows" />
        </div>
      </Layout>,
    );
  });

  app.get("/messages/:id", async (c) => {
    const text = textOf(c);
    const message = await c
      .get("useCases")
      .getMessage.execute(actorOf(c), asMessageID(c.req.param("id")));
    return c.html(
      <Layout text={text} returnTo={returnTo(c)} title={message.id} section="message">
        <h1 class="text-xl font-semibold">{text.noun("message")}</h1>
        <dl class="details mt-4">
          <dt class="font-medium">{text.field("id")}</dt>
          <dd class="font-mono text-xs">{message.id}</dd>
          <dt class="font-medium">{text.field("target")}</dt>
          <dd class="font-mono text-xs">
            {message.target.type === "destination"
              ? message.target.destinationId
              : message.target.groupId}
          </dd>
          <dt class="font-medium">{text.field("idempotencyKey")}</dt>
          <dd class="font-mono text-xs">{message.idempotencyKey}</dd>
          <dt class="font-medium">{text.field("created")}</dt>
          <dd>{text.dateTime(message.createdAtMs)}</dd>
        </dl>
        <h2 class="mt-4 font-medium">{text.field("content")}</h2>
        <pre class="mt-2 overflow-x-auto text-xs">{JSON.stringify(message.content, null, 2)}</pre>
      </Layout>,
    );
  });

  // --- Deliveries --------------------------------------------------------

  app.get("/deliveries", async (c) => {
    const text = textOf(c);
    const page = await c.get("useCases").listDeliveries.execute(actorOf(c), {
      after: decodeCursor(c, deliveryCursorCodec),
    });
    const nextHref = nextHrefFor("/deliveries", deliveryCursorCodec, page.next);
    const rows = page.items.map((delivery) => <DeliveryRow text={text} delivery={delivery} />);
    if (isHtmx(c)) {
      return c.html(
        <ListFragment text={text} rows={rows} nextHref={nextHref} targetId="delivery-rows" />,
      );
    }
    return c.html(
      <Layout
        text={text}
        returnTo={returnTo(c)}
        title={text.noun("delivery", "many")}
        section="delivery"
      >
        <h1 class="text-xl font-semibold">{text.noun("delivery", "many")}</h1>
        <p class="delivery-note">{text.t("deliveries.note")}</p>
        <div class="mt-4">
          <Table
            headers={[
              text.field("id"),
              text.field("status"),
              text.field("attempts"),
              text.field("lastError"),
              text.field("created"),
              text.field("delivered"),
            ]}
            bodyId="delivery-rows"
            emptyMessage={text.t("deliveries.empty")}
            rows={rows}
          />
          <LoadMoreSlot text={text} nextHref={nextHref} target="#delivery-rows" />
        </div>
      </Layout>,
    );
  });

  app.get("/deliveries/:id", async (c) => {
    const text = textOf(c);
    const delivery = await c
      .get("useCases")
      .getDelivery.execute(actorOf(c), asDeliveryID(c.req.param("id")));
    return c.html(
      <Layout text={text} returnTo={returnTo(c)} title={delivery.id} section="delivery">
        <h1 class="text-xl font-semibold">{text.noun("delivery")}</h1>
        <dl class="details mt-4">
          <dt class="font-medium">{text.field("id")}</dt>
          <dd class="font-mono text-xs">{delivery.id}</dd>
          <dt class="font-medium">{text.noun("message")}</dt>
          <dd>
            <a href={`/messages/${delivery.messageId}`} class="font-mono text-xs text-blue-700">
              {delivery.messageId}
            </a>
          </dd>
          <dt class="font-medium">{text.noun("destination")}</dt>
          <dd>
            <a
              href={`/destinations/${delivery.destinationId}`}
              class="font-mono text-xs text-blue-700"
            >
              {delivery.destinationId}
            </a>
          </dd>
          <dt class="font-medium">{text.field("status")}</dt>
          <dd>
            <DeliveryStatus text={text} status={delivery.status} />
          </dd>
          <dt class="font-medium">{text.field("attempts")}</dt>
          <dd>{text.number(delivery.attempts)}</dd>
          <dt class="font-medium">{text.field("lastError")}</dt>
          <dd>{delivery.lastErrorCode ?? "—"}</dd>
          <dt class="font-medium">{text.field("created")}</dt>
          <dd>{text.dateTime(delivery.createdAtMs)}</dd>
          <dt class="font-medium">{text.field("delivered")}</dt>
          <dd>{text.dateTime(delivery.deliveredAtMs)}</dd>
        </dl>
      </Layout>,
    );
  });

  return app;
}
