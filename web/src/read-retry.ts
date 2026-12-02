/** Shared timing for retrying reads without changing each transport's failure policy. */
const RETRY_DELAYS_MS = [300, 1000];
const RETRY_JITTER_MS = 100;

/** Total attempts, including the initial read before any retry delay. */
export const READ_ATTEMPTS = RETRY_DELAYS_MS.length + 1;

/** Wait before the next read attempt, stopping when the caller cancels. */
export function waitBeforeRetry(attempt: number, signal: AbortSignal | null | undefined) {
  const delayMs = RETRY_DELAYS_MS[attempt - 1] + Math.random() * RETRY_JITTER_MS;
  if (signal?.aborted) return Promise.reject(signal.reason);

  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(finish, delayMs);

    function finish() {
      signal?.removeEventListener("abort", stop);
      resolve();
    }

    function stop() {
      clearTimeout(timer);
      reject(signal?.reason);
    }

    signal?.addEventListener("abort", stop, { once: true });
  });
}
