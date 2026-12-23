/**
 * RetryPolicy decides whether another retry happens and with what delay.
 * Returning null means retries are exhausted and the Delivery fails.
 */
export interface RetryPolicy {
  /**
   * Decides the delay before the next retry. `retryCount` is the number of
   * retries already completed (0 on the first failure); a transport hint
   * (e.g. Retry-After) may override the policy's own interval. Returns
   * null when the budget is exhausted — the caller must fail terminally.
   * Pure: no I/O, no side effects.
   */
  readonly nextDelaySeconds: (input: {
    readonly retryCount: number;
    readonly transportHintSeconds?: number;
  }) => number | null;
}

export const MVP_RETRY_INTERVAL_SECONDS = 1;
export const MVP_MAX_RETRIES = 5;

/**
 * MVP policy: exponential backoff starting at 1 second, at most 5 retries. A transport
 * retry hint can extend the delay to at most 12 hours; that priority is
 * intentionally confined to this policy.
 */
export function createBackoffRetryPolicy(
  intervalSeconds: number = MVP_RETRY_INTERVAL_SECONDS,
  maxRetries: number = MVP_MAX_RETRIES,
): RetryPolicy {
  return {
    nextDelaySeconds: ({ retryCount, transportHintSeconds }) => {
      if (retryCount >= maxRetries) {
        return null;
      }
      return Math.min(
        43200,
        Math.max(intervalSeconds * 2 ** retryCount, Math.ceil(transportHintSeconds ?? 0)),
      );
    },
  };
}
