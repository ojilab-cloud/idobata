/**
 * Clock is the Application-layer source of current time.
 */
export interface Clock {
  /**
   * Returns the current time as Unix epoch milliseconds. Non-decreasing in
   * practice but callers must not assume strict monotonicity; use it for
   * timestamps and elapsed-time decisions, never as a unique identifier.
   */
  readonly nowMs: () => number;
}
