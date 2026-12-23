import type {
  DeliveryTransport,
  TransportDeliveryResult,
} from "../../application/ports/delivery-transport";
import type { DestinationConfigSource } from "../../interface-adapters/gateways/destination-config-source";
import { KIND_NAME } from "./kind";
import { webhookConfigSchema, webhookContentSchema } from "./schema";

const REQUEST_TIMEOUT_MS = 10_000;
const RETRYABLE_STATUSES = new Set([408, 425, 429]);

type FetchFn = (input: string, init: RequestInit) => Promise<Response>;

function parseRetryAfterSeconds(response: Response, nowMs: number): number | undefined {
  const header = response.headers.get("Retry-After")?.trim();
  if (header === undefined || header === "") {
    return undefined;
  }

  if (/^\d+$/.test(header)) {
    const seconds = Number.parseInt(header, 10);
    return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : undefined;
  }

  const retryAtMs = Date.parse(header);
  if (!Number.isFinite(retryAtMs) || retryAtMs <= nowMs) {
    return undefined;
  }
  return Math.max(1, Math.ceil((retryAtMs - nowMs) / 1000));
}

/**
 * Webhook DeliveryTransport: POSTs the message content as JSON to the
 * configured URL. Credentials/URL come from the encrypted Destination
 * config and never leave this adapter; results are normalized without
 * raw provider response bodies.
 */
export function createWebhookTransport(deps: {
  readonly configSource: DestinationConfigSource;
  readonly fetchFn?: FetchFn;
  readonly nowMs?: () => number;
}): DeliveryTransport {
  const fetchFn: FetchFn = deps.fetchFn ?? ((input, init) => fetch(input, init));
  const nowMs = deps.nowMs ?? (() => Date.now());
  return {
    kind: KIND_NAME,
    deliver: async ({ destination, message, delivery }): Promise<TransportDeliveryResult> => {
      const rawConfig = await deps.configSource.load(destination.id, KIND_NAME);
      if (rawConfig === null) {
        return { outcome: "failed", errorCode: "config_missing" };
      }
      const config = webhookConfigSchema.safeParse(rawConfig);
      if (!config.success) {
        return { outcome: "failed", errorCode: "config_invalid" };
      }
      const content = webhookContentSchema.safeParse(message.content);
      if (!content.success) {
        return { outcome: "failed", errorCode: "content_schema_mismatch" };
      }

      let response: Response;
      try {
        response = await fetchFn(config.data.url, {
          method: "POST",
          redirect: "manual",
          headers: {
            "Content-Type": "application/json",
            // Stable identities let idempotency-aware receivers deduplicate.
            "X-Broker-Message-Id": message.id,
            "X-Broker-Delivery-Id": delivery.id,
          },
          body: JSON.stringify(content.data),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (error) {
        if (error instanceof DOMException && error.name === "TimeoutError") {
          return { outcome: "retry", errorCode: "timeout" };
        }
        return { outcome: "retry", errorCode: "network_error" };
      }

      const status = response.status;
      const metadata = { http_status: status } as const;
      if (status >= 200 && status < 300) {
        return { outcome: "delivered", metadata };
      }
      if (status >= 500 || RETRYABLE_STATUSES.has(status)) {
        const retryAfterSeconds = parseRetryAfterSeconds(response, nowMs());
        return {
          outcome: "retry",
          errorCode: `http_${status}`,
          ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
          metadata,
        };
      }
      return { outcome: "failed", errorCode: `http_${status}`, metadata };
    },
  };
}
