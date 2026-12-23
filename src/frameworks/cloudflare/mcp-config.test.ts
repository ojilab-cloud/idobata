import { describe, expect, it } from "vitest";
import { parseMcpConfig } from "./mcp-config";

describe("parseMcpConfig", () => {
  it("reads the resource, derives the authorization server, and splits hostnames", () => {
    const config = parseMcpConfig({
      MCP_RESOURCE: "https://broker.example/mcp",
      MCP_ALLOWED_HOSTNAMES: "broker.example,localhost,127.0.0.1,[::1]",
    });

    expect(config).toEqual({
      resource: "https://broker.example/mcp",
      authorizationServer: "https://broker.example",
      allowedHostnames: ["broker.example", "localhost", "127.0.0.1", "[::1]"],
    });
  });

  it("trims whitespace around hostnames", () => {
    const config = parseMcpConfig({
      MCP_RESOURCE: "https://broker.example/mcp",
      MCP_ALLOWED_HOSTNAMES: " broker.example , localhost ",
    });

    expect(config.allowedHostnames).toEqual(["broker.example", "localhost"]);
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["whitespace only", "   "],
  ])("rejects %s MCP_ALLOWED_HOSTNAMES", (_label, value) => {
    expect(() =>
      parseMcpConfig({
        MCP_RESOURCE: "https://broker.example/mcp",
        MCP_ALLOWED_HOSTNAMES: value,
      }),
    ).toThrow(/MCP_ALLOWED_HOSTNAMES/);
  });

  it.each([
    ["a leading comma", ",broker.example"],
    ["a trailing comma", "broker.example,"],
    ["a blank entry", "broker.example, ,localhost"],
  ])("rejects MCP_ALLOWED_HOSTNAMES with %s", (_label, value) => {
    expect(() =>
      parseMcpConfig({
        MCP_RESOURCE: "https://broker.example/mcp",
        MCP_ALLOWED_HOSTNAMES: value,
      }),
    ).toThrow(/MCP_ALLOWED_HOSTNAMES/);
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["not a URL", "broker.example/mcp"],
    ["not http(s)", "ftp://broker.example/mcp"],
  ])("rejects %s MCP_RESOURCE", (_label, value) => {
    expect(() =>
      parseMcpConfig({ MCP_RESOURCE: value, MCP_ALLOWED_HOSTNAMES: "broker.example" }),
    ).toThrow(/MCP_RESOURCE/);
  });

  it("returns a frozen hostname list so the allow-list cannot be mutated later", () => {
    const config = parseMcpConfig({
      MCP_RESOURCE: "https://broker.example/mcp",
      MCP_ALLOWED_HOSTNAMES: "broker.example",
    });

    expect(Object.isFrozen(config.allowedHostnames)).toBe(true);
  });
});
