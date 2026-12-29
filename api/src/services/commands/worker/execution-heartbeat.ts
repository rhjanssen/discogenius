/** Keep physical liveness separate from a lease renewal waiting for SQLite. */
export function startExecutionHeartbeat(options: {
  intervalMs: number;
  renew: () => Promise<unknown>;
  onHeartbeat?: () => void;
  onError: (error: unknown) => void;
  skipInitialRenew?: boolean;
}): () => Promise<void> {
  let stopped = false;
  let pending: Promise<unknown> | null = null;
  const beat = (shouldRenew: boolean) => {
    if (stopped) return;
    options.onHeartbeat?.();
    if (!shouldRenew || pending) return;
    pending = Promise.resolve().then(() => stopped ? undefined : options.renew())
      .catch(options.onError)
      .finally(() => { pending = null; });
  };
  const timer = setInterval(() => beat(true), Math.max(1, options.intervalMs));
  timer.unref();
  beat(!options.skipInitialRenew);
  return async () => {
    stopped = true;
    clearInterval(timer);
    await pending;
  };
}
