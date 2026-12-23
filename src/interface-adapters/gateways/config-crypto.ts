import type { DestinationId } from "../../domain/entities/destination";
import type { TransportKind } from "../../transports/registry";
import { base64ToBytes, bytesToBase64 } from "../shared/base64url";

/**
 * AES-256-GCM authenticated encryption for Destination configuration
 * (docs/infrastructure/persistence.md, security.md).
 *
 * The stored envelope carries version / key_id / iv / ciphertext.
 * destination_id and transport_kind are bound as AAD so a ciphertext
 * cannot be re-attached to another Destination.
 */

const ENVELOPE_VERSION = 1;
const IV_BYTES = 12; // 96-bit IV, random per record

export interface ConfigCrypto {
  /**
   * Encrypts a JSON-serializable config into an opaque envelope string,
   * binding destinationId + transportKind as AAD. A fresh random IV makes
   * the output non-deterministic: never compare envelopes for equality.
   */
  readonly encrypt: (input: {
    readonly destinationId: DestinationId;
    readonly transportKind: TransportKind;
    readonly config: unknown;
  }) => Promise<string>;
  /**
   * Decrypts an envelope produced by encrypt and returns the original
   * config value.
   * @throws {Error} on a malformed envelope, an unknown version or key
   * id, or any AAD mismatch — a ciphertext copied to another Destination
   * or TransportKind never decrypts.
   */
  readonly decrypt: (input: {
    readonly destinationId: DestinationId;
    readonly transportKind: TransportKind;
    readonly envelopeJson: string;
  }) => Promise<unknown>;
}

/** Imports the base64-encoded 32-byte key from the Workers Secret. */
export async function importConfigKey(base64Key: string): Promise<CryptoKey> {
  const raw = base64ToBytes(base64Key);
  if (raw.byteLength !== 32) {
    throw new Error("CONFIG_ENCRYPTION_KEY must be a base64-encoded 32-byte key");
  }
  return crypto.subtle.importKey("raw", raw.buffer as ArrayBuffer, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

function aad(destinationId: DestinationId, transportKind: TransportKind): Uint8Array {
  return new TextEncoder().encode(`${destinationId}\0${transportKind}`);
}

export function createAesGcmConfigCrypto(deps: {
  readonly keyId: string;
  readonly key: CryptoKey;
  readonly previous?: { readonly keyId: string; readonly key: CryptoKey };
}): ConfigCrypto {
  return {
    encrypt: async ({ destinationId, transportKind, config }) => {
      const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
      const plaintext = new TextEncoder().encode(JSON.stringify(config));
      const ciphertext = await crypto.subtle.encrypt(
        {
          name: "AES-GCM",
          iv: iv.buffer as ArrayBuffer,
          additionalData: aad(destinationId, transportKind).buffer as ArrayBuffer,
        },
        deps.key,
        plaintext.buffer as ArrayBuffer,
      );
      return JSON.stringify({
        version: ENVELOPE_VERSION,
        key_id: deps.keyId,
        iv: bytesToBase64(iv),
        ciphertext: bytesToBase64(new Uint8Array(ciphertext)),
      });
    },
    decrypt: async ({ destinationId, transportKind, envelopeJson }) => {
      let envelope: {
        readonly version?: unknown;
        readonly key_id?: unknown;
        readonly iv?: unknown;
        readonly ciphertext?: unknown;
      };
      try {
        envelope = JSON.parse(envelopeJson) as typeof envelope;
      } catch {
        throw new Error("Malformed config envelope");
      }
      if (envelope.version !== ENVELOPE_VERSION) {
        throw new Error("Unsupported config envelope version");
      }
      const readKey =
        envelope.key_id === deps.keyId
          ? deps.key
          : deps.previous && envelope.key_id === deps.previous.keyId
            ? deps.previous.key
            : undefined;
      if (!readKey) {
        throw new Error("Unknown config encryption key id");
      }
      if (typeof envelope.iv !== "string" || typeof envelope.ciphertext !== "string") {
        throw new Error("Malformed config envelope");
      }
      const plaintext = await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: base64ToBytes(envelope.iv).buffer as ArrayBuffer,
          additionalData: aad(destinationId, transportKind).buffer as ArrayBuffer,
        },
        readKey,
        base64ToBytes(envelope.ciphertext).buffer as ArrayBuffer,
      );
      return JSON.parse(new TextDecoder().decode(plaintext)) as unknown;
    },
  };
}
