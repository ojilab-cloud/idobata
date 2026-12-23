/**
 * Error mechanism + Domain-owned errors. Each layer defines the errors its
 * own contracts mention (docs/application.md "Error Model"); only the
 * shared mechanism and pure Domain errors live here. No error may carry
 * secret-bearing values in its message.
 */

/**
 * Cross-layer mechanism, not a taxonomy root: an intentionally raised
 * failure carrying a stable machine-readable `code`, safe to present at
 * the boundary. Any layer may extend it for the errors its own contracts
 * mention (see docs/application.md "Error Model" for the placement rule);
 * it lives in the innermost layer only so every layer can depend on it.
 * Anything NOT extending it is treated as unexpected at the boundary:
 * absorbed to a generic 500 and logged, never presented.
 */
export abstract class ExpectedError extends Error {
  abstract readonly code: string;
}

/** Rejection of a malformed entity id by the domain's as*ID converters. */
export class InvalidIdError extends ExpectedError {
  override readonly name = "InvalidIdError";
  readonly code = "invalid_id";
}
