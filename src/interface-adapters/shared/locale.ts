export const LOCALES = ["ja", "en"] as const;
export type Locale = (typeof LOCALES)[number];
export const DEFAULT_LOCALE: Locale = "en";
export const LOCALE_COOKIE = "__Host-locale";

export function asLocale(raw: unknown): Locale | null {
  return raw === "ja" || raw === "en" ? raw : null;
}

/** Bounded negotiation; untrusted preferences never prevent a response. */
export function negotiateLocale(headers: {
  readonly cookie?: string | undefined;
  readonly acceptLanguage?: string | undefined;
}): Locale {
  const cookie = headers.cookie
    ?.split(";")
    .find((part) => part.trim().startsWith(`${LOCALE_COOKIE}=`));
  const preferred = asLocale(cookie?.trim().slice(LOCALE_COOKIE.length + 1));
  if (preferred) return preferred;
  let selected: Locale = DEFAULT_LOCALE;
  let quality = 0;
  for (const entry of (headers.acceptLanguage ?? "").slice(0, 512).split(",").slice(0, 20)) {
    const match =
      /^\s*([a-z]+(?:-[a-z0-9]+)*)(?:\s*;\s*q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?\s*$/i.exec(entry);
    if (!match) continue;
    const locale = asLocale(match[1]?.split("-")[0]?.toLowerCase());
    const q = match[2] === undefined ? 1 : Number(match[2]);
    if (locale && q > quality) {
      selected = locale;
      quality = q;
    }
  }
  return selected;
}

export function localeCookie(locale: Locale): string {
  return `${LOCALE_COOKIE}=${locale}; Path=/; Max-Age=31536000; Secure; HttpOnly; SameSite=Lax`;
}

export function safeReturnPath(raw: unknown, origin: string): string {
  if (
    typeof raw !== "string" ||
    !raw.startsWith("/") ||
    raw.startsWith("//") ||
    raw.includes("\\") ||
    [...raw].some((char) => char.charCodeAt(0) <= 32 || char.charCodeAt(0) === 127)
  )
    return "/";
  try {
    const url = new URL(raw, origin);
    // Dot-segment normalization can turn /x/..//host into a network-path redirect.
    return url.origin === origin && !url.pathname.startsWith("//")
      ? url.pathname + url.search
      : "/";
  } catch {
    return "/";
  }
}
