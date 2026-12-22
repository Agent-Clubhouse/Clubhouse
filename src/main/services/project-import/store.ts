import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { getBaseDirPath } from '../base-dir';
import { appLog } from '../log-service';
import { markImportsChanged } from './change-signal';
import { retirementFileWitness } from './retirement-witness';
import { ACTIVE_PHASES, IMPORT_EFFECTS, ImportError, containsControlCharacters, validateGithubUrl, validateImportBranch, type ImportPlan, type ImportReceipt, type ImportState } from './types';

export const IMPORT_STATE_MAX_BYTES = 128 * 1024;
/** In-flight imports and unused previews at once. Finished outcomes are history and don't count (#4523). */
export const IMPORT_HISTORY_MAX = 32;
const PHASES = new Set([...ACTIVE_PHASES, 'completed', 'partial', 'cancelled', 'interrupted', 'failed']);
const ID = /^[a-f0-9-]{36}$/;
const HASH = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

function fileSignature(stat: fs.BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.mode}:${stat.nlink}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

async function verifyMissingParent(file: string): Promise<void> {
  let directory = path.dirname(file);
  for (let probes = 0; probes < 128; probes++) {
    let stat: fs.BigIntStats;
    try {
      stat = await fsp.lstat(directory, { bigint: true });
    } catch (error) {
      // telemetry-exempt: only verified absence is accepted; filesystem paths/errors stay private.
      const parent = path.dirname(directory);
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && parent !== directory) {
        directory = parent;
        continue;
      }
      throw new ImportError('history_unavailable', 'Import history absence cannot be verified safely. Existing state was not replaced.');
    }
    if (stat.isDirectory() && !stat.isSymbolicLink()) return;
    throw new ImportError('history_unavailable', 'Import history has an unsafe parent. Existing state was not replaced.');
  }
  throw new ImportError('history_unavailable', 'Import history absence exceeds the bounded parent inspection. Existing state was not replaced.');
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function keys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function boundedString(value: unknown, max = 4096): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !containsControlCharacters(value);
}

function validPlan(value: unknown): value is ImportPlan {
  if (!object(value) || !keys(value, ['id', 'agentId', 'url', 'defaultBranch', 'branch', 'commit', 'headCommit', 'destination', 'parent', 'parentIdentity', 'createdAt', 'expiresAt', 'effects'])) return false;
  if (typeof value.id !== 'string' || !ID.test(value.id) || !boundedString(value.agentId, 200)
    || !boundedString(value.url, 200) || !boundedString(value.branch, 200) || !boundedString(value.defaultBranch, 200)
    || typeof value.commit !== 'string' || !HASH.test(value.commit) || typeof value.headCommit !== 'string' || !HASH.test(value.headCommit)
    || !boundedString(value.destination) || !path.isAbsolute(value.destination) || !boundedString(value.parent) || !path.isAbsolute(value.parent)
    || path.dirname(value.destination) !== value.parent || !boundedString(value.parentIdentity, 100)
    || typeof value.createdAt !== 'number' || !Number.isSafeInteger(value.createdAt) || value.createdAt < 0
    || typeof value.expiresAt !== 'number' || !Number.isSafeInteger(value.expiresAt) || value.expiresAt <= value.createdAt
    || JSON.stringify(value.effects) !== JSON.stringify(IMPORT_EFFECTS)) return false;
  try {
    return validateGithubUrl(value.url) === value.url && validateImportBranch(value.branch) === value.branch
      && validateImportBranch(value.defaultBranch) === value.defaultBranch;
  } catch {
    // telemetry-exempt: the caller refuses the corrupt lifecycle store without overwriting it.
    return false;
  }
}

function validReceipt(value: unknown): value is ImportReceipt {
  return object(value) && keys(value, ['id', 'plan', 'phase', 'updatedAt', 'directoryIdentity', 'cloneCompleted', 'projectId', 'gitignore', 'reason', 'failedAt', 'progress', 'agentCreated', 'agentStarted', 'agentCreation', 'retirement'])
    && typeof value.id === 'string' && ID.test(value.id) && validPlan(value.plan)
    && typeof value.phase === 'string' && PHASES.has(value.phase)
    && typeof value.updatedAt === 'number' && Number.isSafeInteger(value.updatedAt)
    && typeof value.cloneCompleted === 'boolean' && value.agentCreated === false && value.agentStarted === false
    && (value.directoryIdentity === undefined || boundedString(value.directoryIdentity, 100))
    && (value.projectId === undefined || boundedString(value.projectId, 200))
    && (value.gitignore === undefined || ['updated', 'unchanged', 'failed'].includes(String(value.gitignore)))
    && (value.reason === undefined || (typeof value.reason === 'string' && /^[a-z_]{1,100}$/.test(value.reason)))
    && (value.failedAt === undefined || (typeof value.failedAt === 'string' && PHASES.has(value.failedAt)))
    && (value.agentCreation === undefined || (object(value.agentCreation)
      && keys(value.agentCreation, ['key', 'requestId', 'phase', 'agentId'])
      && typeof value.agentCreation.key === 'string' && /^[a-f0-9]{64}$/.test(value.agentCreation.key)
      && typeof value.agentCreation.requestId === 'string' && ID.test(value.agentCreation.requestId)
      && ['reserved', 'completed', 'failed'].includes(String(value.agentCreation.phase))
      && (value.agentCreation.agentId === undefined || boundedString(value.agentCreation.agentId, 200))
      && (value.agentCreation.receiptSaved === undefined || (value.agentCreation.receiptSaved === false && value.agentCreation.phase === 'completed'))
      && (value.agentCreation.phase !== 'completed' || boundedString(value.agentCreation.agentId, 200))))
    && (value.retirement === undefined || (object(value.retirement)
      && keys(value.retirement, ['id', 'importId', 'agentId', 'destination', 'directoryIdentity', 'project', 'outcome', 'reviewedAt', 'phase'])
      && typeof value.retirement.id === 'string' && ID.test(value.retirement.id)
      && value.retirement.importId === value.id && value.retirement.agentId === value.plan.agentId
      && value.retirement.destination === value.plan.destination
      && (value.retirement.directoryIdentity === undefined || boundedString(value.retirement.directoryIdentity, 100))
      && (value.retirement.project === undefined || (object(value.retirement.project)
        && keys(value.retirement.project, ['id', 'path']) && boundedString(value.retirement.project.id, 200)
        && value.retirement.project.path === value.plan.destination))
      && object(value.retirement.outcome) && keys(value.retirement.outcome, ['phase', 'reason', 'failedAt'])
      && ['failed', 'cancelled', 'interrupted'].includes(String(value.retirement.outcome.phase))
      && (value.retirement.outcome.reason === undefined || (typeof value.retirement.outcome.reason === 'string' && /^[a-z_]{1,100}$/.test(value.retirement.outcome.reason)))
      && (value.retirement.outcome.failedAt === undefined || ['reserved', 'initializing'].includes(String(value.retirement.outcome.failedAt)))
      && Number.isSafeInteger(value.retirement.reviewedAt) && Number(value.retirement.reviewedAt) >= 0
      && ['pending', 'completed'].includes(String(value.retirement.phase))
      && !value.cloneCompleted && !value.projectId && !value.agentCreation))
    && (value.progress === undefined || (typeof value.progress === 'number' && Number.isInteger(value.progress) && value.progress >= 0 && value.progress <= 100));
}

/** An import still in flight: its outcome isn't settled yet. */
export function isLiveReceipt(receipt: ImportReceipt): boolean {
  return ACTIVE_PHASES.has(receipt.phase) && !receipt.retirement;
}

function encodedBytes(state: ImportState): number {
  return Buffer.byteLength(`${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

/**
 * Makes room near the byte limit by dropping the oldest receipts whose retirement completed and
 * that name no project, with their plans (#4523). Their provenance stays retired in the project
 * registry, which no longer reads them. Any other receipt is kept, so the write can still refuse.
 */
export function compactRetiredReceipts(state: ImportState): void {
  if (encodedBytes(state) <= IMPORT_STATE_MAX_BYTES) return;
  const retired = state.receipts
    .filter((r) => r.retirement?.phase === 'completed' && !r.retirement.project && !r.projectId)
    .sort((a, b) => a.updatedAt - b.updatedAt);
  for (const receipt of retired) {
    state.receipts = state.receipts.filter((r) => r !== receipt);
    state.plans = state.plans.filter((p) => p.id !== receipt.plan.id);
    if (encodedBytes(state) <= IMPORT_STATE_MAX_BYTES) return;
  }
}

export function encodeImportState(state: ImportState): string {
  const body = `${JSON.stringify(state, null, 2)}\n`;
  if (Buffer.byteLength(body, 'utf8') > IMPORT_STATE_MAX_BYTES) {
    throw new ImportError('history_limit', 'Import history reached its byte limit. Existing imports are preserved; no new filesystem operation was started. Retiring stopped imports in Repository imports frees room; completed imports are kept.');
  }
  return body;
}

export function decodeImportState(raw: string): ImportState {
  const invalid = () => new ImportError('history_corrupt', 'Import history is unreadable or has an unsupported schema. It was not replaced. Restore the app-owned project-imports.json from a known-good backup before importing again.');
  if (Buffer.byteLength(raw, 'utf8') > IMPORT_STATE_MAX_BYTES) throw invalid();
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    // telemetry-exempt: the explicit corrupt-history result preserves the original bytes.
    throw invalid();
  }
  if (!object(value) || !keys(value, ['version', 'plans', 'receipts']) || value.version !== 1
    || !Array.isArray(value.plans) || value.plans.length > IMPORT_HISTORY_MAX || !value.plans.every(validPlan)
    || !Array.isArray(value.receipts) || !value.receipts.every(validReceipt)
    || value.receipts.filter(isLiveReceipt).length > IMPORT_HISTORY_MAX
    || new Set(value.plans.map((p) => p.id)).size !== value.plans.length
    || new Set(value.receipts.map((r) => r.id)).size !== value.receipts.length
    || new Set(value.receipts.map((r) => r.plan.id)).size !== value.receipts.length) throw invalid();
  return { version: 1, plans: value.plans, receipts: value.receipts };
}

type HistoryCategory = 'read_version' | 'temp_seal' | 'commit' | 'close';
interface FileSeal { stat: fs.BigIntStats; bytes: Buffer }
const VERSION_FIELDS = ['dev', 'ino', 'mode', 'nlink', 'size', 'mtimeNs', 'ctimeNs'] as const;
const SAFE_OPEN = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

function historyUnavailable(category: HistoryCategory, stage: string, fields: readonly string[] = []): ImportError {
  appLog('core:project', 'warn', 'Import history verification failed', { meta: { category, stage, fields } });
  return new ImportError('history_unavailable', 'Import history could not be verified safely. Existing history and checkout/project state were preserved; inspect status before retrying.');
}

function changedFields(expected: fs.BigIntStats, actual: fs.BigIntStats): string[] {
  return VERSION_FIELDS.filter(field => expected[field] !== actual[field]);
}

function regular(stat: fs.BigIntStats): boolean {
  return stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1n;
}

/** Ctime is a candidate for byte verification, never permission to adopt a newer version. */
function checkVersion(expected: fs.BigIntStats, actual: fs.BigIntStats, category: HistoryCategory, stage: string): boolean {
  const fields = changedFields(expected, actual);
  if (!regular(actual) || fields.some(field => field !== 'ctimeNs')) throw historyUnavailable(category, stage, fields);
  return fields.includes('ctimeNs');
}

function readBounded(fd: number): Buffer {
  const buffer = Buffer.alloc(IMPORT_STATE_MAX_BYTES + 1);
  let total = 0;
  while (total < buffer.length) {
    const bytes = fs.readSync(fd, buffer, total, buffer.length - total, total);
    if (!bytes) break;
    total += bytes;
  }
  if (total > IMPORT_STATE_MAX_BYTES) throw new ImportError('history_corrupt', 'Import history exceeds its byte limit. Existing state was not replaced.');
  return buffer.subarray(0, total);
}

/** Two bounded passes at most, always comparing the same previously sealed bytes. */
function verifySeal(fd: number, file: string, seal: FileSeal, category: HistoryCategory, stage: string): FileSeal {
  let ctimeDrift = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    const opened = fs.fstatSync(fd, { bigint: true });
    const current = fs.lstatSync(file, { bigint: true });
    ctimeDrift = checkVersion(seal.stat, opened, category, stage) || ctimeDrift;
    ctimeDrift = checkVersion(seal.stat, current, category, stage) || ctimeDrift;
    let bytes: Buffer;
    try { bytes = readBounded(fd); } catch {
      // telemetry-exempt: oversized or unreadable staged/current bytes are never adopted.
      throw historyUnavailable(category, `${stage}_bytes`);
    }
    if (!bytes.equals(seal.bytes)) throw historyUnavailable(category, `${stage}_bytes`);
    const after = fs.fstatSync(fd, { bigint: true });
    const atPath = fs.lstatSync(file, { bigint: true });
    ctimeDrift = checkVersion(seal.stat, after, category, stage) || ctimeDrift;
    ctimeDrift = checkVersion(seal.stat, atPath, category, stage) || ctimeDrift;
    if ([current, after, atPath].every(stat => fileSignature(stat) === fileSignature(opened))) {
      if (ctimeDrift) appLog('core:project', 'info', 'Import history metadata drift verified against exact bytes', {
        meta: { category, stage, fields: ['ctimeNs'] },
      });
      return { stat: after, bytes: seal.bytes };
    }
  }
  throw historyUnavailable(category, `${stage}_churn`, ['ctimeNs']);
}

/** Establish exact original encoded bytes before the asynchronous checked windows.
 * No drift is tolerated during this initial, bounded synchronous acquisition.
 * This is cooperative shared-host protection, not an atomic filesystem boundary.
 */
function captureSeal(file: string): FileSeal | undefined {
  const before = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!before) return undefined;
  if (!regular(before)) throw historyUnavailable('read_version', 'baseline_type');
  const fd = fs.openSync(file, SAFE_OPEN);
  let result: FileSeal | undefined;
  let failure: ImportError | undefined;
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!regular(opened) || fileSignature(opened) !== fileSignature(before)) throw historyUnavailable('read_version', 'baseline_open', changedFields(before, opened));
    const bytes = readBounded(fd);
    const after = fs.fstatSync(fd, { bigint: true });
    const atPath = fs.lstatSync(file, { bigint: true });
    if (!regular(atPath) || bytes.length !== Number(before.size)
      || fileSignature(after) !== fileSignature(before) || fileSignature(atPath) !== fileSignature(before)) {
      throw historyUnavailable('read_version', 'baseline_read', changedFields(before, after));
    }
    result = { stat: after, bytes };
  } catch (error) {
    // telemetry-exempt: baseline acquisition never exposes raw filesystem diagnostics.
    failure = error instanceof ImportError ? error : historyUnavailable('read_version', 'baseline_io');
  } finally {
    try { fs.closeSync(fd); } catch {
      // telemetry-exempt: descriptor diagnostics and private paths stay local.
      failure = historyUnavailable('close', 'baseline');
    }
  }
  if (failure) throw failure;
  return result;
}

export class ImportStore {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly file = path.join(getBaseDirPath(), 'project-imports.json')) {}

  private async read(): Promise<{ state: ImportState; seal?: FileSeal }> {
    let seal: FileSeal | undefined;
    try { seal = captureSeal(this.file); } catch (error) {
      // telemetry-exempt: only schema/verification categories, never raw filesystem diagnostics.
      if (error instanceof ImportError) throw error;
      throw historyUnavailable('read_version', 'baseline_io');
    }
    let before: fs.BigIntStats;
    try {
      before = await fsp.lstat(this.file, { bigint: true });
    } catch (error) {
      if (!seal && (error as NodeJS.ErrnoException).code === 'ENOENT') {
        await verifyMissingParent(this.file);
        return { state: { version: 1, plans: [], receipts: [] } };
      }
      throw historyUnavailable('read_version', 'path_io');
    }
    if (!seal) throw historyUnavailable('read_version', 'appeared');
    const pathDrift = checkVersion(seal.stat, before, 'read_version', 'path');
    let handle: fsp.FileHandle;
    try { handle = await fsp.open(this.file, SAFE_OPEN); } catch {
      // telemetry-exempt: a previously observed ledger never becomes an empty-store fallback.
      throw historyUnavailable('read_version', 'open_io');
    }
    let result: { state: ImportState; seal: FileSeal } | undefined;
    let failure: ImportError | undefined;
    try {
      const opened = await handle.stat({ bigint: true });
      const openDrift = checkVersion(seal.stat, opened, 'read_version', 'open');
      const buffer = Buffer.alloc(IMPORT_STATE_MAX_BYTES + 1);
      let total = 0;
      while (total < buffer.length) {
        const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
        if (!bytesRead) break;
        total += bytesRead;
      }
      if (!buffer.subarray(0, total).equals(seal.bytes)) throw historyUnavailable('read_version', 'read_bytes');
      const after = await handle.stat({ bigint: true });
      const atPath = await fsp.lstat(this.file, { bigint: true });
      const afterDrift = checkVersion(seal.stat, after, 'read_version', 'after_read');
      const finalDrift = checkVersion(seal.stat, atPath, 'read_version', 'after_path');
      seal = verifySeal(handle.fd, this.file, seal, 'read_version', 'read_seal');
      if (pathDrift || openDrift || afterDrift || finalDrift) appLog('core:project', 'info', 'Import history metadata drift verified against exact bytes', {
        meta: { category: 'read_version', stage: 'async_read', fields: ['ctimeNs'] },
      });
      result = { state: decodeImportState(seal.bytes.toString('utf8')), seal };
    } catch (error) {
      // telemetry-exempt: filesystem diagnostics and lifecycle paths stay private.
      failure = error instanceof ImportError ? error : historyUnavailable('read_version', 'read_io');
    } finally {
      try { await handle.close(); } catch {
        // telemetry-exempt: failed close remains explicit even after a successful read.
        failure = historyUnavailable('close', 'read');
      }
    }
    if (failure) throw failure;
    return result!;
  }

  /** Seal the exact journal committed by this operation; never adopt a later valid ledger. */
  retirementCommitWitness(expected: ImportState): () => void {
    const witness = retirementFileWitness(this.file, IMPORT_STATE_MAX_BYTES);
    decodeImportState(witness.bytes.toString('utf8'));
    if (!witness.bytes.equals(Buffer.from(encodeImportState(expected), 'utf8'))) {
      throw new ImportError('retirement_changed', 'The durable retirement intent changed before provenance commit.');
    }
    return witness.check;
  }

  async get(): Promise<ImportState> {
    await this.queue;
    return (await this.read()).state;
  }

  update(
    fn: (state: ImportState) => void,
    hooks?: { precondition?: () => void; onCommitted?: () => void },
  ): Promise<ImportState> {
    const operation = this.queue.then(async () => {
      hooks?.precondition?.();
      const { state, seal: original } = await this.read();
      hooks?.precondition?.();
      fn(state);
      const body = encodeImportState(state);
      decodeImportState(body);
      hooks?.precondition?.();
      try { await fsp.mkdir(path.dirname(this.file), { recursive: true }); } catch {
        // telemetry-exempt: parent creation diagnostics remain private.
        throw historyUnavailable('temp_seal', 'parent');
      }
      const temp = `${this.file}.${randomUUID()}.tmp`;
      let handle: fsp.FileHandle;
      try { handle = await fsp.open(temp, 'wx+', 0o600); } catch {
        // telemetry-exempt: temporary-file open errors contain private filesystem details.
        throw historyUnavailable('temp_seal', 'open');
      }
      const expected = Buffer.from(body, 'utf8');
      let created: fs.BigIntStats | undefined;
      let staged: FileSeal | undefined;
      let committed = false;
      let failure: ImportError | undefined;
      let category: HistoryCategory = 'temp_seal';
      let stage = 'create';
      const verifyOwned = (stat: fs.BigIntStats) => {
        if (!created || !regular(stat) || stat.dev !== created.dev || stat.ino !== created.ino || stat.mode !== created.mode) {
          throw historyUnavailable('temp_seal', 'identity', created ? changedFields(created, stat) : []);
        }
      };
      try {
        created = fs.fstatSync(handle.fd, { bigint: true });
        if (!regular(created) || created.size !== 0n) throw historyUnavailable(category, stage);
        staged = verifySeal(handle.fd, temp, { stat: created, bytes: Buffer.alloc(0) }, category, stage);
        stage = 'write';
        await handle.writeFile(body, 'utf8');
        const written = fs.fstatSync(handle.fd, { bigint: true });
        verifyOwned(written);
        if (written.size !== BigInt(expected.length)) throw historyUnavailable(category, stage, ['size']);
        staged = verifySeal(handle.fd, temp, { stat: written, bytes: expected }, category, stage);
        stage = 'sync';
        await handle.sync();
        staged = verifySeal(handle.fd, temp, staged, category, stage);
        // Preserve both final guards. If ctime moves during the other seal's check,
        // repeat the pair once against the same original bytes, never newer state.
        for (let attempt = 0; attempt < 2; attempt++) {
          category = 'commit'; stage = 'original';
          let verifiedOriginal: FileSeal | undefined;
          if (original) {
            const fd = fs.openSync(this.file, SAFE_OPEN);
            try { verifiedOriginal = verifySeal(fd, this.file, original, category, stage); }
            finally {
              try { fs.closeSync(fd); } catch {
                // telemetry-exempt: classify close failure without raw descriptor diagnostics.
                category = 'close'; stage = 'original';
                failure = historyUnavailable(category, stage);
              }
            }
            if (failure) throw failure;
          }
          category = 'temp_seal'; stage = 'precommit';
          staged = verifySeal(handle.fd, temp, staged, category, stage);
          category = 'commit'; stage = 'final_version';
          const current = fs.lstatSync(this.file, { bigint: true, throwIfNoEntry: false });
          if (!original) {
            if (current) throw historyUnavailable(category, 'appeared');
            break;
          }
          if (!current) throw historyUnavailable(category, 'disappeared');
          checkVersion(original.stat, current, category, stage);
          if (fileSignature(current) === fileSignature(verifiedOriginal!.stat)) break;
          if (attempt === 1) throw historyUnavailable(category, 'final_churn', ['ctimeNs']);
        }
        hooks?.precondition?.();
        stage = 'rename';
        await fsp.rename(temp, this.file);
        committed = true;
        markImportsChanged();
        hooks?.onCommitted?.();
      } catch (error) {
        // telemetry-exempt: cleanup only the exact owned staged bytes; preserve unexpected state.
        failure = error instanceof ImportError ? error : historyUnavailable(category, `${stage}_io`);
        try {
          if (!staged) throw failure;
          verifySeal(handle.fd, temp, staged, 'temp_seal', 'cleanup');
          fs.unlinkSync(temp);
        } catch {
          // telemetry-exempt: no paths, raw errors or contents enter diagnostics.
          appLog('core:project', 'warn', 'Import history commit failed; unexpected temporary state was preserved', {
            meta: { category: 'temp_seal', stage: 'cleanup' },
          });
        }
      } finally {
        try { await handle.close(); } catch {
          // telemetry-exempt: retain truthful postcommit-close semantics, without raw diagnostics.
          appLog('core:project', 'warn', 'Import history descriptor could not be closed safely', { meta: { category: 'close', stage: 'temp', committed } });
          failure = new ImportError('history_unavailable', committed
            ? 'Import history was committed, but its file could not be closed safely. Inspect status before retrying.'
            : 'Import history could not be closed safely. Existing committed history was preserved; inspect status before retrying.');
        }
      }
      if (failure) throw failure;
      return state;
    });
    this.queue = operation.catch((): void => {});
    return operation;
  }
}
