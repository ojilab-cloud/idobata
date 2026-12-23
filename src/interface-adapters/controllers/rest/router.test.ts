import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import { NOOP_LOGGER } from "../../../application/ports/logger";
import type { ActorContext, BrokerScope } from "../../../application/security/actor-context";
import { createUseCases } from "../../../application/use-cases";
import { asActorID } from "../../../domain/entities/actor";
import { requestContext } from "../../../frameworks/http/request-context";
import { makeActor } from "../../../testing/builders";
import {
  FakeClock,
  FakeDeliveryQueue,
  FakeRepositories,
  repositoryDeps,
} from "../../../testing/fakes";
import type { AppEnv } from "../../shared/http-context";
import { createRestRouter } from "./router";

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function makeServiceActor(scopes?: readonly BrokerScope[]): ActorContext {
  return { ...makeActor(scopes), type: "service" };
}

function setup(
  actor: ActorContext | null = makeServiceActor(),
  repository = new FakeRepositories(),
) {
  const queue = new FakeDeliveryQueue();
  const clock = new FakeClock();
  const useCases = createUseCases({ ...repositoryDeps(repository), queue, clock });
  const app = new Hono<AppEnv>();
  app.use("*", requestContext({ loggerFor: () => NOOP_LOGGER, useCasesFor: () => useCases }));
  app.use("*", async (c, next) => {
    c.set("actor", actor);
    return next();
  });
  app.route("/api/v1", createRestRouter());
  return { app, repository, queue, clock };
}

async function registerDestination(app: Hono<AppEnv>, name = "dest") {
  const response = await app.request("/api/v1/destinations", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name,
      transport_kind: "webhook",
      config: { url: "https://example.invalid/hook" },
    }),
  });
  expect(response.status).toBe(201);
  return (await response.json()) as { id: string };
}

describe("REST /api/v1", () => {
  let ctx: ReturnType<typeof setup>;

  beforeEach(() => {
    ctx = setup();
  });

  it("returns 401 with error shape when unauthenticated", async () => {
    const { app } = setup(null);
    const response = await app.request("/api/v1/destinations");
    expect(response.status).toBe(401);
    const body = (await response.json()) as { error: { code: string; request_id: string } };
    expect(body.error.code).toBe("authentication_required");
    expect(body.error.request_id).toMatch(UUID_V4_RE);
  });

  it("rejects a human Access actor as a REST credential", async () => {
    const { app } = setup(makeActor());
    const response = await app.request("/api/v1/destinations");
    expect(response.status).toBe(403);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("service_auth_required");
  });

  it("sets X-Request-Id on success and error responses", async () => {
    const ok = await ctx.app.request("/api/v1/destinations");
    expect(ok.status).toBe(200);
    expect(ok.headers.get("X-Request-Id")).toMatch(UUID_V4_RE);

    const notFound = await ctx.app.request(
      "/api/v1/destinations/dst_01941f5c-7d3a-7b9a-8f36-1b16bbd6770f",
    );
    expect(notFound.status).toBe(404);
    expect(notFound.headers.get("X-Request-Id")).toMatch(UUID_V4_RE);
    const body = (await notFound.json()) as { error: { code: string; request_id: string } };
    expect(body.error.code).toBe("resource_not_found");
    expect(body.error.request_id).toBe(notFound.headers.get("X-Request-Id"));
  });

  it("registers a destination and never exposes config on read APIs", async () => {
    const created = await registerDestination(ctx.app);

    const read = await ctx.app.request(`/api/v1/destinations/${created.id}`);
    const body = (await read.json()) as Record<string, unknown>;
    expect(body["transport_kind"]).toBe("webhook");
    expect(body["created_at_ms"]).toBeTypeOf("number");
    expect(JSON.stringify(body)).not.toContain("example.invalid");
  });

  it("rejects an unknown transport_kind in the config union", async () => {
    const response = await ctx.app.request("/api/v1/destinations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "x", transport_kind: "email", config: {} }),
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("validation_failed");
  });

  it("publishes with a required Idempotency-Key and returns 202", async () => {
    const destination = await registerDestination(ctx.app);
    const publish = await ctx.app.request("/api/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "op-1" },
      body: JSON.stringify({
        target: { type: "destination", id: destination.id },
        message: { text: "hello" },
      }),
    });
    expect(publish.status).toBe(202);
    const body = (await publish.json()) as {
      message_id: string;
      delivery_ids: string[];
      status: string;
    };
    expect(body.status).toBe("accepted");
    expect(body.message_id).toMatch(/^msg_/);
    expect(body.delivery_ids).toHaveLength(1);
  });

  it("rejects publish without Idempotency-Key", async () => {
    const destination = await registerDestination(ctx.app);
    const publish = await ctx.app.request("/api/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        target: { type: "destination", id: destination.id },
        message: {},
      }),
    });
    expect(publish.status).toBe(400);
  });

  it("returns the same message for a duplicate Idempotency-Key", async () => {
    const destination = await registerDestination(ctx.app);
    function publish(body: unknown) {
      return ctx.app.request("/api/v1/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": "dup-key" },
        body: JSON.stringify(body),
      });
    }
    const first = (await (
      await publish({ target: { type: "destination", id: destination.id }, message: { n: 1 } })
    ).json()) as { message_id: string };
    const second = (await (
      await publish({ target: { type: "destination", id: destination.id }, message: { n: 2 } })
    ).json()) as { message_id: string };
    expect(second.message_id).toBe(first.message_id);
  });

  it("scopes duplicate Idempotency-Keys to the authenticated service Actor", async () => {
    const firstActor = makeServiceActor();
    const secondActor = { ...firstActor, id: asActorID(`act_${"B".repeat(43)}`) };
    const first = setup(firstActor);
    const second = setup(secondActor, first.repository);
    const destination = await registerDestination(first.app);

    async function publish(app: Hono<AppEnv>) {
      const response = await app.request("/api/v1/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": "shared-key" },
        body: JSON.stringify({
          target: { type: "destination", id: destination.id },
          message: { text: "same request from different Actors" },
        }),
      });
      expect(response.status).toBe(202);
      return (await response.json()) as { message_id: string; delivery_ids: string[] };
    }

    const firstResult = await publish(first.app);
    const secondResult = await publish(second.app);
    expect(firstResult.message_id).toMatch(/^msg_/);
    expect(secondResult.message_id).toMatch(/^msg_/);
    expect(secondResult.message_id).not.toBe(firstResult.message_id);
    expect(firstResult.delivery_ids).toHaveLength(1);
    expect(secondResult.delivery_ids).toHaveLength(1);
    expect(secondResult.delivery_ids[0]).not.toBe(firstResult.delivery_ids[0]);
    expect(await publish(first.app)).toEqual(firstResult);
    expect(await publish(second.app)).toEqual(secondResult);
    expect(first.queue.enqueued).toEqual(firstResult.delivery_ids);
    expect(second.queue.enqueued).toEqual(secondResult.delivery_ids);
  });

  it("maps DELETE /destinations/:id to disable, idempotently", async () => {
    const destination = await registerDestination(ctx.app);

    const first = await ctx.app.request(`/api/v1/destinations/${destination.id}`, {
      method: "DELETE",
    });
    expect(first.status).toBe(204);

    const read = await ctx.app.request(`/api/v1/destinations/${destination.id}`);
    const body = (await read.json()) as { disabled_at_ms: number | null };
    expect(body.disabled_at_ms).not.toBeNull();

    const second = await ctx.app.request(`/api/v1/destinations/${destination.id}`, {
      method: "DELETE",
    });
    expect(second.status).toBe(204);
  });

  it("paginates destinations with an opaque cursor", async () => {
    for (let index = 0; index < 3; index++) {
      await registerDestination(ctx.app, `d${index}`);
      ctx.clock.advance(1);
    }
    const page1 = (await (await ctx.app.request("/api/v1/destinations?limit=2")).json()) as {
      data: { id: string }[];
      page: { next_cursor: string | null; has_more: boolean };
    };
    expect(page1.data).toHaveLength(2);
    expect(page1.page.has_more).toBe(true);
    expect(page1.page.next_cursor).toMatch(/^[A-Za-z0-9_-]+$/);

    const page2 = (await (
      await ctx.app.request(`/api/v1/destinations?limit=2&cursor=${page1.page.next_cursor}`)
    ).json()) as {
      data: { id: string }[];
      page: { next_cursor: string | null; has_more: boolean };
    };
    expect(page2.data).toHaveLength(1);
    expect(page2.page.has_more).toBe(false);
    expect(page2.page.next_cursor).toBeNull();

    const ids = [...page1.data, ...page2.data].map((item) => item.id);
    expect(new Set(ids).size).toBe(3);
  });

  it("rejects invalid cursor and out-of-range limit", async () => {
    const badCursor = await ctx.app.request("/api/v1/destinations?cursor=%21%21%21bogus");
    expect(badCursor.status).toBe(400);
    const badCursorBody = (await badCursor.json()) as { error: { code: string } };
    expect(badCursorBody.error.code).toBe("invalid_cursor");

    const badLimit = await ctx.app.request("/api/v1/destinations?limit=101");
    expect(badLimit.status).toBe(400);
    const badLimitBody = (await badLimit.json()) as { error: { code: string } };
    expect(badLimitBody.error.code).toBe("invalid_page_limit");
  });

  it("returns 403 for a scope-less service actor", async () => {
    const { app } = setup(makeServiceActor([]));
    const response = await app.request("/api/v1/destinations");
    expect(response.status).toBe(403);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("authorization_failed");
  });

  it("manages and cursor-lists group membership, then publishes to the group", async () => {
    const destination = await registerDestination(ctx.app);
    const groupResponse = await ctx.app.request("/api/v1/groups", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "ops", description: "ops group" }),
    });
    expect(groupResponse.status).toBe(201);
    const group = (await groupResponse.json()) as { id: string };

    const add = await ctx.app.request(`/api/v1/groups/${group.id}/destinations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ destination_id: destination.id }),
    });
    expect(add.status).toBe(204);

    const members = (await (
      await ctx.app.request(`/api/v1/groups/${group.id}/destinations?limit=1`)
    ).json()) as {
      data: { id: string }[];
      page: { next_cursor: string | null; has_more: boolean };
    };
    expect(members.data.map((item) => item.id)).toEqual([destination.id]);
    expect(members.page.has_more).toBe(false);

    const publish = await ctx.app.request("/api/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "group-pub" },
      body: JSON.stringify({ target: { type: "group", id: group.id }, message: {} }),
    });
    expect(publish.status).toBe(202);

    expect(
      (
        await ctx.app.request(`/api/v1/groups/${group.id}/destinations/${destination.id}`, {
          method: "DELETE",
        })
      ).status,
    ).toBe(204);

    const emptyPublish = await ctx.app.request("/api/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "group-pub-2" },
      body: JSON.stringify({ target: { type: "group", id: group.id }, message: {} }),
    });
    expect(emptyPublish.status).toBe(422);
    expect(((await emptyPublish.json()) as { error: { code: string } }).error.code).toBe(
      "no_destination",
    );
  });

  it("lists messages and deliveries with epoch millisecond timestamps", async () => {
    const destination = await registerDestination(ctx.app);
    await ctx.app.request("/api/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "list-check" },
      body: JSON.stringify({
        target: { type: "destination", id: destination.id },
        message: { text: "x" },
      }),
    });

    const messages = (await (await ctx.app.request("/api/v1/messages")).json()) as {
      data: { created_at_ms: number; idempotency_key: string }[];
    };
    expect(messages.data).toHaveLength(1);
    expect(Number.isInteger(messages.data[0]!.created_at_ms)).toBe(true);

    const deliveries = (await (await ctx.app.request("/api/v1/deliveries")).json()) as {
      data: { status: string; delivered_at_ms: number | null }[];
    };
    expect(deliveries.data).toHaveLength(1);
    expect(deliveries.data[0]!.status).toBe("queued");
  });
});
