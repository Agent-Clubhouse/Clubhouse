/**
 * Owned app-data self-handoff store for handoff-gated provider moves (#5886).
 *
 * - Stores one verified JSON handoff record per agent under Clubhouse's owned
 *   app-data directory (never inside the agent's git worktree, so uncommitted
 *   repository files are never polluted or modified).
 * - Enforces trusted-root parent-chain verification, exclusive 0600 temp files
 *   with fsync + atomic rename, and descriptor dev/ino/nlink/uid verification
 *   on read and unlink.
 * - Sanitizes ANSI/control sequences, redacts recognized secret values, bounds
 *   payload size (<= 32 KiB total, <= 16 KiB summary), and verifies a canonical
 *   SHA-256 content digest on every read (fail closed -> null).
 * - Captures live read-only git worktree state and live owned helper inventory
 *   directly from Clubhouse's real helper state so an agent cannot forge or
 *   omit helpers.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { app } from 'electron';
import type { DurableAgentConfig, OrchestratorId, Project } from '../../shared/types';
import { canonical } from '../../shared/canonical';
import { hasAsciiControl } from '../../shared/ascii-control';
import { redactSecretValues } from '../telemetry/diag-redaction';
import { getAgentRuntime } from './agent-runtime';
import * as agentConfig from './agent-config';
import { agentRegistry } from './agent-registry';
import * as agentSystem from './agent-system';
import { getGitInfo } from './git-service';
import { withoutClubhouseOwnedChanges } from './clubhouse-owned-files';
import { listHelpersEverywhere } from './helper-index';
import { isHelperSpawning } from './helper-activity';
import * as projectStore from './project-store';

export const MOVE_HANDOFF_FILENAME = 'move-handoff.json';
export const MAX_MOVE_HANDOFF_FILE_BYTES = 32 * 1024;
export const MAX_MOVE_HANDOFF_SUMMARY_CHARS = 16 * 1024;
export const DEFAULT_MAX_HANDOFF_WAKE_CHARS = 12_000;
const MAX_HELPER_ENTRIES = 100;
const MAX_FIELD_CHARS = 256;
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

// eslint-disable-next-line no-control-regex -- Handoff text must strip terminal escapes and nonprinting controls before redaction.
const ANSI_AND_CONTROL = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-_]|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

export interface MoveHandoffWorktreeSnapshot {
  branch: string | null;
  head: string | null;
  dirtyFiles: number;
}

export interface MoveHandoffHelperEntry {
  helperId: string;
  name: string;
  project: string;
  status: string;
  branch: string | null;
  provider: string | null;
  model: string | null;
  dirty: number;
  ahead: number;
  behind: number;
}

export interface ProviderMoveHandoff {
  version: 1;
  handoffId: string;
  agentId: string;
  projectPath: string;
  writtenAt: string;
  fromProvider: OrchestratorId | null;
  summary: string;
  worktree?: MoveHandoffWorktreeSnapshot;
  helpers: MoveHandoffHelperEntry[];
  digest: string;
}

export interface WriteMoveHandoffResult {
  handoff: ProviderMoveHandoff;
  bytes: number;
  helperCount: number;
  dirtyFiles: number;
  truncated: boolean;
}

type ProviderMoveHandoffBody = Omit<ProviderMoveHandoff, 'digest'>;

function sanitizeMultiline(raw: string, maxChars: number): { text: string; truncated: boolean } {
  const normalized = raw.replace(/\r\n?/g, '\n');
  const cleaned = redactSecretValues(normalized.replace(ANSI_AND_CONTROL, '')).trim();
  if (cleaned.length <= maxChars) return { text: cleaned, truncated: false };
  const cut = Math.max(0, maxChars - 12);
  return { text: `${cleaned.slice(0, cut)}…[truncated]`, truncated: true };
}

function sanitizeInline(raw: string, maxChars = MAX_FIELD_CHARS): string {
  const cleaned = redactSecretValues(raw.replace(ANSI_AND_CONTROL, '').replace(/[\r\n\t]+/g, ' ')).trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxChars - 1))}…`;
}

function isSafeAgentId(agentId: string): boolean {
  return !!agentId && agentId !== '.' && agentId !== '..' && !/[\\/\0]/.test(agentId);
}

function segment(id: string): string {
  return encodeURIComponent(id).replace(/\./g, '%2E');
}

function isOwnedByCurrentUser(st: fs.BigIntStats): boolean {
  if (typeof process.getuid !== 'function') return true;
  return st.uid === BigInt(process.getuid());
}

function sameInode(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function assertOwnedRegularFile(lst: fs.BigIntStats, fst: fs.BigIntStats): void {
  if (!lst.isFile() || lst.isSymbolicLink() || !fst.isFile()) {
    throw new Error('Refusing non-regular move handoff file');
  }
  if (!sameInode(lst, fst)) {
    throw new Error('Move handoff file identity changed during check');
  }
  if (lst.nlink !== 1n || fst.nlink !== 1n) {
    throw new Error('Refusing hard-linked move handoff file');
  }
  if (!isOwnedByCurrentUser(lst) || !isOwnedByCurrentUser(fst)) {
    throw new Error('Refusing move handoff file not owned by current user');
  }
}

interface VerifiedDirChain {
  dir: string;
  entries: Array<{ path: string; stat: fs.BigIntStats }>;
}

function chainSegmentsForAgent(agentId: string): { userData: string; segments: string[] } | null {
  if (!isSafeAgentId(agentId)) return null;
  const userData = path.resolve(app.getPath('userData'));
  return { userData, segments: ['agent-logs', 'chat', segment(agentId)] };
}

async function verifyOwnedDirChain(agentId: string, createMissing: boolean): Promise<VerifiedDirChain | null> {
  const spec = chainSegmentsForAgent(agentId);
  if (!spec) {
    if (createMissing) throw new Error('Unsafe agent ID or app-data root');
    return null;
  }

  let trustedRoot: string;
  try {
    trustedRoot = await fsp.realpath(spec.userData);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT' && createMissing) {
      await fsp.mkdir(spec.userData, { recursive: true, mode: 0o700 });
      trustedRoot = await fsp.realpath(spec.userData);
    } else if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    } else {
      throw err;
    }
  }

  const rootStat = await fsp.lstat(trustedRoot, { bigint: true });
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || !isOwnedByCurrentUser(rootStat)) {
    if (createMissing) throw new Error('Refusing unsafe userData directory');
    return null;
  }

  const entries: Array<{ path: string; stat: fs.BigIntStats }> = [{ path: trustedRoot, stat: rootStat }];
  let current = trustedRoot;
  for (const part of spec.segments) {
    current = path.join(current, part);
    let st: fs.BigIntStats;
    try {
      st = await fsp.lstat(current, { bigint: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        if (!createMissing) return null;
        try {
          await fsp.mkdir(current, { mode: 0o700 });
        } catch (mkdirErr) {
          if ((mkdirErr as NodeJS.ErrnoException).code !== 'EEXIST') throw mkdirErr;
        }
        st = await fsp.lstat(current, { bigint: true });
      } else {
        throw err;
      }
    }
    if (!st.isDirectory() || st.isSymbolicLink() || !isOwnedByCurrentUser(st)) {
      if (createMissing) throw new Error('Refusing symlinked or unsafe parent directory');
      return null;
    }
    entries.push({ path: current, stat: st });
  }

  if (await fsp.realpath(current) !== current) {
    if (createMissing) throw new Error('Refusing redirected agent directory');
    return null;
  }

  return { dir: current, entries };
}

async function assertDirChainUnchanged(chain: VerifiedDirChain): Promise<void> {
  for (const entry of chain.entries) {
    const st = await fsp.lstat(entry.path, { bigint: true });
    if (!st.isDirectory() || st.isSymbolicLink() || !isOwnedByCurrentUser(st) || !sameInode(st, entry.stat)) {
      throw new Error('Parent directory chain changed during move handoff operation');
    }
  }
}

async function syncDirectoryBestEffort(dir: string, expectedStat: fs.BigIntStats): Promise<void> {
  if (process.platform === 'win32') return;
  let dirHandle: fsp.FileHandle | undefined;
  try {
    dirHandle = await fsp.open(dir, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0));
    const st = await dirHandle.stat({ bigint: true });
    if (sameInode(st, expectedStat)) await dirHandle.sync();
  } catch {
    // telemetry-exempt: directory fsync is best-effort on filesystems that disallow it.
  } finally {
    await dirHandle?.close().catch((): void => undefined);
  }
}

function computeHandoffDigest(body: ProviderMoveHandoffBody): string {
  return crypto.createHash('sha256').update(canonical(body)).digest('hex');
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string) => {
    const resolved = path.resolve(p);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return norm(a) === norm(b);
}

async function resolveProjectLabel(projects: readonly Project[], projectPath: string): Promise<string> {
  const exact = projects.find((p) => samePath(p.path, projectPath));
  if (exact) return sanitizeInline(exact.displayName || exact.name || path.basename(projectPath), 128);
  if (typeof agentConfig.isSameProject === 'function') {
    for (const p of projects) {
      try {
        if (await agentConfig.isSameProject(p.path, projectPath)) {
          return sanitizeInline(p.displayName || p.name || path.basename(projectPath), 128);
        }
      } catch {
        // telemetry-exempt: fall back to basename on path comparison failure.
      }
    }
  }
  return sanitizeInline(path.basename(projectPath) || projectPath, 128);
}

function liveHelperStatus(helper: DurableAgentConfig): string {
  if (helper.creation?.state === 'creating') return 'creating';
  if (helper.creation?.state === 'failed') return 'failed';
  if (isHelperSpawning(helper.id)) return 'starting';
  if (agentSystem.isAgentStopping(helper.id)) return 'stopping';
  if (agentSystem.isAgentRunning(helper.id)) {
    const runtime = getAgentRuntime(helper.id);
    const state = runtime?.kind === 'chat' ? runtime.getState() : 'running';
    return state === 'sleeping' ? 'running' : state;
  }
  return 'sleeping';
}

function nonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0;
}

async function captureWorktreeSnapshot(cwd: string, fallbackBranch?: string): Promise<MoveHandoffWorktreeSnapshot | undefined> {
  try {
    const git = await getGitInfo(cwd);
    if (!git.hasGit || git.statusError) return undefined;
    const dirty = (await withoutClubhouseOwnedChanges(cwd, git.status)).length;
    const rawBranch = git.branch || fallbackBranch || null;
    const rawHead = git.log?.[0]?.shortHash || git.log?.[0]?.hash || null;
    return {
      branch: rawBranch ? (sanitizeInline(rawBranch, 128) || null) : null,
      head: rawHead ? (sanitizeInline(rawHead, 64) || null) : null,
      dirtyFiles: nonNegativeInt(dirty),
    };
  } catch {
    // telemetry-exempt: read-only worktree snapshot degrades cleanly when git is unavailable.
    return undefined;
  }
}

async function captureHelperInventory(projectPath: string, agentId: string): Promise<MoveHandoffHelperEntry[]> {
  let entries: Awaited<ReturnType<typeof listHelpersEverywhere>>;
  try {
    entries = await listHelpersEverywhere(projectPath, agentId);
  } catch {
    // telemetry-exempt: helper inventory capture degrades cleanly to empty if index is unavailable.
    return [];
  }
  if (!entries.length) return [];

  let projects: Project[] = [];
  try {
    projects = await projectStore.list();
  } catch {
    // telemetry-exempt: project names degrade to folder basenames.
  }

  const boundedEntries = entries.slice(0, MAX_HELPER_ENTRIES);
  const helpers = await Promise.all(boundedEntries.map(async ({ projectPath: helperPath, config: helper }): Promise<MoveHandoffHelperEntry> => {
    const project = helper.controllerHelper
      ? (helper.targetProjectPath ? await resolveProjectLabel(projects, helper.targetProjectPath) : 'Dispatcher')
      : await resolveProjectLabel(projects, helperPath);
    let branch: string | null = helper.branch ? (sanitizeInline(helper.branch, 128) || null) : null;
    let dirty = 0;
    let ahead = 0;
    let behind = 0;
    if (!helper.creation && helper.worktreePath && (!helper.controllerHelper || !!helper.targetProjectPath)) {
      try {
        const git = await getGitInfo(helper.worktreePath);
        if (git.hasGit && !git.statusError) {
          const gitBranch = git.branch ? sanitizeInline(git.branch, 128) : '';
          if (gitBranch) branch = gitBranch;
          ahead = nonNegativeInt(git.ahead);
          behind = nonNegativeInt(git.behind);
          dirty = nonNegativeInt((await withoutClubhouseOwnedChanges(helper.worktreePath, git.status)).length);
        }
      } catch {
        // telemetry-exempt: read-only git inspection on a helper never fails the handoff.
      }
    }
    const model = helper.model && helper.model !== 'default' ? (sanitizeInline(helper.model, 128) || null) : null;
    return {
      helperId: sanitizeInline(helper.id, 128),
      name: sanitizeInline(helper.name, 128),
      project,
      status: sanitizeInline(liveHelperStatus(helper), 64),
      branch,
      provider: helper.orchestrator ? (sanitizeInline(helper.orchestrator, 64) || null) : null,
      model,
      dirty,
      ahead,
      behind,
    };
  }));

  return helpers;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isNullableBoundedString(value: unknown, maxLen: number): value is string | null {
  if (value === null) return true;
  return typeof value === 'string' && value.length > 0 && value.length <= maxLen && !hasAsciiControl(value);
}

function isBoundedString(value: unknown, maxLen: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLen && !hasAsciiControl(value);
}

function isValidIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 64
    && !hasAsciiControl(value) && ISO_TIMESTAMP_RE.test(value) && !Number.isNaN(Date.parse(value));
}

function parseVerifiedHandoff(raw: unknown, expectedAgentId: string): ProviderMoveHandoff | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (rec.version !== 1) return null;
  if (!isBoundedString(rec.handoffId, 128)) return null;
  if (rec.agentId !== expectedAgentId || !isSafeAgentId(rec.agentId)) return null;
  if (typeof rec.projectPath !== 'string' || !rec.projectPath || rec.projectPath.length > 2048 || rec.projectPath.includes('\0')) return null;
  if (!isValidIsoTimestamp(rec.writtenAt)) return null;
  if (!isNullableBoundedString(rec.fromProvider, 128)) return null;
  if (typeof rec.summary !== 'string' || !rec.summary.trim() || rec.summary.length > MAX_MOVE_HANDOFF_SUMMARY_CHARS) return null;
  if (typeof rec.digest !== 'string' || !SHA256_HEX_RE.test(rec.digest)) return null;

  let worktree: MoveHandoffWorktreeSnapshot | undefined;
  if (rec.worktree !== undefined) {
    if (!rec.worktree || typeof rec.worktree !== 'object' || Array.isArray(rec.worktree)) return null;
    const wt = rec.worktree as Record<string, unknown>;
    if (!isNullableBoundedString(wt.branch, 128)) return null;
    if (!isNullableBoundedString(wt.head, 64)) return null;
    if (!isNonNegativeSafeInteger(wt.dirtyFiles)) return null;
    worktree = { branch: wt.branch, head: wt.head, dirtyFiles: wt.dirtyFiles };
  }

  if (!Array.isArray(rec.helpers) || rec.helpers.length > MAX_HELPER_ENTRIES) return null;
  const helpers: MoveHandoffHelperEntry[] = [];
  for (const item of rec.helpers) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const h = item as Record<string, unknown>;
    if (!isBoundedString(h.helperId, 128)) return null;
    if (!isBoundedString(h.name, 128)) return null;
    if (!isBoundedString(h.project, 128)) return null;
    if (!isBoundedString(h.status, 64)) return null;
    if (!isNullableBoundedString(h.branch, 128)) return null;
    if (!isNullableBoundedString(h.provider, 64)) return null;
    if (!isNullableBoundedString(h.model, 128)) return null;
    if (!isNonNegativeSafeInteger(h.dirty)) return null;
    if (!isNonNegativeSafeInteger(h.ahead)) return null;
    if (!isNonNegativeSafeInteger(h.behind)) return null;
    helpers.push({
      helperId: h.helperId,
      name: h.name,
      project: h.project,
      status: h.status,
      branch: h.branch,
      provider: h.provider,
      model: h.model,
      dirty: h.dirty,
      ahead: h.ahead,
      behind: h.behind,
    });
  }

  const body: ProviderMoveHandoffBody = {
    version: 1,
    handoffId: rec.handoffId,
    agentId: rec.agentId,
    projectPath: rec.projectPath,
    writtenAt: rec.writtenAt,
    fromProvider: rec.fromProvider as OrchestratorId | null,
    summary: rec.summary,
    ...(worktree !== undefined && { worktree }),
    helpers,
  };

  const expectedDigest = computeHandoffDigest(body);
  const actualBuf = Buffer.from(rec.digest, 'hex');
  const expectedBuf = Buffer.from(expectedDigest, 'hex');
  if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
    return null;
  }

  return { ...body, digest: rec.digest };
}

/**
 * Atomically write a verified self-handoff for `agentId` into Clubhouse's owned
 * app-data directory. Never writes to or modifies the agent's git worktree.
 */
export async function writeMoveHandoff(
  agentId: string,
  projectPath: string,
  summary: string,
): Promise<WriteMoveHandoffResult> {
  if (!isSafeAgentId(agentId)) throw new Error('Invalid agent ID for move handoff');
  if (!projectPath || projectPath.includes('\0')) throw new Error('Invalid project path for move handoff');
  if (typeof summary !== 'string') throw new Error('Move handoff summary must be a string');

  const sanitizedSummary = sanitizeMultiline(summary, MAX_MOVE_HANDOFF_SUMMARY_CHARS);
  if (!sanitizedSummary.text) {
    throw new Error('Move handoff summary must not be empty');
  }

  const durable = await agentConfig.getDurableConfig(projectPath, agentId).catch((): null => null);
  const reg = agentRegistry.get(agentId);
  const rawFromProvider = reg?.orchestrator ?? durable?.orchestrator;
  const fromProvider = (rawFromProvider ? (sanitizeInline(rawFromProvider, 64) || null) : null) as OrchestratorId | null;
  const cwd = durable?.worktreePath || projectPath;

  const [worktree, helpers] = await Promise.all([
    captureWorktreeSnapshot(cwd, durable?.branch),
    captureHelperInventory(projectPath, agentId),
  ]);

  const handoffId = crypto.randomUUID();
  const writtenAt = new Date().toISOString();
  let currentSummary = sanitizedSummary.text;
  let truncated = sanitizedSummary.truncated;
  const currentHelpers = [...helpers];

  const buildPayload = (sum: string, helperList: MoveHandoffHelperEntry[]): { handoff: ProviderMoveHandoff; payload: string } => {
    const body: ProviderMoveHandoffBody = {
      version: 1,
      handoffId,
      agentId,
      projectPath,
      writtenAt,
      fromProvider,
      summary: sum,
      ...(worktree !== undefined && { worktree }),
      helpers: helperList,
    };
    const handoff: ProviderMoveHandoff = { ...body, digest: computeHandoffDigest(body) };
    return { handoff, payload: JSON.stringify(handoff) };
  };

  let built = buildPayload(currentSummary, currentHelpers);
  while (Buffer.byteLength(built.payload, 'utf8') > MAX_MOVE_HANDOFF_FILE_BYTES && currentSummary.length > 64) {
    const overflow = Buffer.byteLength(built.payload, 'utf8') - MAX_MOVE_HANDOFF_FILE_BYTES;
    const shrinkBy = Math.max(64, Math.ceil(overflow / 2) + 32);
    const nextLimit = Math.max(64, currentSummary.length - shrinkBy);
    currentSummary = sanitizeMultiline(currentSummary, nextLimit).text;
    truncated = true;
    built = buildPayload(currentSummary, currentHelpers);
  }
  while (Buffer.byteLength(built.payload, 'utf8') > MAX_MOVE_HANDOFF_FILE_BYTES && currentHelpers.length > 0) {
    currentHelpers.pop();
    truncated = true;
    built = buildPayload(currentSummary, currentHelpers);
  }
  const bytes = Buffer.byteLength(built.payload, 'utf8');
  if (bytes > MAX_MOVE_HANDOFF_FILE_BYTES) {
    throw new Error('Move handoff exceeds maximum allowed size');
  }

  const chain = await verifyOwnedDirChain(agentId, true);
  if (!chain) throw new Error('Could not verify owned directory for move handoff');

  const file = path.join(chain.dir, MOVE_HANDOFF_FILENAME);
  try {
    const existing = await fsp.lstat(file, { bigint: true });
    if (!existing.isFile() || existing.isSymbolicLink() || existing.nlink !== 1n || !isOwnedByCurrentUser(existing)) {
      throw new Error('Refusing unsafe existing move handoff destination');
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }

  const tmp = path.join(chain.dir, `${MOVE_HANDOFF_FILENAME}.${process.pid}.${crypto.randomBytes(12).toString('hex')}.tmp`);
  let handle: fsp.FileHandle | undefined;
  let tmpStat: fs.BigIntStats | undefined;
  let renamed = false;
  try {
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
    handle = await fsp.open(tmp, flags, 0o600);
    tmpStat = await handle.stat({ bigint: true });
    if (!tmpStat.isFile() || tmpStat.nlink !== 1n || !isOwnedByCurrentUser(tmpStat)) {
      throw new Error('Refusing unexpected temp file descriptor');
    }
    if (process.platform !== 'win32') await handle.chmod(0o600);
    await handle.writeFile(built.payload, 'utf8');
    await handle.sync();
    await assertDirChainUnchanged(chain);
    const tmpLinkStat = await fsp.lstat(tmp, { bigint: true });
    assertOwnedRegularFile(tmpLinkStat, tmpStat);
    await handle.close();
    handle = undefined;

    await fsp.rename(tmp, file);
    renamed = true;
    await syncDirectoryBestEffort(chain.dir, chain.entries[chain.entries.length - 1].stat);

    return {
      handoff: built.handoff,
      bytes,
      helperCount: built.handoff.helpers.length,
      dirtyFiles: built.handoff.worktree?.dirtyFiles ?? 0,
      truncated,
    };
  } finally {
    if (handle) await handle.close().catch((): void => undefined);
    if (!renamed && tmpStat) {
      try {
        const cur = await fsp.lstat(tmp, { bigint: true });
        if (cur.isFile() && !cur.isSymbolicLink() && cur.nlink === 1n && sameInode(cur, tmpStat)) {
          await fsp.unlink(tmp);
        }
      } catch {
        // telemetry-exempt: temp cleanup best-effort.
      }
    }
  }
}

/**
 * Read and verify the stored move handoff for `agentId`.
 * Fails closed to `null` if missing, unreadable, unsafe (symlink/hard-link/foreign owner),
 * oversized, malformed, bound to a different agentId, or digest-mismatched.
 */
export async function readMoveHandoff(agentId: string): Promise<ProviderMoveHandoff | null> {
  let handle: fsp.FileHandle | undefined;
  try {
    const chain = await verifyOwnedDirChain(agentId, false);
    if (!chain) return null;
    const file = path.join(chain.dir, MOVE_HANDOFF_FILENAME);
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    handle = await fsp.open(file, flags);
    const [lst, fst] = await Promise.all([
      fsp.lstat(file, { bigint: true }),
      handle.stat({ bigint: true }),
    ]);
    assertOwnedRegularFile(lst, fst);
    await assertDirChainUnchanged(chain);
    if (fst.size > BigInt(MAX_MOVE_HANDOFF_FILE_BYTES)) return null;
    const parsed: unknown = JSON.parse(await handle.readFile('utf8'));
    return parseVerifiedHandoff(parsed, agentId);
  } catch {
    // telemetry-exempt: missing, unreadable, corrupt, or unsafe handoff fails closed to null.
    return null;
  } finally {
    await handle?.close().catch((): void => undefined);
  }
}

/**
 * Remove the stored move handoff for `agentId` after verifying ownership and inode.
 * When `expectedHandoffId` is given, only removes the file if it still holds that exact handoff.
 */
export async function clearMoveHandoff(agentId: string, expectedHandoffId?: string): Promise<void> {
  let handle: fsp.FileHandle | undefined;
  try {
    const chain = await verifyOwnedDirChain(agentId, false);
    if (!chain) return;
    const file = path.join(chain.dir, MOVE_HANDOFF_FILENAME);
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    handle = await fsp.open(file, flags);
    const [lst, fst] = await Promise.all([
      fsp.lstat(file, { bigint: true }),
      handle.stat({ bigint: true }),
    ]);
    assertOwnedRegularFile(lst, fst);
    await assertDirChainUnchanged(chain);
    if (expectedHandoffId !== undefined) {
      if (fst.size > BigInt(MAX_MOVE_HANDOFF_FILE_BYTES)) return;
      const parsed: unknown = JSON.parse(await handle.readFile('utf8'));
      const verified = parseVerifiedHandoff(parsed, agentId);
      if (!verified || verified.handoffId !== expectedHandoffId) return;
    }
    await handle.close();
    handle = undefined;

    const preUnlink = await fsp.lstat(file, { bigint: true });
    assertOwnedRegularFile(preUnlink, fst);
    await assertDirChainUnchanged(chain);
    await fsp.unlink(file);
    await syncDirectoryBestEffort(chain.dir, chain.entries[chain.entries.length - 1].stat);
  } catch {
    // telemetry-exempt: already removed, missing, or refused as unsafe.
  } finally {
    await handle?.close().catch((): void => undefined);
  }
}

/**
 * Deterministically format a verified move handoff for wake delivery, strictly bounded
 * to `maxChars`. Prioritizes keeping metadata and the live helper inventory intact while
 * bounding the summary text if necessary.
 */
export function formatMoveHandoffForWake(
  handoff: ProviderMoveHandoff,
  maxChars = DEFAULT_MAX_HANDOFF_WAKE_CHARS,
): string {
  const budget = Math.max(512, maxChars);
  const headerLines = [
    '## Self-Handoff Written Before Provider Move',
    `- Handoff ID: ${sanitizeInline(handoff.handoffId, 128)}`,
    `- Written at: ${sanitizeInline(handoff.writtenAt, 64)}`,
    `- Previous provider: ${handoff.fromProvider ? sanitizeInline(handoff.fromProvider, 64) : 'unknown'}`,
  ];
  if (handoff.worktree) {
    const wt = handoff.worktree;
    headerLines.push(
      `- Worktree: branch ${wt.branch ? sanitizeInline(wt.branch, 128) : 'detached/unknown'}, ` +
      `head ${wt.head ? sanitizeInline(wt.head, 64) : 'unknown'}, ` +
      `${wt.dirtyFiles} uncommitted file${wt.dirtyFiles === 1 ? '' : 's'} (preserved untouched)`,
    );
  }

  const helperHeader = `### Owned Helpers (${handoff.helpers.length})`;
  const helperLines: string[] = [helperHeader];
  if (handoff.helpers.length === 0) {
    helperLines.push('- (none)');
  } else {
    const helperBudget = Math.max(256, Math.floor(budget * 0.45));
    let used = helperHeader.length;
    let included = 0;
    for (const h of handoff.helpers) {
      const line =
        `- ${sanitizeInline(h.name, 128)} (${sanitizeInline(h.helperId, 128)}) — ` +
        `status: ${sanitizeInline(h.status, 64)}, project: ${sanitizeInline(h.project, 128)}, ` +
        `provider: ${h.provider ? sanitizeInline(h.provider, 64) : 'default'}, ` +
        `model: ${h.model ? sanitizeInline(h.model, 128) : 'default'}, ` +
        `branch: ${h.branch ? sanitizeInline(h.branch, 128) : 'none'}, ` +
        `dirty: ${h.dirty}, ahead: ${h.ahead}, behind: ${h.behind}`;
      if (included > 0 && used + 1 + line.length + 48 > helperBudget) {
        const omitted = handoff.helpers.length - included;
        helperLines.push(`- (${omitted} additional helper${omitted === 1 ? '' : 's'} omitted for size)`);
        break;
      }
      helperLines.push(line);
      used += 1 + line.length;
      included++;
    }
  }

  const headerBlock = headerLines.join('\n');
  const summaryHeading = '### In-Flight Work & Next Steps';
  const helpersBlock = helperLines.join('\n');
  const fixedOverhead = headerBlock.length + 2 + summaryHeading.length + 1 + 2 + helpersBlock.length;
  const availableForSummary = Math.max(64, budget - fixedOverhead);
  const summaryClean = sanitizeMultiline(handoff.summary, availableForSummary).text;

  const combined = `${headerBlock}\n\n${summaryHeading}\n${summaryClean}\n\n${helpersBlock}`;
  if (combined.length <= budget) return combined;
  return `${combined.slice(0, Math.max(0, budget - 12))}…[truncated]`;
}
