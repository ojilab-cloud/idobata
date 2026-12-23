import { beforeAll, describe, expect, it } from "vitest";
import { bytesToBase64Url, stringToBase64Url } from "../../interface-adapters/shared/base64url";
import { createAccessVerifier } from "./access";

const TEAM_DOMAIN = "example.cloudflareaccess.com";
const ISSUER = `https://${TEAM_DOMAIN}`;
const AUD = "aud-tag";
const NOW_MS = 1_700_000_000_000;

type SigningKey = {
  readonly kid: string;
  readonly privateKey: CryptoKey;
  readonly jwk: Readonly<Record<string, unknown>>;
};

async function generateSigningKey(kid: string): Promise<SigningKey> {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const exported = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  return {
    kid,
    privateKey: pair.privateKey,
    jwk: { kid, kty: "RSA", alg: "RS256", use: "sig", n: exported.n, e: exported.e },
  };
}

async function signToken(
  key: SigningKey,
  payload: Readonly<Record<string, unknown>>,
): Promise<string> {
  const header = stringToBase64Url(JSON.stringify({ alg: "RS256", kid: key.kid }));
  const body = stringToBase64Url(JSON.stringify(payload));
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key.privateKey,
    new TextEncoder().encode(`${header}.${body}`),
  );
  return `${header}.${body}.${bytesToBase64Url(new Uint8Array(signature))}`;
}

function userPayload(sub = "user@example.com"): Readonly<Record<string, unknown>> {
  return {
    iss: ISSUER,
    aud: AUD,
    sub,
    email: sub,
    iat: Math.floor(NOW_MS / 1000),
    exp: Math.floor(NOW_MS / 1000) + 300,
    nbf: Math.floor(NOW_MS / 1000) - 10,
  };
}

function requestWith(token: string): Request {
  return new Request("https://broker.test/", {
    headers: { "Cf-Access-Jwt-Assertion": token },
  });
}

/** JWKS endpoint fake: serves the current key list and counts fetches. */
function jwksEndpoint(initialKeys: readonly SigningKey[]) {
  let keys = initialKeys;
  let fetchCount = 0;
  return {
    rotateTo: (next: readonly SigningKey[]) => {
      keys = next;
    },
    fetchCount: () => fetchCount,
    fetchFn: (input: string): Promise<Response> => {
      fetchCount++;
      expect(input).toBe(`${ISSUER}/cdn-cgi/access/certs`);
      return Promise.resolve(Response.json({ keys: keys.map((key) => key.jwk) }));
    },
  };
}

let keyA: SigningKey;
let keyB: SigningKey;

beforeAll(async () => {
  [keyA, keyB] = await Promise.all([generateSigningKey("kid-a"), generateSigningKey("kid-b")]);
});

describe("Access verifier", () => {
  it("accepts an assertion signed by a cached key and maps sub to a user identity", async () => {
    const jwks = jwksEndpoint([keyA]);
    const verifier = createAccessVerifier({
      teamDomain: TEAM_DOMAIN,
      aud: AUD,
      fetchFn: jwks.fetchFn,
      nowMs: () => NOW_MS,
    });

    const identity = await verifier.verify(requestWith(await signToken(keyA, userPayload())));

    expect(identity).toEqual({ issuer: ISSUER, subject: "user@example.com", kind: "user" });
    expect(jwks.fetchCount()).toBe(1);
  });

  it("rejects incomplete configuration and overlong assertions", async () => {
    expect(() => createAccessVerifier({ teamDomain: "", aud: AUD })).toThrow();
    expect(() => createAccessVerifier({ teamDomain: TEAM_DOMAIN, aud: "" })).toThrow();
    const verifier = createAccessVerifier({
      teamDomain: TEAM_DOMAIN,
      aud: AUD,
      fetchFn: jwksEndpoint([keyA]).fetchFn,
      nowMs: () => NOW_MS,
    });
    for (const iat of [undefined, NOW_MS / 1000 - 86400, NOW_MS / 1000 + 1]) {
      expect(
        await verifier.verify(requestWith(await signToken(keyA, { ...userPayload(), iat }))),
      ).toBeNull();
    }
  });

  it("maps common_name to a service identity", async () => {
    const jwks = jwksEndpoint([keyA]);
    const verifier = createAccessVerifier({
      teamDomain: TEAM_DOMAIN,
      aud: AUD,
      fetchFn: jwks.fetchFn,
      nowMs: () => NOW_MS,
    });

    const identity = await verifier.verify(
      requestWith(await signToken(keyA, { ...userPayload(""), sub: "", common_name: "svc-1" })),
    );

    expect(identity).toEqual({ issuer: ISSUER, subject: "svc-1", kind: "service" });
  });

  it("refreshes the JWKS once when the kid is unknown to a fresh cache", async () => {
    const jwks = jwksEndpoint([keyA]);
    const verifier = createAccessVerifier({
      teamDomain: TEAM_DOMAIN,
      aud: AUD,
      fetchFn: jwks.fetchFn,
      nowMs: () => NOW_MS,
    });
    expect(await verifier.verify(requestWith(await signToken(keyA, userPayload())))).not.toBeNull();
    expect(jwks.fetchCount()).toBe(1);

    jwks.rotateTo([keyB]);
    const rotated = await verifier.verify(requestWith(await signToken(keyB, userPayload())));

    expect(rotated).toEqual({ issuer: ISSUER, subject: "user@example.com", kind: "user" });
    expect(jwks.fetchCount()).toBe(2);

    // The refreshed set is cached again: no further fetch for the new kid.
    await verifier.verify(requestWith(await signToken(keyB, userPayload())));
    expect(jwks.fetchCount()).toBe(2);
  });

  it("fails closed when the kid is still unknown after one refresh", async () => {
    const jwks = jwksEndpoint([keyA]);
    const verifier = createAccessVerifier({
      teamDomain: TEAM_DOMAIN,
      aud: AUD,
      fetchFn: jwks.fetchFn,
      nowMs: () => NOW_MS,
    });
    expect(await verifier.verify(requestWith(await signToken(keyA, userPayload())))).not.toBeNull();

    const rejected = await verifier.verify(requestWith(await signToken(keyB, userPayload())));

    expect(rejected).toBeNull();
    expect(jwks.fetchCount()).toBe(2);
  });

  it("rejects a valid signature with a foreign audience or an expired token", async () => {
    const jwks = jwksEndpoint([keyA]);
    const verifier = createAccessVerifier({
      teamDomain: TEAM_DOMAIN,
      aud: AUD,
      fetchFn: jwks.fetchFn,
      nowMs: () => NOW_MS,
    });

    expect(
      await verifier.verify(requestWith(await signToken(keyA, { ...userPayload(), aud: "other" }))),
    ).toBeNull();
    expect(
      await verifier.verify(
        requestWith(await signToken(keyA, { ...userPayload(), exp: Math.floor(NOW_MS / 1000) })),
      ),
    ).toBeNull();
  });

  it("returns null for a missing or malformed assertion without fetching keys", async () => {
    const jwks = jwksEndpoint([keyA]);
    const verifier = createAccessVerifier({
      teamDomain: TEAM_DOMAIN,
      aud: AUD,
      fetchFn: jwks.fetchFn,
      nowMs: () => NOW_MS,
    });

    expect(await verifier.verify(new Request("https://broker.test/"))).toBeNull();
    expect(await verifier.verify(requestWith("not.a.jwt.at.all"))).toBeNull();
    expect(await verifier.verify(requestWith("a.b"))).toBeNull();
    expect(jwks.fetchCount()).toBe(0);
  });
});
