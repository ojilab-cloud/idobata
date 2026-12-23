import { describe, expect, it } from "vitest";
import { DELIVERY_STATUSES } from "../../../../domain/entities/delivery";
import { TRANSPORT_KINDS } from "../../../../transports/registry";
import { CATALOGS, type Catalog, type MessageKey } from "./messages";
import { webText } from "./text";
import { DELIVERY_STATUS, DESTINATION_STATE, ENTITY, FIELD, TRANSPORT_KIND } from "./vocabulary";

function contents(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value === "function") return [value("例")];
  if (typeof value === "object" && value !== null) return Object.values(value).flatMap(contents);
  return [];
}

describe("bilingual presentation catalog", () => {
  it("has no empty or padded translations", () => {
    for (const value of contents([
      CATALOGS,
      ENTITY,
      FIELD,
      DELIVERY_STATUS,
      DESTINATION_STATE,
      TRANSPORT_KIND,
    ])) {
      expect(value.trim()).toBe(value);
      expect(value).not.toBe("");
    }
  });

  it("contains no English placeholders or forbidden Japanese synonyms", () => {
    for (const key of Object.keys(CATALOGS.en) as MessageKey[]) {
      expect(contents(CATALOGS.ja[key])).not.toEqual(contents(CATALOGS.en[key]));
    }
    for (const term of Object.values(ENTITY)) {
      if (!("jaAvoid" in term)) continue;
      for (const avoid of term.jaAvoid) {
        for (const message of contents(CATALOGS.ja)) expect(message).not.toContain(avoid);
      }
    }
  });

  it("covers the domain unions in both languages", () => {
    expect(Object.keys(DELIVERY_STATUS).sort()).toEqual([...DELIVERY_STATUSES].sort());
    expect(Object.keys(TRANSPORT_KIND).sort()).toEqual([...TRANSPORT_KINDS].sort());
  });

  it("uses Intl with explicit UTC and leaves diagnostic values intact", () => {
    for (const locale of ["ja", "en"] as const) {
      const text = webText(locale);
      expect(text.dateTime(null)).toBe("—");
      expect(text.dateTime(1788235200000)).toContain("UTC");
      expect(text.number(1234)).toBe(new Intl.NumberFormat(locale).format(1234));
      expect(text.errorMessage("toString")).toBe(`${text.t("error.unexpected")} (toString)`);
      expect(text.errorMessage("conflict")).toContain(text.t("error.conflict"));
    }
  });
});

// Compile-time contracts are checked by pnpm typecheck, without runtime fallbacks.
function typeContracts() {
  const { skip: _skip, ...missing } = CATALOGS.ja;
  // @ts-expect-error Every whole message is required in each locale.
  const incomplete: Catalog = missing;
  const { failed: _failed, ...statuses } = DELIVERY_STATUS;
  // @ts-expect-error New domain states need an explicit bilingual term.
  const incompleteStatuses: typeof DELIVERY_STATUS = statuses;
  // @ts-expect-error Parameterized messages require their value.
  webText("ja").t("destination.heading");
  // @ts-expect-error Non-parameterized messages cannot accept values.
  webText("ja").t("skip", "extra");
  return [incomplete, incompleteStatuses];
}
void typeContracts;
