import * as fs from 'node:fs/promises';
import { TerminalFileDrops } from './terminal-file-drop';
import { TerminalDropTempStore, type TerminalDropShell } from './terminal-file-drop-store';
/** Explicit main-owned storage path/shell; no I/O during module import. */
export function createTerminalDropHost(root: string, shell: TerminalDropShell, seenTtlMs: number) {
  const store = new TerminalDropTempStore(root, shell, seenTtlMs), operations = new TerminalFileDrops(store, seenTtlMs);
  return { operations, async startExisting() {
    try { await fs.lstat(root); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    await store.start();
  }, dispose() { operations.dispose(); store.dispose(); } };
}
