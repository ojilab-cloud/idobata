/**
 * Protocol-neutral Logger port. The concrete tslog logger stays in
 * Framework / Infrastructure; `request_id` is already bound to the
 * injected work-item-scoped logger and never travels as business input.
 */
export type LogFields = Readonly<Record<string, unknown>>;

/**
 * Structured logging contract. Every method is fire-and-forget: it must
 * never throw and never block the caller. `fields` are merged with the
 * context already bound to this logger instance (e.g. `request_id`);
 * implementations are responsible for masking secrets before emission.
 */
export interface Logger {
  /** Emits developer-facing diagnostics; may be dropped in production. */
  readonly debug: (message: string, fields?: LogFields) => void;
  /** Emits normal operational events (state transitions, completions). */
  readonly info: (message: string, fields?: LogFields) => void;
  /** Emits recoverable anomalies that need attention but not failure. */
  readonly warn: (message: string, fields?: LogFields) => void;
  /** Emits failures; the error context goes in `fields`, never a raw throw. */
  readonly error: (message: string, fields?: LogFields) => void;
}

export const NOOP_LOGGER: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};
