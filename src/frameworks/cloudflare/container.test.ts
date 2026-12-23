import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "./env";

const CURRENT_KEY = btoa("c".repeat(32));
const PREVIOUS_KEY = btoa("p".repeat(32));

function environment(overrides: Partial<Env> = {}): Env {
  return {
    // Container construction must not access external bindings.
    DB: {} as D1Database,
    DELIVERY_QUEUE: {} as Env["DELIVERY_QUEUE"],
    ASSETS: {} as Fetcher,
    OAUTH_KV_V2: {} as KVNamespace,
    CONFIG_ENCRYPTION_KEY: CURRENT_KEY,
    CONFIG_ENCRYPTION_KEY_ID: "current",
    ACCESS_TEAM_DOMAIN: "example.cloudflareaccess.com",
    ACCESS_AUD: "broker-audience",
    ...overrides,
  };
}

beforeEach(() => {
  // Each configuration must be checked without reusing the cached container.
  vi.resetModules();
});

describe("container configuration validation", () => {
  it.each([
    { name: "current key only", overrides: {} },
    {
      name: "current and previous keys",
      overrides: {
        PREVIOUS_CONFIG_ENCRYPTION_KEY_ID: "previous",
        PREVIOUS_CONFIG_ENCRYPTION_KEY: PREVIOUS_KEY,
      },
    },
  ])("initializes with $name", async ({ overrides }) => {
    const { getContainer } = await import("./container");
    const container = await getContainer(environment(overrides));

    expect(container.accessVerifier.verify).toBeTypeOf("function");
    expect(container.useCasesFor).toBeTypeOf("function");
  });

  it.each([
    {
      name: "identical current and previous IDs",
      overrides: {
        PREVIOUS_CONFIG_ENCRYPTION_KEY_ID: "current",
        PREVIOUS_CONFIG_ENCRYPTION_KEY: PREVIOUS_KEY,
      },
    },
    {
      name: "previous ID without a key",
      overrides: { PREVIOUS_CONFIG_ENCRYPTION_KEY_ID: "previous" },
    },
    {
      name: "previous key without an ID",
      overrides: { PREVIOUS_CONFIG_ENCRYPTION_KEY: PREVIOUS_KEY },
    },
    {
      name: "blank current ID",
      overrides: { CONFIG_ENCRYPTION_KEY_ID: "   " },
    },
    {
      name: "blank previous ID",
      overrides: {
        PREVIOUS_CONFIG_ENCRYPTION_KEY_ID: "   ",
        PREVIOUS_CONFIG_ENCRYPTION_KEY: PREVIOUS_KEY,
      },
    },
  ])("rejects $name", async ({ overrides }) => {
    const { getContainer } = await import("./container");

    await expect(getContainer(environment(overrides))).rejects.toThrow(
      "Invalid configuration key rotation settings",
    );
  });

  it.each([
    { name: "non-Access team domain", overrides: { ACCESS_TEAM_DOMAIN: "evil.example.com" } },
    { name: "empty audience", overrides: { ACCESS_AUD: "" } },
    { name: "blank audience", overrides: { ACCESS_AUD: "   " } },
  ])("rejects $name", async ({ overrides }) => {
    const { getContainer } = await import("./container");

    await expect(getContainer(environment(overrides))).rejects.toThrow(
      "Invalid Access team domain or audience",
    );
  });
});
