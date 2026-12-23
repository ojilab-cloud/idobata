import { ExpectedError } from "../domain/errors";
import { KIND_NAME as WEBHOOK_KIND_NAME } from "./webhook/kind";

/**
 * Rejection of a transport kind outside the registry by asTransportKind.
 * Defined beside the registry contract that raises it.
 */
export class UnsupportedTransportError extends ExpectedError {
  override readonly name = "UnsupportedTransportError";
  readonly code = "unsupported_transport";
}

export const TRANSPORT_KINDS = [WEBHOOK_KIND_NAME] as const;

export type TransportKind = (typeof TRANSPORT_KINDS)[number];

function isTransportKind(raw: string): raw is TransportKind {
  return (TRANSPORT_KINDS as readonly string[]).includes(raw);
}

export function asTransportKind(raw: string): TransportKind {
  if (!isTransportKind(raw)) {
    throw new UnsupportedTransportError(`Unsupported transport kind: ${raw}`);
  }
  return raw;
}
