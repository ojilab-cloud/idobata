import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { Logger } from "../../application/ports/logger";
import type { ExpectedError } from "../../domain/errors";

/**
 * Single authoritative HTTP projection of the protocol-neutral error
 * taxonomy, shared by the REST and Web presenters.
 */
const STATUS_BY_CODE = {
  resource_not_found: 404,
  authorization_failed: 403,
  conflict: 409,
  invalid_id: 400,
  invalid_cursor: 400,
  invalid_page_limit: 400,
  no_destination: 422,
  destination_disabled: 409,
  unsupported_transport: 400,
} as const satisfies Readonly<Record<string, ContentfulStatusCode>>;

export type MappedErrorCode = keyof typeof STATUS_BY_CODE;

/**
 * Resolves the HTTP status for an ExpectedError by its code. Registration
 * is not statically guaranteed: an unmapped code is absorbed to 500 here,
 * with a warn log so the gap is observable in production rather than
 * indistinguishable from a crash.
 */
export function httpStatusForExpectedError(
  error: ExpectedError,
  log?: Logger,
): ContentfulStatusCode {
  const status = Object.hasOwn(STATUS_BY_CODE, error.code)
    ? STATUS_BY_CODE[error.code as MappedErrorCode]
    : undefined;
  if (status === undefined) {
    log?.warn("expected error code has no HTTP mapping; responding 500", {
      error_code: error.code,
      error_name: error.name,
    });
    return 500;
  }
  return status;
}
