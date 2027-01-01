/** Opening must be nonblocking. close() synchronously retires pending listen and
 * every owned socket, then resolves only when the port is released. */
export interface StartupStatusLease { ready: Promise<void>; close(): Promise<void> }
export interface StartupDecisionDependencies {
  prompt(assertCurrent: () => void, signal: AbortSignal): Promise<boolean>;
  openStatus(signal: AbortSignal): StartupStatusLease;
  signal?: AbortSignal;
  setupTimeoutMs?: number;
}

/** The prompt never waits for listen readiness. Only a human result and verified
 * teardown may let the caller continue normal initialization. No OS/UI imports. */
export async function coordinateStartupDecision(deps: StartupDecisionDependencies): Promise<boolean> {
  const decision = new AbortController(), status = new AbortController();
  let active = true, lease: StartupStatusLease | undefined, closing: Promise<void> | undefined;
  let rejectCancelled!: (reason: Error) => void;
  const cancelled = new Promise<never>((_resolve, reject) => { rejectCancelled = reject; });
  const current = () => { if (!active || deps.signal?.aborted) throw new Error('startup_decision_retired'); };
  const close = () => {
    status.abort();
    if (!lease) return Promise.resolve();
    return closing ??= Promise.resolve().then(() => lease!.close());
  };
  const cancel = () => {
    decision.abort(); status.abort(); rejectCancelled(new Error('startup_decision_retired'));
    void close().catch(() => {});
  };
  deps.signal?.addEventListener('abort', cancel, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    current();
    // Call the real asynchronous local prompt FIRST. Listener setup cannot hold
    // it behind an unresolved listen, TLS setup failure, or a busy saved port.
    const answer = deps.prompt(current, decision.signal);
    try {
      lease = deps.openStatus(status.signal);
      const timeout = deps.setupTimeoutMs ?? 1000;
      timer = setTimeout(() => { void close().catch(() => {}); }, Math.min(5000, Math.max(1, timeout)));
      timer.unref?.();
      void lease.ready.then(() => { clearTimeout(timer); }, () => { clearTimeout(timer); return close(); }).catch(() => {});
    } catch { status.abort(); /* telemetry-exempt: a status-only failure must leave the local prompt usable. */ }
    const chosen = await Promise.race([answer, cancelled]);
    current();
    if (typeof chosen !== 'boolean') throw new Error('invalid_startup_decision');
    await close();
    current();
    return chosen;
  } finally {
    active = false;
    clearTimeout(timer);
    deps.signal?.removeEventListener('abort', cancel);
    decision.abort();
    await close();
  }
}
