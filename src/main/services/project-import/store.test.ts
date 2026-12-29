import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { decodeImportState, dropStoppedAttempts, encodeImportState, ImportStore, IMPORT_HISTORY_MAX, IMPORT_STATE_MAX_BYTES, STOPPED_ATTEMPT_KEPT_MS } from './store';
import { IMPORT_EFFECTS, type ImportPlan, type ImportReceipt, type ImportState } from './types';
import { appLog } from '../log-service';
import { onImportsChanged, resetImportsChangeSignalForTests } from './change-signal';

vi.mock('fs', async (original) => ({ ...await original<typeof import('fs')>() }));
vi.mock('fs/promises', async (original) => ({ ...await original<typeof import('fs/promises')>() }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));

const roots: string[] = [];
function temporary() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'import-history-'));
  roots.push(root);
  return { root, file: path.join(root, 'history.json') };
}
function plan(): ImportPlan {
  return {
    id: randomUUID(), agentId: 'dispatcher', url: 'https://github.com/example/repo.git', branch: 'trunk', defaultBranch: 'trunk',
    commit: 'a'.repeat(40), headCommit: 'a'.repeat(40), parent: path.resolve('/work'), destination: path.resolve('/work/repo'),
    parentIdentity: '1:2', createdAt: 1, expiresAt: 100, effects: IMPORT_EFFECTS,
  };
}
function duringTemp(stage: 'write' | 'sync' | 'both', change: (file: string, boundary: 'write' | 'sync') => void) {
  const open = fsp.open;
  return vi.spyOn(fsp, 'open').mockImplementation(async (name, flags, mode) => {
    const handle = await open(name, flags, mode);
    if (typeof name === 'string' && name.endsWith('.tmp')) {
      if (stage === 'write' || stage === 'both') {
        const write = handle.writeFile.bind(handle);
        vi.spyOn(handle, 'writeFile').mockImplementation(async (...args) => { await write(...args); change(name, 'write'); });
      }
      if (stage === 'sync' || stage === 'both') {
        const sync = handle.sync.bind(handle);
        vi.spyOn(handle, 'sync').mockImplementation(async () => { await sync(); change(name, 'sync'); });
      }
    }
    return handle;
  });
}
// Model only ctime, preserving native inode/type/mode/link/size/mtime and real bytes.
function metadataModel() {
  const hooks: { path?: (file: fs.PathLike) => void; asyncPath?: (file: fs.PathLike) => void } = {};
  const epochs = new Map<string, bigint>();
  const key = (stat: fs.BigIntStats) => `${stat.dev}:${stat.ino}`;
  const map = (stat: fs.BigIntStats) => Object.assign(Object.create(stat), { ctimeNs: stat.ctimeNs + (epochs.get(key(stat)) ?? 0n) }) as fs.BigIntStats;
  const lstat = fs.lstatSync;
  const fstat = fs.fstatSync;
  const asyncLstat = fsp.lstat;
  vi.spyOn(fs, 'lstatSync').mockImplementation(((file: fs.PathLike, options?: { bigint?: boolean; throwIfNoEntry?: boolean }) => {
    hooks.path?.(file);
    const stat = lstat(file, options as { bigint: true });
    return stat && options?.bigint ? map(stat) : stat;
  }) as typeof fs.lstatSync);
  vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: number, options?: { bigint?: boolean }) => {
    const stat = fstat(fd, options as { bigint: true });
    return options?.bigint ? map(stat) : stat;
  }) as typeof fs.fstatSync);
  vi.spyOn(fsp, 'lstat').mockImplementation((async (file: fs.PathLike, options?: { bigint?: boolean }) => {
    hooks.asyncPath?.(file);
    const stat = await asyncLstat(file, options as { bigint: true });
    return options?.bigint ? map(stat) : stat;
  }) as typeof fsp.lstat);
  return { hooks, map, advance: (file: string) => {
    const stat = lstat(file, { bigint: true });
    epochs.set(key(stat), (epochs.get(key(stat)) ?? 0n) + 1n);
  } };
}
const empty = (): ImportState => ({ version: 1, plans: [], receipts: [] });
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

describe('bounded fail-closed import lifecycle history', () => {
  it('says imports changed after a committed write, and not after a refused one (#5470)', async () => {
    const store = new ImportStore(temporary().file);
    const heard = vi.fn();
    onImportsChanged(heard);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      await expect(store.update(() => { throw new Error('refused'); })).rejects.toThrow('refused');
      vi.advanceTimersByTime(5_000);
      expect(heard).not.toHaveBeenCalled();
      await store.update((state) => { state.plans.push(plan()); });
      vi.advanceTimersByTime(100);
      expect(heard).toHaveBeenCalledTimes(1);
    } finally {
      resetImportsChangeSignalForTests();
      vi.useRealTimers();
    }
  });

  it('saves atomically and serializes concurrent receipt/plan updates rather than losing one', async () => {
    const { file } = temporary();
    const store = new ImportStore(file);
    await Promise.all([
      store.update((state) => { state.plans.push(plan()); }),
      store.update((state) => { state.plans.push(plan()); }),
    ]);
    expect((await store.get()).plans).toHaveLength(2);
    expect(fs.readdirSync(path.dirname(file))).toEqual(['history.json']);
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it.each([
    'not json', '{"version":2,"plans":[],"receipts":[]}', '{"version":1,"plans":{},"receipts":[]}',
    '{"version":1,"plans":[],"receipts":[],"approved":true}',
  ])('refuses corrupt/unknown schema without replacing existing bytes: %s', async (raw) => {
    const { file } = temporary();
    fs.writeFileSync(file, raw);
    const store = new ImportStore(file);
    await expect(store.get()).rejects.toMatchObject({ reason: 'history_corrupt' });
    await expect(store.update(() => {})).rejects.toMatchObject({ reason: 'history_corrupt' });
    expect(fs.readFileSync(file, 'utf8')).toBe(raw);
  });

  it('rejects forged effects, credential-bearing saved URLs and duplicate identities', () => {
    for (const transform of [
      (p: ImportPlan) => ({ ...p, effects: ['Clone and start an agent'] }),
      (p: ImportPlan) => ({ ...p, url: 'https://secret@github.com/example/repo.git' }),
      (p: ImportPlan) => ({ ...p, parent: path.resolve('/elsewhere') }),
    ]) {
      expect(() => decodeImportState(JSON.stringify({ version: 1, plans: [transform(plan())], receipts: [] }))).toThrow(/unsupported schema/);
    }
    const p = plan();
    expect(() => decodeImportState(JSON.stringify({ version: 1, plans: [p, p], receipts: [] }))).toThrow(/unsupported schema/);
  });

  it('enforces the actual UTF-8 byte limit and uses compact JSON when indentation would overflow', () => {
    const state = empty();
    const p = plan();
    // Escaping expands a single character to six JSON bytes, while UTF-8 expands the multibyte text.
    p.agentId = '\\'.repeat(200);
    state.plans.push(p);
    const encoded = encodeImportState(state);
    expect(Buffer.byteLength(encoded)).toBe(Buffer.byteLength(`${JSON.stringify(state, null, 2)}\n`));
    const packed = empty();
    while (Buffer.byteLength(`${JSON.stringify(packed, null, 2)}\n`) <= IMPORT_STATE_MAX_BYTES) {
      const long = plan();
      long.parent = path.resolve('/', 'x'.repeat(3000));
      long.destination = path.join(long.parent, 'repo');
      packed.plans.push(long);
    }
    const compact = encodeImportState(packed);
    expect(compact).toBe(JSON.stringify(packed));
    expect(decodeImportState(compact)).toEqual(packed);
    p.agentId = '\u00e9'.repeat(IMPORT_STATE_MAX_BYTES / 2);
    expect(JSON.stringify(state).length).toBeLessThan(IMPORT_STATE_MAX_BYTES);
    expect(() => encodeImportState(state)).toThrow(/byte limit/);
  });

  it('refuses oversized new state before replacing the previous valid ledger', async () => {
    const { file } = temporary();
    const store = new ImportStore(file);
    await store.update(() => {});
    const original = fs.readFileSync(file, 'utf8');
    await expect(store.update((state) => {
      for (let i = 0; i < IMPORT_HISTORY_MAX; i++) {
        const p = plan();
        p.parent = path.resolve('/', 'x'.repeat(3000));
        p.destination = path.join(p.parent, 'repo');
        state.plans.push(p);
      }
    })).rejects.toMatchObject({ reason: 'history_limit' });
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
  });

  describe('finished imports are history, not capacity (#4523)', () => {
    function receipt(kind: 'completed' | 'failed' | 'retired' | 'running', updatedAt = 1): ImportReceipt {
      const p = plan();
      p.parent = path.resolve('/', 'work', `parent-${randomUUID()}`);
      p.destination = path.join(p.parent, 'repo');
      const id = randomUUID();
      const base: ImportReceipt = { id, plan: p, phase: 'completed', updatedAt, cloneCompleted: true, projectId: `proj_${id}`, agentCreated: false, agentStarted: false };
      if (kind === 'completed') return base;
      if (kind === 'running') return { ...base, phase: 'fetching', cloneCompleted: false, projectId: undefined };
      const failed: ImportReceipt = { ...base, phase: 'failed', failedAt: 'reserved', reason: 'git_failed', cloneCompleted: false, projectId: undefined };
      if (kind === 'failed') return failed;
      return { ...failed, retirement: {
        id: randomUUID(), importId: id, agentId: p.agentId, destination: p.destination,
        outcome: { phase: 'failed', reason: 'git_failed', failedAt: 'reserved' }, reviewedAt: 1, phase: 'completed',
      } };
    }
    const state = (receipts: ImportReceipt[]): ImportState => ({ version: 1, plans: [], receipts });

    it('loads more than the cap of finished receipts, and still refuses more than the cap in flight', () => {
      const finished = state(Array.from({ length: IMPORT_HISTORY_MAX + 8 }, (_, i) => receipt(i % 2 ? 'completed' : 'failed')));
      expect(decodeImportState(encodeImportState(finished)).receipts).toHaveLength(IMPORT_HISTORY_MAX + 8);
      const running = state(Array.from({ length: IMPORT_HISTORY_MAX + 1 }, () => receipt('running')));
      expect(() => decodeImportState(JSON.stringify(running))).toThrow(/unsupported schema/);
    });

    const none = () => false;

    it('makes room near the byte cap by removing the oldest stopped attempts only', () => {
      const completed = receipt('completed', 0);
      const downloading: ImportReceipt = { ...receipt('failed', 0), failedAt: 'fetching' };
      const interrupted: ImportReceipt = { ...receipt('running', 0), phase: 'registering' };
      const stopped = Array.from({ length: 80 }, (_, i) => receipt(i % 2 ? 'retired' : 'failed', i + 1));
      const s = state([completed, ...stopped, downloading, interrupted]);
      for (const r of s.receipts) s.plans.push(structuredClone(r.plan));
      expect(Buffer.byteLength(JSON.stringify(s))).toBeGreaterThan(IMPORT_STATE_MAX_BYTES);
      dropStoppedAttempts(s, 100, none);
      expect(() => encodeImportState(s)).not.toThrow();
      // Kept: everything that got as far as a download, and the newest stopped attempts.
      expect(s.receipts).toEqual(expect.arrayContaining([completed, downloading, interrupted]));
      const kept = s.receipts.filter((r) => stopped.includes(r));
      expect(kept.length).toBeGreaterThan(0);
      expect(kept.length).toBeLessThan(stopped.length);
      expect(kept).toEqual(stopped.slice(stopped.length - kept.length));
      // A removed receipt's plan goes with it.
      expect(s.plans.map((p) => p.id).sort()).toEqual(s.receipts.map((r) => r.plan.id).sort());
    });

    it('below the byte cap removes only stopped attempts older than a week', () => {
      const now = STOPPED_ATTEMPT_KEPT_MS + 10;
      const old = [receipt('failed', 10), receipt('retired', 9),
        { ...receipt('failed', 1), phase: 'cancelled' as const, reason: 'cancelled' },
        // The app stopped before these could say how they ended.
        { ...receipt('running', 1), phase: 'reserved' as const }, { ...receipt('running', 1), phase: 'initializing' as const }];
      const kept = [receipt('failed', 11), receipt('completed', 1), receipt('running', 1),
        { ...receipt('failed', 1), failedAt: 'fetching' as const }, { ...receipt('failed', 1), projectId: 'proj_1' }, { ...receipt('failed', 1), cloneCompleted: true },
        { ...receipt('failed', 1), agentCreation: { key: 'a'.repeat(64), requestId: randomUUID(), phase: 'reserved' as const } }];
      const s = state([...old, ...kept]);
      dropStoppedAttempts(s, now, none);
      expect(s.receipts).toEqual(kept);
    });

    it('never removes the import that is running', () => {
      const running = { ...receipt('running', 1), phase: 'reserved' as const };
      const s = state([running]);
      dropStoppedAttempts(s, STOPPED_ATTEMPT_KEPT_MS * 2, (id) => id === running.id);
      expect(s.receipts).toEqual([running]);
    });

    it('removes nothing else when no stopped attempt is left', () => {
      const full = state(Array.from({ length: 160 }, () => receipt('completed')));
      const count = full.receipts.length;
      dropStoppedAttempts(full, 1, none);
      expect(full.receipts).toHaveLength(count);
      expect(() => encodeImportState(full)).toThrow(/byte limit/);
    });
  });

  it('rejects an oversized on-disk ledger with a bounded read', async () => {
    const { file } = temporary();
    fs.writeFileSync(file, ' '.repeat(IMPORT_STATE_MAX_BYTES + 1));
    await expect(new ImportStore(file).get()).rejects.toMatchObject({ reason: 'history_corrupt' });
    expect(fs.statSync(file).size).toBe(IMPORT_STATE_MAX_BYTES + 1);
  });

  it('does not follow a lifecycle-file symlink or modify its target', async () => {
    const { root, file } = temporary();
    const target = path.join(root, 'user.json');
    fs.writeFileSync(target, encodeImportState(empty()));
    fs.symlinkSync(target, file);
    await expect(new ImportStore(file).update(() => {})).rejects.toMatchObject({ reason: 'history_unavailable' });
    expect(fs.readFileSync(target, 'utf8')).toBe(encodeImportState(empty()));
  });

  it.each(['existing', 'dangling'] as const)('refuses %s lifecycle symlinks even when the platform does not enforce O_NOFOLLOW, preserving the link and committed bytes', async (kind) => {
    const { root, file } = temporary();
    const store = new ImportStore(file);
    await store.update((state) => { state.plans.push(plan()); });
    const committed = fs.readFileSync(file, 'utf8');
    const backup = path.join(root, 'committed.json');
    fs.renameSync(file, backup);
    const target = path.join(root, 'user.json');
    const external = encodeImportState(empty());
    if (kind === 'existing') fs.writeFileSync(target, external);
    fs.symlinkSync(target, file);
    const open = fsp.open;
    const withoutNofollow = vi.spyOn(fsp, 'open').mockImplementation((file, flags, mode) =>
      open(file, typeof flags === 'number' ? flags & ~(fs.constants.O_NOFOLLOW ?? 0) : flags, mode));
    try {
      const read = await Promise.allSettled([store.get()]);
      const write = await Promise.allSettled([store.update(() => {})]);
      expect([...read, ...write]).toMatchObject([
        { status: 'rejected', reason: { reason: 'history_unavailable' } },
        { status: 'rejected', reason: { reason: 'history_unavailable' } },
      ]);
      expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(file)).toBe(target);
      if (kind === 'existing') expect(fs.readFileSync(target, 'utf8')).toBe(external);
      else expect(fs.existsSync(target)).toBe(false);
      expect(fs.readFileSync(backup, 'utf8')).toBe(committed);
    } finally { withoutNofollow.mockRestore(); }
  });

  it('refuses a different regular ledger opened after its path inspection without adopting the replacement', async () => {
    const { root, file } = temporary();
    const store = new ImportStore(file);
    await store.update((state) => { state.plans.push(plan()); });
    const committed = fs.readFileSync(file, 'utf8');
    const backup = path.join(root, 'committed.json');
    const replacement = encodeImportState(empty());
    const open = fsp.open;
    const replace = vi.spyOn(fsp, 'open').mockImplementation(async (name, flags, mode) => {
      if (name === file) {
        fs.renameSync(file, backup);
        fs.writeFileSync(file, replacement);
      }
      return open(name, flags, mode);
    });
    try {
      await expect(store.get()).rejects.toMatchObject({ reason: 'history_unavailable' });
      expect(fs.readFileSync(file, 'utf8')).toBe(replacement);
      expect(fs.readFileSync(backup, 'utf8')).toBe(committed);
    } finally { replace.mockRestore(); }
  });

  it('refuses a lifecycle symlink introduced during the temporary-write await without replacing it', async () => {
    const { root, file } = temporary();
    const store = new ImportStore(file);
    await store.update((state) => { state.plans.push(plan()); });
    const committed = fs.readFileSync(file, 'utf8');
    const backup = path.join(root, 'committed.json');
    const target = path.join(root, 'user.json');
    const external = encodeImportState(empty());
    fs.writeFileSync(target, external);
    const replace = duringTemp('sync', () => {
      fs.renameSync(file, backup);
      fs.symlinkSync(target, file);
    });
    try {
      await expect(store.update((state) => { state.plans.push(plan()); })).rejects.toMatchObject({ reason: 'history_unavailable' });
      expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(target, 'utf8')).toBe(external);
      expect(fs.readFileSync(backup, 'utf8')).toBe(committed);
      expect(fs.readdirSync(root).sort()).toEqual(['committed.json', 'history.json', 'user.json']);
    } finally { replace.mockRestore(); }
  });

  it.each(['regular', 'symlink', 'hardlink'] as const)('refuses an actual post-sync %s temp replacement without deleting it or changing committed/outside bytes', async (kind) => {
    const { root, file } = temporary();
    const store = new ImportStore(file);
    const first = plan();
    await store.update((state) => { state.plans.push(first); });
    const committed = fs.readFileSync(file, 'utf8');
    const second = plan();
    const ownBytes = encodeImportState({ version: 1, plans: [first, second], receipts: [] });
    const outside = path.join(root, 'outside.json');
    const outsideBytes = '{"version":99,"outside":"do not adopt"}\n';
    fs.writeFileSync(outside, outsideBytes);
    let temp = '';
    const replace = duringTemp('sync', (name) => {
      temp = name;
      fs.renameSync(name, `${name}.owned`);
      if (kind === 'regular') fs.writeFileSync(name, outsideBytes);
      else if (kind === 'symlink') fs.symlinkSync(outside, name);
      else fs.linkSync(outside, name);
    });
    try {
      await expect(store.update((state) => { state.plans.push(second); })).rejects.toMatchObject({ reason: 'history_unavailable' });
      expect(fs.readFileSync(file, 'utf8')).toBe(committed);
      expect(fs.lstatSync(file).isSymbolicLink()).toBe(false);
      expect(fs.lstatSync(file).nlink).toBe(1);
      expect(fs.readFileSync(outside, 'utf8')).toBe(outsideBytes);
      expect(fs.readFileSync(temp, 'utf8')).toBe(outsideBytes);
      expect(fs.readFileSync(`${temp}.owned`, 'utf8')).toBe(ownBytes);
      expect(fs.lstatSync(temp).isSymbolicLink()).toBe(kind === 'symlink');
      if (kind === 'hardlink') expect(fs.lstatSync(temp).nlink).toBe(2);
    } finally { replace.mockRestore(); }
  });

  it.each(['write', 'sync'] as const)('refuses same-inode temp bytes changed after the real %s await instead of sealing/adopting them', async (stage) => {
    const { file } = temporary();
    const store = new ImportStore(file);
    await store.update(() => {});
    const committed = fs.readFileSync(file, 'utf8');
    const changed = committed.replace('"version": 1', '"version": 9');
    let temp = '';
    let identity = 0n;
    const replace = duringTemp(stage, (name) => {
      temp = name;
      identity = fs.lstatSync(name, { bigint: true }).ino;
      fs.writeFileSync(name, changed);
    });
    try {
      await expect(store.update(() => {})).rejects.toMatchObject({ reason: 'history_unavailable' });
      expect(fs.readFileSync(file, 'utf8')).toBe(committed);
      expect(fs.lstatSync(temp, { bigint: true }).ino).toBe(identity);
      expect(fs.readFileSync(temp, 'utf8')).toBe(changed);
    } finally { replace.mockRestore(); }
  });

  it.each(['path', 'open', 'after-read', 'after-path'] as const)('verifies exact original bytes across modeled ctime-only read/%s drift', async boundary => {
    const { file } = temporary();
    const store = new ImportStore(file);
    await store.update(state => { state.plans.push(plan()); });
    const expected = fs.readFileSync(file);
    const model = metadataModel();
    let paths = 0;
    model.hooks.asyncPath = name => {
      if (name === file && ++paths === (boundary === 'path' ? 1 : boundary === 'after-path' ? 2 : -1)) model.advance(file);
    };
    const open = fsp.open;
    vi.spyOn(fsp, 'open').mockImplementation(async (name, flags, mode) => {
      if (name === file && boundary === 'open') model.advance(file);
      const handle = await open(name, flags, mode);
      if (name === file) {
        const stat = handle.stat.bind(handle);
        vi.spyOn(handle, 'stat').mockImplementation((async (...args: Parameters<typeof handle.stat>) => model.map(await stat(...args) as fs.BigIntStats)) as typeof handle.stat);
        const read = handle.read.bind(handle);
        let changed = false;
        vi.spyOn(handle, 'read').mockImplementation((async (...args: Parameters<typeof handle.read>) => {
          const result = await read(...args);
          if (!changed && boundary === 'after-read') { changed = true; model.advance(file); }
          return result;
        }) as typeof handle.read);
      }
      return handle;
    });
    await expect(store.get()).resolves.toMatchObject({ version: 1, plans: [expect.anything()] });
    expect(fs.readFileSync(file)).toEqual(expected);
    const diagnostics = JSON.stringify(vi.mocked(appLog).mock.calls);
    expect(diagnostics).not.toContain(file);
    expect(diagnostics).not.toContain('https://github.com');
    expect(appLog).toHaveBeenCalledWith('core:project', 'info', expect.any(String), {
      meta: { category: 'read_version', stage: expect.any(String), fields: ['ctimeNs'] },
    });
  });

  it.each(['sync', 'precommit', 'original', 'original-final'] as const)('verifies exact owned and original bytes across modeled ctime-only %s drift', async boundary => {
    const { file } = temporary();
    const store = new ImportStore(file);
    await store.update(state => { state.plans.push(plan()); });
    const model = metadataModel();
    let synced = false;
    let paths = 0;
    model.hooks.path = name => {
      if (synced && typeof name === 'string' && path.basename(name).endsWith('.tmp') && ++paths === 3) {
        if (boundary === 'precommit') model.advance(name);
        if (boundary === 'original-final') model.advance(file);
      }
    };
    duringTemp('sync', name => {
      synced = true;
      if (boundary === 'sync') model.advance(name);
      if (boundary === 'original') model.advance(file);
    });
    await expect(store.update(state => { state.plans.push(plan()); })).resolves.toMatchObject({ plans: [expect.anything(), expect.anything()] });
    expect((await store.get()).plans).toHaveLength(2);
    expect(appLog).toHaveBeenCalledWith('core:project', 'info', expect.any(String), {
      meta: { category: boundary.startsWith('original') ? 'commit' : 'temp_seal', stage: expect.any(String), fields: ['ctimeNs'] },
    });
  });

  it('rejects persistent ctime churn without deleting unexpected staged state or replacing history', async () => {
    const { root, file } = temporary();
    const store = new ImportStore(file);
    await store.update(() => {});
    const committed = fs.readFileSync(file);
    const model = metadataModel();
    let synced = false;
    model.hooks.path = name => {
      if (synced && typeof name === 'string' && path.basename(name).endsWith('.tmp')) model.advance(name);
    };
    duringTemp('sync', () => { synced = true; });
    await expect(store.update(() => {})).rejects.toMatchObject({ reason: 'history_unavailable' });
    expect(fs.readFileSync(file)).toEqual(committed);
    expect(fs.readdirSync(root).filter(name => path.basename(name).endsWith('.tmp'))).toHaveLength(1);
    expect(appLog).toHaveBeenCalledWith('core:project', 'warn', expect.any(String), {
      meta: { category: 'temp_seal', stage: 'sync_churn', fields: ['ctimeNs'] },
    });
  });

  it('preserves a concurrent valid same-inode same-size ledger change with exactly restored mtime', async () => {
    const { file } = temporary();
    const store = new ImportStore(file);
    await store.update(state => { state.plans.push(plan()); });
    fs.utimesSync(file, 1, 1);
    const before = fs.statSync(file, { bigint: true });
    const concurrent = fs.readFileSync(file, 'utf8').replace('"createdAt": 1', '"createdAt": 2');
    duringTemp('sync', () => { fs.writeFileSync(file, concurrent); fs.utimesSync(file, 1, 1); });
    await expect(store.update(state => { state.plans.push(plan()); })).rejects.toMatchObject({ reason: 'history_unavailable' });
    expect(fs.readFileSync(file, 'utf8')).toBe(concurrent);
    expect(fs.statSync(file, { bigint: true })).toMatchObject({ ino: before.ino, size: before.size, mtimeNs: before.mtimeNs });
    expect(decodeImportState(concurrent).plans).toHaveLength(1);
  });

  it('rejects an exact-byte conflict even when only formatting changed and decoded history is equal', async () => {
    const { file } = temporary();
    const store = new ImportStore(file);
    await store.update(() => {});
    fs.utimesSync(file, 1, 1);
    const original = fs.readFileSync(file, 'utf8');
    const concurrent = original.replace('  "version"', ' \t"version"');
    expect(decodeImportState(concurrent)).toEqual(decodeImportState(original));
    expect(Buffer.byteLength(concurrent)).toBe(Buffer.byteLength(original));
    duringTemp('sync', () => { fs.writeFileSync(file, concurrent); fs.utimesSync(file, 1, 1); });
    await expect(store.update(() => {})).rejects.toMatchObject({ reason: 'history_unavailable' });
    expect(fs.readFileSync(file, 'utf8')).toBe(concurrent);
  });

  it('preserves a different-inode valid original ledger installed during staging, even with identical bytes', async () => {
    const { root, file } = temporary();
    const store = new ImportStore(file);
    await store.update(() => {});
    const original = fs.readFileSync(file);
    const saved = path.join(root, 'old-history.json');
    duringTemp('sync', () => { fs.renameSync(file, saved); fs.writeFileSync(file, original); });
    await expect(store.update(state => { state.plans.push(plan()); })).rejects.toMatchObject({ reason: 'history_unavailable' });
    expect(fs.readFileSync(file)).toEqual(original);
    expect(fs.readFileSync(saved)).toEqual(original);
    expect(fs.statSync(file, { bigint: true }).ino).not.toBe(fs.statSync(saved, { bigint: true }).ino);
  });

  it('preserves same-size staged tampering with exactly restored mtime instead of committing or cleaning it', async () => {
    const { file } = temporary();
    const store = new ImportStore(file);
    await store.update(() => {});
    const committed = fs.readFileSync(file, 'utf8');
    let temp = '';
    let before: fs.BigIntStats;
    const changed = committed.replace('"version": 1', '"version": 9');
    duringTemp('both', (name, boundary) => {
      temp = name;
      if (boundary === 'write') { fs.utimesSync(name, 1, 1); before = fs.statSync(name, { bigint: true }); }
      else { fs.writeFileSync(name, changed); fs.utimesSync(name, 1, 1); }
    });
    await expect(store.update(() => {})).rejects.toMatchObject({ reason: 'history_unavailable' });
    expect(fs.readFileSync(file, 'utf8')).toBe(committed);
    expect(fs.readFileSync(temp, 'utf8')).toBe(changed);
    expect(fs.statSync(temp, { bigint: true })).toMatchObject({ ino: before!.ino, size: before!.size, mtimeNs: before!.mtimeNs });
  });

  it.each(['mode', 'nlink'] as const)('refuses modeled staged %s changes even when bytes remain exact', async field => {
    const { file } = temporary();
    const store = new ImportStore(file);
    await store.update(() => {});
    const committed = fs.readFileSync(file);
    const fstat = fs.fstatSync;
    const lstat = fs.lstatSync;
    let inode: bigint | undefined;
    const change = (stat: fs.BigIntStats) => stat.ino === inode ? Object.assign(Object.create(stat), {
      [field]: field === 'mode' ? stat.mode ^ 0o100n : 2n,
    }) as fs.BigIntStats : stat;
    vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: number, options?: { bigint?: boolean }) => {
      const stat = fstat(fd, options as { bigint: true });
      return options?.bigint ? change(stat) : stat;
    }) as typeof fs.fstatSync);
    vi.spyOn(fs, 'lstatSync').mockImplementation(((name: fs.PathLike, options?: { bigint?: boolean; throwIfNoEntry?: boolean }) => {
      const stat = lstat(name, options as { bigint: true });
      return stat && options?.bigint ? change(stat) : stat;
    }) as typeof fs.lstatSync);
    duringTemp('sync', name => { inode = lstat(name, { bigint: true }).ino; });
    await expect(store.update(() => {})).rejects.toMatchObject({ reason: 'history_unavailable' });
    expect(fs.readFileSync(file)).toEqual(committed);
  });

  it('retains the actual owned descriptor through rename and closes it after committing the exact encoding', async () => {
    const { file } = temporary();
    const store = new ImportStore(file);
    const open = fsp.open;
    let owned: fsp.FileHandle | undefined;
    const opened = vi.spyOn(fsp, 'open').mockImplementation(async (name, flags, mode) => {
      const handle = await open(name, flags, mode);
      if (typeof name === 'string' && name.endsWith('.tmp')) owned = handle;
      return handle;
    });
    const rename = fsp.rename;
    const commit = vi.spyOn(fsp, 'rename').mockImplementation(async (source, destination) => {
      if (!owned || owned.fd < 0) throw new Error('Owned temp descriptor closed before commit');
      expect(fs.fstatSync(owned.fd, { bigint: true }).nlink).toBe(1n);
      await rename(source, destination);
    });
    try {
      await expect(store.update(() => {})).resolves.toEqual(empty());
      expect(owned?.fd).toBe(-1);
      expect(fs.readFileSync(file, 'utf8')).toBe(encodeImportState(empty()));
    } finally { opened.mockRestore(); commit.mockRestore(); }
  });

  it('reports a post-commit close failure truthfully without rolling back or claiming the history was not saved', async () => {
    const { root, file } = temporary();
    const open = fsp.open;
    const refuseClose = vi.spyOn(fsp, 'open').mockImplementation(async (name, flags, mode) => {
      const handle = await open(name, flags, mode);
      if (typeof name === 'string' && name.endsWith('.tmp')) {
        const close = handle.close.bind(handle);
        vi.spyOn(handle, 'close').mockImplementation(async () => { await close(); throw new Error('private filesystem diagnostic'); });
      }
      return handle;
    });
    try {
      await expect(new ImportStore(file).update(() => {})).rejects.toMatchObject({
        reason: 'history_unavailable', message: expect.stringContaining('was committed'),
      });
      expect(fs.readFileSync(file, 'utf8')).toBe(encodeImportState(empty()));
      expect(fs.readdirSync(root)).toEqual(['history.json']);
    } finally { refuseClose.mockRestore(); }
  });

  it('preserves owned cleanup and close-error precedence when both commit and close fail', async () => {
    const { root, file } = temporary();
    const committed = encodeImportState(empty());
    fs.writeFileSync(file, committed);
    const open = fsp.open;
    const refuseClose = vi.spyOn(fsp, 'open').mockImplementation(async (name, flags, mode) => {
      const handle = await open(name, flags, mode);
      if (typeof name === 'string' && name.endsWith('.tmp')) {
        const close = handle.close.bind(handle);
        vi.spyOn(handle, 'close').mockImplementation(async () => { await close(); throw new Error('private close diagnostic'); });
      }
      return handle;
    });
    const refuseCommit = vi.spyOn(fsp, 'rename').mockRejectedValue(Object.assign(new Error('private commit diagnostic'), { code: 'EACCES' }));
    try {
      await expect(new ImportStore(file).update((state) => { state.plans.push(plan()); })).rejects.toMatchObject({
        reason: 'history_unavailable',
        message: 'Import history could not be closed safely. Existing committed history was preserved; inspect status before retrying.',
      });
      expect(fs.readFileSync(file, 'utf8')).toBe(committed);
      expect(fs.readdirSync(root)).toEqual(['history.json']);
    } finally { refuseClose.mockRestore(); refuseCommit.mockRestore(); }
  });

  it.each(['regular', 'dangling', 'permission', 'unknown-root'] as const)('refuses modeled ENOENT with a %s ancestor instead of fabricating empty history', async (kind) => {
    const { root } = temporary();
    const parent = path.join(root, 'parent');
    if (kind === 'regular') fs.writeFileSync(parent, 'not a directory');
    else if (kind === 'dangling') fs.symlinkSync(path.join(root, 'missing-target'), parent);
    else if (kind === 'permission') fs.mkdirSync(parent);
    const file = path.join(parent, 'nested', 'history.json');
    const lstat = fsp.lstat;
    const missing = () => Object.assign(new Error('modeled Windows missing path'), { code: 'ENOENT' });
    const probe = vi.spyOn(fsp, 'lstat').mockImplementation(async (...args) => {
      if (kind === 'unknown-root' || args[0] === file || args[0] === path.dirname(file)) throw missing();
      if (kind === 'permission' && args[0] === parent) throw Object.assign(new Error('modeled permission refusal'), { code: 'EACCES' });
      return lstat(...args);
    });
    try {
      await expect(new ImportStore(file).get()).rejects.toMatchObject({ reason: 'history_unavailable' });
      if (kind === 'regular') expect(fs.readFileSync(parent, 'utf8')).toBe('not a directory');
      if (kind === 'dangling') expect(fs.lstatSync(parent).isSymbolicLink()).toBe(true);
    } finally { probe.mockRestore(); }
  });

  it('permits genuinely absent nested directories and commits the exact ordinary state', async () => {
    const { root } = temporary();
    const file = path.join(root, 'absent', 'nested', 'history.json');
    const store = new ImportStore(file);
    await expect(store.get()).resolves.toEqual(empty());
    await expect(store.update(() => {})).resolves.toEqual(empty());
    expect(fs.readFileSync(file, 'utf8')).toBe(encodeImportState(empty()));
  });

  it('bounds missing-path classification to 128 ancestor probes and refuses one more', async () => {
    const { root } = temporary();
    const within = path.join(root, ...Array<string>(127).fill('m'), 'history.json');
    const beyond = path.join(root, ...Array<string>(128).fill('m'), 'history.json');
    await expect(new ImportStore(within).get()).resolves.toEqual(empty());
    await expect(new ImportStore(beyond).get()).rejects.toMatchObject({ reason: 'history_unavailable' });
    expect(fs.readdirSync(root)).toEqual([]);
  });
});
