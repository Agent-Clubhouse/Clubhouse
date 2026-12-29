/**
 * Inactive until every v1 reader and writer cuts over together. The future
 * service must hold the lifecycle lease across transfer, dispatch and config.
 * These short claims only serialize journal operations in the main process.
 */
import { agentOwnedFile } from './agent-owned-file';
import {
  check, decodeRecord, legacyState, RECORD_BYTES, recordFor, recovered, transition, validateOwner,
  type InputChange, type InputOwner, type InputRecord,
} from './preserved-input-record';
import { MAX_PRESERVED_FILE_BYTES } from './provider-move-bootstrap';

export function preservedInputFiles() {
  return {
    current: agentOwnedFile('preserved-input-v2.json', 'saved input', RECORD_BYTES),
    legacy: agentOwnedFile('preserved-queue.json', 'legacy input', MAX_PRESERVED_FILE_BYTES),
    quarantine: agentOwnedFile('preserved-queue.v1.quarantine', 'quarantined input', MAX_PRESERVED_FILE_BYTES),
  };
}

const active = new Map<string, Promise<unknown>>();
const strict = { strict: true };

async function claim<T>(owner: InputOwner, operation: () => Promise<T>): Promise<T> {
  validateOwner(owner);
  const key = owner.agentId;
  if (active.has(key)) throw new Error('Saved input is busy.');
  const task = Promise.resolve().then(operation);
  active.set(key, task);
  try {
    return await task;
  } catch (cause) {
    throw Object.assign(new Error('Could not verify or persist saved input.'), { cause });
  } finally {
    active.delete(key);
  }
}

export class PreservedInputStore {
  // A disk record is evidence of possible dispatch, never authority to
  // manufacture a refusal after restart. Only the preparing owner can settle.
  private readonly liveAttempts = new Map<string, string>();

  constructor(private readonly files = preservedInputFiles()) {}

  /** The caller fences new starts before draining on quit. */
  async drain() {
    await Promise.allSettled(active.values());
  }

  private async load(owner: InputOwner, expected?: string | null) {
    const id = owner.agentId;
    check(await this.files.legacy.read(id, strict) === null);
    const raw = await this.files.current.read(id, strict);
    const record = raw === null ? null : decodeRecord(raw, owner);
    if (expected !== undefined) check((record?.generation ?? null) === expected);
    if (!record) check(await this.files.quarantine.read(id, strict) === null);
    return record;
  }

  /** Supply the outstanding config reference when one exists. */
  recover(owner: InputOwner, expected?: string) {
    owner = { ...owner };
    return claim(owner, async () => {
      const record = await this.load(owner, expected);
      return record && recovered(record);
    });
  }

  /** Null means create only. Idle tombstones prevent stale create after completion. */
  change(owner: InputOwner, expected: string | null, change: InputChange) {
    owner = { ...owner };
    const retains = change.type === 'rollback' ? change.retains : undefined;
    const command = change.type === 'rollback' ? { ...change } : structuredClone(change);
    return claim(owner, async () => {
      check(expected !== undefined);
      const current = await this.load(owner, expected);
      const next = recordFor(owner, transition(current?.state ?? { phase: 'idle' }, command));
      const raw = JSON.stringify(next);
      if (command.type === 'settle') {
        check(this.liveAttempts.get(owner.agentId) === expected);
        this.liveAttempts.delete(owner.agentId);
      }
      try {
        await this.files.current.write(owner.agentId, raw, command.type === 'rollback' ? apply => {
          check(retains?.() === true);
          apply();
        } : undefined);
      } catch (cause) {
        if (command.type !== 'settle' || current?.state.phase !== 'attempting') throw cause;
        // The original attempting barrier is itself a hold if neither write lands.
        const held = recordFor(owner, { ...current.state, phase: 'uncertain' });
        try {
          await this.files.current.write(owner.agentId, JSON.stringify(held));
        } catch (fallback) {
          throw Object.assign(new Error('Could not record outcome.'), { errors: [cause, fallback] });
        }
        throw cause;
      }
      if (command.type === 'attempt') this.liveAttempts.set(owner.agentId, next.generation);
      return recovered(next);
    });
  }

  /** No bootstrap flag or receipt can confer replay rights. Any interruption
   * leaves v1 visible (blocking every change) or a verified held v2 copy. */
  importLegacy(owner: InputOwner) {
    owner = { ...owner };
    return claim(owner, async () => {
      const id = owner.agentId;
      const { current, legacy, quarantine } = this.files;
      check(await current.read(id, strict) === null && await quarantine.read(id, strict) === null);
      const raw = await legacy.read(id, strict);
      check(raw !== null);
      const record: InputRecord = recordFor(owner, legacyState(raw));
      const payload = JSON.stringify(record);
      await current.write(id, payload);
      const verified = await current.read(id, strict);
      check(verified === payload);
      decodeRecord(verified, owner);
      await quarantine.write(id, raw);
      check(await quarantine.read(id, strict) === raw);
      await legacy.remove(id, contents => contents === raw, strict);
      check(await legacy.read(id, strict) === null);
      return recovered(record);
    });
  }
}
