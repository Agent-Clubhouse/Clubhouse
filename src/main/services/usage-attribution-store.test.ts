import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('./log-service', () => ({ appLog: vi.fn() }));

import { appLog } from './log-service';
import { createDiagRedactor } from '../telemetry/diag-redaction';
import {
  onUsageTurn, pruneUsageStore, readStoredUsage, readUsageStoreCoverage, recordUsageTurn, startUsageStore, setUsageRetentionDays, usageRecordingAllowed, usageStoreDir,
  usageStoreFiles, usageTurnTime, _resetUsageStoreForTesting,
} from './usage-attribution-store';
import { openPlainFile } from './usage-store-files.mjs';
import { removeTestTempDirSync } from '../../../test/temp-dir';

const DAY = 24 * 60 * 60_000;
const RETENTION_DAYS = 90;
const configureRetention = () => fs.writeFileSync(path.join(dir, 'ledger-preferences.json'), '{"retentionDays":90}');
let root: string;
let dir: string;
let now: number;
let recording: boolean;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-store-'));
  dir = path.join(root, 'usage');
  now = Date.parse('2026-12-22T10:00:00.000Z');
  recording = true;
  vi.mocked(appLog).mockClear();
  _resetUsageStoreForTesting();
});
afterEach(() => {
  _resetUsageStoreForTesting();
  removeTestTempDirSync(root);
});

const record = (meta: Record<string, unknown>) => recordUsageTurn(meta, now);
const start = (redact?: (text: string) => string) => startUsageStore({ dir, recording: () => recording, now: () => now, redact });
const lines = (day: string) => fs.readFileSync(path.join(dir, `usage-${day}.jsonl`), 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const tracking = () => JSON.parse(fs.readFileSync(path.join(dir, 'tracking.json'), 'utf-8'));

describe('usage store', () => {
  it('does nothing until it is started', () => {
    record({ recordId: 'r1' });
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('appends each turn to its UTC day', () => {
    start();
    record({ recordId: 'r1', agentId: 'a', input: 3, output: 0 });
    now += DAY;
    record({ recordId: 'r2', agentId: 'a', input: 4 });
    expect(lines('2026-12-22')).toEqual([{ ts: '2026-12-22T10:00:00.000Z', ns: 'core:usage', msg: 'Usage turn', meta: { recordId: 'r1', agentId: 'a', input: 3, output: 0 } }]);
    expect(lines('2026-12-23').map((l) => l.meta.recordId)).toEqual(['r2']);
  });

  it('indexes the active UTC day without opening older retained files on a live write', () => {
    start();
    fs.mkdirSync(path.join(dir, 'usage-2000-01-01.jsonl'));
    record({ recordId: 'r1' });
    start();
    record({ recordId: 'r1' });
    record({ recordId: 'r2' });
    expect(lines('2026-12-22').map((line) => line.meta.recordId)).toEqual(['r1', 'r2']);
    expect(appLog).not.toHaveBeenCalled();
  });

  it('keeps only its own fields', () => {
    start();
    record({ recordId: 'r1', model: 'claude-opus-5[1m]', stopReason: 'end_turn', prompt: 'hello', cwd: '/Users/someone', input: { text: 'hello' }, output: -1, cacheWrite: 2 });
    expect(lines('2026-12-22')[0].meta).toEqual({ recordId: 'r1', model: 'claude-opus-5[1m]', stopReason: 'end_turn', cacheWrite: 2 });
  });

  it('keeps abnormal turn and run stopReason values while rejecting unsafe text', () => {
    start();
    for (const stopReason of ['error', 'cancelled', 'timeout', 'failed', 'interrupted', 'exited', 'exited_with_error']) {
      record({ recordId: `r-${stopReason}`, stopReason });
    }
    record({ recordId: 'r-bad', stopReason: '/Users/me/error' });
    expect(lines('2026-12-22').map((l) => l.meta)).toEqual([
      { recordId: 'r-error', stopReason: 'error' },
      { recordId: 'r-cancelled', stopReason: 'cancelled' },
      { recordId: 'r-timeout', stopReason: 'timeout' },
      { recordId: 'r-failed', stopReason: 'failed' },
      { recordId: 'r-interrupted', stopReason: 'interrupted' },
      { recordId: 'r-exited', stopReason: 'exited' },
      { recordId: 'r-exited_with_error', stopReason: 'exited_with_error' },
      { recordId: 'r-bad' },
    ]);
  });

  it('keeps a model id that names its provider, but no other text with a slash', () => {
    start((value) => createDiagRedactor({ homeDir: '/home/me' }).text(value));
    record({ recordId: 'r1', model: 'github-copilot/gpt-5', effort: 'openai/high', nativeSessionId: 'openai/x' });
    record({ recordId: 'r2', model: 'anthropic/claude-opus-4' });
    expect(lines('2026-12-22').map((l) => l.meta)).toEqual([{ recordId: 'r1', model: 'github-copilot/gpt-5' }, { recordId: 'r2', model: 'anthropic/claude-opus-4' }]);
  });

  it('keeps text at the 128-char boundary and leaves out every unsafe or over-long token', () => {
    // The log's own redaction, which keeps paths.
    start((value) => createDiagRedactor({ homeDir: '/home/me' }).text(value));
    const exactMax = 'x'.repeat(128);
    record({ recordId: 'r-ok', model: exactMax, effort: exactMax, nativeSessionId: exactMax, partial: true });
    record({ recordId: 'r-partial-false', partial: false });
    record({ recordId: 'r-partial-str', partial: 'true' });

    const invalidTokens = [
      '/home/me/secret/model', '/srv/other/model', 'me/project/model', '~/model', '../model', 'src/config', 'foo/bar',
      'openai/', 'openai/../x', 'openai/src/config', 'openai//x', 'model/', 'vendor//model', 'vendor/.hidden',
      'C:\\models\\x', 'C:model', '..', 'file:///x', 'a\nb', 'a b', 'x'.repeat(129),
      `sk-ant-api03-${'a'.repeat(40)}`,
    ];
    for (let i = 0; i < invalidTokens.length; i++) {
      const text = invalidTokens[i];
      record({ recordId: `r-bad-${i}`, model: text, effort: text, nativeSessionId: text });
    }

    const written = lines('2026-12-22').map((l) => l.meta);
    expect(written[0]).toEqual({ recordId: 'r-ok', model: exactMax, effort: exactMax, nativeSessionId: exactMax, partial: true });
    expect(written[1]).toEqual({ recordId: 'r-partial-false' });
    expect(written[2]).toEqual({ recordId: 'r-partial-str' });
    for (let i = 0; i < invalidTokens.length; i++) {
      expect(written[i + 3], `invalid token: ${JSON.stringify(invalidTokens[i])}`).toEqual({ recordId: `r-bad-${i}` });
    }
  });

  it('never adds to a line cut short, by a crash or in the same run', () => {
    fs.mkdirSync(dir);
    const file = path.join(dir, 'usage-2026-12-22.jsonl');
    const lastLine = () => JSON.parse(fs.readFileSync(file, 'utf-8').trimEnd().split('\n').at(-1)!).meta;
    fs.writeFileSync(file, '{"ts":"2026-12-22T09');
    start();
    record({ recordId: 'r1' });
    expect(lastLine()).toEqual({ recordId: 'r1' });
    fs.appendFileSync(file, '{"ts":"2026-12-22T10');
    record({ recordId: 'r2' });
    expect(lastLine()).toEqual({ recordId: 'r2' });
  });

  it('removes files by age only, and nothing it did not write', async () => {
    fs.mkdirSync(dir);
    configureRetention();
    const oldest = new Date(now - (RETENTION_DAYS - 1) * DAY).toISOString().slice(0, 10);
    const expired = new Date(now - RETENTION_DAYS * DAY).toISOString().slice(0, 10);
    for (const name of [`usage-${oldest}.jsonl`, `usage-${expired}.jsonl`, 'usage-notes.jsonl']) fs.writeFileSync(path.join(dir, name), '');
    start();
    await vi.waitFor(() => expect(fs.existsSync(path.join(dir, `usage-${expired}.jsonl`))).toBe(false));
    expect(fs.existsSync(path.join(dir, 'usage-notes.jsonl'))).toBe(true);
    expect(usageStoreFiles(dir, undefined, now)).toEqual([path.join(dir, `usage-${oldest}.jsonl`)]);
  });

  it('keeps its start across restarts, with or without turns', () => {
    start();
    now += 3 * DAY;
    start();
    record({ recordId: 'r1' });
    expect(tracking()).toEqual({ version: 1, since: '2026-12-22T10:00:00.000Z' });
  });

  it('covers idle days while recording stays on', () => {
    start();
    now += 5 * DAY;
    expect(readUsageStoreCoverage(dir, now)).toEqual({ startMs: Date.parse('2026-12-22T10:00:00.000Z'), joinsLogs: true });
  });

  it('writes nothing at all while recording is off', () => {
    recording = false;
    start();
    record({ recordId: 'r1' });
    expect(fs.readdirSync(root)).toEqual([]);
    expect(readUsageStoreCoverage(dir, now)).toEqual({ joinsLogs: false });
    expect(appLog).not.toHaveBeenCalled();
  });

  it('takes back what the marker says when a turn is missed while recording is off, for readers and restarts', () => {
    start();
    record({ recordId: 'r1' });
    recording = false;
    record({ recordId: 'r2' });
    expect(fs.readdirSync(dir)).toEqual(['usage-2026-12-22.jsonl']);
    expect(readUsageStoreCoverage(dir, now)).toEqual({ joinsLogs: false });
    recording = true;
    // On again, but nothing recorded yet.
    expect(readUsageStoreCoverage(dir, now)).toEqual({ joinsLogs: false });
    now += DAY;
    start();
    expect(tracking()).toEqual({ version: 1, since: '2026-12-23T10:00:00.000Z', resumed: true });
  });

  it('starts the unbroken record again at the next turn after a missed one', () => {
    start();
    recording = false;
    record({ recordId: 'r1' });
    recording = true;
    now += DAY;
    record({ recordId: 'r2' });
    expect(tracking()).toEqual({ version: 1, since: '2026-12-23T10:00:00.000Z', resumed: true });
  });

  it('notes a turn that could not be written', () => {
    start();
    fs.mkdirSync(path.join(dir, 'usage-2026-12-22.jsonl'));
    record({ recordId: 'r1' });
    expect(tracking()).toEqual({ version: 1, broken: true });
  });

  it('keeps the day readable when it is full: the turn past the limit is a break, not a larger file', () => {
    const file = path.join(dir, 'usage-2026-12-22.jsonl');
    start();
    record({ recordId: 'r1' });
    const lineBytes = fs.statSync(file).size;
    // Room for exactly one more.
    startUsageStore({ dir, recording: () => true, now: () => now, maxFileBytes: lineBytes * 2 });
    record({ recordId: 'r2' });
    expect(tracking()).toMatchObject({ since: '2026-12-22T10:00:00.000Z' });
    record({ recordId: 'r3' });
    record({ recordId: 'r4' });
    expect(lines('2026-12-22').map((l) => l.meta.recordId)).toEqual(['r1', 'r2']);
    expect(fs.statSync(file).size).toBe(lineBytes * 2);
    expect(tracking()).toEqual({ version: 1, broken: true });
    // The next day has room again.
    now += DAY;
    record({ recordId: 'r5' });
    expect(tracking()).toEqual({ version: 1, since: '2026-12-23T10:00:00.000Z', resumed: true });
  });

  it('counts the newline that closes a torn line toward the limit', () => {
    const file = path.join(dir, 'usage-2026-12-22.jsonl');
    start();
    record({ recordId: 'r1' });
    const lineBytes = fs.statSync(file).size;
    fs.writeFileSync(file, 'torn');
    startUsageStore({ dir, recording: () => true, now: () => now, maxFileBytes: lineBytes + 4 });
    record({ recordId: 'r2' });
    expect(fs.readFileSync(file, 'utf-8')).toBe('torn');
  });

  it.each([
    ['damaged', '{"version":1,"si'],
    ['from an unknown version', '{"version":2,"since":"2026-12-01T00:00:00.000Z"}'],
    ['without a version', '{"since":"2026-12-01T00:00:00.000Z"}'],
    ['with non-string since', '{"version":1,"since":12345}'],
    ['with unparseable since', '{"version":1,"since":"not-a-date"}'],
    ['with invalid resumed flag (false)', '{"version":1,"since":"2026-12-01T00:00:00.000Z","resumed":false}'],
    ['with invalid resumed flag (string)', '{"version":1,"since":"2026-12-01T00:00:00.000Z","resumed":"yes"}'],
    ['from the future', '{"version":1,"since":"2027-12-01T00:00:00.000Z"}'],
    ['oversized (> 4 KiB)', `${' '.repeat(4 * 1024 + 10)}{"version":1,"since":"2026-12-01T00:00:00.000Z"}`],
  ])('starts again after a break when the marker is %s', (_what, text) => {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'tracking.json'), text);
    expect(readUsageStoreCoverage(dir, now)).toEqual({ joinsLogs: false });
    start();
    expect(tracking()).toEqual({ version: 1, since: '2026-12-22T10:00:00.000Z', resumed: true });
  });

  it('trusts a marker at exact current time and reports joinsLogs=false for a resumed marker', () => {
    fs.mkdirSync(dir);
    const isoNow = new Date(now).toISOString();
    fs.writeFileSync(path.join(dir, 'tracking.json'), JSON.stringify({ version: 1, since: isoNow }));
    expect(readUsageStoreCoverage(dir, now)).toEqual({ startMs: now, joinsLogs: true });

    fs.writeFileSync(path.join(dir, 'tracking.json'), JSON.stringify({ version: 1, since: isoNow, resumed: true }));
    expect(readUsageStoreCoverage(dir, now)).toEqual({ startMs: now, joinsLogs: false });
  });

  it('treats missing marker as broken when any usage day file exists alongside other files', () => {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'not a usage file');
    fs.writeFileSync(path.join(dir, 'usage-2026-12-22.jsonl'), '');
    expect(readUsageStoreCoverage(dir, now)).toEqual({ joinsLogs: false });
  });

  it('treats unreadable tracking.json as broken even without day files', () => {
    fs.mkdirSync(dir);
    fs.mkdirSync(path.join(dir, 'tracking.json'));
    expect(readUsageStoreCoverage(dir, now)).toEqual({ joinsLogs: false });
  });

  it('starts again after a break when turns are there but the marker is gone', () => {
    start();
    record({ recordId: 'r1' });
    fs.rmSync(path.join(dir, 'tracking.json'));
    expect(readUsageStoreCoverage(dir, now)).toMatchObject({ joinsLogs: false });
    start();
    expect(tracking()).toMatchObject({ resumed: true });
  });

  it('does not read files past retention, even before they are removed', async () => {
    start();
    record({ recordId: 'r1' });
    expect(usageStoreFiles(dir, undefined, now + 730 * DAY)).toHaveLength(1);
    await setUsageRetentionDays(dir, 90, now);
    expect(usageStoreFiles(dir, undefined, now + 89 * DAY)).toHaveLength(1);
    expect(usageStoreFiles(dir, undefined, now + 90 * DAY)).toEqual([]);
  });

  it('removes old files daily while idle and with recording off', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      start();
      record({ recordId: 'r1' });
      recording = false;
      configureRetention();
      now += RETENTION_DAYS * DAY;
      vi.advanceTimersByTime(DAY);
      const file = path.join(dir, 'usage-2026-12-22.jsonl');
      await vi.waitFor(() => expect(fs.existsSync(file)).toBe(false));
    } finally {
      _resetUsageStoreForTesting();
      vi.useRealTimers();
    }
  });

  // Windows needs a privilege to make links, and has no permission bits.
  describe.skipIf(process.platform === 'win32')('links and permissions', () => {
    it('refuses a linked folder', async () => {
      const elsewhere = path.join(root, 'elsewhere');
      fs.mkdirSync(elsewhere, { mode: 0o755 });
      fs.writeFileSync(path.join(elsewhere, 'usage-2020-01-01.jsonl'), 'keep');
      fs.symlinkSync(elsewhere, dir);
      start();
      record({ recordId: 'r1' });
      await pruneUsageStore(dir, now);
      expect(fs.readdirSync(elsewhere)).toEqual(['usage-2020-01-01.jsonl']);
      expect(usageStoreFiles(dir, undefined, Date.parse('2020-01-02'))).toBeUndefined();
      expect(readUsageStoreCoverage(dir, now)).toEqual({ joinsLogs: false });
    });

    it('refuses linked files for writes, reads and removal, and replaces a linked marker', async () => {
      const target = path.join(root, 'target');
      fs.writeFileSync(target, '{"version":1,"since":"2026-12-01T00:00:00.000Z"}');
      fs.mkdirSync(dir);
      for (const name of ['tracking.json', 'usage-2026-12-22.jsonl', 'usage-2020-01-01.jsonl']) fs.symlinkSync(target, path.join(dir, name));
      const before = fs.readFileSync(target, 'utf-8');
      start();
      record({ recordId: 'r1' });
      await pruneUsageStore(dir, now);
      expect(fs.readFileSync(target, 'utf-8')).toBe(before);
      expect(fs.lstatSync(path.join(dir, 'tracking.json')).isFile()).toBe(true);
      expect(tracking()).toEqual({ version: 1, broken: true });
      expect(fs.readdirSync(dir)).toContain('usage-2020-01-01.jsonl');
      expect(() => openPlainFile(path.join(dir, 'usage-2026-12-22.jsonl'))).toThrow();
    });

    it('refuses a file with a second link, and leaves its permissions alone', () => {
      const target = path.join(root, 'target');
      fs.writeFileSync(target, 'theirs\n');
      fs.chmodSync(target, 0o644);
      fs.mkdirSync(dir);
      const file = path.join(dir, 'usage-2026-12-22.jsonl');
      fs.linkSync(target, file);
      start();
      record({ recordId: 'r1' });
      expect(fs.readFileSync(target, 'utf-8')).toBe('theirs\n');
      expect(fs.statSync(target).mode & 0o777).toBe(0o644);
      expect(tracking()).toEqual({ version: 1, broken: true });
      expect(() => openPlainFile(file)).toThrow();
    });

    it('leaves an expired file with a second link, and still removes the others', async () => {
      const target = path.join(root, 'target');
      fs.writeFileSync(target, 'theirs');
      fs.mkdirSync(dir);
      fs.linkSync(target, path.join(dir, 'usage-2020-01-01.jsonl'));
      configureRetention();
      fs.writeFileSync(path.join(dir, 'usage-2020-01-02.jsonl'), '');
      await pruneUsageStore(dir, now);
      expect(fs.readdirSync(dir).filter((name) => name.endsWith('.jsonl'))).toEqual(['usage-2020-01-01.jsonl']);
    });

    it('makes what it writes to private', () => {
      fs.mkdirSync(dir);
      fs.chmodSync(dir, 0o755);
      const file = path.join(dir, 'usage-2026-12-22.jsonl');
      fs.writeFileSync(file, '');
      fs.chmodSync(file, 0o644);
      start();
      record({ recordId: 'r1' });
      expect([dir, file, path.join(dir, 'tracking.json')].map((p) => fs.statSync(p).mode & 0o777)).toEqual([0o700, 0o600, 0o600]);
    });

    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('treats an unreadable folder (non-ENOENT readdir error) as broken coverage', () => {
      fs.mkdirSync(dir, { mode: 0o700 });
      fs.chmodSync(dir, 0o100);
      try {
        expect(readUsageStoreCoverage(dir, now)).toEqual({ joinsLogs: false });
      } finally {
        fs.chmodSync(dir, 0o700);
      }
    });
  });

  it('falls back to removing the marker when saving a break fails, and resets breakSaved after dropMarker', () => {
    start();
    // Make day file unwritable so keepTurn calls noteBreak.
    fs.mkdirSync(path.join(dir, 'usage-2026-12-22.jsonl'));
    record({ recordId: 'r1' });
    expect(tracking()).toEqual({ version: 1, broken: true });

    // A second failed write does not rewrite tracking.json while breakSaved is true.
    fs.writeFileSync(path.join(dir, 'tracking.json'), '{"version":1,"since":"2026-12-22T10:00:00.000Z"}\n');
    record({ recordId: 'r2' });
    expect(tracking()).toEqual({ version: 1, since: '2026-12-22T10:00:00.000Z' });

    // Turning recording off removes tracking.json and resets breakSaved so a later write failure persists broken again.
    recording = false;
    record({ recordId: 'r3' });
    expect(fs.existsSync(path.join(dir, 'tracking.json'))).toBe(false);
    recording = true;
    record({ recordId: 'r4' });
    expect(tracking()).toEqual({ version: 1, broken: true });

    // When saving the break marker itself fails (e.g. tracking.json is a directory), noteBreak warns and falls back to dropMarker (which also warns).
    fs.rmSync(path.join(dir, 'tracking.json'));
    fs.mkdirSync(path.join(dir, 'tracking.json'));
    recording = false;
    record({ recordId: 'r5' });
    vi.mocked(appLog).mockClear();
    recording = true;
    record({ recordId: 'r6' });
    const warnMsgs = vi.mocked(appLog).mock.calls.map((c) => c[2]);
    expect(warnMsgs).toContain('Could not note a break in the usage record');
    expect(warnMsgs).toContain('Could not remove the usage record marker');
  });

  it('defaults options.now to Date.now when omitted', () => {
    const before = Date.now();
    startUsageStore({ dir, recording: () => true });
    const after = Date.now();
    const sinceMs = Date.parse(tracking().since);
    expect(sinceMs).toBeGreaterThanOrEqual(before - 1_000);
    expect(sinceMs).toBeLessThanOrEqual(after + 1_000);
  });

  it('emits onUsageTurn only for string agentIds and supports unsubscribe', () => {
    const seen: string[] = [];
    const off = onUsageTurn((id) => seen.push(id));
    try {
      start();
      record({ recordId: 'r1', agentId: 'helper-a' });
      record({ recordId: 'r2' });
      record({ recordId: 'r3', agentId: 123 });
      recording = false;
      record({ recordId: 'r4', agentId: 'helper-b' });
      off();
      record({ recordId: 'r5', agentId: 'helper-c' });
      expect(seen).toEqual(['helper-a', 'helper-b']);
    } finally {
      off();
    }
  });

  it('returns empty list without warning when folder does not exist, and logs on non-ENOENT prune/list errors', async () => {
    expect(usageStoreFiles(dir, undefined, now)).toEqual([]);
    expect(appLog).not.toHaveBeenCalled();

    await pruneUsageStore(dir, now);
    expect(appLog).not.toHaveBeenCalled();

    // A regular file where the folder should be triggers non-ENOENT warnings for list and prune.
    fs.writeFileSync(dir, 'not a dir');
    expect(usageStoreFiles(dir, undefined, now)).toBeUndefined();
    expect(appLog).toHaveBeenCalledWith('core:usage', 'warn', 'Could not list the usage folder', expect.anything());

    vi.mocked(appLog).mockClear();
    await pruneUsageStore(dir, now);
    expect(appLog).toHaveBeenCalledWith('core:usage', 'warn', 'Could not remove old usage files', expect.anything());

    // An expired entry that is a directory (not a plain file) triggers per-file prune warning without stopping other removals.
    fs.rmSync(dir);
    fs.mkdirSync(dir);
    fs.mkdirSync(path.join(dir, 'usage-2020-01-01.jsonl'));
    configureRetention();
    fs.writeFileSync(path.join(dir, 'usage-2020-01-02.jsonl'), '');
    vi.mocked(appLog).mockClear();
    await pruneUsageStore(dir, now);
    expect(appLog).toHaveBeenCalledWith('core:usage', 'warn', 'Could not remove an old usage file', expect.anything());
    expect(fs.existsSync(path.join(dir, 'usage-2020-01-02.jsonl'))).toBe(false);
  });

  it('parses usageTurnTime strictly and prefers valid ISO meta.at over ts', () => {
    const tsIso = '2026-12-22T10:00:00.000Z';
    const metaAtIso = '2026-12-22T09:59:30.000Z';
    expect(usageTurnTime(null)).toBeUndefined();
    expect(usageTurnTime('string')).toBeUndefined();
    expect(usageTurnTime({ ts: tsIso, ns: 'other', msg: 'Usage turn', meta: {} })).toBeUndefined();
    expect(usageTurnTime({ ts: tsIso, ns: 'core:usage', msg: 'Other', meta: {} })).toBeUndefined();
    expect(usageTurnTime({ ts: tsIso, ns: 'core:usage', msg: 'Usage turn', meta: null })).toBeUndefined();
    expect(usageTurnTime({ ts: tsIso, ns: 'core:usage', msg: 'Usage turn', meta: 'nope' })).toBeUndefined();
    expect(usageTurnTime({ ts: 'not-a-date', ns: 'core:usage', msg: 'Usage turn', meta: {} })).toBeUndefined();

    expect(usageTurnTime({ ts: tsIso, ns: 'core:usage', msg: 'Usage turn', meta: {} })).toBe(Date.parse(tsIso));
    expect(usageTurnTime({ ts: tsIso, ns: 'core:usage', msg: 'Usage turn', meta: { at: metaAtIso } })).toBe(Date.parse(metaAtIso));
    expect(usageTurnTime({ ts: tsIso, ns: 'core:usage', msg: 'Usage turn', meta: { at: 'not-iso' } })).toBe(Date.parse(tsIso));
    expect(usageTurnTime({ ts: tsIso, ns: 'core:usage', msg: 'Usage turn', meta: { at: 12345 } })).toBe(Date.parse(tsIso));
  });

  it('readStoredUsage skips blank lines, emits null for corrupt/non-turn lines, and reports latest damagedDay', async () => {
    fs.mkdirSync(dir);
    const day1 = path.join(dir, 'usage-2026-12-20.jsonl');
    const day2 = path.join(dir, 'usage-2026-12-21.jsonl');
    const day3 = path.join(dir, 'usage-2026-12-22.jsonl');
    const valid1 = JSON.stringify({ ts: '2026-12-20T08:00:00.000Z', ns: 'core:usage', msg: 'Usage turn', meta: { recordId: 'd1-1' } });
    const valid2 = JSON.stringify({ ts: '2026-12-20T09:00:00.000Z', ns: 'core:usage', msg: 'Usage turn', meta: { recordId: 'd1-2' } });
    const notATurn = JSON.stringify({ ts: '2026-12-21T08:00:00.000Z', ns: 'core:usage', msg: 'Not a turn', meta: {} });
    const valid3 = JSON.stringify({ ts: '2026-12-22T08:00:00.000Z', ns: 'core:usage', msg: 'Usage turn', meta: { recordId: 'd3-1' } });

    // Clean day with blank line in the middle: both turns read, no damagedDay key at all.
    fs.writeFileSync(day1, `${valid1}\n\n${valid2}\n`);
    const cleanRecords: unknown[] = [];
    expect(await readStoredUsage([day1], (r) => cleanRecords.push(r))).toStrictEqual({});
    expect(cleanRecords).toHaveLength(2);

    // Day 2 has both a corrupt JSON line and a valid JSON non-turn line; day 3 is clean.
    fs.writeFileSync(day2, `{"broken\n${notATurn}\n`);
    fs.writeFileSync(day3, `${valid3}\n`);
    const mixedRecords: unknown[] = [];
    expect(await readStoredUsage([day1, day2, day3], (r) => mixedRecords.push(r))).toEqual({ damagedDay: '2026-12-21' });
    expect(mixedRecords.map((r) => (r ? (r as { meta: { recordId: string } }).meta.recordId : null))).toEqual(['d1-1', 'd1-2', null, null, 'd3-1']);

    // Unreadable file (directory at day3 path) marks day3 as the latest damagedDay while still reading earlier days.
    fs.rmSync(day3);
    fs.mkdirSync(day3);
    const afterMissing: unknown[] = [];
    expect(await readStoredUsage([day1, day2, day3], (r) => afterMissing.push(r))).toEqual({ damagedDay: '2026-12-22', unreadableDays: 1 });
    expect(afterMissing).toHaveLength(4);
  });

  it('never throws when it cannot write, names no path, and falls back to code="error" for non-errno failures', () => {
    fs.writeFileSync(dir, 'a file where the folder should be');
    start();
    expect(() => record({ recordId: 'r1' })).not.toThrow();
    expect(appLog).toHaveBeenCalled();
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain(root);

    vi.mocked(appLog).mockClear();
    startUsageStore({ dir: path.join(root, 'usage-err'), recording: () => { throw new Error('settings unavailable'); }, now: () => now });
    expect(appLog).toHaveBeenCalledWith('core:usage', 'warn', 'Could not start the usage record', { meta: { code: 'error' } });
  });

  it('follows the logging settings core:usage lines follow, and sits beside the log folder', () => {
    expect(usageRecordingAllowed({ enabled: true, namespaces: {}, minLogLevel: 'info' })).toBe(true);
    expect(usageRecordingAllowed({ enabled: true, minLogLevel: 'debug' })).toBe(true);
    expect(usageRecordingAllowed({})).toBe(true);
    expect(usageRecordingAllowed({ enabled: false })).toBe(false);
    expect(usageRecordingAllowed({ namespaces: { 'core:usage': false } })).toBe(false);
    expect(usageRecordingAllowed({ minLogLevel: 'warn' })).toBe(false);
    expect(usageStoreDir(path.join(root, 'logs'))).toBe(dir);
  });
});
