/**
 * The start-up pass runs behind the window (#4460): nothing may read or write a
 * project ahead of its turn, and one slow project must not hold back the rest.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** Folders whose files don't answer until released. */
const stalled = vi.hoisted(() => new Map<string, Promise<void>>());
/** Paths read so far, and what to do right after a path's first read. */
const reads = vi.hoisted(() => ({ paths: [] as string[], afterFirst: new Map<string, () => void>() }));

vi.mock('fs', async (importOriginal) => ({
  ...await importOriginal<typeof import('fs')>(),
  promises: await import('fs/promises'),
  watch: vi.fn(() => ({ on: vi.fn().mockReturnThis(), close: vi.fn() })),
}));
vi.mock('fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs/promises')>();
  const readFile = async (...args: Parameters<typeof real.readFile>) => {
    for (const [dir, released] of stalled) if (String(args[0]).startsWith(dir)) await released;
    const file = String(args[0]);
    const content = await real.readFile(...args);
    reads.paths.push(file);
    reads.afterFirst.get(file)?.();
    reads.afterFirst.delete(file);
    return content;
  };
  return { ...real, readFile };
});
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./agent-system', () => ({ resolveOrchestrator: vi.fn() }));
vi.mock('./agent-settings-service', () => ({ readProjectAgentDefaults: vi.fn(async () => ({})) }));
vi.mock('./chat-idle-settings', () => ({ setAgentIdleSleep: vi.fn() }));

import { appLog } from './log-service';
import { clearAgentConfigCache, getBackupInfo, initializeDurableProjects, listDurable } from './agent-config';

const record = { id: 'durable_shared', name: 'saved', color: 'indigo', createdAt: '2026-11-17' };
const made: string[] = [];

function project(records: unknown[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-startup-pass-'));
  made.push(dir);
  fs.mkdirSync(path.join(dir, '.clubhouse'));
  fs.writeFileSync(path.join(dir, '.clubhouse', 'agents.json'), JSON.stringify(records));
  return dir;
}

function stall(dir: string): () => void {
  let release!: () => void;
  stalled.set(dir + path.sep, new Promise<void>((resolve) => { release = resolve; }));
  return release;
}

/** Lets real file reads that aren't stalled finish. */
async function settleIo(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
}

function watch<T>(promise: Promise<T>): { done: boolean } {
  const state = { done: false };
  void promise.then(() => { state.done = true; });
  return state;
}

beforeEach(() => {
  vi.mocked(appLog).mockClear();
  clearAgentConfigCache();
});
afterEach(() => {
  vi.useRealTimers();
  stalled.clear();
  reads.paths.length = 0;
  reads.afterFirst.clear();
  clearAgentConfigCache();
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('start-up initialization behind the window (#4460)', () => {
  it('reads and parses the agents file once', async () => {
    const dir = project([record]);
    const file = path.join(dir, '.clubhouse', 'agents.json');
    const parse = vi.spyOn(JSON, 'parse');

    await initializeDurableProjects([{ path: dir }]);

    const text = fs.readFileSync(file, 'utf-8');
    expect(parse.mock.calls.filter(([raw]) => raw === text)).toHaveLength(1);
    parse.mockRestore();
    expect(reads.paths.filter((read) => read === file)).toHaveLength(1);
    expect(await listDurable(dir)).toMatchObject([{ id: record.id, name: 'saved' }]);
  });

  it('reads the agents file again when it changed after it was checked', async () => {
    const dir = project([record]);
    const file = path.join(dir, '.clubhouse', 'agents.json');
    reads.afterFirst.set(file, () => fs.writeFileSync(file, JSON.stringify([{ ...record, name: 'renamed by hand' }])));

    await initializeDurableProjects([{ path: dir }]);

    expect(await listDurable(dir)).toMatchObject([{ id: record.id, name: 'renamed by hand' }]);
  });

  it('holds reads and recovery checks of a project still waiting its turn', async () => {
    const first = project([]);
    // Duplicate records are normalized by initialization, not offered for recovery.
    const second = project([record, record]);
    const release = stall(first);

    const pass = initializeDurableProjects([{ path: first }, { path: second }]);
    const list = listDurable(second);
    const info = getBackupInfo(second);
    const listed = watch(list);
    const checked = watch(info);
    await settleIo();
    expect([listed.done, checked.done]).toEqual([false, false]);

    release();
    await pass;
    expect(await list).toHaveLength(1);
    expect(await info).toBeNull();
  });

  it('lets the others carry on when a project never answers', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const hung = project([]);
    const healthy = project([record]);
    stall(hung);

    void initializeDurableProjects([{ path: hung }, { path: healthy }]);
    const list = listDurable(healthy);
    const listed = watch(list);
    await settleIo();
    await vi.advanceTimersByTimeAsync(1_999);
    await settleIo();
    expect(listed.done).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(await list).toHaveLength(1);
    expect(appLog).toHaveBeenCalledWith('core:agent-config', 'warn', 'A project is slow to initialize; starting the next one', { meta: { projectPath: hung } });
  });

  it('gives a shared agent ID to the project listed first when it reads within the 2 s limit', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const original = project([record]);
    const copy = project([record]);
    const release = stall(original);

    const pass = initializeDurableProjects([{ path: original }, { path: copy }]);
    await settleIo();
    await vi.advanceTimersByTimeAsync(1_999);
    await settleIo();
    release();
    await pass;

    expect((await listDurable(original))[0].id).toBe(record.id);
    expect((await listDurable(copy))[0].id).not.toBe(record.id);
  });

  it('leaves a shared agent ID with the later copy when the first takes over 2 s', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const original = project([record]);
    const copy = project([record]);
    const release = stall(original);

    const pass = initializeDurableProjects([{ path: original }, { path: copy }]);
    await settleIo();
    await vi.advanceTimersByTimeAsync(2_000);
    expect((await listDurable(copy))[0].id).toBe(record.id);
    release();
    await pass;

    expect((await listDurable(original))[0].id).not.toBe(record.id);
  });
});
