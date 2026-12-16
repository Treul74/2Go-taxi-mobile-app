/**
 * One pending retry at a time, waiting min -> 2x -> ... -> max between
 * attempts. Used by local trip recovery so an unreachable backend is
 * re-checked calmly instead of in a loop. Pure (no React Native imports).
 */
export interface BackoffRetry {
  /** Schedules `run` after the current delay (no-op if one is already pending), then doubles the delay. */
  schedule(): void;
  /** Cancels a pending retry and goes back to the shortest delay (after a success, or a manual retry). */
  reset(): void;
  /** The wait the next schedule() will use. */
  readonly nextDelayMs: number;
}

export function createBackoffRetry(run: () => void, minMs = 5000, maxMs = 60000): BackoffRetry {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let delay = minMs;
  return {
    schedule() {
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        run();
      }, delay);
      delay = Math.min(delay * 2, maxMs);
    },
    reset() {
      if (timer) clearTimeout(timer);
      timer = null;
      delay = minMs;
    },
    get nextDelayMs() {
      return delay;
    },
  };
}
