import type { PagePosition } from "../../application/dto/pagination";
import { ExpectedError } from "../../domain/errors";
import { base64UrlToString, stringToBase64Url } from "./base64url";

/**
 * Rejection error of the CursorCodec decode contract. Defined here because
 * only this layer's contract mentions it: an opaque token is an
 * interface-adapter concern, not a domain concept.
 */
export class InvalidCursorError extends ExpectedError {
  override readonly name = "InvalidCursorError";
  readonly code = "invalid_cursor";
}

/**
 * Shared opaque cursor codec used by REST / Web / MCP list surfaces.
 * The token is base64url over a versioned JSON tuple; callers must not
 * depend on the representation.
 */
export interface CursorCodec<Id extends string> {
  /** Encodes a page position into an opaque, URL-safe token. Pure. */
  readonly encode: (position: PagePosition<Id>) => string;
  /**
   * Decodes a token back into a page position, validating shape and ID
   * format. Treat every token as untrusted client input.
   * @throws {InvalidCursorError} for anything not produced by encode.
   */
  readonly decode: (token: string) => PagePosition<Id>;
}

export function createCursorCodec<Id extends string>(asId: (raw: string) => Id): CursorCodec<Id> {
  return {
    encode: (position) =>
      stringToBase64Url(JSON.stringify({ v: 1, c: position.createdAtMs, i: position.id })),
    decode: (token) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(base64UrlToString(token));
      } catch {
        throw new InvalidCursorError("Malformed cursor token");
      }
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        (parsed as { readonly v?: unknown }).v !== 1
      ) {
        throw new InvalidCursorError("Unsupported cursor token");
      }
      const { c, i } = parsed as { readonly c?: unknown; readonly i?: unknown };
      if (typeof c !== "number" || !Number.isInteger(c) || typeof i !== "string") {
        throw new InvalidCursorError("Invalid cursor position");
      }
      try {
        return { createdAtMs: c, id: asId(i) };
      } catch {
        throw new InvalidCursorError("Cursor id does not match this resource");
      }
    },
  };
}
