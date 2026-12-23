import type { DestinationId } from "../../domain/entities/destination";
import type { TransportKind } from "../../transports/registry";

/**
 * Infrastructure-internal source of decrypted Destination configuration.
 * Deliberately NOT an Application port: only Transport Adapters consume it,
 * and only at delivery time. Returns null for unknown or disabled
 * Destinations (disable destroys the encrypted config).
 */
export interface DestinationConfigSource {
  /**
   * Loads and decrypts the config for one Destination at delivery time.
   * Returns null for an unknown or disabled Destination (disable destroys
   * the ciphertext); the caller must treat null as a permanent failure.
   * @throws {Error} only on infrastructure errors (storage/crypto), never
   * for missing data.
   */
  readonly load: (
    destinationId: DestinationId,
    transportKind: TransportKind,
  ) => Promise<unknown | null>;
}
