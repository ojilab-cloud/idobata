import { Logger as TsLogger } from "tslog";
import type { LogFields, Logger } from "../../application/ports/logger";

/**
 * tslog v5 logger composition (docs/development/observability.md).
 *
 * Masking here is the last line of defense; the first principle remains
 * never passing secret-bearing values to a log call.
 */

const MASK_KEYS = [
  "password",
  "secret",
  "client_secret",
  "access_token",
  "refresh_token",
  "token",
  "bearer_token",
  "authorization",
  "url",
  "config",
  "encrypted_config",
];

export type LogMode = "json" | "pretty";

export function createRootLogger(mode: LogMode): TsLogger<unknown> {
  return new TsLogger({
    type: mode,
    ...(mode === "json" ? { json: { time: "epoch" as const } } : {}),
    mask: {
      keys: MASK_KEYS,
      caseInsensitive: true,
    },
  });
}

/**
 * Creates the work-item-scoped child logger with the broker-generated
 * UUIDv4 request_id statically bound (never taken from the caller).
 */
export function createRequestLogger(root: TsLogger<unknown>, requestId: string): TsLogger<unknown> {
  return root.child({
    bindings: {
      request_id: requestId,
    },
  });
}

/** Adapts a tslog instance to the protocol-neutral Application Logger port. */
export function asLoggerPort(logger: TsLogger<unknown>): Logger {
  return {
    debug: (message: string, fields?: LogFields) => {
      logger.debug(message, fields ?? {});
    },
    info: (message: string, fields?: LogFields) => {
      logger.info(message, fields ?? {});
    },
    warn: (message: string, fields?: LogFields) => {
      logger.warn(message, fields ?? {});
    },
    error: (message: string, fields?: LogFields) => {
      logger.error(message, fields ?? {});
    },
  };
}
