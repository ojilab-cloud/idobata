import type { Context } from "hono";
import { z } from "zod";
import { ExpectedError } from "../../../domain/errors";
import { httpStatusForExpectedError } from "../../shared/error-status";
import type { AppEnv } from "../../shared/http-context";

/**
 * REST error presenter: the single error funnel mapping protocol-neutral
 * errors to the stable `code / message / request_id` shape. Never includes
 * provider raw responses, stacks or secret-bearing values.
 */

/** Boundary validation failure with a caller-facing message. */
export class RequestValidationError extends Error {
  override readonly name = "RequestValidationError";
}

export type RestErrorBody = {
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly request_id: string;
  };
};

export function restErrorBody(code: string, message: string, requestId: string): RestErrorBody {
  return {
    error: { code, message, request_id: requestId },
  };
}

export function respondRestError(c: Context<AppEnv>, error: unknown): Response {
  const requestId = c.get("requestId");
  if (error instanceof ExpectedError) {
    return c.json(
      restErrorBody(error.code, error.message, requestId),
      httpStatusForExpectedError(error, c.get("log")),
    );
  }
  if (error instanceof RequestValidationError) {
    return c.json(restErrorBody("validation_failed", error.message, requestId), 400);
  }
  if (error instanceof z.ZodError) {
    return c.json(restErrorBody("validation_failed", "Invalid request input", requestId), 400);
  }
  c.get("log").error("unexpected error", {
    error_code: "internal_error",
    error_name: error instanceof Error ? error.name : typeof error,
  });
  return c.json(restErrorBody("internal_error", "Internal error", requestId), 500);
}
