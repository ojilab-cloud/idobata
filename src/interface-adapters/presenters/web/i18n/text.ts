import type { Delivery } from "../../../../domain/entities/delivery";
import type { TransportKind } from "../../../../transports/registry";
import type { Locale } from "../../../shared/locale";
import { CATALOGS, type Catalog, errorKey, type MessageKey } from "./messages";
import { DELIVERY_STATUS, DESTINATION_STATE, ENTITY, FIELD, TRANSPORT_KIND } from "./vocabulary";

type Params<K extends MessageKey> = Catalog[K] extends (value: string) => string
  ? [value: string]
  : [];
export type WebText = ReturnType<typeof webText>;

export function webText(locale: Locale) {
  const catalog = CATALOGS[locale];
  const t = <K extends MessageKey>(key: K, ...args: Params<K>): string => {
    const message = catalog[key];
    return typeof message === "function" ? message(args[0] ?? "") : message;
  };
  const dateTime = new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
    timeZone: "UTC",
    timeZoneName: "short",
  });
  const numbers = new Intl.NumberFormat(locale);
  return {
    locale,
    t,
    noun: (key: keyof typeof ENTITY, count: "one" | "many" = "one") =>
      locale === "en" && count === "many" ? ENTITY[key].enPlural : ENTITY[key][locale],
    field: (key: keyof typeof FIELD) => FIELD[key][locale],
    deliveryStatus: (status: Delivery["status"]) => DELIVERY_STATUS[status][locale],
    destinationState: (state: keyof typeof DESTINATION_STATE) => DESTINATION_STATE[state][locale],
    transportKind: (kind: TransportKind) => TRANSPORT_KIND[kind][locale],
    errorMessage: (code: string) => `${t(errorKey(code))} (${code})`,
    dateTime: (ms: number | null) => (ms === null ? "—" : dateTime.format(ms)),
    number: (value: number) => numbers.format(value),
  } as const;
}
