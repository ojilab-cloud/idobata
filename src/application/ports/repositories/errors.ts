import { ExpectedError } from "../../../domain/errors";

/**
 * Uniqueness violation raised by the repository write contracts
 * (`create*`). Defined at the port layer because it is part of the
 * persistence contract, not a domain concept: implementations raise it
 * when a unique constraint (group name, idempotency key, delivery
 * message/destination pair) is violated and nothing has been written.
 */
export class ConflictError extends ExpectedError {
  override readonly name = "ConflictError";
  readonly code = "conflict";
}
