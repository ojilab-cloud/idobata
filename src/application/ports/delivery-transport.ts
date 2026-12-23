import type { Delivery } from "../../domain/entities/delivery";
import type { Destination } from "../../domain/entities/destination";
import type { Message } from "../../domain/entities/message";
import type { TransportKind } from "../../transports/registry";

export type TransportDeliveryResult =
  | {
      readonly outcome: "delivered";
      readonly metadata?: Readonly<Record<string, unknown>>;
    }
  | {
      readonly outcome: "retry";
      readonly retryAfterSeconds?: number;
      readonly errorCode: string;
      readonly metadata?: Readonly<Record<string, unknown>>;
    }
  | {
      readonly outcome: "failed";
      readonly errorCode: string;
      readonly metadata?: Readonly<Record<string, unknown>>;
    };

/**
 * DeliveryTransport owns payload schema validation, protocol handling and
 * authentication for one TransportKind. Credentials are resolved internally
 * from the DestinationId; the Application never sees them.
 */
export interface DeliveryTransport {
  /** The TransportKind this adapter serves; the dispatcher keys on it. */
  readonly kind: TransportKind;
  /**
   * Performs one delivery attempt: resolves credentials/config internally,
   * validates the payload against its own schema, executes the protocol
   * exchange, and normalizes the result to delivered / retry / failed.
   * The result (including metadata and errorCode) must never carry
   * credentials or raw provider responses. Thrown exceptions are treated
   * by the caller as retryable `transport_error`.
   */
  readonly deliver: (input: {
    readonly destination: Destination;
    readonly message: Message;
    readonly delivery: Delivery;
  }) => Promise<TransportDeliveryResult>;
}

/**
 * Thin dispatcher registry: resolves the DeliveryTransport for a kind.
 * Returns null for kinds with no registered adapter.
 */
export interface TransportDispatcher {
  /** Pure lookup: the adapter registered for the kind, or null. */
  readonly resolve: (kind: TransportKind) => DeliveryTransport | null;
}

export function createTransportDispatcher(
  transports: readonly DeliveryTransport[],
): TransportDispatcher {
  const byKind = new Map(transports.map((transport) => [transport.kind, transport]));
  return {
    resolve: (kind) => byKind.get(kind) ?? null,
  };
}
