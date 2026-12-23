import { describe, expect, it } from "vitest";
import type { Delivery } from "../../domain/entities/delivery";
import type { Destination } from "../../domain/entities/destination";
import type { Message } from "../../domain/entities/message";
import { asIdempotencyKey } from "../../domain/entities/message";
import {
  makeActor,
  randomDeliveryId,
  randomDestinationId,
  randomMessageId,
} from "../../testing/builders";
import { createWebhookTransport } from "./adapter";

const destination: Destination = {
  id: randomDestinationId(),
  name: "dest",
  transportKind: "webhook",
  disabledAtMs: null,
  createdAtMs: 1,
  updatedAtMs: 1,
};

const message: Message = {
  id: randomMessageId(),
  actorId: makeActor().id,
  target: { type: "destination", destinationId: destination.id },
  content: { text: "hello" },
  idempotencyKey: asIdempotencyKey("key-1"),
  createdAtMs: 1,
};

const delivery: Delivery = {
  id: randomDeliveryId(),
  messageId: message.id,
  destinationId: destination.id,
  status: "delivering",
  attempts: 1,
  lastErrorCode: null,
  createdAtMs: 1,
  updatedAtMs: 1,
  deliveredAtMs: null,
};

type Recorded = { readonly url: string; readonly init: RequestInit };

function setup(options: {
  readonly config: unknown;
  readonly respond?: (recorded: Recorded) => Response | Promise<Response>;
  readonly messageContent?: unknown;
  readonly nowMs?: number;
}) {
  const calls: Recorded[] = [];
  const transport = createWebhookTransport({
    configSource: {
      load: async () => options.config,
    },
    fetchFn: async (url, init) => {
      const recorded = { url, init };
      calls.push(recorded);
      return options.respond !== undefined
        ? options.respond(recorded)
        : new Response("ok", { status: 200 });
    },
    ...(options.nowMs !== undefined ? { nowMs: () => options.nowMs as number } : {}),
  });
  const testMessage =
    options.messageContent !== undefined
      ? { ...message, content: options.messageContent }
      : message;
  return {
    transport,
    calls,
    deliver: () => transport.deliver({ destination, message: testMessage, delivery }),
  };
}

describe("webhook transport", () => {
  it("POSTs the content as JSON with broker identity headers", async () => {
    const { deliver, calls } = setup({ config: { url: "https://example.invalid/hook" } });
    const result = await deliver();

    expect(result).toEqual({ outcome: "delivered", metadata: { http_status: 200 } });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://example.invalid/hook");
    expect(calls[0]!.init.redirect).toBe("manual");
    expect(calls[0]!.init.method).toBe("POST");
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers["Content-Type"]).toBe("application/json");
    expect(headers["X-Broker-Message-Id"]).toBe(message.id);
    expect(headers["X-Broker-Delivery-Id"]).toBe(delivery.id);
    expect(headers["Authorization"]).toBeUndefined();
    expect(calls[0]!.init.body).toBe(JSON.stringify({ text: "hello" }));
  });

  it("refuses insecure URLs and legacy static credentials before sending", async () => {
    for (const config of [
      { url: "http://example.invalid" },
      { url: "https://user:pass@example.invalid" },
      { url: "https://example.invalid", bearer_token: "old" },
    ]) {
      const { deliver, calls } = setup({ config });
      expect(await deliver()).toEqual({ outcome: "failed", errorCode: "config_invalid" });
      expect(calls).toHaveLength(0);
    }
  });

  it("fails permanently when config is missing (disabled destination)", async () => {
    const { deliver, calls } = setup({ config: null });
    expect(await deliver()).toEqual({ outcome: "failed", errorCode: "config_missing" });
    expect(calls).toHaveLength(0);
  });

  it("fails permanently on invalid config without leaking values", async () => {
    const { deliver } = setup({ config: { url: "not-a-url" } });
    const result = await deliver();
    expect(result).toEqual({ outcome: "failed", errorCode: "config_invalid" });
    expect(JSON.stringify(result)).not.toContain("not-a-url");
  });

  it("fails permanently on content schema mismatch", async () => {
    const { deliver, calls } = setup({
      config: { url: "https://example.invalid/hook" },
      messageContent: "just a string",
    });
    expect(await deliver()).toEqual({ outcome: "failed", errorCode: "content_schema_mismatch" });
    expect(calls).toHaveLength(0);
  });

  it("maps 5xx to retry and honors Retry-After delta-seconds", async () => {
    const { deliver } = setup({
      config: { url: "https://example.invalid/hook" },
      respond: () => new Response("err", { status: 503, headers: { "Retry-After": "7" } }),
    });
    expect(await deliver()).toEqual({
      outcome: "retry",
      errorCode: "http_503",
      retryAfterSeconds: 7,
      metadata: { http_status: 503 },
    });
  });

  it("honors Retry-After HTTP-date", async () => {
    const nowMs = Date.UTC(2026, 8, 2, 8, 0, 0);
    const retryAt = new Date(nowMs + 9_000).toUTCString();
    const { deliver } = setup({
      config: { url: "https://example.invalid/hook" },
      nowMs,
      respond: () => new Response("err", { status: 503, headers: { "Retry-After": retryAt } }),
    });
    expect(await deliver()).toEqual({
      outcome: "retry",
      errorCode: "http_503",
      retryAfterSeconds: 9,
      metadata: { http_status: 503 },
    });
  });

  it("ignores malformed or past Retry-After values", async () => {
    const nowMs = Date.UTC(2026, 8, 2, 8, 0, 0);
    for (const retryAfter of ["bogus", new Date(nowMs - 10_000).toUTCString()]) {
      const { deliver } = setup({
        config: { url: "https://example.invalid/hook" },
        nowMs,
        respond: () => new Response("err", { status: 503, headers: { "Retry-After": retryAfter } }),
      });
      expect(await deliver()).toEqual({
        outcome: "retry",
        errorCode: "http_503",
        metadata: { http_status: 503 },
      });
    }
  });

  it("maps 429 to retry and 404 to permanent failure", async () => {
    const retry = setup({
      config: { url: "https://example.invalid/hook" },
      respond: () => new Response("err", { status: 429 }),
    });
    expect(await retry.deliver()).toEqual({
      outcome: "retry",
      errorCode: "http_429",
      metadata: { http_status: 429 },
    });

    const failed = setup({
      config: { url: "https://example.invalid/hook" },
      respond: () => new Response("err", { status: 404 }),
    });
    expect(await failed.deliver()).toEqual({
      outcome: "failed",
      errorCode: "http_404",
      metadata: { http_status: 404 },
    });
  });

  it("maps network errors to retry without leaking the url", async () => {
    const { deliver } = setup({
      config: { url: "https://secret-host.invalid/hook" },
      respond: () => {
        throw new TypeError("fetch failed");
      },
    });
    const result = await deliver();
    expect(result).toEqual({ outcome: "retry", errorCode: "network_error" });
    expect(JSON.stringify(result)).not.toContain("secret-host");
  });

  it("maps timeouts to retry", async () => {
    const { deliver } = setup({
      config: { url: "https://example.invalid/hook" },
      respond: () => {
        throw new DOMException("timed out", "TimeoutError");
      },
    });
    expect(await deliver()).toEqual({ outcome: "retry", errorCode: "timeout" });
  });
});
