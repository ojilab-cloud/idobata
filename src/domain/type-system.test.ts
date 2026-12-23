import { describe, expect, it } from "vitest";
import type { TransportKind } from "../transports/registry";
import {
  asTransportKind,
  TRANSPORT_KINDS,
  UnsupportedTransportError,
} from "../transports/registry";
import type { DestinationId } from "./entities/destination";
import { asDestinationID } from "./entities/destination";
import { asGroupID } from "./entities/group";

describe("compile-time ID branding", () => {
  it("rejects cross-ID assignment and raw strings at compile time", () => {
    const destinationId = asDestinationID("dst_01941f5c-7d3a-7b9a-8f36-1b16bbd6770f");
    const groupId = asGroupID("grp_01941f5c-7d3a-7b9a-8f36-1b16bbd6770f");

    function useDestination(_id: DestinationId): void {}

    useDestination(destinationId);

    // @ts-expect-error GroupId must not be accepted as DestinationId
    useDestination(groupId);

    // @ts-expect-error raw string must not be accepted as DestinationId
    useDestination("dst_01941f5c-7d3a-7b9a-8f36-1b16bbd6770f");

    expect(destinationId).not.toBe(groupId);
  });
});

describe("TransportKind closed union", () => {
  it("is derived from implementation KIND_NAME constants", () => {
    expect(TRANSPORT_KINDS).toEqual(["webhook"]);
  });

  it("only accepts registered kinds at compile time", () => {
    const kind: TransportKind = "webhook";

    // @ts-expect-error unknown transport kinds must be rejected
    const invalid: TransportKind = "email";

    expect(kind).toBe("webhook");
    expect(invalid).toBe("email");
  });

  it("rejects unknown kinds at runtime", () => {
    expect(asTransportKind("webhook")).toBe("webhook");
    expect(() => asTransportKind("email")).toThrow(UnsupportedTransportError);
  });
});
