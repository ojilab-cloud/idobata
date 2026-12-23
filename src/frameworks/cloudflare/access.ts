/**
 * Cloudflare Access JWT verification (docs/infrastructure/security.md).
 *
 * Access is the authentication perimeter, owned by the infrastructure team.
 * Its production Zero Trust configuration is managed outside this repository.
 * This module only validates the forwarded assertion and
 * extracts the authenticated identity. Authorization stays in the broker.
 */

import { base64UrlToBytes } from "../../interface-adapters/shared/base64url";

export type AccessIdentity = {
  readonly issuer: string;
  readonly subject: string;
  readonly kind: "user" | "service";
};

type Jwk = {
  readonly kid: string;
  readonly kty: string;
  readonly alg?: string;
  readonly n: string;
  readonly e: string;
};

type AccessJwtPayload = {
  readonly iss?: string;
  readonly aud?: string | readonly string[];
  readonly iat?: number;
  readonly exp?: number;
  readonly nbf?: number;
  readonly sub?: string;
  readonly email?: string;
  readonly common_name?: string;
};

function decodeJson(segment: string): unknown {
  return JSON.parse(new TextDecoder().decode(base64UrlToBytes(segment)));
}

const KEY_CACHE_TTL_MS = 10 * 60 * 1000;

export interface AccessVerifier {
  /**
   * Validates the Cloudflare Access assertion on the request (signature,
   * issuer, audience, validity window) and extracts the authenticated
   * identity. Returns null — never throws — when the assertion is absent,
   * malformed, expired, or signed by an unknown key; the caller decides
   * how to reject. Performs no authorization.
   */
  readonly verify: (request: Request) => Promise<AccessIdentity | null>;
}

export function createAccessVerifier(options: {
  /** e.g. "example.cloudflareaccess.com" */
  readonly teamDomain: string;
  /** Access application AUD tag. */
  readonly aud: string;
  readonly fetchFn?: (input: string) => Promise<Response>;
  readonly nowMs?: () => number;
}): AccessVerifier {
  if (
    !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.cloudflareaccess\.com$/.test(options.teamDomain) ||
    !options.aud?.trim()
  )
    throw new Error("Invalid Access team domain or audience");
  const fetchFn = options.fetchFn ?? ((input: string) => fetch(input));
  const nowMs = options.nowMs ?? (() => Date.now());
  const issuer = `https://${options.teamDomain}`;

  let cachedKeys: readonly Jwk[] | null = null;
  let cachedAtMs = 0;
  // Imported CryptoKeys, invalidated together with the JWK set.
  const cryptoKeysByKid = new Map<string, Promise<CryptoKey>>();

  async function loadKeys(forceRefresh = false): Promise<readonly Jwk[]> {
    if (!forceRefresh && cachedKeys !== null && nowMs() - cachedAtMs < KEY_CACHE_TTL_MS) {
      return cachedKeys;
    }
    const response = await fetchFn(`${issuer}/cdn-cgi/access/certs`);
    if (!response.ok) {
      throw new Error("Failed to fetch Access signing keys");
    }
    const body = (await response.json()) as { readonly keys?: readonly Jwk[] };
    cachedKeys = body.keys ?? [];
    cachedAtMs = nowMs();
    cryptoKeysByKid.clear();
    return cachedKeys;
  }

  function importVerifyKey(jwk: Jwk): Promise<CryptoKey> {
    const existing = cryptoKeysByKid.get(jwk.kid);
    if (existing !== undefined) {
      return existing;
    }
    const imported = crypto.subtle.importKey(
      "jwk",
      { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    cryptoKeysByKid.set(jwk.kid, imported);
    return imported;
  }

  async function verifySignature(
    kid: string,
    signedData: Uint8Array,
    signature: Uint8Array,
  ): Promise<boolean> {
    let keys = await loadKeys();
    let jwk = keys.find((key) => key.kid === kid && key.kty === "RSA");
    if (jwk === undefined) {
      // Access signing keys can rotate while our cache is still fresh. One
      // forced refresh avoids rejecting a newly signed assertion for the
      // whole cache TTL. If the key is still unknown, fail closed.
      keys = await loadKeys(true);
      jwk = keys.find((key) => key.kid === kid && key.kty === "RSA");
      if (jwk === undefined) {
        return false;
      }
    }
    const cryptoKey = await importVerifyKey(jwk);
    return crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      cryptoKey,
      signature.buffer as ArrayBuffer,
      signedData.buffer as ArrayBuffer,
    );
  }

  return {
    verify: async (request) => {
      const token = request.headers.get("Cf-Access-Jwt-Assertion");
      if (token === null) {
        return null;
      }
      const segments = token.split(".");
      if (segments.length !== 3) {
        return null;
      }
      const [headerSegment, payloadSegment, signatureSegment] = segments as [
        string,
        string,
        string,
      ];
      let header: { readonly alg?: string; readonly kid?: string };
      let payload: AccessJwtPayload;
      try {
        header = decodeJson(headerSegment) as typeof header;
        payload = decodeJson(payloadSegment) as AccessJwtPayload;
      } catch {
        return null;
      }
      if (header.alg !== "RS256" || header.kid === undefined) {
        return null;
      }

      const signedData = new TextEncoder().encode(`${headerSegment}.${payloadSegment}`);
      let signatureValid: boolean;
      try {
        signatureValid = await verifySignature(
          header.kid,
          signedData,
          base64UrlToBytes(signatureSegment),
        );
      } catch {
        return null;
      }
      if (!signatureValid) {
        return null;
      }

      const nowSeconds = Math.floor(nowMs() / 1000);
      if (payload.iss !== issuer) {
        return null;
      }
      const audiences = typeof payload.aud === "string" ? [payload.aud] : (payload.aud ?? []);
      if (!audiences.includes(options.aud)) {
        return null;
      }
      if (
        typeof payload.iat !== "number" ||
        !Number.isSafeInteger(payload.iat) ||
        payload.iat > nowSeconds ||
        typeof payload.exp !== "number" ||
        !Number.isSafeInteger(payload.exp) ||
        payload.exp <= nowSeconds ||
        payload.exp - payload.iat > 86400
      ) {
        return null;
      }
      if (payload.nbf !== undefined && payload.nbf > nowSeconds) {
        return null;
      }

      // Service Token auth: Access sets common_name to the token client id.
      if (payload.common_name !== undefined && payload.common_name !== "") {
        return { issuer, subject: payload.common_name, kind: "service" };
      }
      if (payload.sub !== undefined && payload.sub !== "") {
        return { issuer, subject: payload.sub, kind: "user" };
      }
      return null;
    },
  };
}
