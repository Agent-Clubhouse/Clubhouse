/**
 * What this computer knows about each group project's board: its last sequence number, the identity its host gave it,
 * and why automatic delivery is held when the two can't be trusted.
 */
import { randomBytes } from 'crypto';
import { deliveryHold, isValidBoardIncarnation } from '../../shared/group-project-identity';
import type { GroupProjectDeliveryHold } from '../../shared/group-project-types';
import { readJsonFile, writeJsonFile } from './group-project-json-file';
import { hostStatePath } from './group-project-paths';
import type { SettingsCommitPrecondition } from './settings-store';

interface HostIncarnationMismatch {
  expected: string;
  observed: string;
  at: string;
}

export interface HostState {
  version: 1;
  seq: number;
  boardIncarnation?: string;
  incarnationMismatch?: HostIncarnationMismatch;
}

export function mintBoardIncarnation(): string {
  return randomBytes(16).toString('hex');
}

function validateHostState(value: unknown): HostState {
  const v = value as Partial<HostState> | null;
  if (!v || typeof v !== 'object' || v.version !== 1 || !Number.isSafeInteger(v.seq) || (v.seq as number) < 0) {
    throw new Error('Group project host state is not a valid version 1 record.');
  }
  if (v.boardIncarnation !== undefined && !isValidBoardIncarnation(v.boardIncarnation)) {
    throw new Error('Group project host state contains an invalid boardIncarnation.');
  }
  let incarnationMismatch: HostIncarnationMismatch | undefined;
  if (v.incarnationMismatch !== undefined) {
    const m = v.incarnationMismatch as Partial<HostIncarnationMismatch> | null;
    if (!m || typeof m !== 'object' || !isValidBoardIncarnation(m.expected) || typeof m.observed !== 'string' || typeof m.at !== 'string') {
      throw new Error('Group project host state contains an invalid incarnationMismatch.');
    }
    incarnationMismatch = { expected: m.expected, observed: m.observed, at: m.at };
  }
  return {
    version: 1,
    seq: v.seq as number,
    ...(v.boardIncarnation !== undefined && { boardIncarnation: v.boardIncarnation }),
    ...(incarnationMismatch && { incarnationMismatch }),
  };
}

export class GroupHostStates {
  private states = new Map<string, HostState>();
  private forgotten = 0;
  readonly rollbackHolds = new Map<string, GroupProjectDeliveryHold>();
  readonly integrityHolds = new Map<string, GroupProjectDeliveryHold>();

  async read(id: string): Promise<HostState> {
    for (;;) {
      const known = this.states.get(id);
      if (known) return known;
      const { forgotten } = this;
      const saved = await readJsonFile(hostStatePath(id), (): HostState => ({ version: 1, seq: 0 }), validateHostState);
      // Saved during the read, it is newer than what the read found; forgotten during the read, what it found is gone.
      if (!this.states.has(id) && forgotten === this.forgotten) this.states.set(id, saved);
    }
  }

  async save(id: string, state: HostState, precondition?: SettingsCommitPrecondition): Promise<void> {
    await writeJsonFile(hostStatePath(id), state, { precondition });
    this.states.set(id, state);
  }

  /** What is only in memory for a group project that is going away. */
  forget(id: string): void {
    this.states.delete(id);
    this.forgotten++;
    this.rollbackHolds.delete(id);
    this.integrityHolds.delete(id);
  }

  /** A hold noticed since this computer started, whatever the saved state says. */
  held(id: string): GroupProjectDeliveryHold | undefined {
    return this.integrityHolds.get(id) ?? this.rollbackHolds.get(id);
  }

  /** Why automatic delivery on a copy is held, if it is. */
  copyHold(id: string, state: HostState): GroupProjectDeliveryHold | null {
    const integrity = this.integrityHolds.get(id);
    if (integrity) return integrity;
    if (state.incarnationMismatch) {
      return { code: 'incarnation_mismatch', reason: 'Automatic delivery is held because the host’s board identity no longer matches this copy.', since: state.incarnationMismatch.at };
    }
    const rollback = this.rollbackHolds.get(id);
    if (rollback) return rollback;
    if (!state.boardIncarnation) {
      return deliveryHold('missing_incarnation', 'Automatic delivery is held until the host sends a verified board identity. Delivery will resume automatically once synced.');
    }
    return null;
  }
}
