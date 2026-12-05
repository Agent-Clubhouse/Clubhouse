import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';

vi.mock('./headless-manager', () => ({}));
const hooks = vi.hoisted(() => ({ afterLstat: null as null | (() => void) }));
vi.mock('fs/promises', async (original) => {
  const actual = await original<typeof import('fs/promises')>();
  const lstat = (async (...args: Parameters<typeof actual.lstat>) => { const checked = await actual.lstat(...args); hooks.afterLstat?.(); return checked; }) as typeof actual.lstat;
  return { ...actual, default: { ...actual, lstat }, lstat };
});

import { guardedRunRecordOpener, readRunTranscriptBody, RunTranscriptQueryError, RunTranscriptRefusedError, RunTranscriptTooLargeError, type RunTranscriptReaders } from './annex-run-transcript';
import { RUN_TRANSCRIPT_LIMITS } from '../../shared/remote-run-transcript';

function readers(overrides: Partial<RunTranscriptReaders> = {}): RunTranscriptReaders {
  return {
    readTranscript: vi.fn(async () => '{"type":"result"}\n'),
    getTranscriptInfo: vi.fn(async () => ({ totalEvents: 1, fileSizeBytes: 18 })),
    readTranscriptPage: vi.fn(async () => ({ events: [{ type: 'result' }], totalEvents: 1 })),
    readTranscriptFrom: vi.fn(async () => ({ events: [{ type: 'result' }], cursor: 18, skipped: 0, more: false, reset: false })),
    ...overrides,
  };
}
const q = (query: string) => new URLSearchParams(query);
const parse = async (query: string, r = readers(), id = 'quick_run_1') => JSON.parse(await readRunTranscriptBody(q(query), id, r));

describe('a headless run transcript for a controller (#4668)', () => {
  it('answers each op with the same reader the host\'s run views call, and its arguments', async () => {
    const r = readers();
    expect(await parse('op=full', r)).toEqual({ version: 1, op: 'full', result: '{"type":"result"}\n' });
    expect(await parse('op=info', r)).toEqual({ version: 1, op: 'info', result: { totalEvents: 1, fileSizeBytes: 18 } });
    expect(await parse('op=page&offset=5&limit=100', r)).toMatchObject({ op: 'page', result: { totalEvents: 1 } });
    expect(await parse('op=from&cursor=1024', r)).toMatchObject({ op: 'from', result: { cursor: 18 } });
    expect(r.readTranscript).toHaveBeenCalledWith('quick_run_1');
    expect(r.getTranscriptInfo).toHaveBeenCalledWith('quick_run_1');
    expect(r.readTranscriptPage).toHaveBeenCalledWith('quick_run_1', 5, 100);
    expect(r.readTranscriptFrom).toHaveBeenCalledWith('quick_run_1', 1024);
  });

  it('answers null for a run with no record, as the local readers do', async () => {
    const r = readers({ readTranscript: vi.fn(async () => null), getTranscriptInfo: vi.fn(async () => null) });
    expect(await parse('op=full', r)).toEqual({ version: 1, op: 'full', result: null });
    expect(await parse('op=info', r)).toEqual({ version: 1, op: 'info', result: null });
  });

  it.each([
    [''], ['op=delete'], ['op=full&op=info'], ['op=full&path=/etc/passwd'], ['op=page&offset=0'], ['op=page&limit=10'],
    ['op=page&offset=-1&limit=10'], ['op=page&offset=0&limit=0'], [`op=page&offset=0&limit=${RUN_TRANSCRIPT_LIMITS.maxPageEvents + 1}`],
    ['op=page&offset=1.5&limit=10'], ['op=from'], ['op=from&cursor=abc'], ['op=from&cursor=1&cursor=2'], ['op=info&cursor=1'],
  ])('refuses the query %j before reading anything', async (query) => {
    const r = readers();
    await expect(readRunTranscriptBody(q(query), 'quick_run_1', r)).rejects.toBeInstanceOf(RunTranscriptQueryError);
    for (const fn of Object.values(r)) expect(fn).not.toHaveBeenCalled();
  });

  it.each([['../secrets'], ['a/b'], ['run.jsonl'], [''], ['x'.repeat(129)], ['remote||m||a']])('refuses the run id %j: it would name a path, not a run', async (id) => {
    const r = readers();
    await expect(readRunTranscriptBody(q('op=full'), id, r)).rejects.toBeInstanceOf(RunTranscriptQueryError);
    expect(r.readTranscript).not.toHaveBeenCalled();
  });

  it('refuses a transcript over the response cap rather than cutting it short', async () => {
    const big = 'x'.repeat(RUN_TRANSCRIPT_LIMITS.maxResponseBytes);
    await expect(readRunTranscriptBody(q('op=full'), 'quick_run_1', readers({ readTranscript: vi.fn(async () => big) }))).rejects.toBeInstanceOf(RunTranscriptTooLargeError);
  });
});

describe('the guarded run record opener, on a real filesystem (#4668)', () => {
  let dir: string; let logs: string; let outside: string;
  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'run-open-')));
    logs = path.join(dir, 'agent-logs'); outside = path.join(dir, 'outside.jsonl');
    fs.mkdirSync(logs); fs.writeFileSync(outside, 'OUTSIDE\n');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const attempt = async (logsDir: string, file: string) => {
    const refused = vi.fn();
    const open = guardedRunRecordOpener(logsDir, refused);
    try { const fh = await open(file); const text = await fh.readFile('utf8'); await fh.close(); return { text, refused: refused.mock.calls.length }; }
    catch (error) { return { error, refused: refused.mock.calls.length }; }
  };

  it('opens a plain record, also through a linked records folder, by its canonical path', async () => {
    fs.writeFileSync(path.join(logs, 'run_1.jsonl'), 'OWN\n');
    expect(await attempt(logs, path.join(logs, 'run_1.jsonl'))).toEqual({ text: 'OWN\n', refused: 0 });
    if (process.platform === 'win32') return; // symlinks need privileges on Windows runners
    const alias = path.join(dir, 'alias');
    fs.symlinkSync(logs, alias);
    expect(await attempt(alias, path.join(alias, 'run_1.jsonl'))).toEqual({ text: 'OWN\n', refused: 0 });
  });

  it('answers a missing record as no record, not a refusal', async () => {
    expect(await attempt(logs, path.join(logs, 'run_1.jsonl'))).toMatchObject({ error: expect.objectContaining({ code: 'ENOENT' }), refused: 0 });
  });

  // Symlinks need privileges and FIFOs don't exist on Windows runners; the hard link and folder cases run everywhere.
  it.each([
    ...(process.platform === 'win32' ? [] : [['a link to an outside file', (record: string) => fs.symlinkSync(outside, record)] as const]),
    ['a hard link to an outside file', (record: string) => fs.linkSync(outside, record)] as const,
    ['a folder', (record: string) => fs.mkdirSync(record)] as const,
    ...(process.platform === 'win32' ? [] : [['a FIFO', (record: string) => execFileSync('mkfifo', [record])] as const]),
  ])('refuses %s in the record\'s place', async (_label, make) => {
    const record = path.join(logs, 'run_1.jsonl');
    make(record);
    const result = await attempt(logs, record);
    expect(result.error).toBeInstanceOf(RunTranscriptRefusedError);
    expect(result.refused).toBe(1);
    expect(JSON.stringify(result)).not.toContain('OUTSIDE');
  });

  it('refuses a path outside the records folder or a name that is not a run record', async () => {
    for (const file of [outside, path.join(logs, '..', 'outside.jsonl'), path.join(logs, 'run_1.txt'), path.join(logs, 'sub', 'run_1.jsonl')]) {
      const result = await attempt(logs, file);
      expect(result.error, file).toBeInstanceOf(RunTranscriptRefusedError);
    }
  });

  it('refuses a record swapped for another file after it was checked: the descriptor must be the file checked', async () => {
    const record = path.join(logs, 'run_1.jsonl');
    fs.writeFileSync(record, 'OWN\n');
    // A plain file, not a link: only the identity check can tell it from the one checked.
    // Copied first, then renamed over: the checked file is still allocated, so the copy can't reuse its inode.
    hooks.afterLstat = () => { hooks.afterLstat = null; const copy = path.join(logs, 'swap.tmp'); fs.copyFileSync(outside, copy); fs.renameSync(copy, record); };
    try {
      const result = await attempt(logs, record);
      expect(result.error).toBeInstanceOf(RunTranscriptRefusedError);
      expect(JSON.stringify(result)).not.toContain('OUTSIDE');
    } finally { hooks.afterLstat = null; }
  });
});
