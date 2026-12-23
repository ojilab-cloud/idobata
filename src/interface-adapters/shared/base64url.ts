/**
 * Dependency-free base64 / base64url helpers shared across layers.
 * base64url output carries no padding; decoding accepts unpadded input.
 */

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

export function base64ToBytes(encoded: string): Uint8Array {
  return Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function base64UrlToBytes(encoded: string): Uint8Array {
  const padded = encoded.replaceAll("-", "+").replaceAll("_", "/");
  return base64ToBytes(padded + "=".repeat((4 - (padded.length % 4)) % 4));
}

export function stringToBase64Url(raw: string): string {
  return bytesToBase64Url(new TextEncoder().encode(raw));
}

export function base64UrlToString(encoded: string): string {
  return new TextDecoder().decode(base64UrlToBytes(encoded));
}
