import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { randomUUID } from 'crypto';
import type { Project } from '../../../shared/types';

const temp = vi.hoisted(() => {
  const f = require('fs') as typeof import('fs');
  const p = require('path') as typeof import('path');
  const o = require('os') as typeof import('os');
  const root = f.realpathSync.native(f.mkdtempSync(p.join(o.tmpdir(), 'project-import-id-')));
  return { root, base: p.join(root, 'app') };
});

vi.mock('fs', async (original) => ({ ...await original<typeof import('fs')>(), promises: await import('fs/promises') }));
vi.mock('fs/promises', async (original) => ({ ...await original<typeof import('fs/promises')>() }));
vi.mock('../base-dir', () => ({ getBaseDirPath: () => temp.base }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../badge-settings', () => ({ getSettings: () => ({}), saveSettings: vi.fn() }));
vi.mock('../sound-service', () => ({ getSettings: () => ({}), saveSettings: vi.fn() }));

import { ProjectImportService } from './service';
import { decodeImportState, encodeImportState, ImportStore } from './store';
import {
  EXACT_DIRECTORY_IDENTITY_PREFIX,
  IMPORT_EFFECTS,
  ImportError,
  compareDirectoryIdentity,
  directoryIdentity,
  legacyDirectoryIdentity,
  matchesDirectoryIdentity,
  type ImportPlan,
  type ImportReceipt,
  type ImportState,
} from './types';
import * as projectStore from '../project-store';
import { appLog } from '../log-service';

// Simulated 64-bit NTFS file IDs (sequence number in upper 16 bits, record number in low 48).
// Above 2^53, neighboring record numbers round to the exact same IEEE-754 Number.
const NTFS_DEV = 0x1234_abcdn;
const COLLIDING_INO_A = (0x0040n << 48n) | 0x0000_0000_1000n;
const COLLIDING_INO_B = (0x0040n << 48n) | 0x0000_0000_1001n;
const DISTINCT_INO_C = (0x0040n << 48n) | 0x0000_0000_2000n;
const DISTINCT_INO_D = (0x0040n << 48n) | 0x0000_0000_3000n;
const PARENT_INO_A = (0x0080n << 48n) | 0x0000_0000_4000n;
const PARENT_INO_B = (0x0080n << 48n) | 0x0000_0000_4001n;
const PARENT_INO_C = (0x0080n << 48n) | 0x0000_0000_5000n;
// NTFS IDs whose sequence number is 0x8000 or above are at least 2^63: libuv reports them
// unsigned, Number Stats round that unsigned value, and bigint Stats hold it as negative int64.
const HIGH_INO_A = (0x8001n << 48n) | 0x0000_0000_1000n;
const HIGH_INO_C = (0x8001n << 48n) | 0x0000_0000_2000n;
const HIGH_INO_D = (0x8001n << 48n) | 0x0000_0000_3000n;
const HIGH_PARENT = (0x8002n << 48n) | 0x0000_0000_4000n;
const asBigIntStat = (unsigned: bigint) => BigInt.asIntN(64, unsigned);
/** The unmarked identity an older build wrote from Number Stats, independent of the helper under test. */
const olderBuildIdentity = (dev: bigint, unsigned: bigint) => `${Number(dev)}:${Number(unsigned)}`;

function normalizePathKey(target: fs.PathLike): string {
  const resolved = path.resolve(String(target));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function withBigIntIds<T extends fs.Stats | fs.BigIntStats | undefined>(
  stat: T,
  override: { dev: bigint; ino: bigint } | undefined,
  bigint: boolean,
): T {
  if (!stat || !override) return stat;
  return Object.assign(Object.create(stat), bigint
    ? { dev: override.dev, ino: override.ino }
    : { dev: Number(BigInt.asUintN(64, override.dev)), ino: Number(BigInt.asUintN(64, override.ino)) }) as T;
}

interface StatOverrides {
  byPath: Map<string, { dev: bigint; ino: bigint } | Error>;
  fstatByPath?: Map<string, { dev: bigint; ino: bigint }>;
}

function installStatOverrides(overrides: StatOverrides): void {
  const realLstatSync = fs.lstatSync;
  const realStatSync = fs.statSync;
  const realFstatSync = fs.fstatSync;
  const realOpenSync = fs.openSync;
  const realCloseSync = fs.closeSync;
  const realFspStat = fsp.stat;
  const openedPaths = new Map<number, string>();

  const lookup = (target: fs.PathLike) => {
    const entry = overrides.byPath.get(normalizePathKey(target));
    if (entry instanceof Error) throw entry;
    return entry;
  };

  vi.spyOn(fs, 'openSync').mockImplementation(((target: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
    const fd = mode === undefined ? realOpenSync(target, flags) : realOpenSync(target, flags, mode);
    openedPaths.set(fd, normalizePathKey(target));
    return fd;
  }) as typeof fs.openSync);

  vi.spyOn(fs, 'closeSync').mockImplementation((fd: number) => {
    openedPaths.delete(fd);
    realCloseSync(fd);
  });

  vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike, options?: fs.StatSyncOptions) => {
    const entry = lookup(target);
    const stat = realLstatSync(target, options as never);
    return withBigIntIds(stat, entry, Boolean(options?.bigint));
  }) as typeof fs.lstatSync);

  vi.spyOn(fs, 'statSync').mockImplementation(((target: fs.PathLike, options?: fs.StatSyncOptions) => {
    const entry = lookup(target);
    const stat = realStatSync(target, options as never);
    return withBigIntIds(stat, entry, Boolean(options?.bigint));
  }) as typeof fs.statSync);

  vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: number, options?: fs.StatSyncOptions) => {
    const stat = realFstatSync(fd, options as never);
    const openedPath = openedPaths.get(fd);
    const override = openedPath ? overrides.fstatByPath?.get(openedPath) : undefined;
    return withBigIntIds(stat, override, Boolean(options?.bigint));
  }) as typeof fs.fstatSync);

  vi.spyOn(fsp, 'stat').mockImplementation((async (target: fs.PathLike, options?: fs.StatOptions) => {
    const entry = lookup(target);
    const stat = await realFspStat(target, options as never);
    return withBigIntIds(stat, entry, Boolean(options?.bigint));
  }) as typeof fsp.stat);
}

const commitSha = 'a'.repeat(40);
let caseIndex = 0;

function makeCaseDirs(): { parent: string; destination: string; store: ImportStore } {
  const caseDir = path.join(temp.root, `case-${++caseIndex}`);
  const parent = path.join(caseDir, 'workspace');
  fs.mkdirSync(parent, { recursive: true });
  const canonicalParent = fs.realpathSync.native(parent);
  const destination = path.join(canonicalParent, 'repo');
  const store = new ImportStore(path.join(temp.base, `imports-${caseIndex}.json`));
  return { parent: canonicalParent, destination, store };
}

function makePlan(parent: string, destination: string, parentIdentity: string): ImportPlan {
  return {
    id: randomUUID(),
    agentId: 'dispatcher',
    url: 'https://github.com/example/repo.git',
    defaultBranch: 'main',
    branch: 'main',
    commit: commitSha,
    headCommit: commitSha,
    destination,
    parent,
    parentIdentity,
    createdAt: 1_000,
    expiresAt: 600_000,
    effects: IMPORT_EFFECTS,
  };
}

function writeMinimalGitDir(destination: string, url = 'https://github.com/example/repo.git'): void {
  const gitDir = path.join(destination, '.git');
  fs.mkdirSync(path.join(gitDir, 'refs', 'heads'), { recursive: true });
  fs.mkdirSync(path.join(gitDir, 'objects', 'info'), { recursive: true });
  fs.mkdirSync(path.join(gitDir, 'objects', 'pack'), { recursive: true });
  fs.mkdirSync(path.join(gitDir, 'info'), { recursive: true });
  fs.mkdirSync(path.join(gitDir, 'logs'), { recursive: true });
  fs.writeFileSync(
    path.join(gitDir, 'config'),
    `[core]\n\trepositoryformatversion = 0\n\tbare = false\n[remote "origin"]\n\turl = ${url}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`,
  );
}

describe('exact bigint directory identity helpers (#5008)', () => {
  it('distinguishes 64-bit NTFS IDs that collide after Number conversion while keeping legacy comparison exact', () => {
    expect(COLLIDING_INO_A).not.toBe(COLLIDING_INO_B);
    expect(Number(COLLIDING_INO_A)).toBe(Number(COLLIDING_INO_B));

    const statA = { dev: NTFS_DEV, ino: COLLIDING_INO_A };
    const statB = { dev: NTFS_DEV, ino: COLLIDING_INO_B };
    const statC = { dev: NTFS_DEV, ino: DISTINCT_INO_C };

    const exactA = directoryIdentity(statA);
    const exactB = directoryIdentity(statB);
    const legacyA = legacyDirectoryIdentity(statA);
    const legacyB = legacyDirectoryIdentity(statB);

    expect(exactA.startsWith(EXACT_DIRECTORY_IDENTITY_PREFIX)).toBe(true);
    expect(exactA).not.toBe(exactB);
    expect(legacyA).toBe(legacyB);

    // New marked identity distinguishes the two colliding directories.
    expect(compareDirectoryIdentity(statB, exactA)).toEqual({
      valid: true,
      markerPresent: true,
      exactEqual: false,
      numberEqual: true,
      matches: false,
    });
    expect(compareDirectoryIdentity(statA, exactA)).toEqual({
      valid: true,
      markerPresent: true,
      exactEqual: true,
      numberEqual: true,
      matches: true,
    });

    // Legacy unmarked identity keeps legacy Number rounding behavior (collision still matches).
    expect(compareDirectoryIdentity(statB, legacyA)).toEqual({
      valid: true,
      markerPresent: false,
      exactEqual: false,
      numberEqual: true,
      matches: true,
    });
    expect(compareDirectoryIdentity(statA, legacyA)).toEqual({
      valid: true,
      markerPresent: false,
      exactEqual: true,
      numberEqual: true,
      matches: true,
    });
    expect(compareDirectoryIdentity(statC, legacyA)).toEqual({
      valid: true,
      markerPresent: false,
      exactEqual: false,
      numberEqual: false,
      matches: false,
    });
  });

  it('handles 0n and negative dev/ino and rejects non-canonical bigint:-0:55', () => {
    const zero = { dev: 0n, ino: 0n };
    const zeroDev = { dev: 0n, ino: 55n };
    const negative = { dev: -1n, ino: -2n };

    expect(directoryIdentity(zero)).toBe('bigint:0:0');
    expect(legacyDirectoryIdentity(zero)).toBe('0:0');
    expect(compareDirectoryIdentity(zero, 'bigint:0:0')).toEqual({
      valid: true,
      markerPresent: true,
      exactEqual: true,
      numberEqual: true,
      matches: true,
    });
    expect(compareDirectoryIdentity(zero, '0:0')).toEqual({
      valid: true,
      markerPresent: false,
      exactEqual: true,
      numberEqual: true,
      matches: true,
    });

    // Bigint Stats hold libuv's unsigned IDs as signed int64; older builds recorded the unsigned Number.
    expect(directoryIdentity(negative)).toBe('bigint:-1:-2');
    expect(legacyDirectoryIdentity(negative)).toBe(`${2 ** 64}:${2 ** 64}`);
    expect(compareDirectoryIdentity(negative, 'bigint:-1:-2')).toEqual({
      valid: true,
      markerPresent: true,
      exactEqual: true,
      numberEqual: true,
      matches: true,
    });
    expect(compareDirectoryIdentity(negative, `${2 ** 64}:${2 ** 64}`)).toEqual({
      valid: true,
      markerPresent: false,
      exactEqual: false,
      numberEqual: true,
      matches: true,
    });
    // No older build could record a negative Number ID, so this unmarked value never matches.
    expect(compareDirectoryIdentity(negative, '-1:-2')).toEqual({
      valid: true,
      markerPresent: false,
      exactEqual: true,
      numberEqual: false,
      matches: false,
    });

    expect(legacyDirectoryIdentity(zeroDev)).toBe('0:55');
    expect(compareDirectoryIdentity(zeroDev, 'bigint:-0:55')).toEqual({
      valid: false,
      markerPresent: true,
      exactEqual: false,
      numberEqual: false,
      matches: false,
    });
    expect(compareDirectoryIdentity(zeroDev, '-0:55')).toEqual({
      valid: false,
      markerPresent: false,
      exactEqual: false,
      numberEqual: false,
      matches: false,
    });
  });

  it('fails closed on missing, empty, or malformed recorded identities', () => {
    const stat = { dev: 1n, ino: 55n };
    for (const recorded of [undefined, '', 'bigint:', 'bigint:1', 'bigint:01:55', 'bigint:-0:55', 'bigint:not:numbers', 'v2:1:55', '01:55', '-0:55', 'invalid']) {
      const comparison = compareDirectoryIdentity(stat, recorded);
      expect(comparison.valid).toBe(false);
      expect(comparison.matches).toBe(false);
      expect(matchesDirectoryIdentity(stat, recorded)).toBe(false);
    }
  });

  it('persists both legacy unmarked receipts and max 64-bit marked receipts in ImportStore', () => {
    const parent = path.resolve('/work');
    const destination = path.join(parent, 'repo');
    const max64 = { dev: 18446744073709551615n, ino: 18446744073709551615n };
    const legacyPlan = makePlan(parent, destination, '1:42');
    const exactPlan = makePlan(parent, path.join(parent, 'repo2'), directoryIdentity(max64));

    const state: ImportState = {
      version: 1,
      plans: [legacyPlan, exactPlan],
      receipts: [
        {
          id: randomUUID(),
          plan: legacyPlan,
          phase: 'failed',
          failedAt: 'initializing',
          updatedAt: 2_000,
          directoryIdentity: '1:55',
          cloneCompleted: false,
          agentCreated: false,
          agentStarted: false,
        },
        {
          id: randomUUID(),
          plan: exactPlan,
          phase: 'failed',
          failedAt: 'initializing',
          updatedAt: 3_000,
          directoryIdentity: directoryIdentity(max64),
          cloneCompleted: false,
          agentCreated: false,
          agentStarted: false,
        },
      ],
    };

    const decoded = decodeImportState(encodeImportState(state));
    expect(decoded.receipts[0].plan.parentIdentity).toBe('1:42');
    expect(decoded.receipts[0].directoryIdentity).toBe('1:55');
    expect(decoded.receipts[1].plan.parentIdentity).toBe(directoryIdentity(max64));
    expect(decoded.receipts[1].directoryIdentity).toBe(directoryIdentity(max64));
  });
});

describe('ProjectImportService bigint directory identity contract (#5008)', () => {
  beforeEach(() => {
    fs.rmSync(temp.base, { recursive: true, force: true });
    fs.mkdirSync(temp.base, { recursive: true });
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(() => {
    fs.rmSync(temp.root, { recursive: true, force: true });
  });

  function stubGit() {
    return {
      remote: vi.fn(async (url: string) => ({
        url,
        defaultBranch: 'main',
        branch: 'main',
        commit: commitSha,
        headCommit: commitSha,
      })),
      run: vi.fn(async () => ''),
    };
  }

  function assertContentFreeRefusalLog(expected: { markerPresent: boolean; exactEqual: boolean; numberEqual: boolean }): void {
    const calls = vi.mocked(appLog).mock.calls.filter(
      ([ns, , msg]) => ns === 'core:project' && msg.includes('Import retirement refused'),
    );
    expect(calls).toHaveLength(1);
    const [, level, msg, opts] = calls[0];
    expect(level).toBe('warn');
    expect(msg).not.toMatch(/[:/\\]\d+|bigint:/);
    const meta = opts?.meta;
    expect(meta).toEqual(expected);
    expect(Object.keys(meta ?? {}).sort()).toEqual(['exactEqual', 'markerPresent', 'numberEqual']);
    for (const value of Object.values(meta ?? {})) {
      expect(typeof value).toBe('boolean');
    }
  }

  it('stores marked bigint parentIdentity in new previews', async () => {
    const { parent, destination, store } = makeCaseDirs();
    installStatOverrides({
      byPath: new Map([[normalizePathKey(parent), { dev: NTFS_DEV, ino: PARENT_INO_A }]]),
    });
    const service = new ProjectImportService({ store, git: stubGit(), listProjects: async () => [], now: () => 2_000 });
    const preview = await service.preview('dispatcher', { url: 'https://github.com/example/repo', destination });
    expect(preview.status).toBe('ready');
    if (preview.status === 'ready') {
      expect(preview.plan.parentIdentity).toBe(directoryIdentity({ dev: NTFS_DEV, ino: PARENT_INO_A }));
    }
  });

  it('refuses start() for a legacy unmarked plan with placement_changed so mixed-format receipts are never created', async () => {
    const { parent, destination, store } = makeCaseDirs();
    installStatOverrides({
      byPath: new Map([[normalizePathKey(parent), { dev: NTFS_DEV, ino: PARENT_INO_A }]]),
    });

    const legacyPlan = makePlan(parent, destination, legacyDirectoryIdentity({ dev: NTFS_DEV, ino: PARENT_INO_A }));
    await store.update((state) => { state.plans.push(legacyPlan); });

    const authorize = vi.fn(async () => ({ kind: 'approved' as const, assertCurrent: async () => {} }));
    const service = new ProjectImportService({ store, git: stubGit(), listProjects: async () => [], now: () => 5_000 });

    await expect(service.start('dispatcher', legacyPlan.id, destination, authorize)).rejects.toMatchObject({
      reason: 'placement_changed',
    });
    expect(authorize).not.toHaveBeenCalled();
    expect((await store.get()).receipts).toHaveLength(0);
  });

  it.each([
    { label: 'bad bigint prefix', recordedIdentity: 'bigint:not:numbers', markerPresent: true },
    { label: 'non-canonical bigint:-0', recordedIdentity: 'bigint:-0:55', markerPresent: true },
    { label: 'unknown marker', recordedIdentity: 'v2:1:55', markerPresent: false },
    { label: 'unparseable value', recordedIdentity: 'unparseable', markerPresent: false },
  ])('refuses retirement at :626 with retirement_ineligible for malformed/unrecognized recordedIdentity ($label)', async ({ recordedIdentity, markerPresent }) => {
    const { parent, destination, store } = makeCaseDirs();
    fs.mkdirSync(destination);
    installStatOverrides({
      byPath: new Map([
        [normalizePathKey(parent), { dev: NTFS_DEV, ino: PARENT_INO_A }],
        [normalizePathKey(destination), { dev: NTFS_DEV, ino: DISTINCT_INO_C }],
      ]),
    });

    const plan = makePlan(parent, destination, directoryIdentity({ dev: NTFS_DEV, ino: PARENT_INO_A }));
    const receipt: ImportReceipt = {
      id: randomUUID(),
      plan,
      phase: 'failed',
      failedAt: 'initializing',
      reason: 'git_failed',
      updatedAt: 2_000,
      directoryIdentity: recordedIdentity,
      cloneCompleted: false,
      agentCreated: false,
      agentStarted: false,
    };
    await store.update((state) => { state.plans.push(plan); state.receipts.push(receipt); });
    await projectStore.reserveRepositoryImport(destination, receipt.id, 'dispatcher', () => 'live');

    const service = new ProjectImportService({ store, git: stubGit(), listProjects: async () => [], now: () => 5_000 });
    await expect(service.reviewRetirementForUser('dispatcher', receipt.id, destination)).rejects.toMatchObject({
      reason: 'retirement_ineligible',
    });
    assertContentFreeRefusalLog({ markerPresent, exactEqual: false, numberEqual: false });
  });

  it('allows retirement for a new receipt when destination collides in Number but differs in bigint', async () => {
    const { parent, destination, store } = makeCaseDirs();
    fs.mkdirSync(destination);
    const overrides: StatOverrides = {
      byPath: new Map([
        [normalizePathKey(parent), { dev: NTFS_DEV, ino: PARENT_INO_A }],
        [normalizePathKey(destination), { dev: NTFS_DEV, ino: COLLIDING_INO_B }],
      ]),
    };
    installStatOverrides(overrides);

    const plan = makePlan(parent, destination, directoryIdentity({ dev: NTFS_DEV, ino: PARENT_INO_A }));
    const receipt: ImportReceipt = {
      id: randomUUID(),
      plan,
      phase: 'failed',
      failedAt: 'initializing',
      reason: 'git_failed',
      updatedAt: 2_000,
      directoryIdentity: directoryIdentity({ dev: NTFS_DEV, ino: COLLIDING_INO_A }),
      cloneCompleted: false,
      agentCreated: false,
      agentStarted: false,
    };
    await store.update((state) => { state.plans.push(plan); state.receipts.push(receipt); });
    await projectStore.reserveRepositoryImport(destination, receipt.id, 'dispatcher', () => 'live');

    const service = new ProjectImportService({ store, git: stubGit(), listProjects: async () => [], now: () => 5_000 });
    const review = await service.reviewRetirementForUser('dispatcher', receipt.id, destination);
    expect(review.directoryIdentity).toBe(directoryIdentity({ dev: NTFS_DEV, ino: COLLIDING_INO_B }));

    const retired = await service.retireForUser(review.id);
    expect(retired.retirement?.phase).toBe('completed');
    expect(retired.directoryIdentity).toBe(directoryIdentity({ dev: NTFS_DEV, ino: COLLIDING_INO_A }));
  });

  describe('retirement finalization status (#5878)', () => {
    async function reviewedFailedImport() {
      const { parent, destination, store } = makeCaseDirs();
      fs.mkdirSync(destination);
      installStatOverrides({
        byPath: new Map([
          [normalizePathKey(parent), { dev: NTFS_DEV, ino: PARENT_INO_A }],
          [normalizePathKey(destination), { dev: NTFS_DEV, ino: DISTINCT_INO_C }],
        ]),
      });
      const plan = makePlan(parent, destination, directoryIdentity({ dev: NTFS_DEV, ino: PARENT_INO_A }));
      const receipt: ImportReceipt = {
        id: randomUUID(),
        plan,
        phase: 'failed',
        failedAt: 'initializing',
        reason: 'git_failed',
        updatedAt: 2_000,
        directoryIdentity: directoryIdentity({ dev: NTFS_DEV, ino: COLLIDING_INO_A }),
        cloneCompleted: false,
        agentCreated: false,
        agentStarted: false,
      };
      await store.update((state) => { state.plans.push(plan); state.receipts.push(receipt); });
      await projectStore.reserveRepositoryImport(destination, receipt.id, 'dispatcher', () => 'live');
      const service = new ProjectImportService({ store, git: stubGit(), listProjects: async () => [], now: () => 5_000 });
      const review = await service.reviewRetirementForUser('dispatcher', receipt.id, destination);
      return { service, store, review, receiptId: receipt.id };
    }

    it('reports a finished retirement as completed even when reading history back afterwards fails', async () => {
      const { service, store, review, receiptId } = await reviewedFailedImport();
      const realUpdate = store.update.bind(store);
      let updates = 0;
      let finalized = false;
      vi.spyOn(store, 'update').mockImplementation(async (fn, hooks) => {
        const state = await realUpdate(fn, hooks);
        if (++updates === 2) finalized = true;
        return state;
      });
      const realGet = store.get.bind(store);
      vi.spyOn(store, 'get').mockImplementation(async () => {
        if (finalized) throw new Error('EIO');
        return realGet();
      });

      const retired = await service.retireForUser(review.id);

      expect(updates).toBe(2);
      expect(retired.id).toBe(receiptId);
      expect(retired.retirement?.phase).toBe('completed');
      expect(retired.recovery).toContain('Import claim retired.');

      // The durable journal really is completed, and the consumed review cannot be replayed.
      finalized = false;
      expect((await store.get()).receipts.find((r) => r.id === receiptId)?.retirement?.phase).toBe('completed');
      await expect(service.retireForUser(review.id)).rejects.toMatchObject({ reason: 'retirement_review_required' });
    });

    it('still reports failure when the finalizing save itself is not committed', async () => {
      const { service, store, review, receiptId } = await reviewedFailedImport();
      const realUpdate = store.update.bind(store);
      let updates = 0;
      vi.spyOn(store, 'update').mockImplementation((fn, hooks) => {
        if (++updates === 2) return Promise.reject(new ImportError('history_unavailable', 'Import history could not be saved.'));
        return realUpdate(fn, hooks);
      });

      await expect(service.retireForUser(review.id)).rejects.toMatchObject({ reason: 'history_unavailable' });
      expect((await store.get()).receipts.find((r) => r.id === receiptId)?.retirement?.phase).toBe('pending');
    });
  });

  it('refuses retirement for a new receipt when destination is the exact same directory and logs booleans only', async () => {
    const { parent, destination, store } = makeCaseDirs();
    fs.mkdirSync(destination);
    installStatOverrides({
      byPath: new Map([
        [normalizePathKey(parent), { dev: NTFS_DEV, ino: PARENT_INO_A }],
        [normalizePathKey(destination), { dev: NTFS_DEV, ino: COLLIDING_INO_A }],
      ]),
    });

    const plan = makePlan(parent, destination, directoryIdentity({ dev: NTFS_DEV, ino: PARENT_INO_A }));
    const receipt: ImportReceipt = {
      id: randomUUID(),
      plan,
      phase: 'failed',
      failedAt: 'initializing',
      reason: 'git_failed',
      updatedAt: 2_000,
      directoryIdentity: directoryIdentity({ dev: NTFS_DEV, ino: COLLIDING_INO_A }),
      cloneCompleted: false,
      agentCreated: false,
      agentStarted: false,
    };
    await store.update((state) => { state.plans.push(plan); state.receipts.push(receipt); });
    await projectStore.reserveRepositoryImport(destination, receipt.id, 'dispatcher', () => 'live');

    const service = new ProjectImportService({ store, git: stubGit(), listProjects: async () => [], now: () => 5_000 });
    await expect(service.reviewRetirementForUser('dispatcher', receipt.id, destination)).rejects.toMatchObject({
      reason: 'retirement_ineligible',
    });
    assertContentFreeRefusalLog({ markerPresent: true, exactEqual: true, numberEqual: true });
  });

  it('still refuses retirement for a legacy receipt on a Number collision and logs booleans only', async () => {
    const { parent, destination, store } = makeCaseDirs();
    fs.mkdirSync(destination);
    installStatOverrides({
      byPath: new Map([
        [normalizePathKey(parent), { dev: NTFS_DEV, ino: PARENT_INO_A }],
        [normalizePathKey(destination), { dev: NTFS_DEV, ino: COLLIDING_INO_B }],
      ]),
    });

    const plan = makePlan(parent, destination, legacyDirectoryIdentity({ dev: NTFS_DEV, ino: PARENT_INO_A }));
    const receipt: ImportReceipt = {
      id: randomUUID(),
      plan,
      phase: 'failed',
      failedAt: 'initializing',
      reason: 'git_failed',
      updatedAt: 2_000,
      directoryIdentity: legacyDirectoryIdentity({ dev: NTFS_DEV, ino: COLLIDING_INO_A }),
      cloneCompleted: false,
      agentCreated: false,
      agentStarted: false,
    };
    await store.update((state) => { state.plans.push(plan); state.receipts.push(receipt); });
    await projectStore.reserveRepositoryImport(destination, receipt.id, 'dispatcher', () => 'live');

    const service = new ProjectImportService({ store, git: stubGit(), listProjects: async () => [], now: () => 5_000 });
    await expect(service.reviewRetirementForUser('dispatcher', receipt.id, destination)).rejects.toMatchObject({
      reason: 'retirement_ineligible',
    });
    assertContentFreeRefusalLog({ markerPresent: false, exactEqual: false, numberEqual: true });
  });

  it('keeps legacy receipt retirement working for genuinely distinct non-colliding directories and legacy pending reconciliations', async () => {
    const { parent, destination, store } = makeCaseDirs();
    fs.mkdirSync(destination);
    const overrides: StatOverrides = {
      byPath: new Map([
        [normalizePathKey(parent), { dev: NTFS_DEV, ino: PARENT_INO_A }],
        [normalizePathKey(destination), { dev: NTFS_DEV, ino: DISTINCT_INO_C }],
      ]),
    };
    installStatOverrides(overrides);

    const plan = makePlan(parent, destination, legacyDirectoryIdentity({ dev: NTFS_DEV, ino: PARENT_INO_A }));
    const receipt: ImportReceipt = {
      id: randomUUID(),
      plan,
      phase: 'failed',
      failedAt: 'initializing',
      reason: 'git_failed',
      updatedAt: 2_000,
      directoryIdentity: legacyDirectoryIdentity({ dev: NTFS_DEV, ino: COLLIDING_INO_A }),
      cloneCompleted: false,
      agentCreated: false,
      agentStarted: false,
    };
    await store.update((state) => { state.plans.push(plan); state.receipts.push(receipt); });
    await projectStore.reserveRepositoryImport(destination, receipt.id, 'dispatcher', () => 'live');

    const service = new ProjectImportService({ store, git: stubGit(), listProjects: async () => [], now: () => 5_000 });
    const review = await service.reviewRetirementForUser('dispatcher', receipt.id, destination);
    expect(review.directoryIdentity).toBe(directoryIdentity({ dev: NTFS_DEV, ino: DISTINCT_INO_C }));
    const retired = await service.retireForUser(review.id);
    expect(retired.retirement?.phase).toBe('completed');

    // Legacy pending retirement reconciliation with unmarked retirement.directoryIdentity.
    const second = makeCaseDirs();
    fs.mkdirSync(second.destination);
    overrides.byPath.set(normalizePathKey(second.parent), { dev: NTFS_DEV, ino: PARENT_INO_A });
    overrides.byPath.set(normalizePathKey(second.destination), { dev: NTFS_DEV, ino: DISTINCT_INO_C });
    const secondPlan = makePlan(second.parent, second.destination, legacyDirectoryIdentity({ dev: NTFS_DEV, ino: PARENT_INO_A }));
    const secondId = randomUUID();
    const pendingReceipt: ImportReceipt = {
      id: secondId,
      plan: secondPlan,
      phase: 'failed',
      failedAt: 'initializing',
      reason: 'git_failed',
      updatedAt: 2_000,
      directoryIdentity: legacyDirectoryIdentity({ dev: NTFS_DEV, ino: COLLIDING_INO_A }),
      cloneCompleted: false,
      agentCreated: false,
      agentStarted: false,
      retirement: {
        id: randomUUID(),
        importId: secondId,
        agentId: 'dispatcher',
        destination: second.destination,
        directoryIdentity: legacyDirectoryIdentity({ dev: NTFS_DEV, ino: DISTINCT_INO_C }),
        outcome: { phase: 'failed', reason: 'git_failed', failedAt: 'initializing' },
        reviewedAt: 3_000,
        phase: 'pending',
      },
    };
    await second.store.update((state) => { state.plans.push(secondPlan); state.receipts.push(pendingReceipt); });
    await projectStore.reserveRepositoryImport(second.destination, secondId, 'dispatcher', () => 'live');
    const secondService = new ProjectImportService({ store: second.store, git: stubGit(), listProjects: async () => [], now: () => 5_000 });
    const reconcileReview = await secondService.reviewRetirementForUser('dispatcher', secondId, second.destination);

    // Changing destination to a different directory must fail closed on legacy pending reconciliation.
    overrides.byPath.set(normalizePathKey(second.destination), { dev: NTFS_DEV, ino: DISTINCT_INO_D });
    await expect(secondService.retireForUser(reconcileReview.id)).rejects.toMatchObject({ reason: 'retirement_changed' });

    // Restoring the matching destination allows reconciliation to finish.
    overrides.byPath.set(normalizePathKey(second.destination), { dev: NTFS_DEV, ino: DISTINCT_INO_C });
    const reconciled = await secondService.retireForUser(reconcileReview.id);
    expect(reconciled.retirement?.phase).toBe('completed');
  });

  it('refuses retirement commit (:660) when destination changes to a Number-colliding directory or becomes unreadable', async () => {
    const { parent, destination, store } = makeCaseDirs();
    fs.mkdirSync(destination);
    const overrides: StatOverrides = {
      byPath: new Map([
        [normalizePathKey(parent), { dev: NTFS_DEV, ino: PARENT_INO_A }],
        [normalizePathKey(destination), { dev: NTFS_DEV, ino: COLLIDING_INO_B }],
      ]),
    };
    installStatOverrides(overrides);

    const plan = makePlan(parent, destination, directoryIdentity({ dev: NTFS_DEV, ino: PARENT_INO_A }));
    const receipt: ImportReceipt = {
      id: randomUUID(),
      plan,
      phase: 'failed',
      failedAt: 'initializing',
      reason: 'git_failed',
      updatedAt: 2_000,
      directoryIdentity: directoryIdentity({ dev: NTFS_DEV, ino: COLLIDING_INO_A }),
      cloneCompleted: false,
      agentCreated: false,
      agentStarted: false,
    };
    await store.update((state) => { state.plans.push(plan); state.receipts.push(receipt); });
    await projectStore.reserveRepositoryImport(destination, receipt.id, 'dispatcher', () => 'live');

    const service = new ProjectImportService({ store, git: stubGit(), listProjects: async () => [], now: () => 5_000 });
    const review = await service.reviewRetirementForUser('dispatcher', receipt.id, destination);

    // Swap destination to a Number-colliding inode before commit -> must refuse.
    overrides.byPath.set(normalizePathKey(destination), { dev: NTFS_DEV, ino: COLLIDING_INO_A });
    await expect(service.retireForUser(review.id)).rejects.toMatchObject({ reason: 'retirement_changed' });

    // Unreadable destination stat before commit -> must fail closed.
    overrides.byPath.set(normalizePathKey(destination), Object.assign(new Error('EACCES'), { code: 'EACCES' }));
    await expect(service.retireForUser(review.id)).rejects.toMatchObject({ reason: 'retirement_unavailable' });
  });

  it('fails closed on every same-directory check (:52, :318, :326, :336, :354) when identities change or stats fail', async () => {
    const { parent, destination, store } = makeCaseDirs();
    fs.mkdirSync(destination);
    writeMinimalGitDir(destination);

    const gitDir = path.join(destination, '.git');
    const gitRefs = path.join(gitDir, 'refs');
    const gitConfig = path.join(gitDir, 'config');
    const overrides: StatOverrides = {
      byPath: new Map([
        [normalizePathKey(parent), { dev: NTFS_DEV, ino: PARENT_INO_A }],
        [normalizePathKey(destination), { dev: NTFS_DEV, ino: COLLIDING_INO_A }],
        [normalizePathKey(gitDir), { dev: NTFS_DEV, ino: COLLIDING_INO_A }],
        [normalizePathKey(gitRefs), { dev: NTFS_DEV, ino: COLLIDING_INO_A }],
        [normalizePathKey(gitConfig), { dev: NTFS_DEV, ino: COLLIDING_INO_A }],
      ]),
      fstatByPath: new Map([
        [normalizePathKey(gitConfig), { dev: NTFS_DEV, ino: COLLIDING_INO_A }],
      ]),
    };
    installStatOverrides(overrides);

    const plan = makePlan(parent, destination, directoryIdentity({ dev: NTFS_DEV, ino: PARENT_INO_A }));
    const project: Project = { id: 'proj-1', name: 'repo', path: destination };
    const receipt: ImportReceipt = {
      id: randomUUID(),
      plan,
      phase: 'completed',
      updatedAt: 2_000,
      directoryIdentity: directoryIdentity({ dev: NTFS_DEV, ino: COLLIDING_INO_A }),
      cloneCompleted: true,
      projectId: project.id,
      agentCreated: false,
      agentStarted: false,
    };
    await store.update((state) => { state.plans.push(plan); state.receipts.push(receipt); });

    const service = new ProjectImportService({
      store,
      git: stubGit(),
      listProjects: async () => [project],
      now: () => 5_000,
    });

    // Baseline passes when all exact identities match.
    await expect(service.projectForAgent('dispatcher', receipt.id)).resolves.toEqual(project);

    // :52 (readControlFile): opened fd inode collides in Number with path lstat -> checkout_changed.
    overrides.fstatByPath!.set(normalizePathKey(gitConfig), { dev: NTFS_DEV, ino: COLLIDING_INO_B });
    await expect(service.projectForAgent('dispatcher', receipt.id)).rejects.toMatchObject({ reason: 'checkout_changed' });
    overrides.fstatByPath!.set(normalizePathKey(gitConfig), { dev: NTFS_DEV, ino: COLLIDING_INO_A });

    // :318 (verifyParent): parent inode changes to Number-colliding inode -> placement_changed.
    overrides.byPath.set(normalizePathKey(parent), { dev: NTFS_DEV, ino: PARENT_INO_B });
    await expect(service.projectForAgent('dispatcher', receipt.id)).rejects.toMatchObject({ reason: 'placement_changed' });

    // :318 (verifyParent): unreadable parent stat fails closed.
    overrides.byPath.set(normalizePathKey(parent), Object.assign(new Error('EACCES'), { code: 'EACCES' }));
    await expect(service.projectForAgent('dispatcher', receipt.id)).rejects.toThrow('EACCES');
    overrides.byPath.set(normalizePathKey(parent), { dev: NTFS_DEV, ino: PARENT_INO_A });

    // :326 (verifyOwnedDirectory): destination inode changes to Number-colliding inode -> owned_directory_changed.
    overrides.byPath.set(normalizePathKey(destination), { dev: NTFS_DEV, ino: COLLIDING_INO_B });
    await expect(service.projectForAgent('dispatcher', receipt.id)).rejects.toMatchObject({ reason: 'owned_directory_changed' });

    // :326 (verifyOwnedDirectory): unreadable destination stat fails closed.
    overrides.byPath.set(normalizePathKey(destination), Object.assign(new Error('EACCES'), { code: 'EACCES' }));
    await expect(service.projectForAgent('dispatcher', receipt.id)).rejects.toThrow('EACCES');
    overrides.byPath.set(normalizePathKey(destination), { dev: NTFS_DEV, ino: COLLIDING_INO_A });

    // :336 and :354 (verifyOwned with GitSeal): test both .git dir identity and .git/refs dir identity.
    const verifyOwned = (service as unknown as {
      verifyOwned(r: ImportReceipt, initialized: boolean, seal: {
        directoryIdentity: string;
        config: string;
        core: string;
        origin: boolean;
        directories: Map<string, string>;
        files: Map<string, string>;
      }): void;
    }).verifyOwned.bind(service);

    const seal = {
      directoryIdentity: directoryIdentity({ dev: NTFS_DEV, ino: COLLIDING_INO_A }),
      config: 'unused',
      core: 'unused',
      origin: true,
      directories: new Map([['refs', directoryIdentity({ dev: NTFS_DEV, ino: COLLIDING_INO_A })]]),
      files: new Map<string, string>(),
    };

    // :336: .git directory replaced with Number-colliding inode -> owned_directory_changed.
    overrides.byPath.set(normalizePathKey(gitDir), { dev: NTFS_DEV, ino: COLLIDING_INO_B });
    expect(() => verifyOwned(receipt, true, seal)).toThrow(/Git directory/);
    overrides.byPath.set(normalizePathKey(gitDir), { dev: NTFS_DEV, ino: COLLIDING_INO_A });

    // :354: .git/refs subdirectory replaced with Number-colliding inode -> owned_directory_changed.
    overrides.byPath.set(normalizePathKey(gitRefs), { dev: NTFS_DEV, ino: COLLIDING_INO_B });
    expect(() => verifyOwned(receipt, true, seal)).toThrow(/control directories/);
    overrides.byPath.set(normalizePathKey(gitRefs), { dev: NTFS_DEV, ino: COLLIDING_INO_A });

    // Legacy receipts still refuse real (non-colliding) changes at :318 and :326.
    const legacyPlan = makePlan(parent, destination, legacyDirectoryIdentity({ dev: NTFS_DEV, ino: PARENT_INO_A }));
    const legacyReceipt: ImportReceipt = {
      ...receipt,
      id: randomUUID(),
      plan: legacyPlan,
      directoryIdentity: legacyDirectoryIdentity({ dev: NTFS_DEV, ino: COLLIDING_INO_A }),
    };
    await store.update((state) => { state.plans.push(legacyPlan); state.receipts.push(legacyReceipt); });

    overrides.byPath.set(normalizePathKey(parent), { dev: NTFS_DEV, ino: PARENT_INO_C });
    await expect(service.projectForAgent('dispatcher', legacyReceipt.id)).rejects.toMatchObject({ reason: 'placement_changed' });
    overrides.byPath.set(normalizePathKey(parent), { dev: NTFS_DEV, ino: PARENT_INO_A });

    overrides.byPath.set(normalizePathKey(destination), { dev: NTFS_DEV, ino: DISTINCT_INO_C });
    await expect(service.projectForAgent('dispatcher', legacyReceipt.id)).rejects.toMatchObject({ reason: 'owned_directory_changed' });
  });

  it('matches a legacy receipt for an ID at or above 2^63, so the import-created directory stays ineligible', async () => {
    const { parent, destination, store } = makeCaseDirs();
    fs.mkdirSync(destination);
    expect(asBigIntStat(HIGH_INO_A)).toBeLessThan(0n);
    installStatOverrides({
      byPath: new Map([
        [normalizePathKey(parent), { dev: NTFS_DEV, ino: PARENT_INO_A }],
        [normalizePathKey(destination), { dev: NTFS_DEV, ino: asBigIntStat(HIGH_INO_A) }],
      ]),
    });
    const plan = makePlan(parent, destination, olderBuildIdentity(NTFS_DEV, PARENT_INO_A));
    const receipt: ImportReceipt = {
      id: randomUUID(),
      plan,
      phase: 'failed',
      failedAt: 'initializing',
      reason: 'git_failed',
      updatedAt: 2_000,
      directoryIdentity: olderBuildIdentity(NTFS_DEV, HIGH_INO_A),
      cloneCompleted: false,
      agentCreated: false,
      agentStarted: false,
    };
    await store.update((state) => { state.plans.push(plan); state.receipts.push(receipt); });
    await projectStore.reserveRepositoryImport(destination, receipt.id, 'dispatcher', () => 'live');

    const service = new ProjectImportService({ store, git: stubGit(), listProjects: async () => [], now: () => 5_000 });
    await expect(service.reviewRetirementForUser('dispatcher', receipt.id, destination)).rejects.toMatchObject({
      reason: 'retirement_ineligible',
    });
    assertContentFreeRefusalLog({ markerPresent: false, exactEqual: false, numberEqual: true });
  });

  it('keeps legacy same-directory checks exact for IDs at or above 2^63: the same directory passes, a different one refuses', async () => {
    const { parent, destination, store } = makeCaseDirs();
    fs.mkdirSync(destination);
    const overrides: StatOverrides = {
      byPath: new Map([
        [normalizePathKey(parent), { dev: NTFS_DEV, ino: asBigIntStat(HIGH_PARENT) }],
        [normalizePathKey(destination), { dev: NTFS_DEV, ino: asBigIntStat(HIGH_INO_C) }],
      ]),
    };
    installStatOverrides(overrides);
    const importId = randomUUID();
    const plan = makePlan(parent, destination, olderBuildIdentity(NTFS_DEV, HIGH_PARENT));
    const pending: ImportReceipt = {
      id: importId,
      plan,
      phase: 'failed',
      failedAt: 'initializing',
      reason: 'git_failed',
      updatedAt: 2_000,
      directoryIdentity: olderBuildIdentity(NTFS_DEV, HIGH_INO_A),
      cloneCompleted: false,
      agentCreated: false,
      agentStarted: false,
      retirement: {
        id: randomUUID(),
        importId,
        agentId: 'dispatcher',
        destination,
        directoryIdentity: olderBuildIdentity(NTFS_DEV, HIGH_INO_C),
        outcome: { phase: 'failed', reason: 'git_failed', failedAt: 'initializing' },
        reviewedAt: 3_000,
        phase: 'pending',
      },
    };
    await store.update((state) => { state.plans.push(plan); state.receipts.push(pending); });
    await projectStore.reserveRepositoryImport(destination, importId, 'dispatcher', () => 'live');
    const service = new ProjectImportService({ store, git: stubGit(), listProjects: async () => [], now: () => 5_000 });
    const review = await service.reviewRetirementForUser('dispatcher', importId, destination);

    overrides.byPath.set(normalizePathKey(destination), { dev: NTFS_DEV, ino: asBigIntStat(HIGH_INO_D) });
    await expect(service.retireForUser(review.id)).rejects.toMatchObject({ reason: 'retirement_changed' });

    overrides.byPath.set(normalizePathKey(destination), { dev: NTFS_DEV, ino: asBigIntStat(HIGH_INO_C) });
    expect((await service.retireForUser(review.id)).retirement?.phase).toBe('completed');
  });
});

describe('repository import provenance beside projects.json (#4523)', () => {
  const registry = () => path.join(temp.base, 'projects.json');
  const provenance = () => path.join(temp.base, 'project-import-provenance.json');
  const at = (name: string) => path.join(temp.root, 'capacity', name);
  const onDisk = (file: string) => (JSON.parse(fs.readFileSync(file, 'utf8')) as { repositoryImports: Array<{ importId: string }> })
    .repositoryImports.map((entry) => entry.importId);
  const finished = () => 'finished' as const;
  beforeEach(() => {
    for (const file of [registry(), `${registry()}.bak`, provenance()]) fs.rmSync(file, { force: true });
  });
  afterEach(() => vi.restoreAllMocks());

  async function reserveFinished(count: number): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      ids.push(randomUUID());
      await projectStore.reserveRepositoryImport(at(`done-${i}`), ids[i], 'dispatcher', finished);
    }
    return ids;
  }

  it('keeps projects.json at 32 import entries after 45 imports, so an older build still reads it', async () => {
    const ids = await reserveFinished(45);
    const kept = onDisk(registry());
    // 32 is every older build's bound on this list; more and it treats projects.json as damaged.
    expect(kept).toHaveLength(32);
    expect(kept).toEqual(ids.slice(13));
    expect(onDisk(provenance())).toEqual(ids.slice(0, 13));
    await expect(projectStore.list()).resolves.toEqual([]);
    // A moved import still holds its destination.
    await expect(projectStore.reserveRepositoryImport(at('done-0'), randomUUID(), 'dispatcher', finished)).rejects.toThrow(/already belongs/);
  });

  function writeRegistry(retired: number): Array<{ destination: string; importId: string; agentId: string; retiredBy?: string }> {
    const entries = Array.from({ length: 32 }, (_, i) => ({ destination: at(`old-${i}`), importId: randomUUID(), agentId: 'dispatcher',
      ...(i === retired && { retiredBy: randomUUID() }) }));
    fs.mkdirSync(temp.base, { recursive: true });
    fs.writeFileSync(registry(), JSON.stringify({ version: 1, projects: [], repositoryImports: entries }));
    return entries;
  }

  it('moves retired entries first, then the oldest finished ones', async () => {
    const entries = writeRegistry(5);
    // The ledger removed the retired import's receipt, which it does only after the retirement completed.
    const outcome = (importId: string) => (importId === entries[5].importId ? undefined : 'finished' as const);
    await projectStore.reserveRepositoryImport(at('new-1'), randomUUID(), 'dispatcher', outcome);
    await projectStore.reserveRepositoryImport(at('new-2'), randomUUID(), 'dispatcher', outcome);
    expect(onDisk(provenance())).toEqual([entries[5].importId, entries[0].importId]);
    expect(onDisk(registry())).toHaveLength(32);
  });

  it('keeps a retirement the ledger has not finished in projects.json, so reviewing it again still reconciles', async () => {
    const entries = writeRegistry(0);
    const pending = entries[0];
    const outcome = (importId: string) => (importId === pending.importId ? 'retirable' as const : 'finished' as const);
    await projectStore.reserveRepositoryImport(at('new-1'), randomUUID(), 'dispatcher', outcome);
    expect(onDisk(provenance())).toEqual([entries[1].importId]);
    expect(onDisk(registry())).toContain(pending.importId);
    const scope = { importId: pending.importId, agentId: pending.agentId, destination: pending.destination };
    await expect(projectStore.reviewRepositoryImportRetirement(scope)).resolves.toMatchObject({ membership: { retiredBy: pending.retiredBy } });
    const review = { ...scope, id: pending.retiredBy!, outcome: { phase: 'failed' as const } };
    await expect(projectStore.retireRepositoryImport(review, async () => () => {}, () => {})).resolves.toBeUndefined();
  });

  it('never moves a live or still-retirable import: full of those, a new import is refused and nothing moves', async () => {
    const ids: string[] = [];
    const outcome = (importId: string) => (ids.indexOf(importId) % 2 ? 'live' : 'retirable') as 'live' | 'retirable';
    for (let i = 0; i < 32; i++) {
      ids.push(randomUUID());
      await projectStore.reserveRepositoryImport(at(`held-${i}`), ids[i], 'dispatcher', outcome);
    }
    await expect(projectStore.reserveRepositoryImport(at('extra'), randomUUID(), 'dispatcher', outcome)).rejects.toThrow(/membership is full/);
    expect(onDisk(registry())).toEqual(ids);
    expect(fs.existsSync(provenance())).toBe(false);
  });

  it('a missing provenance file means no provenance for those imports; projects.json is unaffected', async () => {
    const ids = await reserveFinished(40);
    fs.rmSync(provenance());
    await expect(projectStore.list()).resolves.toEqual([]);
    expect(onDisk(registry())).toEqual(ids.slice(8));
    await projectStore.reserveRepositoryImport(at('done-0'), randomUUID(), 'dispatcher', finished);
    expect(onDisk(registry())).toHaveLength(32);
  });

  it('an unreadable provenance file is never overwritten: a move is refused, projects.json still loads', async () => {
    const ids = await reserveFinished(32);
    fs.writeFileSync(provenance(), '{ not json');
    await expect(projectStore.reserveRepositoryImport(at('extra'), randomUUID(), 'dispatcher', finished)).rejects.toThrow(/membership is full/);
    expect(fs.readFileSync(provenance(), 'utf8')).toBe('{ not json');
    expect(onDisk(registry())).toEqual(ids);
    await expect(projectStore.list()).resolves.toEqual([]);
  });

  it('a crash between the two writes leaves a copy in both, read once, and the retry completes', async () => {
    const ids = await reserveFinished(32);
    const rename = fsp.rename;
    const failRegistry = vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      if (to === registry()) throw Object.assign(new Error('crash'), { code: 'EIO' });
      return rename(from, to);
    });
    const extra = randomUUID();
    await expect(projectStore.reserveRepositoryImport(at('extra'), extra, 'dispatcher', finished)).rejects.toThrow();
    expect(onDisk(provenance())).toEqual([ids[0]]);
    expect(onDisk(registry())).toEqual(ids);
    // The copy in both still holds its destination once.
    await expect(projectStore.reserveRepositoryImport(at('done-0'), randomUUID(), 'dispatcher', finished)).rejects.toThrow(/already belongs/);
    failRegistry.mockRestore();
    await projectStore.reserveRepositoryImport(at('extra'), extra, 'dispatcher', finished);
    expect(onDisk(provenance())).toEqual([ids[0]]);
    expect(onDisk(registry())).toEqual([...ids.slice(1), extra]);
  });
});
