import * as fsp from 'fs/promises';
import { replaceFile } from '../../util/atomic-file';
import * as fs from 'fs';
import * as path from 'path';
import { getBaseDirPath } from '../base-dir';

/** Two automatic attempts per hour; exhausting it latches until a person's successful Restart. */
export const AUTO_RESTART_WINDOW_MS = 60 * 60 * 1000;
export const AUTO_RESTART_LIMIT = 2;

interface BudgetState { attempts: number[]; blocked: boolean }
export interface RecoveryBudgetStore { read(): unknown; write(state: BudgetState): Promise<void> }

/** The reservation is saved before stopping anything, including across app relaunches. */
export function createRecoveryBudget(store: RecoveryBudgetStore) {
  let state: BudgetState | undefined;
  let chain = Promise.resolve();
  const read = () => {
    if (state) return state;
    try {
      const raw = store.read() as Partial<BudgetState> | undefined;
      if (raw === undefined) return state = { attempts: [], blocked: false };
      if (!raw || !Array.isArray(raw.attempts) || !raw.attempts.every((n) => typeof n === 'number' && Number.isFinite(n)) || typeof raw.blocked !== 'boolean') throw new Error('Invalid recovery budget');
      return state = { attempts: [...raw.attempts], blocked: raw.blocked };
    } catch {
      // telemetry-exempt: corrupt/unreadable state fails closed to blocked so it never creates a relaunch loop
      return state = { attempts: [], blocked: true };
    }
  };
  return {
    blocked: () => read().blocked,
    reserve(now = Date.now()): Promise<boolean> {
      let allowed = false;
      const task = chain.then(async () => {
        const previous = read();
        const attempts = previous.attempts.filter((at) => at > now - AUTO_RESTART_WINDOW_MS);
        const next = { attempts, blocked: previous.blocked || attempts.length >= AUTO_RESTART_LIMIT };
        if (!next.blocked) next.attempts.push(now);
        state = next;
        try { await store.write(next); allowed = !next.blocked; }
        catch {
          // telemetry-exempt: failed persistence fails closed to blocked and refuses automatic restart
          state = { ...next, blocked: true };
        }
      });
      chain = task.catch(() => {
        // telemetry-exempt: caller observes failure via allowed=false and blocked=true
      });
      return task.then(() => allowed);
    },
    /** Refund one exact reservation when automatic recovery declined before stopping anything. */
    async release(at: number): Promise<void> {
      const task = chain.then(async () => {
        const previous = read();
        if (previous.blocked) return;
        const idx = previous.attempts.lastIndexOf(at);
        if (idx === -1) return;
        const attempts = [...previous.attempts.slice(0, idx), ...previous.attempts.slice(idx + 1)];
        const next = { attempts, blocked: false };
        try {
          await store.write(next);
          state = next;
        } catch {
          // telemetry-exempt: failed refund write keeps the existing saved reservation intact
        }
      });
      chain = task.catch(() => {
        // telemetry-exempt: refund failures keep the reservation in place rather than disrupting callers
      });
      await task;
    },
    async reset(): Promise<void> {
      const task = chain.then(async () => {
        const next: BudgetState = { attempts: [], blocked: false };
        await store.write(next);
        state = next;
      });
      chain = task.catch(() => {
        // telemetry-exempt: reset rejection propagates to the awaited caller below
      });
      await task;
    },
  };
}

const file = () => path.join(getBaseDirPath(), 'dispatcher-recovery-budget.json');
export const dispatcherRecoveryBudget = createRecoveryBudget({
  read: () => {
    try { return JSON.parse(fs.readFileSync(file(), 'utf8')); }
    catch (err) {
      // telemetry-exempt: ENOENT means no saved budget yet; other errors are rethrown to fail closed
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw err;
    }
  },
  write: async (state) => { await fsp.mkdir(path.dirname(file()), { recursive: true });
    await replaceFile(file(), JSON.stringify(state), undefined); },
});
