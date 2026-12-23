import { describe, expect, it } from "vitest";
import { randomDestinationId } from "../../testing/builders";
import { createAesGcmConfigCrypto, importConfigKey } from "./config-crypto";

const keyBase64 = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));

async function setup() {
  const key = await importConfigKey(keyBase64);
  return createAesGcmConfigCrypto({ keyId: "k1", key });
}

describe("AES-256-GCM config crypto", () => {
  it("reads the previous key during rotation and only writes with the current key", async () => {
    const old = await setup();
    const current = await importConfigKey(
      btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))),
    );
    const rotating = createAesGcmConfigCrypto({
      keyId: "k2",
      key: current,
      previous: { keyId: "k1", key: await importConfigKey(keyBase64) },
    });
    const input = {
      destinationId: randomDestinationId(),
      transportKind: "webhook" as const,
      config: { url: "https://example.invalid/" },
    };
    const before = await old.encrypt(input);
    const config = await rotating.decrypt({ ...input, envelopeJson: before });
    expect(config).toEqual(input.config);
    const after = await rotating.encrypt({ ...input, config });
    const next = createAesGcmConfigCrypto({ keyId: "k2", key: current });
    expect(await next.decrypt({ ...input, envelopeJson: after })).toEqual(input.config);
    await expect(next.decrypt({ ...input, envelopeJson: before })).rejects.toThrow();
  });

  it("round-trips a config", async () => {
    const subject = await setup();
    const destinationId = randomDestinationId();
    const config = { url: "https://example.invalid/hook", bearer_token: "secret-token" };

    const envelope = await subject.encrypt({ destinationId, transportKind: "webhook", config });
    const decrypted = await subject.decrypt({
      destinationId,
      transportKind: "webhook",
      envelopeJson: envelope,
    });

    expect(decrypted).toEqual(config);
  });

  it("stores version, key_id, iv, ciphertext and no plaintext in the envelope", async () => {
    const subject = await setup();
    const destinationId = randomDestinationId();
    const envelope = await subject.encrypt({
      destinationId,
      transportKind: "webhook",
      config: { url: "https://plaintext-detector.invalid" },
    });

    const parsed = JSON.parse(envelope) as Record<string, unknown>;
    expect(parsed["version"]).toBe(1);
    expect(parsed["key_id"]).toBe("k1");
    expect(typeof parsed["iv"]).toBe("string");
    expect(typeof parsed["ciphertext"]).toBe("string");
    expect(envelope).not.toContain("plaintext-detector");
  });

  it("uses a distinct IV per record", async () => {
    const subject = await setup();
    const destinationId = randomDestinationId();
    const input = {
      destinationId,
      transportKind: "webhook" as const,
      config: { url: "https://x.invalid" },
    };

    const first = JSON.parse(await subject.encrypt(input)) as { readonly iv: string };
    const second = JSON.parse(await subject.encrypt(input)) as { readonly iv: string };
    expect(first.iv).not.toBe(second.iv);
  });

  it("fails to decrypt when the AAD destination_id differs", async () => {
    const subject = await setup();
    const envelope = await subject.encrypt({
      destinationId: randomDestinationId(),
      transportKind: "webhook",
      config: { url: "https://x.invalid" },
    });

    await expect(
      subject.decrypt({
        destinationId: randomDestinationId(),
        transportKind: "webhook",
        envelopeJson: envelope,
      }),
    ).rejects.toThrow();
  });

  it("rejects unknown key_id and unsupported version", async () => {
    const subject = await setup();
    const destinationId = randomDestinationId();
    const envelope = await subject.encrypt({
      destinationId,
      transportKind: "webhook",
      config: {},
    });

    const other = createAesGcmConfigCrypto({ keyId: "k2", key: await importConfigKey(keyBase64) });
    await expect(
      other.decrypt({ destinationId, transportKind: "webhook", envelopeJson: envelope }),
    ).rejects.toThrow("Unknown config encryption key id");

    const tampered = JSON.stringify({ ...(JSON.parse(envelope) as object), version: 99 });
    await expect(
      subject.decrypt({ destinationId, transportKind: "webhook", envelopeJson: tampered }),
    ).rejects.toThrow("Unsupported config envelope version");
  });

  it("rejects a key that is not 32 bytes", async () => {
    await expect(importConfigKey(btoa("short"))).rejects.toThrow();
  });
});
