import type { Env } from "./env";

/**
 * MCP deployment configuration read from Worker vars. The values used to be
 * hardcoded to the production origin; keeping them in `wrangler.jsonc` lets
 * preview / staging deployments bind a different resource and host list
 * without a source change. Parsing fails loudly on missing or malformed
 * values so a misconfigured deployment never falls back to allowing every
 * host (the Host / Origin allow-list is the DNS-rebinding defence).
 */
export type McpConfig = {
  /** Protected Resource identifier the OAuth audience is bound to. */
  readonly resource: string;
  /** Authorization server advertised in Protected Resource Metadata. */
  readonly authorizationServer: string;
  /** Hostnames accepted in `Host` / `Origin` headers of MCP requests. */
  readonly allowedHostnames: readonly string[];
};

/** The subset of `Env` this module reads; `undefined` models an unset var. */
export type McpConfigEnv = {
  readonly [K in keyof Pick<Env, "MCP_RESOURCE" | "MCP_ALLOWED_HOSTNAMES">]?: Env[K] | undefined;
};

/**
 * Parses `MCP_RESOURCE` and `MCP_ALLOWED_HOSTNAMES` into an `McpConfig`.
 * `MCP_ALLOWED_HOSTNAMES` is comma-separated; entries are trimmed and blank
 * entries are rejected rather than skipped so a typo cannot silently narrow
 * or widen the list. The authorization server is the origin of the resource
 * URL, which is also the origin that serves the OAuth endpoints.
 *
 * @throws {Error} when either variable is missing, empty, or malformed.
 */
export function parseMcpConfig(env: McpConfigEnv): McpConfig {
  const resource = parseResource(env.MCP_RESOURCE);
  return {
    resource: resource.href,
    authorizationServer: resource.origin,
    allowedHostnames: parseAllowedHostnames(env.MCP_ALLOWED_HOSTNAMES),
  };
}

function parseResource(raw: string | undefined): URL {
  if (raw === undefined || raw.trim() === "") {
    throw new Error("MCP_RESOURCE must be set to the absolute MCP endpoint URL");
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`MCP_RESOURCE must be an absolute URL, got ${JSON.stringify(raw)}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`MCP_RESOURCE must use http(s), got ${JSON.stringify(raw)}`);
  }
  return url;
}

function parseAllowedHostnames(raw: string | undefined): readonly string[] {
  if (raw === undefined || raw.trim() === "") {
    throw new Error("MCP_ALLOWED_HOSTNAMES must list at least one hostname (comma-separated)");
  }
  const hostnames = raw.split(",").map((entry) => entry.trim());
  if (hostnames.some((hostname) => hostname === "")) {
    throw new Error(
      `MCP_ALLOWED_HOSTNAMES must not contain empty entries, got ${JSON.stringify(raw)}`,
    );
  }
  return Object.freeze(hostnames);
}
