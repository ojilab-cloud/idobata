import { describe, expect, it } from "vitest";
import { asLocale, localeCookie, negotiateLocale, safeReturnPath } from "./locale";

describe("locale negotiation", () => {
  it.each([
    [undefined, "en"],
    ["ja-JP,en;q=0.5", "ja"],
    ["en-US,ja;q=0.9", "en"],
    ["fr, ja;q=0.1", "ja"],
    ["ja;q=0", "en"],
    ["*", "en"],
    ["ja;q=garbage,en;q=0.5", "en"],
    ["ja;q=1.001,en", "en"],
    ["ja;q=-1", "en"],
    ["en;q=0.4,ja;q=0.9", "ja"],
    ["ja;q=0.9,en;q=0.9", "ja"],
    ["ja;q=.9", "en"],
    ["JA-jp", "ja"],
    ["ja;foo=bar", "en"],
    [`${"x".repeat(10000)},ja`, "en"],
    [`${"fr,".repeat(20)}ja`, "en"],
  ] as const)("negotiates %s as %s", (acceptLanguage, expected) => {
    expect(negotiateLocale({ acceptLanguage })).toBe(expected);
  });

  it("uses only an exact supported host cookie ahead of the browser preference", () => {
    for (const value of ["JA", "fr", "%6a%61", "ja=", ""]) {
      expect(negotiateLocale({ cookie: `__Host-locale=${value}`, acceptLanguage: "en" })).toBe(
        "en",
      );
    }
    expect(negotiateLocale({ cookie: "other=ja; __Host-locale=en", acceptLanguage: "ja" })).toBe(
      "en",
    );
    expect(negotiateLocale({ cookie: "locale=ja", acceptLanguage: "en" })).toBe("en");
    expect(negotiateLocale({ cookie: "__Host-locale=ja" })).toBe("ja");
    expect(asLocale("JA")).toBeNull();
    expect(asLocale(undefined)).toBeNull();
    expect(asLocale("ja")).toBe("ja");
  });

  it("creates a secure host-only preference with no identity data", () => {
    expect(localeCookie("ja")).toBe(
      "__Host-locale=ja; Path=/; Max-Age=31536000; Secure; HttpOnly; SameSite=Lax",
    );
    expect(localeCookie("en")).not.toContain("Domain");
  });
});

describe("locale redirect destination", () => {
  it.each([
    "https://evil.test/",
    "//evil.test",
    "/x/..//evil.test",
    "/%2e//evil.test",
    "/%2e%2e//evil.test",
    "/\\evil.test",
    "javascript:alert(1)",
    "/\n/evil.test",
    "/\t/evil.test",
    "/ hi",
    "",
    undefined,
    [],
    1,
  ])("rejects %s", (value) => {
    expect(safeReturnPath(value, "https://broker.test")).toBe("/");
  });
  it("preserves relative paths and queries, not fragments", () => {
    expect(safeReturnPath("/deliveries?cursor=abc#fragment", "https://broker.test")).toBe(
      "/deliveries?cursor=abc",
    );
    expect(safeReturnPath("/%2F%2Fevil.test", "https://broker.test")).toBe("/%2F%2Fevil.test");
  });
});
