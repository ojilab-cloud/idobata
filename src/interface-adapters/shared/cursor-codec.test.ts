import { describe, expect, it } from "vitest";
import { asDestinationID } from "../../domain/entities/destination";
import { randomDestinationId, randomGroupId } from "../../testing/builders";
import { createCursorCodec, InvalidCursorError } from "./cursor-codec";

describe("cursor codec", () => {
  const codec = createCursorCodec(asDestinationID);

  it("round-trips a page position", () => {
    const position = { createdAtMs: 1_788_235_200_123, id: randomDestinationId() };
    expect(codec.decode(codec.encode(position))).toEqual(position);
  });

  it("produces an opaque url-safe token", () => {
    const token = codec.encode({ createdAtMs: 1, id: randomDestinationId() });
    expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it("rejects malformed tokens", () => {
    expect(() => codec.decode("!!!not-base64!!!")).toThrow(InvalidCursorError);
    expect(() => codec.decode("")).toThrow(InvalidCursorError);
    expect(() => codec.decode(btoa(JSON.stringify({ nope: true })))).toThrow(InvalidCursorError);
  });

  it("rejects a cursor whose id belongs to another resource", () => {
    const groupCursorLikeToken = createCursorCodec((raw) => raw).encode({
      createdAtMs: 1,
      id: randomGroupId(),
    });
    expect(() => codec.decode(groupCursorLikeToken)).toThrow(InvalidCursorError);
  });

  it("rejects non-integer createdAtMs positions", () => {
    const token = btoa(JSON.stringify({ v: 1, c: 1.5, i: randomDestinationId() }));
    expect(() => codec.decode(token)).toThrow(InvalidCursorError);
  });
});
