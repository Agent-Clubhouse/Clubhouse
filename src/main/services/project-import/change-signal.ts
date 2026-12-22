/**
 * Says the repository imports here may read differently (#5470). The ledger
 * marks each committed write and the service what it holds only in memory;
 * windows and agreed desktops hear once per burst. A leaf module, so listening
 * doesn't load the importer.
 */
import { gathered } from '../gathered-signal';

/** Git reports progress many times a second; it is told at most this often. */
const INTERVAL_MS = 1_000;
const imports = gathered(INTERVAL_MS);

export const markImportsChanged = (): void => imports.mark(null);
export const onImportsChanged = (listener: () => void): (() => void) => imports.on(() => listener());

/** Test helper: forget listeners and anything not told yet. */
export const resetImportsChangeSignalForTests = (): void => imports.reset();
