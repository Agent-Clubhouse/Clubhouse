import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HelperLifecycleEvalRecord } from '../../shared/helper-evals';
import type { HelperDecisionRecord } from '../../shared/telemetry/helper-usage-contract';
import { appLog } from './log-service';
import { captureHelperEval, HelperEvalsStore, helperArtifactRefs, _setHelperEvalsStoreForTesting } from './helper-evals-store';

vi.mock('./log-service', () => ({ appLog: vi.fn() }));

const NOW = Date.UTC(2026, 11, 20);
const DAY = 86_400_000;
function decision(id = 'decision-start'): HelperDecisionRecord {
  return {
    decisionId: id, decidedAtMs: NOW, policyVersion: 9, mode: 'auto', outcome: 'chosen', taskProfile: 'implementation',
    requested: { provider: 'auto', model: null, effort: null, difficulty: 'medium' },
    resolved: { provider: 'codex-cli', model: 'test-model', effort: 'high', difficulty: 'medium' },
    mappingRevision: 'map-2', mappingFingerprint: 'fingerprint', settings: { autoEnabled: true, enabledProviders: 2, autoBudgetMode: 'reserve_only' },
    candidates: [{ provider: 'codex-cli', pool: 'test-pool', eligible: true, chosen: true, load: { live: 0, reserved: 0 }, pacing: {
      mode: 'weekly_only', ratioSource: 'none', usableWeeklyBp: 1_000, atRiskWeeklyBp: 500, urgency: 'high', promoted: true,
    } }],
  };
}

let baseDir: string;
let now: number;
let store: HelperEvalsStore;
const start = (helperId = 'helper', task = 'Implement the fix') => store.start({
  helperId, parentAgentId: 'parent', projectId: 'project-1', crossProject: false, task, decision: decision(),
});
const segment = (atMs: number) => `records-${new Date(atMs).toISOString().slice(0, 7)}.jsonl`;
const index = async () => JSON.parse(await fsp.readFile(path.join(store.root, 'index.json'), 'utf8'));

beforeEach(async () => {
  vi.clearAllMocks();
  baseDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'helper-evals-test-'));
  now = NOW;
  store = new HelperEvalsStore({ baseDir, now: () => now });
});
afterEach(async () => {
  await store.flush();
  _setHelperEvalsStoreForTesting();
  vi.restoreAllMocks();
  await fsp.rm(baseDir, { recursive: true, force: true });
});

describe('device-local helper eval lifecycle', () => {
  it('persists start -> wake -> transfer -> handoff -> disposal with one eval ID and an atomic index round-trip', async () => {
    await start();
    await store.spawn('helper', 'started');
    await store.wake('helper');
    await store.reroute('helper', decision('decision-wake'));
    await store.spawn('helper', 'started');
    await store.transfer('helper', 'next-parent', true);
    const sha = 'abcdef0123456789abcdef0123456789abcdef01';
    await store.handoff('helper', { how: 'pushed', at: new Date(now).toISOString(), note: `PR https://github.com/org/repo/pull/42 commit ${sha}`, headSha: sha, landingCommit: '1234567' }, 'feat/fix');
    now += 10_000;
    await store.dispose('helper', false, { dirty: 0, unpushed: 0, unmerged: 2 });
    const record = await store.read('helper');
    expect(record).toMatchObject({
      schemaVersion: 1, parentAgentId: 'next-parent', projectId: 'project-1', crossProject: true, transferredCount: 1,
      mission: { summary: 'Implement the fix', taskProfile: 'implementation', difficulty: 'medium' },
      execution: { createdAtMs: NOW, firstStartedAtMs: NOW, disposedAtMs: now, wallDurationMs: 10_000, wakeCount: 1, runCount: 2, spawnResult: 'started', tokenCoverage: 'none', activeRunDurationMs: null, tokens: { input: null, output: null } },
      outcome: { runOutcome: 'completed', handoff: { how: 'pushed', headSha: sha, landingCommit: '1234567' }, dispose: { status: 'disposed', forced: false, checks: { dirty: 0, unpushed: 0, unmerged: 2, hadCheckError: false } } },
    });
    expect(record?.routing.map((r) => r.event)).toEqual(['start', 'wake_reroute']);
    expect(record?.routing[0]).toMatchObject({ decisionId: 'decision-start', mode: 'auto', policyVersion: 9, mappingRevision: 'map-2', mappingFingerprint: 'fingerprint', requested: { taskProfile: 'implementation' }, resolved: { pool: 'test-pool' }, budgetMode: 'reserve_only', pacingUrgency: 'high', pacingPromoted: true });
    expect(record?.outcome.artifacts).toEqual(expect.arrayContaining([{ kind: 'pr', ref: 'https://github.com/org/repo/pull/42' }, { kind: 'commit', ref: sha }, { kind: 'branch', ref: 'feat/fix' }]));
    expect(await index()).toEqual({ helper: { evalId: record?.evalId, segment: 'records-2026-12.jsonl', status: 'completed' } });
    const reopened = new HelperEvalsStore({ baseDir, now: () => now });
    expect(await reopened.read('helper')).toEqual(record);
    await reopened.dispose('helper', true, { dirty: 1, unpushed: 1, unmerged: null });
    expect(await reopened.read('helper')).toEqual(record); // A final lifecycle is sealed.
  });

  it('recovers linkage from JSONL when the compact index is lost or stale, including a torn final append', async () => {
    await start();
    const original = await store.read('helper');
    await fsp.writeFile(path.join(store.root, 'index.json'), '{}');
    await fsp.appendFile(path.join(store.root, segment(NOW)), '{"schemaVersion":');
    const reopened = new HelperEvalsStore({ baseDir, now: () => now });
    await reopened.wake('helper');
    expect(await reopened.read('helper')).toMatchObject({ evalId: original?.evalId, execution: { wakeCount: 1 } });
    expect((await index()).helper.evalId).toBe(original?.evalId);
    const persisted = await fsp.readFile(path.join(store.root, segment(NOW)), 'utf8');
    for (const line of persisted.trim().split('\n')) expect(() => JSON.parse(line)).not.toThrow();
  });

  it.each([{ forced: true, status: 'disposed_forced' }, { forced: false, status: 'abandoned' }])('keeps $status separate from completed work', async ({ forced, status }) => {
    await start();
    await store.dispose('helper', forced, { dirty: forced ? 2 : 0, unpushed: forced ? 3 : 0, unmerged: null });
    expect((await index()).helper.status).toBe(status);
    expect((await store.read('helper'))?.outcome.dispose?.checks).toMatchObject({ dirty: forced ? 2 : 0, unpushed: forced ? 3 : 0, unmerged: null, hadCheckError: false });
  });

  it('does not fabricate records for helpers that predate capture or were evicted', async () => {
    await store.wake('old-helper');
    await store.transfer('old-helper', 'parent', false);
    await store.dispose('old-helper', false, { dirty: 0, unpushed: 0, unmerged: null });
    expect(await store.read('old-helper')).toBeUndefined();
    expect(await index()).toEqual({});
  });

  it('serializes concurrent capture without losing wake increments', async () => {
    await Promise.all([start(), store.spawn('helper', 'started'), store.wake('helper'), store.wake('helper'), store.transfer('helper', 'next-parent', false)]);
    expect(await store.read('helper')).toMatchObject({ transferredCount: 1, execution: { wakeCount: 2, runCount: 1 } });
  });
});

describe('pre-write scrubbing and confinement', () => {
  it('writes no secrets, home paths, or full task transcript in any monthly record or index', async () => {
    const secret = 'ghp_abcdefghijklmnopqrstuvwxyz1234567890';
    await start('helper', `Fix ${secret} /Users/alice/private/project\nFULL TRANSCRIPT MUST NOT BE STORED`);
    await store.handoff('helper', { how: 'copied', at: new Date(now).toISOString(), note: `token=${secret}\n/home/alice/private\nC:\\Users\\alice\\private\n${os.homedir()}/private\nhttps://github.com/org/repo/pull/7` }, '/Users/alice/branch');
    const contents = await Promise.all((await fsp.readdir(store.root)).map((file) => fsp.readFile(path.join(store.root, file), 'utf8')));
    const bytes = contents.join('\n');
    for (const forbidden of [secret, '/Users/', '/home/alice', 'C:\\\\Users', 'FULL TRANSCRIPT MUST NOT BE STORED', os.homedir()]) expect(bytes).not.toContain(forbidden);
    expect((await store.read('helper'))?.mission.summary.length).toBeLessThanOrEqual(240);
    expect((await store.read('helper'))?.outcome.artifacts).toContainEqual({ kind: 'pr', ref: 'https://github.com/org/repo/pull/7' });
    expect(helperArtifactRefs('', [{ kind: 'artifact', ref: '../escape' }, { kind: 'artifact', ref: '/etc/private' }, { kind: 'artifact', ref: 'safe/result.md' }])).toEqual([{ kind: 'artifact', ref: 'safe/result.md' }]);
  });

  it.each(['../escape', '..', '/Users/alice', 'a\\b', 'C:drive', 'NUL', 'con.txt', 'trailing.', ' leading'])('refuses unsafe identifier %s', async (id) => {
    await expect(start(id)).rejects.toThrow();
    expect(await index()).toEqual({});
  });

  it('refuses a symlink or junction at the store root', async () => {
    const outside = path.join(baseDir, 'outside');
    await fsp.mkdir(outside);
    await fsp.symlink(outside, store.root, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(start()).rejects.toThrow();
    expect(await fsp.readdir(outside)).toEqual([]);
  });

  it.each(['index.json', 'records-2026-12.jsonl'])('refuses symlinked managed file %s without touching its target', async (file) => {
    await start();
    const outside = path.join(baseDir, 'outside.txt');
    await fsp.writeFile(outside, 'untouched');
    await fsp.unlink(path.join(store.root, file));
    await fsp.symlink(outside, path.join(store.root, file));
    await expect(store.wake('helper')).rejects.toThrow();
    expect(await fsp.readFile(outside, 'utf8')).toBe('untouched');
  });
});

/** Seed realistic durable records without 5,001 fsyncs; retention still runs through the public store API. */
async function seed(atTimes: number[]): Promise<void> {
  await start('seed');
  const template = (await store.read('seed'))!;
  await fsp.unlink(path.join(store.root, segment(NOW)));
  const segments = new Map<string, string[]>();
  for (let i = 0; i < atTimes.length; i++) {
    const record: HelperLifecycleEvalRecord = structuredClone(template);
    record.helperId = `helper-${i}`;
    record.evalId = `00000000-0000-4000-8000-${i.toString(16).padStart(12, '0')}`;
    record.execution.createdAtMs = atTimes[i];
    const name = segment(atTimes[i]);
    const lines = segments.get(name) ?? [];
    lines.push(JSON.stringify(record));
    segments.set(name, lines);
  }
  for (const [name, lines] of segments) await fsp.writeFile(path.join(store.root, name), lines.join('\n') + '\n');
  store = new HelperEvalsStore({ baseDir, now: () => now });
}

describe('FIFO retention', () => {
  it('defaults to 90 days, deletes expired monthly segments, and compacts the day boundary', async () => {
    await seed([NOW - 120 * DAY, NOW - 91 * DAY, NOW - 90 * DAY, NOW - DAY]);
    expect(await store.read('helper-0')).toBeUndefined();
    expect(await store.read('helper-1')).toBeUndefined();
    expect(await store.read('helper-2')).toBeDefined();
    expect(await store.read('helper-3')).toBeDefined();
    expect(await fsp.readdir(store.root)).not.toContain(segment(NOW - 120 * DAY));
    const boundary = await fsp.readFile(path.join(store.root, segment(NOW - 90 * DAY)), 'utf8');
    expect(boundary).not.toContain('"helper-1"');
    expect(Object.keys(await index())).toHaveLength(2);
  });

  it('defaults to 5,000 records and prunes FIFO even when all starts share one monthly segment', async () => {
    await seed(Array.from({ length: 5_001 }, (_, i) => NOW - 10_000 + i));
    expect(await store.read('helper-0')).toBeUndefined();
    expect(await store.read('helper-1')).toBeDefined();
    expect(await store.read('helper-5000')).toBeDefined();
    expect(Object.keys(await index())).toHaveLength(5_000);
    const lines = (await fsp.readFile(path.join(store.root, segment(NOW)), 'utf8')).trim().split('\n');
    expect(lines).toHaveLength(5_000);
  });

  it('supports configured retention and never prunes unrelated files', async () => {
    store = new HelperEvalsStore({ baseDir, now: () => now, retentionDays: 1, maxRecords: 1 });
    await start('old');
    await fsp.writeFile(path.join(store.root, 'keep.txt'), 'keep');
    now += DAY + 1;
    await start('new');
    expect(await store.read('old')).toBeUndefined();
    expect(await store.read('new')).toBeDefined();
    expect(await fsp.readFile(path.join(store.root, 'keep.txt'), 'utf8')).toBe('keep');
  });
});

describe('fail-soft capture boundary', () => {
  it('reports write failures without awaiting them or exposing the caught error/content', async () => {
    _setHelperEvalsStoreForTesting(store);
    const failure = new Error('secret /Users/alice/private');
    const write = vi.spyOn(store, 'start').mockRejectedValue(failure);
    expect(() => captureHelperEval((s) => s.start({ helperId: 'helper', parentAgentId: 'parent', projectId: null, crossProject: false, task: 'private mission', decision: decision() }))).not.toThrow();
    expect(write).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    expect(appLog).toHaveBeenCalledWith('core:orchestration', 'warn', 'Device-local helper eval persistence failed', { meta: { handled: true } });
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('alice');
  });

  it('contains synchronous setup errors as well as asynchronous failures', () => {
    _setHelperEvalsStoreForTesting(store);
    expect(() => captureHelperEval(() => { throw new Error('setup failure'); })).not.toThrow();
    expect(appLog).toHaveBeenCalledTimes(1);
  });

  it('recovers after a failed disk append and does not publish an index for missing data', async () => {
    await start();
    const open = vi.spyOn(fsp, 'open').mockRejectedValueOnce(Object.assign(new Error('write failed'), { code: 'ENOSPC' }));
    await expect(store.wake('helper')).rejects.toThrow();
    open.mockRestore();
    await store.wake('helper');
    expect((await store.read('helper'))?.execution.wakeCount).toBe(1);
  });
});
