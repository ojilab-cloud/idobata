import { describe, expect, it } from "vitest";
import { makeActor } from "../../testing/builders";
import { FakeClock, FakeRepositories } from "../../testing/fakes";
import { createBackoffRetryPolicy } from "../ports/retry-policy";
import {
  createListDestinationsInteractor,
  createRegisterDestinationInteractor,
} from "../use-cases/destination-management";
import {
  DEFAULT_PAGE_LIMIT,
  InvalidPageLimitError,
  MAX_PAGE_LIMIT,
  resolvePageLimit,
} from "./pagination";

describe("resolvePageLimit", () => {
  it("defaults to 50 and caps at 100", () => {
    expect(DEFAULT_PAGE_LIMIT).toBe(50);
    expect(MAX_PAGE_LIMIT).toBe(100);
    expect(resolvePageLimit(undefined)).toBe(50);
    expect(resolvePageLimit(1)).toBe(1);
    expect(resolvePageLimit(100)).toBe(100);
  });

  it("rejects out-of-range or non-integer limits", () => {
    expect(() => resolvePageLimit(0)).toThrow(InvalidPageLimitError);
    expect(() => resolvePageLimit(101)).toThrow(InvalidPageLimitError);
    expect(() => resolvePageLimit(-1)).toThrow(InvalidPageLimitError);
    expect(() => resolvePageLimit(2.5)).toThrow(InvalidPageLimitError);
  });
});

describe("cursor pagination contract", () => {
  it("orders createdAtMs DESC, id DESC, paginates without duplicates or gaps", async () => {
    const repository = new FakeRepositories();
    const clock = new FakeClock();
    const actor = makeActor();
    const register = createRegisterDestinationInteractor({
      destinationRepository: repository,
      clock,
    });
    const list = createListDestinationsInteractor({ destinationRepository: repository });

    // Three share one millisecond to exercise the id tie-breaker.
    const created = [];
    for (let index = 0; index < 5; index++) {
      created.push(
        await register.execute(actor, { name: `d${index}`, transportKind: "webhook", config: {} }),
      );
      if (index >= 2) {
        clock.advance(1);
      }
    }

    const page1 = await list.execute(actor, { limit: 2, after: null });
    expect(page1.items).toHaveLength(2);
    expect(page1.next).not.toBeNull();

    const page2 = await list.execute(actor, { limit: 2, after: page1.next });
    expect(page2.items).toHaveLength(2);
    const page3 = await list.execute(actor, { limit: 2, after: page2.next });
    expect(page3.items).toHaveLength(1);
    expect(page3.next).toBeNull();

    const seen = [...page1.items, ...page2.items, ...page3.items].map((item) => item.id);
    expect(new Set(seen).size).toBe(5);
    expect(new Set(seen)).toEqual(new Set(created.map((destination) => destination.id)));

    const pairs = [...page1.items, ...page2.items, ...page3.items].map(
      (item) => [item.createdAtMs, item.id] as const,
    );
    const sortedCopy = [...pairs].sort((a, b) =>
      b[0] !== a[0] ? b[0] - a[0] : b[1].localeCompare(a[1]),
    );
    expect(pairs).toEqual(sortedCopy);
  });
});

describe("RetryPolicy", () => {
  it("backs off for five retries and null afterwards", () => {
    const policy = createBackoffRetryPolicy();
    expect(policy.nextDelaySeconds({ retryCount: 0 })).toBe(1);
    expect(policy.nextDelaySeconds({ retryCount: 4 })).toBe(16);
    expect(policy.nextDelaySeconds({ retryCount: 0, transportHintSeconds: 999999 })).toBe(43200);
    expect(policy.nextDelaySeconds({ retryCount: 5 })).toBeNull();
  });

  it("prefers the transport hint while retries remain", () => {
    const policy = createBackoffRetryPolicy();
    expect(policy.nextDelaySeconds({ retryCount: 0, transportHintSeconds: 42 })).toBe(42);
    expect(policy.nextDelaySeconds({ retryCount: 5, transportHintSeconds: 42 })).toBeNull();
  });
});
