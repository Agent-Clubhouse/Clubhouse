import * as fs from 'fs';
import * as path from 'path';
import { isTerminalHandoff, type Handoff, type HandoffFailure, type HandoffResult } from '../../shared/handoffs';
import type { HandoffTransferBounds } from '../../shared/handoff-manifest';
import type { HandoffTransferRequest } from '../../shared/handoff-transfer';
import type { HandoffSecretPolicy } from './handoff-secret-settings';
import type { HandoffService } from './handoff-service';
import { receiveHandoffSnapshot, HandoffTransferInterrupted, HandoffTransferRefused } from './handoff-transfer-receiver';
import { receiveHandoffCommit } from './handoff-git-receive';
import { applyHandoffSnapshot } from './handoff-apply';
import { removeHandoffTemporary } from './handoff-cleanup';
import { HandoffSnapshotError, readHandoffSnapshotManifest, verifyHandoffSnapshot } from './handoff-snapshot';
export class HandoffAuthorizationChanged extends Error {
  constructor() { super('Handoff receiver permissions or connection changed. Selected agents must allow handoff acceptance; Dispatchers must allow waking and messaging them.'); }
}
export class HandoffProjectUnavailable extends Error {
  constructor() { super('No matching registered project for this handoff. Choose a matching project before accepting a new offer.'); }
}
type Advance = Parameters<HandoffService['advance']>[1];

/** An accepted handoff that gets nowhere for this long is ended. */
const ACCEPTED_IDLE_MS = 15 * 60_000;
/** A running step that shows no progress for this long is ended. There is no limit on the whole transfer. */
const STEP_IDLE_MS = 5 * 60_000;
const ACCEPTED_EXPIRED = 'Handoff expired: no progress for 15 minutes after it was accepted.';
type AttemptStep = Extract<HandoffFailure['step'], 'transfer' | 'verification' | 'apply' | 'wake'>;
const STEP_EXPIRED: Record<AttemptStep, string> = {
  transfer: 'Handoff expired: no progress for 5 minutes while copying the files.',
  verification: 'Handoff expired: no progress for 5 minutes while checking the files.',
  apply: 'Handoff expired: no progress for 5 minutes while applying the files.',
  wake: 'Handoff expired: no progress for 5 minutes while waking the receiving agent.',
};
class HandoffExpired extends Error {}
/** Why a handoff expired, only when it is one of this app's own fixed sentences: a peer's other text is never quoted. */
export function handoffExpiry(record: Handoff): string | undefined {
  const reason = record.state === 'failed' ? record.history[record.history.length - 1]?.reason : undefined;
  return reason && [ACCEPTED_EXPIRED, ...Object.values(STEP_EXPIRED)].includes(reason) ? reason : undefined;
}
export interface HandoffWorkerOptions {
  machine: string;
  records(): Handoff[];
  advance(record: Handoff, update: Advance): Promise<Handoff>;
  sync(id: string): Promise<void>;
  authorize(record: Handoff): Promise<void>;
  resolve(record: Handoff): Promise<{ projectId: string; projectRoot: string; bounds: HandoffTransferBounds; secretPolicy?: HandoffSecretPolicy; linkedProject?: boolean }>;
  stagingRoot(): Promise<string>;
  request(record: Handoff, request: HandoffTransferRequest): Promise<unknown>;
  wake(record: Handoff, result: HandoffResult, admission: () => boolean): Promise<void>;
  /** Idle limit for one step, not a limit on the attempt. */
  timeoutMs?: number;
  receive?: typeof receiveHandoffSnapshot;
  acquire?: typeof receiveHandoffCommit;
  apply?: typeof applyHandoffSnapshot;
}
interface Attempt { active: boolean; step: AttemptStep; cancel(): void }

/** Receiver-owned continuation. Acceptance is the last user gate; every side effect rechecks it. */
export class HandoffWorker {
  private readonly active = new Map<string, Attempt>();
  private readonly cleanups = new Set<Promise<void>>();
  // Sweeps revisit every terminal record. Warn once per failure class for this worker.
  private readonly sweepWarnings = new Set<string>();
  private readonly continuations = new Set<Promise<void>>();
  /** When each handoff last got anywhere since it was first given a turn, and the most bytes it has held. */
  private readonly progress = new Map<string, { at: number; bytes: number }>();
  private stopped = false;
  constructor(private readonly options: HandoffWorkerOptions) {}
  private record(id: string): Handoff {
    const record = this.options.records().find((value) => value.id === id);
    if (!record || record.to.machine !== this.options.machine || !record.acceptance || isTerminalHandoff(record.state)) throw new Error('Handoff is no longer active.');
    return record;
  }
  private cleanup(id: string): Promise<void> {
    const work = this.cleanupStaging(id);
    this.cleanups.add(work);
    void work.then(() => this.cleanups.delete(work), () => this.cleanups.delete(work));
    return work;
  }
  private async cleanupStaging(id: string): Promise<void> {
    const parent = await this.options.stagingRoot();
    const stat = await fs.promises.lstat(parent);
    if (!stat.isDirectory() || stat.isSymbolicLink() || !path.isAbsolute(parent) || path.relative(parent, await fs.promises.realpath(parent)) !== '') throw new HandoffSnapshotError('invalid_staging');
    await fs.promises.rm(path.join(parent, id), { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
  }
  private async fail(id: string, attempt: Attempt, error: unknown): Promise<void> {
    const record = this.options.records().find((value) => value.id === id);
    if (!record || isTerminalHandoff(record.state)) return;
    const verification = error instanceof HandoffSnapshotError && ['secret_blocked', 'hash_mismatch', 'unsafe_entry'].includes(error.code);
    const step = error instanceof HandoffAuthorizationChanged ? 'authorization' : error instanceof HandoffProjectUnavailable ? 'apply' : verification ? 'verification' : attempt.step;
    const code = step === 'authorization' ? 'authorization_changed' : step === 'verification' ? 'verification_failed' : step === 'apply' ? 'apply_failed' : step === 'wake' ? 'wake_failed' : 'transfer_failed';
    await this.options.advance(record, { state: 'failed', failure: { step, code },
      ...(error instanceof HandoffAuthorizationChanged || error instanceof HandoffProjectUnavailable || error instanceof HandoffSnapshotError || error instanceof HandoffTransferRefused || error instanceof HandoffExpired ? { reason: error.message.slice(0, 512) } : {}) });
  }
  /** After an attempt that could not continue: end the handoff once it has been idle too long. */
  private async expireIfIdle(id: string, attempt: Attempt): Promise<void> {
    const record = this.options.records().find((value) => value.id === id);
    const progress = this.progress.get(id);
    if (!record || !progress || !['accepted', 'transferring', 'verifying'].includes(record.state)
      || Date.now() - Math.max(record.updatedAt, progress.at) < ACCEPTED_IDLE_MS) return;
    attempt.step = record.state === 'verifying' ? 'verification' : 'transfer';
    await this.fail(id, attempt, new HandoffExpired(ACCEPTED_EXPIRED));
    await removeHandoffTemporary('staging', () => this.cleanup(id));
  }
  private trackContinuation(work: Promise<void>): void {
    this.continuations.add(work);
    void work.then(() => this.continuations.delete(work), () => this.continuations.delete(work));
  }
  async run(id: string): Promise<void> {
    if (this.stopped || this.active.has(id)) return;
    // Waiting for one of the two slots is not a stall: its idle time starts again at its next turn.
    if (this.active.size >= 2) { this.progress.delete(id); return; }
    const original = this.options.records().find((value) => value.id === id);
    if (!original || original.to.machine !== this.options.machine || !original.acceptance || !['accepted', 'transferring', 'verifying'].includes(original.state)) return;
    const progress = this.progress.get(id) ?? { at: Date.now(), bytes: original.progress?.bytesDone ?? 0 };
    this.progress.set(id, progress);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let release!: () => void;
    const expired = new Promise<void>((resolve) => { release = resolve; });
    const attempt: Attempt = {
      active: true, step: 'verification',
      cancel() { attempt.active = false; clearTimeout(timer); release(); },
    };
    this.active.set(id, attempt);
    const expire = () => {
      if (attempt.active) {
        attempt.active = false;
        // The original work can finish before this separate failure write.
        this.trackContinuation(this.fail(id, attempt, new HandoffExpired(STEP_EXPIRED[attempt.step])));
      }
      release();
    };
    /** Restarts the step's idle limit: at each passed checkpoint and each progress report. */
    const touch = () => {
      if (!attempt.active) return;
      clearTimeout(timer); timer = setTimeout(expire, this.options.timeoutMs ?? STEP_IDLE_MS);
    };
    touch();
    const authorize = async () => {
      if (!attempt.active || this.active.get(id) !== attempt) throw new Error('Handoff attempt expired.');
      await this.options.authorize(this.record(id));
      if (!attempt.active || this.active.get(id) !== attempt) throw new Error('Handoff attempt expired.');
      touch();
    };
    const work = (async () => {
      let interrupted = false;
      try {
        await authorize();
        const receiver = await this.options.resolve(this.record(id));
        await authorize();
        const parent = await this.options.stagingRoot();
        let record = this.record(id);
        if (!record.manifest) throw new Error('Handoff needs a prepared manifest.');
        const policy = receiver.secretPolicy;
        let snapshot;
        if (record.state === 'verifying') {
          const root = path.join(parent, id);
          const manifest = await readHandoffSnapshotManifest(root, record.manifest, receiver.bounds);
          snapshot = await verifyHandoffSnapshot(root, manifest, record.manifest, receiver.bounds, policy ? { policy, handoffId: id } : undefined, touch);
        } else {
          attempt.step = 'transfer';
          if (record.state === 'accepted') record = await this.options.advance(record, { state: 'transferring', bytesDone: 0 });
          try { await this.options.sync(id); } catch { throw new HandoffTransferInterrupted(); /* telemetry-exempt: disconnected synchronization resumes on the next sweep */ }
          await authorize();
          let reported = record.progress?.bytesDone ?? 0;
          snapshot = await (this.options.receive ?? receiveHandoffSnapshot)({
            id, stagingRoot: parent, expected: record.manifest!, bounds: receiver.bounds, secretPolicy: policy, authorize,
            request: (request) => this.options.request(this.record(id), request),
            verificationProgress: () => { attempt.step = 'verification'; touch(); },
            progress: async (done, total) => {
              touch();
              // Bytes already held from an earlier attempt are not new progress.
              if (done > progress.bytes) { progress.bytes = done; progress.at = Date.now(); }
              if (done <= reported || done < total && done - reported < Math.max(1, Math.ceil(total / 100))) return;
              await authorize(); await this.options.advance(this.record(id), { state: 'transferring', bytesDone: done }); reported = done;
            },
          });
          await authorize(); record = await this.options.advance(this.record(id), { state: 'verifying' });
        }
        attempt.step = 'verification';
        await authorize();
        await (this.options.acquire ?? receiveHandoffCommit)({ projectRoot: receiver.projectRoot, snapshot, bounds: receiver.bounds, handoffId: id, secretPolicy: policy, linkedProject: receiver.linkedProject, authorize });
        attempt.step = 'apply';
        const applied = await (this.options.apply ?? applyHandoffSnapshot)({
          id, projectId: receiver.projectId, projectRoot: receiver.projectRoot, snapshot, bounds: receiver.bounds, secretPolicy: policy, authorize,
          checkpoint: async (checkpoint) => { await authorize(); await this.options.advance(this.record(id), { state: 'applying', checkpoint }); },
        });
        await authorize(); attempt.step = 'wake'; record = this.record(id);
        const result: HandoffResult = { agent: record.acceptance!.target, ...applied };
        await this.options.wake(record, result, () => attempt.active && this.active.get(id) === attempt
          && !!this.options.records().find((current) => current.id === id && current.state === 'applying' && current.version === record.version));
        await authorize(); await this.options.advance(this.record(id), { state: 'applied', result });
      } catch (error) {
        // telemetry-exempt: the durable failed state is the user-facing report; transport interruption retains resumable data
        interrupted = error instanceof HandoffTransferInterrupted;
        if (!interrupted && attempt.active) await this.fail(id, attempt, error);
      } finally {
        if (attempt.active) await (interrupted ? this.expireIfIdle(id, attempt) : removeHandoffTemporary('staging', () => this.cleanup(id)));
      }
    })();
    this.trackContinuation(work);
    try { await Promise.race([work, expired]); }
    catch { /* telemetry-exempt: background continuation never exposes private diagnostics; retained state is inspected through get_handoff */ }
    finally {
      if (timer) clearTimeout(timer); attempt.active = false;
      if (this.active.get(id) === attempt) this.active.delete(id);
      // Consume a late filesystem/descriptor failure after the total deadline.
      void work.catch(() => {}); // telemetry-exempt: the expired attempt cannot advance, apply further files, or wake an agent
    }
  }
  async flush(): Promise<void> {
    for (const record of this.options.records()) {
      if (record.to.machine !== this.options.machine) continue;
      if (isTerminalHandoff(record.state)) {
        this.progress.delete(record.id);
        const running = this.active.get(record.id); if (running) running.active = false;
        // One folder that can't be removed must not end the sweep: the next sweep tries it again (#5613).
        await removeHandoffTemporary('staging', () => this.cleanup(record.id), this.sweepWarnings);
      } else void this.run(record.id);
    }
  }
  async stop(): Promise<void> {
    this.stopped = true;
    // Invalidate continuations before awaiting: stopped attempts cannot start another cleanup.
    for (const attempt of this.active.values()) attempt.cancel();
    this.active.clear();
    // A terminal state can be visible while advance's changed callback is still
    // pruning storage. Those continuations outlive the attempt's invalidation.
    if (!this.cleanups.size && !this.continuations.size) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled([...this.continuations, ...this.cleanups]),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, 2_000); }),
      ]);
    } finally { if (timer) clearTimeout(timer); }
  }
}
