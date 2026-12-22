import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as path from 'path';
import * as fsp from 'fs/promises';
import { watch } from 'fs';
import { appLog } from './log-service';

const tip = vi.hoisted(() => ({ toast: vi.fn(), openSettings: vi.fn() }));
vi.mock('../../renderer/stores/toastStore', () => ({ useToastStore: { getState: () => ({ addToast: tip.toast }) } }));
vi.mock('../../renderer/stores/uiStore', () => ({ useUIStore: { getState: () => ({ openRuntimeSettings: tip.openSettings }) } }));

// In-memory filesystem so tests can interleave mutations with in-flight writes.
const files = new Map<string, string>();
/** When set, the next agents.json temp-file write blocks until released. */
let writeGate: { reached: () => void; release: Promise<void> } | null = null;
/** Errors to throw from readFile for specific paths (simulates EACCES/EBUSY). */
const readErrors = new Map<string, NodeJS.ErrnoException>();
/** Directory identities for stat(); paths not listed fall back to path identity. */
const dirInodes = new Map<string, number | bigint>();
const copiedFiles: Array<[string, string]> = [];

vi.mock('child_process', () => ({
  exec: vi.fn((_cmd: string, _opts: unknown, cb: (...args: unknown[]) => void) => { cb(null, ''); return {}; }),
  execFile: vi.fn((_f: string, _a: string[], _opts: unknown, cb: (...args: unknown[]) => void) => { cb(null, ''); return {}; }),
}));

vi.mock('./free-agent-settings');
vi.mock('fs', async () => ({
  promises: await import('fs/promises'),
  watch: vi.fn(() => ({ on: vi.fn().mockReturnThis(), close: vi.fn() })),
}));

// Delivery receipts are real files; nothing was delivered to these mocked worktrees.
vi.mock('./clubhouse-delivered-files', () => ({
  DELIVERED_FILES: new Map(),
  sha256: () => '',
  readDeliveredFiles: async () => new Map(),
  witnessWorktree: async () => null,
  assertSameWorktree: async () => {},
  saveDeliveredFiles: async () => {},
  forgetDeliveredFiles: async () => {},
}));

vi.mock('fs/promises', async () => {
  const { withAtomicFsPromises } = await import('../../../test/atomic-fs-mock');
  return withAtomicFsPromises({
    readFile: vi.fn(async (p: string) => {
      const err = readErrors.get(String(p));
      if (err) throw err;
      const data = files.get(String(p));
      if (data === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return data;
    }),
    writeFile: vi.fn(async (p: string, data: string) => {
      if (writeGate && String(p).includes('.agents.json.tmp-')) {
        const gate = writeGate;
        writeGate = null;
        gate.reached();
        await gate.release;
      }
      files.set(String(p), String(data));
    }),
    rename: vi.fn(async (src: string, dest: string) => {
      const data = files.get(String(src));
      if (data !== undefined) files.set(String(dest), data);
      files.delete(String(src));
    }),
    // Like Node: a plain stat rounds a file ID to a Number, a bigint stat keeps it exact.
    stat: vi.fn(async (p: string, opts?: { bigint?: boolean }) => {
      const ino = dirInodes.get(String(p));
      if (ino === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return opts?.bigint ? { dev: BigInt(1), ino: BigInt(ino) } : { dev: 1, ino: Number(ino) };
    }),
    copyFile: vi.fn(async (src: string, dest: string) => { copiedFiles.push([String(src), String(dest)]); }),
    appendFile: vi.fn(async () => undefined),
    mkdir: vi.fn(async () => undefined),
    rm: vi.fn(async (file: string) => { files.delete(String(file)); }),
    readdir: vi.fn(async () => []),
    unlink: vi.fn(async () => undefined),
  });
});

vi.mock('./fs-utils', () => ({
  pathExists: vi.fn(async (p: string) => files.has(String(p))),
}));

vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./git-service', () => ({ isInsideGitRepo: vi.fn(async () => false) }));
vi.mock('./agent-settings-service', () => ({
  readProjectAgentDefaults: vi.fn(async () => ({})),
}));
vi.mock('./agent-system', () => ({ resolveOrchestrator: vi.fn() }));
vi.mock('./agent-runtime/chat-media-retention', () => ({ removeAgentChatMedia: vi.fn(async () => {}) }));

import {
  clearAgentConfigCache,
  createDurable,
  deleteDurable,
  deleteUnregister,
  flushAgentConfig,
  flushAllAgentConfigs,
  isSameProject,
  isChatTipAgentReadUncertain,
  listDurable as passiveListDurable,
  initializeDurableProject,
  getBackupInfo,
  peekCachedDurableConfig,
  peekDurableConfigsChecked,
  peekDurableConfigsComplete,
  projectKey,
  renameDurable,
  restoreFromBackup,
  retireUnpersistedAgentConfig,
  setManagedSetup,
} from './agent-config';

// These migration/cache controls now initialize explicitly before the first passive list.
async function listDurable(projectPath: string) {
  await initializeDurableProject(projectPath);
  return passiveListDurable(projectPath);
}

import { removeAgentChatMedia } from './agent-runtime/chat-media-retention';

const PROJECT_PATH = path.resolve('test-project');
const CONFIG_PATH = path.join(PROJECT_PATH, '.clubhouse', 'agents.json');
const BACKUP_PATH = path.join(PROJECT_PATH, '.clubhouse', 'agents.json.bak');

const AGENT_A = { id: 'durable_1_a', name: 'alpha', color: 'blue' };
const AGENT_B = { id: 'durable_2_b', name: 'bravo', color: 'red' };

function diskIds(filePath = CONFIG_PATH): string[] {
  return (JSON.parse(files.get(filePath) ?? '[]') as Array<{ id: string }>).map((a) => a.id);
}

/** Block the next agents.json write; resolves once the write is in flight. */
function gateNextWrite(): { inFlight: Promise<void>; release: () => void } {
  let release!: () => void;
  let reached!: () => void;
  const inFlight = new Promise<void>((resolve) => { reached = resolve; });
  writeGate = { reached, release: new Promise<void>((resolve) => { release = resolve; }) };
  return { inFlight, release };
}

beforeEach(() => {
  clearAgentConfigCache();
  files.clear();
  readErrors.clear();
  dirInodes.clear();
  copiedFiles.length = 0;
  writeGate = null;
});

describe('strict read-only durable inventory', () => {
  beforeEach(() => {
    vi.mocked(fsp.stat).mockResolvedValue({ isDirectory: () => true } as Awaited<ReturnType<typeof fsp.stat>>);
  });

  it.each([
    { label: 'mixed unknown row', value: [AGENT_A, { future: true }] },
    { label: 'duplicate identity', value: [AGENT_A, { ...AGENT_A, name: 'copy' }] },
    { label: 'unknown helper owner', value: [AGENT_A, { ...AGENT_B, parentAgentId: 7 }] },
    { label: 'dangling helper owner', value: [AGENT_A, { ...AGENT_B, parentAgentId: 'missing' }] },
    { label: 'missing name', value: [{ id: 'unknown' }] },
    { label: 'invalid top-level schema', value: { agents: [AGENT_A] } },
    { label: 'corrupt primary', value: '{torn' },
  ])('refuses $label rather than using a lossy or backup inventory', async ({ value }) => {
    files.set(CONFIG_PATH, typeof value === 'string' ? value : JSON.stringify(value));
    files.set(BACKUP_PATH, JSON.stringify([AGENT_A]));
    const before = new Map(files);

    expect(await peekDurableConfigsChecked(PROJECT_PATH, { strict: true })).toEqual({ agents: [], readable: false });
    expect((await peekDurableConfigsChecked(PROJECT_PATH)).readable).toBe(true);
    expect(files).toEqual(before);
    expect(fsp.writeFile).not.toHaveBeenCalled();
    expect(fsp.mkdir).not.toHaveBeenCalled();
    expect(fsp.rename).not.toHaveBeenCalled();
    expect(watch).not.toHaveBeenCalled();
  });

  it('does not use a cached inventory to hide an unreadable primary', async () => {
    files.set(CONFIG_PATH, JSON.stringify([AGENT_A]));
    await listDurable(PROJECT_PATH);
    readErrors.set(CONFIG_PATH, Object.assign(new Error('permission denied'), { code: 'EACCES' }));
    const before = new Map(files);
    vi.mocked(fsp.writeFile).mockClear();
    vi.mocked(fsp.mkdir).mockClear();
    vi.mocked(fsp.rename).mockClear();

    expect(await peekDurableConfigsChecked(PROJECT_PATH, { strict: true })).toEqual({ agents: [], readable: false });
    expect(await peekDurableConfigsChecked(PROJECT_PATH)).toEqual({ agents: [AGENT_A], readable: true });
    expect(files).toEqual(before);
    expect(fsp.writeFile).not.toHaveBeenCalled();
    expect(fsp.mkdir).not.toHaveBeenCalled();
    expect(fsp.rename).not.toHaveBeenCalled();
  });

  it('reads valid helpers and known-empty stores but refuses backup-only data without loading or writing', async () => {
    files.set(CONFIG_PATH, JSON.stringify([AGENT_A, { ...AGENT_B, parentAgentId: AGENT_A.id }]));
    const before = new Map(files);
    expect((await peekDurableConfigsChecked(PROJECT_PATH, { strict: true })).agents).toHaveLength(2);
    expect(files).toEqual(before);
    files.delete(CONFIG_PATH);
    expect(await peekDurableConfigsChecked(PROJECT_PATH, { strict: true })).toEqual({ agents: [], readable: true });
    files.set(BACKUP_PATH, JSON.stringify([AGENT_A]));
    expect(await peekDurableConfigsChecked(PROJECT_PATH, { strict: true })).toEqual({ agents: [], readable: false });
    expect(await peekDurableConfigsChecked(PROJECT_PATH)).toEqual({ agents: [AGENT_A], readable: true });
    readErrors.set(BACKUP_PATH, Object.assign(new Error('unreadable recovery'), { code: 'EACCES' }));
    expect(await peekDurableConfigsChecked(PROJECT_PATH, { strict: true })).toEqual({ agents: [], readable: false });
    expect(fsp.writeFile).not.toHaveBeenCalled();
    expect(fsp.mkdir).not.toHaveBeenCalled();
    expect(fsp.rename).not.toHaveBeenCalled();
    expect(watch).not.toHaveBeenCalled();
  });
});

describe('agent-config persistence barrier', () => {
  it('keeps lifecycle snapshots cache-only and detached from mutable authority state', async () => {
    files.set(CONFIG_PATH, JSON.stringify([{ ...AGENT_A, managed: { version: 1, blocks: [], skills: [], mcps: [] } }]));
    vi.mocked(fsp.readFile).mockClear();
    vi.mocked(fsp.writeFile).mockClear();
    expect(peekCachedDurableConfig(PROJECT_PATH, AGENT_A.id)).toBeNull();
    expect(fsp.readFile).not.toHaveBeenCalled();
    expect(fsp.writeFile).not.toHaveBeenCalled();
    await listDurable(PROJECT_PATH);
    const snapshot = peekCachedDurableConfig(PROJECT_PATH, AGENT_A.id);
    if (!snapshot?.managed) throw new Error('Expected the loaded managed fixture');
    snapshot.managed.skills.push('caller-mutated');
    expect(peekCachedDurableConfig(PROJECT_PATH, AGENT_A.id)?.managed?.skills).toEqual([]);
    await renameDurable(PROJECT_PATH, AGENT_A.id, 'current-name');
    expect(peekCachedDurableConfig(PROJECT_PATH, AGENT_A.id)?.name).toBe('current-name');
    clearAgentConfigCache(PROJECT_PATH);
    const reads = vi.mocked(fsp.readFile).mock.calls.length;
    expect(peekCachedDurableConfig(PROJECT_PATH, AGENT_A.id)).toBeNull();
    expect(fsp.readFile).toHaveBeenCalledTimes(reads);
  });

  it('coalesces concurrent barriers before taking the write snapshot', async () => {
    files.set(CONFIG_PATH, JSON.stringify([AGENT_A, AGENT_B]));
    await renameDurable(PROJECT_PATH, AGENT_A.id, 'alpha-1');
    vi.mocked(fsp.writeFile).mockClear();
    const gate = gateNextWrite();
    let firstFinished = false;
    const first = flushAgentConfig(PROJECT_PATH).then(() => { firstFinished = true; });
    await renameDurable(PROJECT_PATH, AGENT_B.id, 'bravo-1');
    let secondFinished = false;
    const second = flushAgentConfig(PROJECT_PATH).then(() => { secondFinished = true; });
    try {
      await gate.inFlight;
      expect(firstFinished).toBe(false);
      expect(secondFinished).toBe(false);
      expect((await listDurable(PROJECT_PATH)).map((agent) => agent.name)).toEqual(['alpha-1', 'bravo-1']);
    } finally {
      gate.release();
    }
    await Promise.all([first, second]);
    expect(vi.mocked(fsp.writeFile).mock.calls.filter(([file]) => String(file).includes('.agents.json.tmp-'))).toHaveLength(1);
    expect((JSON.parse(files.get(CONFIG_PATH)!) as Array<{ name: string }>).map((agent) => agent.name)).toEqual(['alpha-1', 'bravo-1']);
  });

  it('rate-limits both capped retry diagnostics and resets them after recovery', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const write = vi.mocked(fsp.writeFile);
    const originalWrite = write.getMockImplementation()!;
    const counts = () => ['Failed to write agents.json', 'Debounced agents.json flush failed']
      .map((message) => vi.mocked(appLog).mock.calls.filter((call) => call[2] === message).length);
    const tick = async (ms: number) => {
      await vi.advanceTimersByTimeAsync(ms);
      // Flush persistence's real setImmediate boundary and filesystem promises.
      for (let i = 0; i < 10; i++) await new Promise<void>((resolve) => setImmediate(resolve));
    };
    try {
      files.set(CONFIG_PATH, JSON.stringify([AGENT_A]));
      await renameDurable(PROJECT_PATH, AGENT_A.id, 'alpha-1');
      write.mockRejectedValue(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
      for (const ms of [100, 250, 1_000, 5_000, 30_000]) await tick(ms);
      const capped = counts();
      expect(capped.every((count) => count > 0)).toBe(true);
      await tick(30_000);
      expect(counts()).toEqual(capped);
      // Jump the clock, then let the next capped retry report again.
      vi.setSystemTime(Date.now() + 5 * 60_000);
      await tick(30_000);
      expect(counts()).toEqual(capped.map((count) => count + 1));
      write.mockImplementation(originalWrite);
      await flushAgentConfig(PROJECT_PATH);
      await renameDurable(PROJECT_PATH, AGENT_A.id, 'alpha-2');
      write.mockRejectedValue(Object.assign(new Error('disk full again'), { code: 'ENOSPC' }));
      const recovered = counts();
      await tick(100);
      expect(counts()).toEqual(recovered.map((count) => count + 1));
    } finally {
      write.mockImplementation(originalWrite);
      clearAgentConfigCache();
      vi.useRealTimers();
    }
  });

  it('does not count a cache loaded from a primary that dropped rows as complete until a flush commits it (#5685)', async () => {
    files.set(CONFIG_PATH, JSON.stringify([AGENT_A, 42]));
    expect((await peekDurableConfigsComplete(PROJECT_PATH)).complete).toBe(false);
    // A mutable read warms the cache from the cleaned rows; its flush is still debounced.
    await renameDurable(PROJECT_PATH, AGENT_A.id, 'alpha-1');
    expect(await peekDurableConfigsComplete(PROJECT_PATH)).toEqual({ agents: [expect.objectContaining({ id: AGENT_A.id })], complete: false });
    expect((await peekDurableConfigsChecked(PROJECT_PATH)).readable).toBe(true);
    await flushAgentConfig(PROJECT_PATH);
    expect((await peekDurableConfigsComplete(PROJECT_PATH)).complete).toBe(true);
    clearAgentConfigCache();
  });

  it('rejects every queued waiter on write failure and preserves dirty state for retry', async () => {
    files.set(CONFIG_PATH, JSON.stringify([AGENT_A]));
    await renameDurable(PROJECT_PATH, AGENT_A.id, 'alpha-1');
    vi.mocked(fsp.rename).mockRejectedValueOnce(new Error('Write refused'));
    const outcomes = await Promise.allSettled([flushAgentConfig(PROJECT_PATH), flushAgentConfig(PROJECT_PATH)]);
    expect(outcomes).toEqual([
      { status: 'rejected', reason: expect.objectContaining({ message: 'Write refused' }) },
      { status: 'rejected', reason: expect.objectContaining({ message: 'Write refused' }) },
    ]);
    expect(JSON.parse(files.get(CONFIG_PATH)!)[0].name).toBe('alpha');
    await flushAgentConfig(PROJECT_PATH);
    expect(JSON.parse(files.get(CONFIG_PATH)!)[0].name).toBe('alpha-1');
  });

  it('does not block a different project behind a queued write', async () => {
    const otherProject = path.resolve('other-project');
    const otherConfig = path.join(otherProject, '.clubhouse', 'agents.json');
    files.set(CONFIG_PATH, JSON.stringify([AGENT_A]));
    files.set(otherConfig, JSON.stringify([AGENT_B]));
    await renameDurable(PROJECT_PATH, AGENT_A.id, 'alpha-1');
    const gate = gateNextWrite();
    const first = flushAgentConfig(PROJECT_PATH);
    await gate.inFlight;
    try {
      await renameDurable(otherProject, AGENT_B.id, 'bravo-1');
      await flushAgentConfig(otherProject);
      expect(JSON.parse(files.get(otherConfig)!)[0].name).toBe('bravo-1');
      expect(JSON.parse(files.get(CONFIG_PATH)!)[0].name).toBe('alpha');
    } finally {
      gate.release();
      await first;
    }
  });

  it('persists a mutation made while an earlier write is in flight', async () => {
    files.set(CONFIG_PATH, JSON.stringify([AGENT_A]));
    await listDurable(PROJECT_PATH);

    await createDurable(PROJECT_PATH, 'second', 'green', undefined, false);
    const gate = gateNextWrite();
    const firstFlush = flushAgentConfig(PROJECT_PATH);
    await gate.inFlight;

    // Third agent is created while the two-agent write is still pending.
    const third = await createDurable(PROJECT_PATH, 'third', 'yellow', undefined, false);
    gate.release();
    await firstFlush;
    await flushAllAgentConfigs();

    expect(diskIds()).toHaveLength(3);
    expect(diskIds()).toContain(third.id);

    // Reload from disk — the third agent must survive.
    clearAgentConfigCache();
    const reloaded = await listDurable(PROJECT_PATH);
    expect(reloaded.map((a) => a.id)).toContain(third.id);
  });

  it('flushAllAgentConfigs drains an in-place edit that landed mid-write', async () => {
    files.set(CONFIG_PATH, JSON.stringify([AGENT_A, AGENT_B]));
    await listDurable(PROJECT_PATH);

    await renameDurable(PROJECT_PATH, AGENT_A.id, 'alpha-1');
    const gate = gateNextWrite();
    const shutdown = flushAllAgentConfigs();
    await gate.inFlight;
    await renameDurable(PROJECT_PATH, AGENT_B.id, 'bravo-1');
    gate.release();
    await shutdown;

    const onDisk = JSON.parse(files.get(CONFIG_PATH)!) as Array<{ id: string; name: string }>;
    expect(onDisk.map((a) => a.name)).toEqual(['alpha-1', 'bravo-1']);
  });

  it('keeps a mid-write mutation alongside a merged external edit', async () => {
    files.set(CONFIG_PATH, JSON.stringify([AGENT_A]));
    await listDurable(PROJECT_PATH);

    // External process adds an agent before our flush reads the file.
    files.set(CONFIG_PATH, JSON.stringify([AGENT_A, AGENT_B]));
    await renameDurable(PROJECT_PATH, AGENT_A.id, 'alpha-1');
    const gate = gateNextWrite();
    const flush = flushAgentConfig(PROJECT_PATH);
    await gate.inFlight;
    const third = await createDurable(PROJECT_PATH, 'third', 'yellow', undefined, false);
    gate.release();
    await flush;

    const onDisk = JSON.parse(files.get(CONFIG_PATH)!) as Array<{ id: string; name: string }>;
    expect(onDisk.map((a) => a.id).sort()).toEqual([AGENT_A.id, AGENT_B.id, third.id].sort());
    expect(onDisk.find((a) => a.id === AGENT_A.id)?.name).toBe('alpha-1');
  });
});

describe('agent-config read errors', () => {
  it('does not cache an empty list when agents.json is transiently unreadable', async () => {
    files.set(CONFIG_PATH, JSON.stringify([AGENT_A, AGENT_B]));
    files.set(BACKUP_PATH, JSON.stringify([AGENT_A]));
    readErrors.set(CONFIG_PATH, Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' }));

    await expect(listDurable(PROJECT_PATH)).rejects.toThrow('EBUSY');
    // Neither file was rewritten from the (older) backup.
    expect(diskIds()).toEqual([AGENT_A.id, AGENT_B.id]);
    expect(diskIds(BACKUP_PATH)).toEqual([AGENT_A.id]);

    readErrors.clear();
    const agents = await listDurable(PROJECT_PATH);
    expect(agents.map((a) => a.id)).toEqual([AGENT_A.id, AGENT_B.id]);
  });

  it('reports uncertain passive storage without restoring when the backup is transiently unreadable', async () => {
    files.set(CONFIG_PATH, '{{corrupt');
    files.set(BACKUP_PATH, JSON.stringify([AGENT_A]));
    readErrors.set(BACKUP_PATH, Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' }));

    expect(await passiveListDurable(PROJECT_PATH)).toEqual([]);
    expect(await getBackupInfo(PROJECT_PATH)).toMatchObject({ recoveryRequired: true });

    readErrors.clear();
    const agents = await passiveListDurable(PROJECT_PATH);
    expect(agents.map((a) => a.id)).toEqual([AGENT_A.id]);
  });
});

describe('agent-config invalid records', () => {
  it('shows a healthy backup without repairing invalid records until explicit restoration', async () => {
    const backup = JSON.stringify([AGENT_A, AGENT_B]);
    files.set(CONFIG_PATH, JSON.stringify([null]));
    files.set(BACKUP_PATH, backup);

    const agents = await passiveListDurable(PROJECT_PATH);
    expect(agents.map((a) => a.id)).toEqual([AGENT_A.id, AGENT_B.id]);
    expect(JSON.parse(files.get(CONFIG_PATH)!)).toEqual([null]);
    await restoreFromBackup(PROJECT_PATH);
    expect(diskIds()).toEqual([AGENT_A.id, AGENT_B.id]);
    expect(files.get(BACKUP_PATH)).toBe(backup);
  });

  it('keeps invalid primary rows untouched in passive inventory and refuses initialization', async () => {
    const backup = JSON.stringify([AGENT_A, AGENT_B]);
    files.set(CONFIG_PATH, JSON.stringify([AGENT_A, null, 42, { name: 'no-id' }]));
    files.set(BACKUP_PATH, backup);

    const agents = await passiveListDurable(PROJECT_PATH);
    expect(agents.map((a) => a.id)).toEqual([AGENT_A.id]);
    expect(JSON.parse(files.get(CONFIG_PATH)!)).toHaveLength(4);
    await expect(initializeDurableProject(PROJECT_PATH)).rejects.toThrow();
    expect(files.get(BACKUP_PATH)).toBe(backup);
  });

  it('keeps an intentionally empty agents.json empty', async () => {
    files.set(CONFIG_PATH, '[]');
    files.set(BACKUP_PATH, JSON.stringify([AGENT_A]));

    expect(await listDurable(PROJECT_PATH)).toEqual([]);
    expect(files.get(CONFIG_PATH)).toBe('[]');
  });
});

describe('agent-config cross-project durable ID collisions', () => {
  const OTHER_PATH = path.resolve('copied-project');
  const OTHER_CONFIG = path.join(OTHER_PATH, '.clubhouse', 'agents.json');
  const OTHER_BACKUP = path.join(OTHER_PATH, '.clubhouse', 'agents.json.bak');

  it('reassigns an ID already loaded by another project and persists it', async () => {
    files.set(CONFIG_PATH, JSON.stringify([AGENT_A]));
    files.set(OTHER_CONFIG, JSON.stringify([AGENT_A, AGENT_B]));

    const first = await listDurable(PROJECT_PATH);
    const second = await listDurable(OTHER_PATH);

    expect(first.map((a) => a.id)).toEqual([AGENT_A.id]);
    const copy = second[0];
    expect(copy.id).not.toBe(AGENT_A.id);
    expect(copy.id).toMatch(/^durable_\d+_[a-z0-9]+$/);
    expect(copy).toMatchObject({ name: AGENT_A.name, color: AGENT_A.color });
    expect(second[1].id).toBe(AGENT_B.id);

    await flushAllAgentConfigs();
    expect(diskIds(OTHER_CONFIG)).toEqual([copy.id, AGENT_B.id]);
    expect(diskIds()).toEqual([AGENT_A.id]);
  });

  it('keeps the reassignment stable across cache reloads', async () => {
    files.set(CONFIG_PATH, JSON.stringify([AGENT_A]));
    files.set(OTHER_CONFIG, JSON.stringify([AGENT_A]));

    await listDurable(PROJECT_PATH);
    const copyId = (await listDurable(OTHER_PATH))[0].id;
    await flushAllAgentConfigs();

    // The agents.json watcher clears a cache entry after every write.
    clearAgentConfigCache(PROJECT_PATH);
    clearAgentConfigCache(OTHER_PATH);
    expect((await listDurable(OTHER_PATH)).map((a) => a.id)).toEqual([copyId]);
    expect((await listDurable(PROJECT_PATH)).map((a) => a.id)).toEqual([AGENT_A.id]);
    await flushAllAgentConfigs();
    expect(diskIds()).toEqual([AGENT_A.id]);
    expect(diskIds(OTHER_CONFIG)).toEqual([copyId]);
  });

  it('does not reassign when the same directory is reached through another path', async () => {
    const alias = path.resolve('alias-of-test-project');
    dirInodes.set(PROJECT_PATH, 42);
    dirInodes.set(alias, 42);
    files.set(CONFIG_PATH, JSON.stringify([AGENT_A]));
    files.set(path.join(alias, '.clubhouse', 'agents.json'), JSON.stringify([AGENT_A]));

    await listDurable(PROJECT_PATH);
    expect((await listDurable(alias)).map((a) => a.id)).toEqual([AGENT_A.id]);
  });

  describe('file IDs above 2^53 (#2628)', () => {
    // NTFS: a 16-bit sequence number over a 48-bit record number, so a reused
    // record's ID passes 2^53 and neighboring folders differ only in low bits.
    const FILE_ID = (BigInt(40) << BigInt(48)) | BigInt(1000);
    const NEIGHBOR_ID = FILE_ID + BigInt(1);

    it('uses IDs a Number cannot tell apart', () => {
      expect(Number(FILE_ID)).toBe(Number(NEIGHBOR_ID));
    });

    it('keeps neighboring folders apart as projects', async () => {
      dirInodes.set(PROJECT_PATH, FILE_ID);
      dirInodes.set(OTHER_PATH, NEIGHBOR_ID);
      expect(await isSameProject(PROJECT_PATH, OTHER_PATH)).toBe(false);
      expect(await projectKey(PROJECT_PATH)).toBe(`ino:1:${FILE_ID}`);
      expect(await projectKey(OTHER_PATH)).toBe(`ino:1:${NEIGHBOR_ID}`);
    });

    it('still reassigns an ID copied into a neighboring folder', async () => {
      dirInodes.set(PROJECT_PATH, FILE_ID);
      dirInodes.set(OTHER_PATH, NEIGHBOR_ID);
      files.set(CONFIG_PATH, JSON.stringify([AGENT_A]));
      files.set(OTHER_CONFIG, JSON.stringify([AGENT_A]));

      await listDurable(PROJECT_PATH);
      expect((await listDurable(OTHER_PATH))[0].id).not.toBe(AGENT_A.id);
    });

    it('still sees one folder reached through two paths as one project', async () => {
      const alias = path.resolve('alias-of-test-project');
      dirInodes.set(PROJECT_PATH, FILE_ID);
      dirInodes.set(alias, FILE_ID);
      expect(await isSameProject(PROJECT_PATH, alias)).toBe(true);
    });
  });

  it('falls back to the path when a folder has no file ID or cannot be read (#2628)', async () => {
    dirInodes.set(PROJECT_PATH, BigInt(0));
    expect(await projectKey(PROJECT_PATH)).toMatch(/^path:/);
    expect(await projectKey(OTHER_PATH)).toMatch(/^path:/);
    expect(await isSameProject(PROJECT_PATH, OTHER_PATH)).toBe(false);
  });

  it('removes chat media only for an agent that was really in the project (#2828)', async () => {
    files.set(CONFIG_PATH, JSON.stringify([AGENT_A, AGENT_B]));
    vi.mocked(removeAgentChatMedia).mockClear();
    await deleteUnregister(OTHER_PATH, AGENT_A.id);
    await deleteDurable(OTHER_PATH, AGENT_B.id);
    expect(removeAgentChatMedia).not.toHaveBeenCalled();
    await deleteUnregister(PROJECT_PATH, AGENT_A.id);
    await deleteDurable(PROJECT_PATH, AGENT_B.id);
    expect(vi.mocked(removeAgentChatMedia).mock.calls).toEqual([[AGENT_A.id], [AGENT_B.id]]);
  });

  it('releases ownership when the owning project removes the agent', async () => {
    files.set(CONFIG_PATH, JSON.stringify([AGENT_A]));
    files.set(OTHER_CONFIG, JSON.stringify([AGENT_A]));

    await listDurable(PROJECT_PATH);
    await deleteUnregister(PROJECT_PATH, AGENT_A.id);
    expect((await listDurable(OTHER_PATH)).map((a) => a.id)).toEqual([AGENT_A.id]);
  });

  it('gives the reassigned agent its own icon file', async () => {
    const withIcon = { ...AGENT_A, icon: `${AGENT_A.id}.png` };
    files.set(CONFIG_PATH, JSON.stringify([withIcon]));
    files.set(OTHER_CONFIG, JSON.stringify([withIcon]));

    await listDurable(PROJECT_PATH);
    const copy = (await listDurable(OTHER_PATH))[0];
    expect(copy.icon).toBe(`${copy.id}.png`);
    expect(copiedFiles.map(([src, dest]) => [path.basename(src), path.basename(dest)]))
      .toEqual([[`${AGENT_A.id}.png`, `${copy.id}.png`]]);
  });

  it('reassigns foreign IDs restored from a backup', async () => {
    files.set(CONFIG_PATH, JSON.stringify([AGENT_A]));
    files.set(OTHER_CONFIG, JSON.stringify([AGENT_B]));
    files.set(OTHER_BACKUP, JSON.stringify([AGENT_A, AGENT_B]));

    await listDurable(PROJECT_PATH);
    const result = await restoreFromBackup(OTHER_PATH);
    expect(result.restoredCount).toBe(1);
    const restoredIds = result.agents.map((a) => a.id);
    expect(restoredIds[0]).toBe(AGENT_B.id);
    expect(restoredIds[1]).not.toBe(AGENT_A.id);
    expect(diskIds(OTHER_CONFIG)).toEqual(restoredIds);
  });
});


it('retains passive-read uncertainty when a concurrent healthy snapshot finishes later', async () => {
  const originalRead = vi.mocked(fsp.readFile).getMockImplementation()!;
  let releaseBackup!: () => void;
  let backupEntered!: () => void;
  const backupHeld = new Promise<void>((resolve) => { releaseBackup = resolve; });
  const backupReached = new Promise<void>((resolve) => { backupEntered = resolve; });
  let releaseValid!: () => void;
  let validEntered!: () => void;
  const validHeld = new Promise<void>((resolve) => { releaseValid = resolve; });
  const validReached = new Promise<void>((resolve) => { validEntered = resolve; });
  const valid = JSON.stringify([AGENT_A]);
  files.set(CONFIG_PATH, '{broken');
  files.set(BACKUP_PATH, '[]'); // Exists at lookup, disappears during the held read.
  vi.mocked(fsp.readFile).mockImplementation(async (file, ...args) => {
    if (String(file) === BACKUP_PATH) {
      backupEntered();
      await backupHeld;
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    }
    if (String(file) === CONFIG_PATH && files.get(CONFIG_PATH) === valid) {
      validEntered();
      await validHeld;
      return valid;
    }
    return originalRead(file, ...args);
  });
  try {
    const corrupt = passiveListDurable(PROJECT_PATH);
    await backupReached;
    files.set(CONFIG_PATH, valid);
    const readable = passiveListDurable(PROJECT_PATH);
    await validReached;
    releaseBackup();
    expect(await corrupt).toEqual([]);
    expect(isChatTipAgentReadUncertain()).toBe(true);
    releaseValid();
    expect(await readable).toEqual([AGENT_A]);
    expect(isChatTipAgentReadUncertain()).toBe(true);
  } finally {
    releaseBackup();
    releaseValid();
    vi.mocked(fsp.readFile).mockImplementation(originalRead);
  }
});

it('does not rule out the tip after a newer accepted cache replaces the uncertain list it consumed', async () => {
  vi.mocked(watch).mockClear();
  tip.toast.mockClear();
  vi.resetModules();
  const agents = await import('./agent-config');
  const { showChatDefaultTip, CHAT_MESSAGE_SHOWN_KEY, CHAT_TIP_RULED_OUT_KEY } = await import('../../renderer/features/agents/chat/chat-default-tip');
  expect(agents.isChatTipAgentReadUncertain()).toBe(false);
  files.set(CONFIG_PATH, '{broken');
  let firstListed!: () => void;
  const firstRead = new Promise<void>((resolve) => { firstListed = resolve; });
  let releaseSlow!: () => void;
  const slowList = new Promise<never[]>((resolve) => { releaseSlow = () => resolve([]); });
  const values = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value) });
  vi.stubGlobal('window', { clubhouse: {
    app: { getExperimentalSettings: async () => ({}), isExperimentalSettingsUnreadable: async () => false, isChatTipReadUncertain: async () => agents.isChatTipAgentReadUncertain() },
    chat: { getRuntimeSettings: async () => ({}), getAgentRuntime: async () => ({ chat: true }) },
    project: { list: async () => [{ path: PROJECT_PATH }, { path: '/slow-project' }] },
    agent: { listDurable: async (projectPath: string) => {
      if (projectPath !== PROJECT_PATH) return slowList;
      const configs = await agents.listDurable(projectPath);
      firstListed();
      return configs;
    } },
  } });
  const pending = showChatDefaultTip();
  try {
    await firstRead; // The tip has the uncertain empty list, but still awaits the other project.
    expect(agents.isChatTipAgentReadUncertain()).toBe(true);
    files.set(CONFIG_PATH, JSON.stringify([AGENT_A]));
    // Calls were cleared before this module was imported: this must be its watcher.
    expect(vi.mocked(watch)).toHaveBeenCalledTimes(1);
    const [directory, notify] = vi.mocked(watch).mock.calls[0];
    expect(String(directory)).toBe(path.dirname(CONFIG_PATH));
    expect(notify).toBeTypeOf('function');
    (notify as unknown as (event: string, filename: string) => void)('change', 'agents.json');
    // Model the normal config-change refresh: this read installs a NEW healthy cache.
    expect(await agents.listDurable(PROJECT_PATH)).toEqual([AGENT_A]);
    releaseSlow();
    await pending;
    expect(localStorage.getItem(CHAT_TIP_RULED_OUT_KEY)).toBeNull();
    expect(localStorage.getItem(CHAT_MESSAGE_SHOWN_KEY)).toBeNull();
    expect(tip.toast).not.toHaveBeenCalled();

    // A later decision in the same process also waits rather than guessing away the failed read.
    await showChatDefaultTip();
    expect(agents.isChatTipAgentReadUncertain()).toBe(true);
    expect(localStorage.getItem(CHAT_TIP_RULED_OUT_KEY)).toBeNull();
    expect(localStorage.getItem(CHAT_MESSAGE_SHOWN_KEY)).toBeNull();
    expect(tip.toast).not.toHaveBeenCalled();
  } finally {
    releaseSlow();
    // Preserve a prior assertion failure if the decision also rejects during cleanup.
    await pending.catch((): void => undefined);
    agents.clearAgentConfigCache();
    vi.unstubAllGlobals();
  }
});


import { withRemoteManagementAuthority } from './remote-management-authority';
describe('remote management native agent commits', () => {
  it.each(['other-record', 'same-value-local-save'] as const)('retires only the refused writer and preserves %s', async local => {
    files.set(CONFIG_PATH, JSON.stringify([AGENT_A, AGENT_B]));
    await listDurable(PROJECT_PATH);
    let live = true;
    const gate = gateNextWrite();
    const remote = withRemoteManagementAuthority(() => { if (!live) throw new Error('remote revoked'); },
      () => renameDurable(PROJECT_PATH, AGENT_A.id, 'remote-name'));
    const observed = remote.catch(error => error as Error);
    await gate.inFlight;
    if (local === 'other-record') await renameDurable(PROJECT_PATH, AGENT_B.id, 'local-name');
    else await renameDurable(PROJECT_PATH, AGENT_A.id, 'remote-name');
    live = false;
    gate.release();
    expect(await observed).toMatchObject({ message: 'remote revoked' });
    await flushAgentConfig(PROJECT_PATH);
    const saved = JSON.parse(files.get(CONFIG_PATH)!);
    expect(saved.find((row: { id: string }) => row.id === AGENT_A.id).name).toBe(local === 'other-record' ? 'alpha' : 'remote-name');
    expect(saved.find((row: { id: string }) => row.id === AGENT_B.id).name).toBe(local === 'other-record' ? 'local-name' : 'bravo');
  });
  it('does not leak a refused new record through a later unscoped flush', async () => {
    files.set(CONFIG_PATH, JSON.stringify([AGENT_A]));
    await listDurable(PROJECT_PATH);
    let live = true;
    const gate = gateNextWrite();
    const remote = withRemoteManagementAuthority(() => { if (!live) throw new Error('remote revoked'); },
      () => createDurable(PROJECT_PATH, 'remote-new', 'green', undefined, false)).catch(error => error as Error);
    await gate.inFlight;
    live = false;
    gate.release();
    expect(await remote).toMatchObject({ message: 'remote revoked' });
    await renameDurable(PROJECT_PATH, AGENT_A.id, 'local-name');
    await flushAgentConfig(PROJECT_PATH);
    expect(diskIds()).toEqual([AGENT_A.id]);
    expect((await passiveListDurable(PROJECT_PATH)).map(row => row.id)).toEqual([AGENT_A.id]);
  });
});


describe('a flush that starts while a refused write is still cleaning up (#5143)', () => {
  /** Block the refused write's staging-file removal; resolves once the removal is in flight. */
  function gateCleanup(): { inFlight: Promise<void>; release: () => void } {
    let release!: () => void;
    let reached!: () => void;
    const inFlight = new Promise<void>((resolve) => { reached = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    vi.mocked(fsp.rm).mockImplementationOnce(async (file) => { reached(); await released; files.delete(String(file)); });
    return { inFlight, release };
  }

  /** A remote rename of A whose authority ends mid-write, held in its cleanup. */
  async function refuseRemoteRename(beforeRevoke?: () => void) {
    files.set(CONFIG_PATH, JSON.stringify([AGENT_A, AGENT_B]));
    await listDurable(PROJECT_PATH);
    let live = true;
    const write = gateNextWrite();
    const cleanup = gateCleanup();
    const remote = withRemoteManagementAuthority(() => { if (!live) throw new Error('remote revoked'); },
      () => renameDurable(PROJECT_PATH, AGENT_A.id, 'remote-name')).catch(error => error as Error);
    await write.inFlight;
    beforeRevoke?.();
    live = false;
    write.release();
    await cleanup.inFlight;
    return { remote, release: cleanup.release };
  }

  const savedNames = () => (JSON.parse(files.get(CONFIG_PATH)!) as Array<{ name: string }>).map(row => row.name);

  it.each([
    ['flushAgentConfig', () => flushAgentConfig(PROJECT_PATH)],
    ['flushAllAgentConfigs', () => flushAllAgentConfigs()],
  ])('%s writes a local edit accepted in that window', async (_name, flush) => {
    const refused = await refuseRemoteRename();
    await renameDurable(PROJECT_PATH, AGENT_B.id, 'local-name');
    const later = flush().then(() => 'saved', error => error as Error);
    refused.release();
    expect(await refused.remote).toMatchObject({ message: 'remote revoked' });
    expect(await later).toBe('saved');
    expect(savedNames()).toEqual(['alpha', 'local-name']);
  });

  it("saves that edit through its own debounce when the cleanup outlasts it", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const refused = await refuseRemoteRename();
      await renameDurable(PROJECT_PATH, AGENT_B.id, 'local-name');
      await vi.advanceTimersByTimeAsync(100);
      refused.release();
      expect(await refused.remote).toMatchObject({ message: 'remote revoked' });
      await vi.waitFor(() => expect(savedNames()).toEqual(['alpha', 'local-name']));
    } finally {
      clearAgentConfigCache();
      vi.useRealTimers();
    }
  });

  it('succeeds with nothing to write once the refused change is gone', async () => {
    const refused = await refuseRemoteRename();
    vi.mocked(fsp.writeFile).mockClear();
    const later = flushAllAgentConfigs().then(() => 'saved', error => error as Error);
    refused.release();
    expect(await later).toBe('saved');
    expect(fsp.writeFile).not.toHaveBeenCalled();
    expect(savedNames()).toEqual(['alpha', 'bravo']);
  });

  it('still gives the refusal to a caller that joined before it was decided', async () => {
    let joined!: Promise<unknown>;
    const refused = await refuseRemoteRename(() => {
      joined = flushAgentConfig(PROJECT_PATH).then(() => 'saved', error => error as Error);
    });
    refused.release();
    expect(await joined).toMatchObject({ message: 'remote revoked' });
    expect(await refused.remote).toMatchObject({ message: 'remote revoked' });
  });

  it('reports the refusal that applies to what is still pending', async () => {
    files.set(CONFIG_PATH, JSON.stringify([AGENT_A]));
    await listDurable(PROJECT_PATH);
    let live = true;
    const write = gateNextWrite();
    const cleanup = gateCleanup();
    const remote = withRemoteManagementAuthority(() => { if (!live) throw new Error('remote revoked'); },
      () => createDurable(PROJECT_PATH, 'remote-new', 'green', undefined, false)).catch(error => error as Error);
    await write.inFlight;
    const created = (await passiveListDurable(PROJECT_PATH)).find(row => row.id !== AGENT_A.id)!;
    await renameDurable(PROJECT_PATH, created.id, 'local-draft');
    live = false;
    write.release();
    await cleanup.inFlight;
    const later = flushAllAgentConfigs().then(() => 'saved', error => error as Error);
    cleanup.release();
    expect(await remote).toMatchObject({ message: 'remote revoked' });
    expect(await later).toMatchObject({
      failures: [{ kind: 'policy', error: { message: expect.stringContaining('local edits remain pending') } }],
    });
    expect(diskIds()).toEqual([AGENT_A.id]);
  });
});

it('restores a refused remote unregister while retaining an unrelated local edit', async () => {
  files.set(CONFIG_PATH, JSON.stringify([AGENT_A, AGENT_B]));
  await listDurable(PROJECT_PATH);
  let live = true;
  const gate = gateNextWrite();
  const remote = withRemoteManagementAuthority(() => { if (!live) throw new Error('remote revoked'); },
    () => deleteUnregister(PROJECT_PATH, AGENT_A.id)).catch(error => error as Error);
  await gate.inFlight;
  await renameDurable(PROJECT_PATH, AGENT_B.id, 'local-name');
  live = false; gate.release();
  expect(await remote).toMatchObject({ message: 'remote revoked' });
  await flushAgentConfig(PROJECT_PATH);
  const rows = JSON.parse(files.get(CONFIG_PATH)!);
  expect(rows).toEqual([AGENT_A, { ...AGENT_B, name: 'local-name' }]);
});

it('preserves a local edit to an uncommitted revoked creation without silently publishing or adopting it', async () => {
  files.set(CONFIG_PATH, JSON.stringify([AGENT_A]));
  await listDurable(PROJECT_PATH);
  let live = true;
  const gate = gateNextWrite();
  const remote = withRemoteManagementAuthority(() => { if (!live) throw new Error('remote revoked'); },
    () => createDurable(PROJECT_PATH, 'remote-new', 'green', undefined, false)).catch(error => error as Error);
  await gate.inFlight;
  const created = (await passiveListDurable(PROJECT_PATH)).find(row => row.id !== AGENT_A.id)!;
  await renameDurable(PROJECT_PATH, created.id, 'local-draft');
  live = false; gate.release();
  expect(await remote).toMatchObject({ message: 'remote revoked' });
  expect(peekCachedDurableConfig(PROJECT_PATH, created.id)?.name).toBe('local-draft');
  await expect(flushAgentConfig(PROJECT_PATH)).rejects.toThrow('local edits remain pending');
  expect(diskIds()).toEqual([AGENT_A.id]);
  // Only explicit local disposal resolves this conflict; an unrelated save cannot adopt it.
  await deleteUnregister(PROJECT_PATH, created.id);
  await renameDurable(PROJECT_PATH, AGENT_A.id, 'local-name');
  await flushAgentConfig(PROJECT_PATH);
  expect(diskIds()).toEqual([AGENT_A.id]);
});

describe('agent config atomic replacement (#4401)', () => {
  it('flushes and closes primary and backup handles before either rename', async () => {
    files.set(CONFIG_PATH, JSON.stringify([AGENT_A]));
    const rename = vi.mocked(fsp.rename).getMockImplementation()!;
    vi.mocked(fsp.rename).mockImplementation(async (from, to) => {
      const index = vi.mocked(fsp.open).mock.calls.findIndex(([file]) => String(file) === String(from));
      expect(index).toBeGreaterThanOrEqual(0);
      const handle = await vi.mocked(fsp.open).mock.results[index].value;
      expect(handle.sync).toHaveBeenCalledTimes(1);
      expect(handle.close).toHaveBeenCalledTimes(1);
      await rename(from, to);
    });
    await renameDurable(PROJECT_PATH, AGENT_A.id, 'saved');
    await flushAgentConfig(PROJECT_PATH);
    expect(vi.mocked(fsp.rename).mock.calls.map(([, to]) => String(to))).toEqual([CONFIG_PATH, BACKUP_PATH]);
    expect(vi.mocked(fsp.open).mock.calls.every(([, flags]) => flags === 'wx')).toBe(true);
    expect([...files.keys()].some((file) => file.includes('.tmp-'))).toBe(false);
  });

  it.each(['primary', 'backup'] as const)('removes the %s staging file after rename failure without a caller precondition', async (which) => {
    const original = JSON.stringify([AGENT_A]);
    files.set(CONFIG_PATH, original);
    files.set(BACKUP_PATH, original);
    const destination = which === 'primary' ? CONFIG_PATH : BACKUP_PATH;
    const failure = Object.assign(new Error('rename refused'), { code: 'EIO' });
    const rename = vi.mocked(fsp.rename).getMockImplementation()!;
    vi.mocked(fsp.rename).mockImplementation(async (from, to) => {
      if (String(to) === destination) throw failure;
      await rename(from, to);
    });
    await renameDurable(PROJECT_PATH, AGENT_A.id, 'saved');
    if (which === 'primary') await expect(flushAgentConfig(PROJECT_PATH)).rejects.toBe(failure);
    else await flushAgentConfig(PROJECT_PATH); // Backup refresh remains best effort.
    expect(files.get(destination)).toBe(original);
    expect([...files.keys()].some((file) => file.includes('.tmp-'))).toBe(false);
    expect(fsp.rm).toHaveBeenCalledWith(expect.stringContaining(`.${path.basename(destination)}.tmp-`), { force: true });
    clearAgentConfigCache();
  });
});

it('writes a later edit when a change is retired by its owner while its write is under way', async () => {
  files.set(CONFIG_PATH, JSON.stringify([AGENT_A, AGENT_B]));
  await listDurable(PROJECT_PATH);
  const persistence = { prepare: async () => {}, check: () => {} };
  await setManagedSetup(PROJECT_PATH, AGENT_A.id, { version: 1, blocks: [], skills: ['retired-skill'], mcps: [] },
    { persistence, prepare: async () => {}, check: () => {} });
  const write = gateNextWrite();
  const first = flushAgentConfig(PROJECT_PATH).then(() => 'saved', error => error as Error);
  await write.inFlight;
  retireUnpersistedAgentConfig(persistence);
  await renameDurable(PROJECT_PATH, AGENT_B.id, 'local-name');
  const later = flushAgentConfig(PROJECT_PATH).then(() => 'saved', error => error as Error);
  write.release();
  expect(await first).toMatchObject({ message: 'Agent config persistence authority retired' });
  expect(await later).toBe('saved');
  const saved = JSON.parse(files.get(CONFIG_PATH)!) as Array<{ name: string; managed?: unknown }>;
  expect(saved.map(row => row.name)).toEqual(['alpha', 'local-name']);
  expect(saved[0].managed).toBeUndefined();
});
