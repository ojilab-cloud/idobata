import { ExpectedError } from "../../domain/errors";

/**
 * Rejection of an out-of-range or non-integer page limit by
 * resolvePageLimit. Defined beside the pagination contract that raises it.
 */
export class InvalidPageLimitError extends ExpectedError {
  override readonly name = "InvalidPageLimitError";
  readonly code = "invalid_page_limit";
}

/**
 * Cursor pagination contract shared by every resource list use case
 * (docs/application.md "Cursor pagination").
 *
 * The keyset position is explicit here; opaque base64url encoding of the
 * cursor token is an Interface Adapter concern.
 */

export const DEFAULT_PAGE_LIMIT = 50;
export const MAX_PAGE_LIMIT = 100;

export type PagePosition<Id> = {
  readonly createdAtMs: number;
  readonly id: Id;
};

export type PageRequest<Id> = {
  readonly limit: number;
  readonly after: PagePosition<Id> | null;
};

export type PageResult<T, Id> = {
  readonly items: readonly T[];
  readonly next: PagePosition<Id> | null;
};

/**
 * Normalizes an optional caller-supplied limit into the [1, MAX_PAGE_LIMIT]
 * policy range. Out-of-range or non-integer values are validation errors.
 */
export function resolvePageLimit(limit: number | undefined): number {
  if (limit === undefined) {
    return DEFAULT_PAGE_LIMIT;
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_LIMIT) {
    throw new InvalidPageLimitError(`limit must be an integer between 1 and ${MAX_PAGE_LIMIT}`);
  }
  return limit;
}
