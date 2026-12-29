import fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HelperLifecycleEvalRecord } from '../../shared/helper-evals';
import type { HelperDecisionRecord } from '../../shared/telemetry/helper-usage-contract';
import { appLog } from './log-service';
import {
  captureHelperEval, flushHelperEvals, HelperEvalsStore, helperArtifactRefs, helperRoutingSnapshot, _setHelperEvalsStoreForTesting,
  HELPER_EVAL_MAX_REROUTES, HELPER_EVAL_MAX_REDUNDANT_SNAPSHOTS,
  HELPER_EVAL_MAX_RECORD_BYTES, HELPER_EVAL_MAX_SEGMENT_BYTES, HELPER_EVAL_MAX_SEGMENT_LINES,
} from './helper-evals-store';

vi.mock('./log-service', () => ({ appLog: vi.fn() }));
const env = vi.hoisted(() => ({ baseDir: '' }));
vi.mock('./base-dir', () => ({ getBaseDirPath: () => env.baseDir }));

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
  env.baseDir = baseDir;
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

  it('counts contextCleared as a new session start only while the helper is active', async () => {
    await start();
    await store.spawn('helper', 'started');
    await store.contextCleared('helper');
    expect((await store.read('helper'))?.execution.runCount).toBe(2);
    await store.dispose('helper', false, { dirty: 0, unpushed: 0, unmerged: 0 });
    await store.contextCleared('helper');
    expect((await store.read('helper'))?.execution.runCount).toBe(2);
  });

  it('flushHelperEvals waits for queued default-store writes and is a no-op when uninitialized', async () => {
    _setHelperEvalsStoreForTesting(undefined);
    await expect(flushHelperEvals()).resolves.toBeUndefined();
    _setHelperEvalsStoreForTesting(store);
    await start();
    captureHelperEval((s) => s.turnCutOff('helper'));
    await flushHelperEvals();
    expect((await store.read('helper'))?.execution.turnCutOff).toBe(true);
  });
});

describe('review facts the parent gives at hand_off', () => {
  const handoff = () => ({ how: 'pushed' as const, at: new Date(now).toISOString(), note: 'Done' });

  it('stay unknown unless given, and a later hand-off without them keeps them', async () => {
    await start();
    await store.handoff('helper', handoff());
    expect((await store.read('helper'))?.outcome).not.toHaveProperty('reviewRounds');
    expect((await store.read('helper'))?.outcome).not.toHaveProperty('verdict');
    await store.handoff('helper', handoff(), undefined, { reviewRounds: 0, verdict: 'accepted' });
    await store.handoff('helper', handoff());
    expect((await store.read('helper'))?.outcome).toMatchObject({ reviewRounds: 0, verdict: 'accepted' });
  });

  it('drops a verdict once the helper is woken and handed off again without one', async () => {
    await start();
    await store.handoff('helper', handoff(), undefined, { verdict: 'accepted' });
    await store.wake('helper');
    expect((await store.read('helper'))?.outcome.verdict).toBe('accepted');
    await store.handoff('helper', handoff());
    expect((await store.read('helper'))?.outcome).not.toHaveProperty('verdict');
    await store.handoff('helper', handoff(), undefined, { verdict: 'rejected' });
    await store.handoff('helper', handoff());
    expect((await store.read('helper'))?.outcome.verdict).toBe('rejected');
  });

  it('drops review rounds once the helper is woken and handed off again without them', async () => {
    await start();
    await store.handoff('helper', handoff(), undefined, { reviewRounds: 3 });
    await store.wake('helper');
    expect((await store.read('helper'))?.outcome.reviewRounds).toBe(3);
    await store.handoff('helper', handoff());
    expect((await store.read('helper'))?.outcome).not.toHaveProperty('reviewRounds');
    await store.writeCloseout('helper', { summary: 'Done', reviewFeedback: { rounds: 5 } });
    await store.handoff('helper', handoff());
    expect((await store.read('helper'))?.outcome.reviewRounds).toBe(5);
  });

  it('takes the count in a closeout written after a wake over the parent\'s earlier one', async () => {
    await start();
    await store.handoff('helper', handoff(), undefined, { reviewRounds: 3 });
    await store.wake('helper');
    expect((await store.writeCloseout('helper', { summary: 'Done' })).reviewRounds).toBeNull();
    expect((await store.writeCloseout('helper', { summary: 'Done', reviewFeedback: { rounds: 4 } })).reviewRounds).toBe(4);
    await store.handoff('helper', handoff());
    expect((await store.read('helper'))?.outcome.reviewRounds).toBe(4);
  });

  it('win over the rounds in a closeout, before or after it', async () => {
    await start();
    await store.writeCloseout('helper', { summary: 'Done', reviewFeedback: { rounds: 1 } });
    expect((await store.read('helper'))?.outcome.reviewRounds).toBe(1);
    await store.handoff('helper', handoff(), undefined, { reviewRounds: 3 });
    await store.writeCloseout('helper', { summary: 'Done', reviewFeedback: { rounds: 2 } });
    expect((await store.read('helper'))?.outcome.reviewRounds).toBe(3);
  });

  it('loads and updates a record from before these fields existed', async () => {
    await start();
    const record = (await store.read('helper'))!;
    Object.assign(record.execution, { turns: 0, turnsWithoutUsage: 0 });
    await fsp.writeFile(path.join(store.root, segment(NOW)), `${JSON.stringify(record)}\n`);
    const reopened = new HelperEvalsStore({ baseDir, now: () => now });
    expect(await reopened.read('helper')).toEqual(record);
    await reopened.handoff('helper', handoff(), undefined, { verdict: 'rejected' });
    expect(await reopened.read('helper')).toMatchObject({ schemaVersion: 1, execution: { turns: 0 }, outcome: { verdict: 'rejected' } });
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

  it.each([
    'See **/Users/alice/project/report.txt**',
    'See **/home/alice/project/report.txt**',
    'See **C:\\Users\\alice\\report.txt**',
    'See **/opt/acme/report.txt**',
    'See _/opt/acme/report.txt_',
    'See **//nas.internal/shared/acme/report.txt**',
    'See ~~//nas.internal/shared/acme/report.txt~~',
    'See </opt/acme/report.txt> {/opt/acme/report.txt}',
    'See **\\\\nas.internal\\shared\\acme\\report.txt**',
    'See prefix/Users/alice/project/report.txt prefixC:\\Users\\alice\\report.txt',
    'See [/opt/acme/report.txt]',
    'artifact:/etc/acme/config.ini',
    'See //nas.internal/shared/acme/report.txt',
    'See (/opt/acme/report.txt),/opt/acme/report.txt;/opt/acme/report.txt',
    'See "/opt/acme/report.txt" `/opt/acme/report.txt` =/opt/acme/report.txt',
  ])('scrubs delimiter/network paths from persisted mission and handoff: %s', async (local) => {
    const https = 'https://github.com/org/repo/pull/42';
    const http = 'http://example.com/Users/public/report.txt';
    await start('helper', local);
    await store.handoff('helper', { how: 'copied', at: new Date(now).toISOString(), note: `${local} ${https} ${http}` });
    const files = await fsp.readdir(store.root);
    const disk = (await Promise.all(files.map((file) => fsp.readFile(path.join(store.root, file), 'utf8')))).join('\n');
    for (const path of ['/opt/acme/report.txt', '/etc/acme/config.ini', 'nas.internal', 'alice']) expect(disk).not.toContain(path);
    expect(disk).toContain(https);
    expect(disk).toContain(http);
    const reopened = new HelperEvalsStore({ baseDir, now: () => now });
    expect((await reopened.read('helper'))?.mission.summary).toContain('[local-path]');
    expect((await reopened.read('helper'))?.outcome.artifacts).toContainEqual({ kind: 'pr', ref: https });
  });

  it.each([
    'https://github.com/org/repo/blob/main/app/(auth)/page.tsx',
    'https://example.com/diff?files=/opt/a,/opt/b',
    'http://example.com/path;/opt/acme/report.txt',
    'https://example.com/wiki/Function_(math)',
  ])('preserves complete HTTP(S) URL spans beside emphasized local paths: %s', async (url) => {
    await start('helper', `See **${url}** beside _/opt/private-output.txt_ and **C:\\Users\\alice\\private-report.txt**`);
    await store.handoff('helper', {
      how: 'copied', at: new Date(now).toISOString(),
      note: `[Result](${url}). **/Users/alice/private-project/report.txt** and ~~//nas.internal/share/private-report.txt~~`,
    });
    const disk = (await Promise.all((await fsp.readdir(store.root)).map((file) => fsp.readFile(path.join(store.root, file), 'utf8')))).join('\n');
    expect(disk).toContain(url);
    for (const forbidden of ['/opt/private-output.txt', 'alice', 'nas.internal']) expect(disk).not.toContain(forbidden);
    const reopened = new HelperEvalsStore({ baseDir, now: () => now });
    const record = (await reopened.read('helper'))!;
    expect(record.mission.summary).toContain(url);
    expect(record.mission.summary).toContain('[local-path]');
    expect(record.outcome.handoff?.note).toContain(`[Result](${url}).`);
    expect(record.outcome.handoff?.note).toContain('[local-path]');
  });

  it.each(['file', 'directory'])('rejects explicit storage inside an ancestor git %s without creating a base directory', async (kind) => {
    const repo = path.join(baseDir, 'repo');
    await fsp.mkdir(repo);
    if (kind === 'directory') await fsp.mkdir(path.join(repo, '.git'));
    else await fsp.writeFile(path.join(repo, '.git'), 'gitdir: /host-managed/worktree');
    store = new HelperEvalsStore({ baseDir: path.join(repo, 'nested', '.clubhouse'), now: () => now });
    await expect(start()).rejects.toThrow('Helper eval storage must be outside every git worktree');
    expect(await fsp.readdir(repo)).toEqual(['.git']);
  });

  it.each(['file', 'directory'])('rejects a git %s at the storage root before initialization', async (kind) => {
    await fsp.mkdir(store.root);
    if (kind === 'directory') await fsp.mkdir(path.join(store.root, '.git'));
    else await fsp.writeFile(path.join(store.root, '.git'), 'gitdir: /host-managed/worktree');
    await expect(start()).rejects.toThrow('Helper eval storage must be outside every git worktree');
    expect(await fsp.readdir(store.root)).toEqual(['.git']);
  });

  it.each(['file', 'directory'])('rejects a git %s added at the storage root after a write', async (kind) => {
    await start();
    const file = path.join(store.root, segment(now));
    const original = await fsp.readFile(file, 'utf8');
    const originalIndex = await fsp.readFile(path.join(store.root, 'index.json'), 'utf8');
    if (kind === 'directory') await fsp.mkdir(path.join(store.root, '.git'));
    else await fsp.writeFile(path.join(store.root, '.git'), 'gitdir: /host-managed/worktree');
    await expect(store.wake('helper')).rejects.toThrow('Helper eval storage must be outside every git worktree');
    expect(await fsp.readFile(file, 'utf8')).toBe(original);
    expect(await fsp.readFile(path.join(store.root, 'index.json'), 'utf8')).toBe(originalIndex);
  });

  it('checks the home ancestor for default .clubhouse storage too', async () => {
    const home = path.join(baseDir, 'home');
    await fsp.mkdir(path.join(home, '.git'), { recursive: true });
    env.baseDir = path.join(home, '.clubhouse');
    store = new HelperEvalsStore({ now: () => now });
    await expect(start()).rejects.toThrow('Helper eval storage must be outside every git worktree');
    expect(await fsp.readdir(home)).toEqual(['.git']);
  });

  it('checks canonical ancestors when a lexical ancestor is a symlink', async () => {
    const repo = path.join(baseDir, 'repo');
    const link = path.join(baseDir, 'link');
    await fsp.mkdir(path.join(repo, '.git'), { recursive: true });
    await fsp.symlink(repo, link, process.platform === 'win32' ? 'junction' : 'dir');
    store = new HelperEvalsStore({ baseDir: path.join(link, 'nested'), now: () => now });
    await expect(start()).rejects.toThrow('Helper eval storage must be outside every git worktree');
    expect(await fsp.readdir(repo)).toEqual(['.git']);
  });

  it('refuses subsequent writes if an existing base becomes part of a git worktree', async () => {
    await start();
    const file = path.join(store.root, segment(now));
    const original = await fsp.readFile(file, 'utf8');
    await fsp.mkdir(path.join(baseDir, '.git'));
    await expect(store.wake('helper')).rejects.toThrow('Helper eval storage must be outside every git worktree');
    expect(await fsp.readFile(file, 'utf8')).toBe(original);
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

describe('bounded routing, segments and restart replay', () => {
  it('retains the first start and latest 16 reroutes with monotonic counters and compacts redundant updates', async () => {
    // Keep real file identities, writes and renames. This long loop checks the
    // routing and compaction rules, so its many per-record flushes need no device sync.
    const open = fs.promises.open;
    const openWithoutSync = vi.spyOn(fs.promises, 'open').mockImplementation(async (file, flags, mode) => {
      const handle = await open(file, flags, mode);
      if (typeof file === 'string' && path.dirname(file) === store.root) {
        vi.spyOn(handle, 'sync').mockResolvedValue(undefined);
      }
      return handle;
    });
    await start();
    const file = path.join(store.root, segment(now));
    let previousSize = (await fsp.stat(file)).size;
    let compacted = false;
    const total = HELPER_EVAL_MAX_REDUNDANT_SNAPSHOTS + 5;
    for (let i = 1; i <= total; i++) {
      await store.reroute('helper', decision(`reroute-${i}`));
      const size = (await fsp.stat(file)).size;
      if (size < previousSize) compacted = true;
      previousSize = size;
      const current = (await store.read('helper'))!;
      expect(current.routing.length).toBeLessThanOrEqual(1 + HELPER_EVAL_MAX_REROUTES);
      expect(current).toMatchObject({ totalReroutes: i, routingTruncated: Math.max(0, i - HELPER_EVAL_MAX_REROUTES) });
    }
    openWithoutSync.mockRestore();
    const record = (await store.read('helper'))!;
    expect(compacted).toBe(true);
    expect(record.routing.map((snapshot) => snapshot.decisionId)).toEqual([
      'decision-start', ...Array.from({ length: HELPER_EVAL_MAX_REROUTES }, (_, i) => `reroute-${total - HELPER_EVAL_MAX_REROUTES + i + 1}`),
    ]);
    expect(record.totalReroutes).toBe(total);
    expect(record.routingTruncated).toBe(total - HELPER_EVAL_MAX_REROUTES);
    const lines = (await fsp.readFile(file, 'utf8')).trim().split('\n');
    expect(lines.length).toBeLessThanOrEqual(1 + HELPER_EVAL_MAX_REDUNDANT_SNAPSHOTS);
    expect((await fsp.stat(file)).size).toBeLessThanOrEqual(HELPER_EVAL_MAX_SEGMENT_BYTES);
    const reopened = new HelperEvalsStore({ baseDir, now: () => now });
    expect(await reopened.read('helper')).toEqual(record);
    await reopened.reroute('helper', decision('after-restart'));
    expect(await reopened.read('helper')).toMatchObject({ totalReroutes: total + 1, routingTruncated: total + 1 - HELPER_EVAL_MAX_REROUTES });
  });

  it('bounds and compacts routing histories from earlier schema-v1 snapshots during replay', async () => {
    await start();
    const record = (await store.read('helper'))!;
    const total = HELPER_EVAL_MAX_REROUTES + 5;
    delete record.totalReroutes;
    delete record.routingTruncated;
    record.routing.push(...Array.from({ length: total }, (_, i) => helperRoutingSnapshot(decision(`legacy-${i}`), 'wake_reroute')));
    const file = path.join(store.root, segment(now));
    await fsp.writeFile(file, JSON.stringify(record) + '\n');
    const reopened = new HelperEvalsStore({ baseDir, now: () => now });
    const loaded = (await reopened.read('helper'))!;
    expect(loaded.routing).toHaveLength(1 + HELPER_EVAL_MAX_REROUTES);
    expect(loaded).toMatchObject({ totalReroutes: total, routingTruncated: 5 });
    const disk = JSON.parse((await fsp.readFile(file, 'utf8')).trim()) as HelperLifecycleEvalRecord;
    expect(disk.routing).toHaveLength(1 + HELPER_EVAL_MAX_REROUTES);
    expect(disk.totalReroutes).toBe(total);
  });

  it('compacts byte-heavy updates even before the redundant snapshot limit', async () => {
    const budget = 4 * 1024;
    store = new HelperEvalsStore({ baseDir, now: () => now, segmentMaxBytes: budget });
    await start();
    for (let i = 0; i < 8; i++) {
      await store.wake('helper');
      expect((await fsp.stat(path.join(store.root, segment(now)))).size).toBeLessThanOrEqual(budget);
    }
    const lines = (await fsp.readFile(path.join(store.root, segment(now)), 'utf8')).trim().split('\n');
    expect(lines.length).toBeLessThan(9);
    expect((await store.read('helper'))?.execution.wakeCount).toBe(8);
    expect((await new HelperEvalsStore({ baseDir, now: () => now, segmentMaxBytes: budget }).read('helper'))?.execution.wakeCount).toBe(8);
  });

  it('evicts oldest lifecycles if compacted live records alone exceed the segment budget', async () => {
    const budget = 4 * 1024;
    store = new HelperEvalsStore({ baseDir, now: () => now, segmentMaxBytes: budget });
    for (let i = 0; i < 8; i++) { now++; await start(`helper-${i}`); }
    expect((await fsp.stat(path.join(store.root, segment(now)))).size).toBeLessThanOrEqual(budget);
    expect(await store.read('helper-0')).toBeUndefined();
    expect(await store.read('helper-7')).toBeDefined();
    const reopened = new HelperEvalsStore({ baseDir, now: () => now, segmentMaxBytes: budget });
    expect(await reopened.read('helper-0')).toBeUndefined();
    expect(await reopened.read('helper-7')).toBeDefined();
  });

  it('rejects oversized sparse segments before opening/allocating a segment read and preserves existing files', async () => {
    await start();
    const file = path.join(store.root, segment(now));
    const oldIndex = await fsp.readFile(path.join(store.root, 'index.json'), 'utf8');
    await fsp.truncate(file, HELPER_EVAL_MAX_SEGMENT_BYTES + 1);
    const reopened = new HelperEvalsStore({ baseDir, now: () => now });
    const open = vi.spyOn(fs.promises, 'open');
    await expect(reopened.wake('helper')).rejects.toThrow('Helper eval segment exceeds byte limit');
    expect(open).not.toHaveBeenCalled();
    expect((await fsp.stat(file)).size).toBe(HELPER_EVAL_MAX_SEGMENT_BYTES + 1);
    expect(await fsp.readFile(path.join(store.root, 'index.json'), 'utf8')).toBe(oldIndex);
  });

  it('rejects a huge individual replay line within the segment budget', async () => {
    await start();
    const file = path.join(store.root, segment(now));
    await fsp.writeFile(file, 'x'.repeat(HELPER_EVAL_MAX_RECORD_BYTES + 1));
    const reopened = new HelperEvalsStore({ baseDir, now: () => now });
    await expect(reopened.read('helper')).rejects.toThrow('Helper eval record exceeds byte limit');
    expect((await fsp.stat(file)).size).toBe(HELPER_EVAL_MAX_RECORD_BYTES + 1);
  });

  it('rejects excessive tiny replay lines within the byte budget', async () => {
    await start();
    const file = path.join(store.root, segment(now));
    await fsp.writeFile(file, '\n'.repeat(HELPER_EVAL_MAX_SEGMENT_LINES + 1));
    const reopened = new HelperEvalsStore({ baseDir, now: () => now });
    await expect(reopened.read('helper')).rejects.toThrow('Helper eval segment exceeds line limit');
    expect((await fsp.stat(file)).size).toBe(HELPER_EVAL_MAX_SEGMENT_LINES + 1);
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
    const open = vi.spyOn(fs.promises, 'open').mockRejectedValueOnce(Object.assign(new Error('write failed'), { code: 'ENOSPC' }));
    await expect(store.wake('helper')).rejects.toThrow();
    open.mockRestore();
    await store.wake('helper');
    expect((await store.read('helper'))?.execution.wakeCount).toBe(1);
  });
});

describe('optional sanitized closeout Markdown writer (#5937 Phase 2)', () => {
  it('writes scrubbed Markdown strictly inside closeouts/<evalId>.md and updates eval metadata', async () => {
    await start('helper', 'Implement closeout writer');
    const secret = 'ghp_abcdefghijklmnopqrstuvwxyz1234567890';
    const url = 'https://github.com/org/repo/blob/main/app/(auth)/page.tsx';
    const res = await store.writeCloseout('helper', {
      summary: `Completed with token=${secret} at /Users/alice/private/repo and \\\\nas.internal\\share\\notes.txt — see ${url}`,
      artifacts: [
        { kind: 'pr', ref: 'https://github.com/org/repo/pull/99' },
        { kind: 'artifact', ref: '/Users/alice/secret.txt' },
        { kind: 'artifact', ref: 'docs/notes.md' },
      ],
      learnings: [`Reuse sanitizer for ${url}`],
      gotchas: ['Avoid C:\\Users\\alice\\temp and /home/bob/cache'],
      reviewFeedback: { rounds: 2, notes: ['Checked edge cases'] },
    });

    expect(res.file).toBe(`${res.evalId}.md`);
    expect(res.bytes).toBeGreaterThan(0);
    expect(res.bytes).toBeLessThanOrEqual(16 * 1024);
    expect(res.redactionCount).toBeGreaterThan(0);
    expect(res.reviewRounds).toBe(2);

    const diskPath = path.join(store.closeoutsRoot, res.file);
    const md = await fsp.readFile(diskPath, 'utf8');
    expect(md).toContain(`# Helper Closeout: ${res.evalId}`);
    expect(md).toContain('**Review Rounds:** 2');
    expect(md).toContain(url);
    expect(md).toContain('https://github.com/org/repo/pull/99');
    expect(md).toContain('docs/notes.md');
    expect(md).toContain('[local-path]');
    for (const forbidden of [secret, '/Users/alice', 'nas.internal', 'C:\\Users\\alice', '/home/bob']) {
      expect(md).not.toContain(forbidden);
    }

    const record = await store.read('helper');
    expect(record?.outcome.closeout).toEqual({
      present: true,
      writtenAtMs: res.writtenAtMs,
      bytes: res.bytes,
      redactionCount: res.redactionCount,
      file: res.file,
    });
    expect(record?.outcome.reviewRounds).toBe(2);
    expect(record?.outcome.artifacts).toEqual(expect.arrayContaining([
      { kind: 'pr', ref: 'https://github.com/org/repo/pull/99' },
      { kind: 'artifact', ref: 'docs/notes.md' },
    ]));
  });

  it('accepts exact 16,384 UTF-8 bytes and rejects exact 16,385 UTF-8 bytes with multi-byte UTF-8 text', async () => {
    await start('helper-exact', 'Exact 16 KiB boundary');
    await start('helper-over', 'Over 16 KiB boundary');

    // Use 3-byte UTF-8 BMP chars ('€' = 1 UTF-16 unit, 3 UTF-8 bytes) so every field
    // stays strictly within its character cap while rendered UTF-8 reaches 16 KiB.
    const makePayload = (padChars: number) => ({
      summary: '€'.repeat(1_500), // 4,500 UTF-8 bytes (< 2,000 chars)
      learnings: Array.from({ length: 10 }, () => '€'.repeat(300)), // 10 * 900 UTF-8 bytes (< 400 chars each)
      gotchas: ['€'.repeat(300), '€'.repeat(300), '€'.repeat(250), 'a'.repeat(padChars)],
    });

    const baseline = await store.writeCloseout('helper-exact', makePayload(1));
    const delta = (16 * 1024) - baseline.bytes;
    expect(delta).toBeGreaterThan(0);
    expect(1 + delta + 1).toBeLessThanOrEqual(400);

    // Exact 16,384 UTF-8 bytes MUST be accepted.
    const exact = await store.writeCloseout('helper-exact', makePayload(1 + delta));
    expect(exact.bytes).toBe(16 * 1024);
    expect((await fsp.stat(path.join(store.closeoutsRoot, exact.file))).size).toBe(16 * 1024);

    // Exact 16,385 UTF-8 bytes MUST be rejected before writing any closeout file.
    await expect(store.writeCloseout('helper-over', makePayload(1 + delta + 1))).rejects.toThrow('16 KiB UTF-8 size cap');
    const overRecord = await store.read('helper-over');
    expect(overRecord?.outcome.closeout).toBeUndefined();
    expect(await fsp.readdir(store.closeoutsRoot)).toEqual([exact.file]);
  });

  it.each(['file', 'directory'])('rejects preexisting closeouts/.git %s before writing', async (kind) => {
    await start('helper', 'Preexisting closeouts git marker');
    await fsp.mkdir(store.closeoutsRoot, { recursive: true, mode: 0o700 });
    if (kind === 'directory') await fsp.mkdir(path.join(store.closeoutsRoot, '.git'));
    else await fsp.writeFile(path.join(store.closeoutsRoot, '.git'), 'gitdir: /host-managed/worktree');

    await expect(store.writeCloseout('helper', { summary: 'Must refuse git marker in closeouts' }))
      .rejects.toThrow('Helper eval storage must be outside every git worktree');
    expect(await fsp.readdir(store.closeoutsRoot)).toEqual(['.git']);
    expect((await store.read('helper'))?.outcome.closeout).toBeUndefined();
  });

  it.each(['file', 'directory'])('rejects newly introduced closeouts/.git %s on subsequent writes', async (kind) => {
    await start('helper', 'Newly introduced closeouts git marker');
    const first = await store.writeCloseout('helper', { summary: 'Initial closeout before git marker' });
    const filePath = path.join(store.closeoutsRoot, first.file);
    const original = await fsp.readFile(filePath, 'utf8');

    if (kind === 'directory') await fsp.mkdir(path.join(store.closeoutsRoot, '.git'));
    else await fsp.writeFile(path.join(store.closeoutsRoot, '.git'), 'gitdir: /host-managed/worktree');

    await expect(store.writeCloseout('helper', { summary: 'Must refuse after git marker added' }))
      .rejects.toThrow('Helper eval storage must be outside every git worktree');
    expect(await fsp.readFile(filePath, 'utf8')).toBe(original);
  });

  it('rejects symlinks at closeouts root, and symlinks at closeout target file', async () => {
    await start('helper', 'Symlink defense');
    const record = (await store.read('helper'))!;
    const outside = path.join(baseDir, 'outside-closeouts');
    await fsp.mkdir(outside);

    // Symlink at closeouts/ directory itself
    await fsp.symlink(outside, store.closeoutsRoot, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(store.writeCloseout('helper', { summary: 'Should not escape' })).rejects.toThrow();
    expect(await fsp.readdir(outside)).toEqual([]);

    // Replace with real closeouts dir, then symlink the target file
    await fsp.unlink(store.closeoutsRoot);
    await fsp.mkdir(store.closeoutsRoot, { mode: 0o700 });
    const outsideFile = path.join(outside, 'escape.md');
    await fsp.writeFile(outsideFile, 'original');
    await fsp.symlink(outsideFile, path.join(store.closeoutsRoot, `${record.evalId}.md`));
    await expect(store.writeCloseout('helper', { summary: 'Should not follow file symlink' })).rejects.toThrow();
    expect(await fsp.readFile(outsideFile, 'utf8')).toBe('original');
  });

  it('allows clean disposal when no closeout was written and rejects closeout after disposal', async () => {
    await start('helper', 'No closeout task');
    await store.handoff('helper', { how: 'pushed', at: new Date(now).toISOString(), note: 'Done' });
    await store.dispose('helper', false, { dirty: 0, unpushed: 0, unmerged: 0 });
    const record = await store.read('helper');
    expect(record?.outcome.runOutcome).toBe('completed');
    expect(record?.outcome.closeout).toBeUndefined();
    await expect(store.writeCloseout('helper', { summary: 'Too late' })).rejects.toThrow('disposed');
  });
});
