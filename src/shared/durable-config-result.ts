/**
 * What a durable-config update did (#5335), so a caller can say why a save
 * failed, or how far a save got, instead of reading a plain resolve or throw.
 *
 * Main builds this in agent-config.ts (`updateDurableConfigResult`) from the
 * write path's own signals; it never guesses. Where the path can't know,
 * it says `unknown`.
 */

/**
 * How far an accepted update got.
 * - `flushed`: this call waited for agents.json to be written, and it was.
 * - `cached`: main's in-memory cache took the change and the disk write is
 *   scheduled. This call doesn't confirm it; a later disk failure retries in
 *   the background and never reaches this caller.
 * - `not_written`: no such agent in this project, so nothing changed. This is
 *   not an error, as before.
 * - `unknown`: another machine saved it (Annex), and its reply says nothing
 *   about its disk.
 */
export type DurableConfigPersistence = 'flushed' | 'cached' | 'not_written' | 'unknown';

/**
 * Where an operational failure happened.
 * - `before_cache`: before main's cache took the change, so nothing changed.
 * - `flush`: the cache took the change, then writing agents.json failed. The
 *   write path retires this update's fields, so main keeps what it had before.
 * - `unknown`: the write path didn't say.
 */
export type DurableConfigFailureStage = 'before_cache' | 'flush' | 'unknown';

/** `lock`: the file was busy or held (EBUSY, EAGAIN, Windows rename locks). `io`: any other filesystem error code. */
export type DurableConfigOperationalCause = 'io' | 'lock';

export type DurableConfigUpdateFailure =
  /** The input was refused. `field` is the update key it was refused for. */
  | { ok: false; kind: 'validation'; field: string; message: string }
  /** The caller isn't allowed to make this change. */
  | { ok: false; kind: 'refused'; message: string }
  /** A filesystem error, with the error code when there is one. */
  | { ok: false; kind: 'operational'; cause: DurableConfigOperationalCause; code: string; stage: DurableConfigFailureStage; message: string }
  /** A failure the write path doesn't classify, including every remote (Annex) failure. */
  | { ok: false; kind: 'unclassified'; message: string };

export type DurableConfigUpdateResult =
  | { ok: true; persistence: DurableConfigPersistence }
  | DurableConfigUpdateFailure;

/** Error codes reported as `lock` rather than `io`. */
export const DURABLE_CONFIG_LOCK_CODES: ReadonlySet<string> = new Set(['EBUSY', 'EAGAIN', 'EWOULDBLOCK', 'ELOCKED']);

/**
 * The message main's IPC host-sender guard refuses with. It lives here so the
 * preload can recognise a sender refusal without importing main code.
 */
export const HOST_SENDER_REFUSED_ERROR = 'IPC request refused: local Clubhouse host window required';

/**
 * The typed result for a rejected `agent:update-durable-config` invoke, which
 * only happens before the handler runs: the sender guard, or argument checks.
 */
export function durableConfigInvokeFailure(error: unknown): DurableConfigUpdateFailure {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes(HOST_SENDER_REFUSED_ERROR)) return { ok: false, kind: 'refused', message: HOST_SENDER_REFUSED_ERROR };
  return { ok: false, kind: 'unclassified', message };
}

/**
 * An Error for a failed result, for callers that throw on failure. It keeps
 * the result, so code in the same process can still branch on it.
 */
export class DurableConfigUpdateError extends Error {
  constructor(readonly result: DurableConfigUpdateFailure) {
    super(result.message);
  }
}
