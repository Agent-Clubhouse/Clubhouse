/**
 * Says what Annex status shows may have changed with no change to the device
 * list (#5470): a listener or mDNS failure, a connection's health, discovery, or
 * a peer's reported version. Windows get the current status, a burst at a time.
 * Apart from `devicesChanged`, whose presence listeners act on connections at once.
 */
import { gathered } from './gathered-signal';

/** A failing connection or socket can report many times a second; it is told at most this often. */
const INTERVAL_MS = 1_000;
const status = gathered(INTERVAL_MS);

export const annexStatusChanged = (): void => status.mark(null);
export const onAnnexStatusChanged = (listener: () => void): (() => void) => status.on(() => listener());

/** Test helper: forget listeners and anything not told yet. */
export const resetAnnexStatusSignalForTests = (): void => status.reset();
