import { ExpectedError } from "../../domain/errors";

/**
 * Shared interactor-contract error: the referenced resource (Destination,
 * Group, Message, Delivery) does not exist. Defined at the use-case layer
 * because only interactor contracts mention it.
 */
export class ResourceNotFoundError extends ExpectedError {
  override readonly name = "ResourceNotFoundError";
  readonly code = "resource_not_found";
}
