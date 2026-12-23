import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import type { DeliveryQueueMessage } from "./delivery-queue";

export type Env = {
  readonly DB: D1Database;
  readonly DELIVERY_QUEUE: Queue<DeliveryQueueMessage>;
  readonly ASSETS: Fetcher;
  readonly OAUTH_KV_V2: KVNamespace;
  /** Injected by OAuthProvider into handler invocations. */
  readonly OAUTH_PROVIDER?: OAuthHelpers;
  readonly LOG_MODE?: string;
  /** Workers Secret: base64-encoded 32-byte AES-256-GCM key. */
  readonly CONFIG_ENCRYPTION_KEY: string;
  readonly CONFIG_ENCRYPTION_KEY_ID: string;
  readonly PREVIOUS_CONFIG_ENCRYPTION_KEY_ID?: string;
  readonly PREVIOUS_CONFIG_ENCRYPTION_KEY?: string;
  /** e.g. "example.cloudflareaccess.com" (owned by cloudflare-zero-trust IaC). */
  readonly ACCESS_TEAM_DOMAIN: string;
  /** Access application AUD tag for this Worker. */
  readonly ACCESS_AUD: string;
  /** Optional JSON: subject -> broker scopes, mainly for Service Tokens. */
  readonly ACTOR_SCOPES_JSON?: string;
  readonly MCP_CLIENTS_JSON?: string;
  /** Absolute MCP endpoint URL used as the OAuth resource / audience. */
  readonly MCP_RESOURCE?: string;
  /** Comma-separated hostnames accepted in MCP `Host` / `Origin` headers. */
  readonly MCP_ALLOWED_HOSTNAMES?: string;
};
