/**
 * Inactive until every v1 reader and writer cuts over together. The future
 * service must hold the lifecycle lease across transfer, dispatch and config.
 * These short claims only serialize journal operations in the main process.
 */
import { isDeepStrictEqual } from 'node:util';
import type { SavedChatOutcome } from './agent-runtime/saved-chat-admission';
import { agentOwnedFile, JournalPublicationError } from './agent-owned-file';
import {
  check, decodeRecord, digest, legacyState, nextRecord, RECORD_BYTES, recordFor, recovered, references, validateOwner, validateSettlement,
  type InputChange, type InputOwner, type InputRecord,
} from './preserved-input-record';
import { MAX_PRESERVED_FILE_BYTES } from './provider-move-bootstrap';

export function preservedInputFiles() {
  const privateFile = { privateJournal: true };
  return {
    current: agentOwnedFile('preserved-input-v2.json', 'saved input', RECORD_BYTES, privateFile),
    legacy: agentOwnedFile('preserved-queue.json', 'legacy input', MAX_PRESERVED_FILE_BYTES, privateFile),
    quarantine: agentOwnedFile('preserved-queue.v1.quarantine', 'quarantined input', MAX_PRESERVED_FILE_BYTES, privateFile),
  };
}

const active = new Map<string, Promise<unknown>>();
const strict = { strict: true };
const durable = { durable: true };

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
  private readonly liveAttempts = new Map<string, { attempt: InputRecord; result?: SavedChatOutcome }>();

  private readonly incomplete = new Map<string, {
    previous: string | null;
    command: InputChange;
    raw: string;
  }>();

  constructor(private readonly files = preservedInputFiles()) {}

  /** The caller fences new starts before draining on quit. */
  async drain() {
    await Promise.allSettled(active.values());
  }

  private async load(owner: InputOwner) {
    const id = owner.agentId;
    check(await this.files.legacy.read(id, strict) === null);
    let confirmCurrent: (() => void) | undefined;
    const raw = await this.files.current.read(id, { ...durable, witness: assert => { confirmCurrent = assert; } });
    const record = raw === null ? null : decodeRecord(raw, owner);
    let confirmQuarantine: (() => void) | undefined;
    const quarantine = await this.files.quarantine.read(id, record?.state.phase === 'legacy'
      ? { ...durable, witness: assert => { confirmQuarantine = assert; } } : strict);
    if (record?.state.phase === 'legacy') {
      check(quarantine !== null && digest(quarantine) === record.state.quarantineDigest);
      check(isDeepStrictEqual(legacyState(quarantine), record.state));
      check(confirmQuarantine);
      confirmQuarantine();
    } else check(quarantine === null);
    if (record) {
      check(confirmCurrent);
      confirmCurrent();
    }
    return { record, raw, confirmCurrent };
  }

  /** Supply the outstanding config reference when one exists. */
  recover(owner: InputOwner, expected?: string) {
    owner = { ...owner };
    return claim(owner, async () => {
      const { record } = await this.load(owner);
      if (expected !== undefined) check(record && references(record, expected));
      return record && recovered(record);
    });
  }

  /** Null means create only. Idle tombstones prevent stale create after completion. */
  async change(owner: InputOwner, expected: string | null, change: InputChange) {
    owner = { ...owner };
    const retains = change.type === 'rollback' ? change.retains : undefined;
    const command = change.type === 'rollback' ? { ...change } : structuredClone(change);
    // Pin before any I/O (including the initial read). A foreign callback
    // cannot consume this attempt. Only an identical retry can finish it.
    if (command.type === 'settle') {
      const live = this.liveAttempts.get(owner.agentId);
      check(live && live.attempt.generation === expected && isDeepStrictEqual(live.attempt.owner, owner));
      if (live.result) check(isDeepStrictEqual(live.result, command.result));
      else {
        check(live.attempt.state.phase === 'attempting');
        validateSettlement(live.attempt.state.intent, command.result);
        live.result = command.result;
      }
    }
    return claim(owner, async () => {
      check(expected !== undefined);
      const { record: current, raw: previous } = await this.load(owner);
      const incomplete = this.incomplete.get(owner.agentId);
      if (incomplete && current && previous === incomplete.raw && expected === incomplete.previous
        && isDeepStrictEqual(command, incomplete.command)) {
        // load has verified the exact visible publication and flushed it.
        this.incomplete.delete(owner.agentId);
        if (command.type === 'settle') this.liveAttempts.delete(owner.agentId);
        return recovered(current);
      }
      check((current?.generation ?? null) === expected);
      if (command.type === 'settle') {
        check(previous === JSON.stringify(this.liveAttempts.get(owner.agentId)?.attempt));
      }
      const next = nextRecord(owner, current, command);
      const raw = JSON.stringify(next);
      try {
        await this.files.current.write(owner.agentId, raw, command.type === 'rollback' ? apply => {
          check(retains?.() === true);
          apply();
        } : undefined, previous);
      } catch (cause) {
        if (cause instanceof JournalPublicationError) {
          // The replacement is visible. Keep it in place and never hand
          // out attempt authority or substitute a fallback outcome here.
          if (command.type !== 'attempt' && command.type !== 'rollback') {
            this.incomplete.set(owner.agentId, { previous: expected, command, raw });
          }
          throw cause;
        }
        if (command.type !== 'settle' || current?.state.phase !== 'attempting') throw cause;
        // The original attempting barrier is itself a hold if neither write lands.
        const held = nextRecord(owner, current, {
          type: 'settle', result: { ...command.result, status: 'uncertain' },
        });
        try {
          await this.files.current.write(owner.agentId, JSON.stringify(held), undefined, previous);
          this.liveAttempts.delete(owner.agentId);
        } catch (fallback) {
          throw Object.assign(new Error('Could not record outcome.'), { errors: [cause, fallback] });
        }
        throw cause;
      }
      this.incomplete.delete(owner.agentId);
      if (command.type === 'settle') this.liveAttempts.delete(owner.agentId);
      if (command.type === 'attempt') this.liveAttempts.set(owner.agentId, { attempt: structuredClone(next) });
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
      await current.write(id, payload, undefined, null);
      const verified = await current.read(id, strict);
      check(verified === payload);
      decodeRecord(verified, owner);
      await quarantine.write(id, raw, undefined, null);
      let confirmCurrent: (() => void) | undefined;
      let confirmQuarantine: (() => void) | undefined;
      check(await current.read(id, { ...durable, witness: assert => { confirmCurrent = assert; } }) === payload);
      check(await quarantine.read(id, { ...durable, witness: assert => { confirmQuarantine = assert; } }) === raw);
      await legacy.remove(id, contents => contents === raw, {
        ...strict,
        commit: apply => {
          check(confirmCurrent && confirmQuarantine);
          confirmCurrent();
          confirmQuarantine();
          apply();
        },
      });
      check(await legacy.read(id, strict) === null);
      return recovered(record);
    });
  }

  /** Only after authorized review marks this exact import handled. A crash
   * between removal and the tombstone leaves a mismatched, fenced journal. */
  retireLegacy(owner: InputOwner, expected: string) {
    owner = { ...owner };
    return claim(owner, async () => {
      const { record, raw, confirmCurrent } = await this.load(owner);
      check(record?.state.phase === 'legacy' && record.generation === expected && confirmCurrent);
      const { quarantineDigest } = record.state;
      const id = owner.agentId;
      const { quarantine, current } = this.files;
      let removed = false;
      await quarantine.remove(id, contents => digest(contents) === quarantineDigest, {
        ...strict,
        commit: apply => {
          confirmCurrent();
          apply();
          removed = true;
        },
      });
      check(removed && await quarantine.read(id, strict) === null);
      const idle = recordFor(owner, { phase: 'idle' });
      await current.write(id, JSON.stringify(idle), undefined, raw);
      return recovered(idle);
    });
  }
}
