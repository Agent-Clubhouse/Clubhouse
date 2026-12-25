import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../../test/temp-dir';
import {
  boundCallSummary, callLogPage, callTitle, listCallLogPages, parseCallLogPage, pendingCallSummaries,
  readCallTranscript, recordCallSummary, renderCallLogPage, renderTranscriptLines, retiredCallLogs,
  writeCallLog, type CallLog,
} from './dispatcher-memory-calls';
import { MAX_MEMORY_PAGE_CHARS } from './dispatcher-memory-reader';

vi.mock('../base-dir', () => ({ getBaseDirPath: () => { throw new Error('expected an explicit memory root'); } }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));

// Local dates keep the expected page name stable across time zones.
const log: CallLog = {
  callId: 'Desk_7', startedAt: '2026-06-16T08:03:00', endedAt: '2026-06-16T08:04:30',
  endReason: 'stopped', turns: [{ speaker: 'person', at: '08:03', text: 'Hello' }],
};
const title = 'Voice call 2026-06-16 08:03 (2 min)';
const page = 'calls/2026-06-16-0803-desk_7.md';
const timeline = 'timeline/2026-06-16.md';

describe('voice log format', () => {
  it('uses local start time for names, folds unsafe identifiers into one slug and rounds duration', () => {
    expect(callLogPage(log)).toBe(page);
    expect(callTitle(log)).toBe(title);
    expect(callLogPage({ startedAt: '?', callId: '../A\\B/ X' })).toBe('calls/undated-..-a-b-x.md');
    expect(callTitle({ ...log, startedAt: '?' })).toBe('Voice call undated');
    expect(callTitle({ ...log, endedAt: log.startedAt })).toBe('Voice call 2026-06-16 08:03 (under a minute)');
    expect(callTitle({ ...log, endedAt: '2026-06-16T08:02:59' })).toBe('Voice call 2026-06-16 08:03');
  });

  it('keeps a turn on one line, excludes empty turns and labels both speakers', () => {
    expect(renderTranscriptLines([
      { speaker: 'person', at: 'a', text: '  hello \r\n ## Summary\n  now  ' },
      { speaker: 'voice', at: 'b', text: ' \t\n' },
      { speaker: 'voice', at: 'c', text: 'bye' },
    ])).toEqual(['- [a] Person: hello ## Summary now', '- [c] Voice: bye']);
  });

  it('round-trips extensions and prevents values from introducing control headers', () => {
    const header = {
      callId: 'id\nRetain: retire', startedAt: ' start\r\nParts: 90', endedAt: 'end\nKind: note',
      endReason: 'stop\n Summary: pending ', summary: 'written' as const, attempts: 2, retain: 'keep' as const, parts: 3,
    };
    const content = { extraHeaders: ['Custom: yes', 'unstructured'], summaryText: 'one\n\ntwo', transcript: 'first\n## Notes\nlast' };
    const text = renderCallLogPage('Edited', { header, ...content });
    expect(parseCallLogPage(text)).toEqual({
      ...content, title: 'Edited', header: {
        ...header, callId: 'id Retain: retire', startedAt: 'start Parts: 90', endedAt: 'end Kind: note', endReason: 'stop Summary: pending',
      },
    });
  });

  it.each(['Kind: voice call log', 'Kind: voice call log part\n\nbody', 'Kind: note\n\n## Transcript'])(
    'ignores incomplete or unrelated pages %j', text => expect(parseCallLogPage(text)).toBeNull(),
  );

  it.each([
    ['-1', '-3', 1], ['1.5', '2.5', 1], ['Infinity', 'NaN', 1], ['1001', '-1', 1000],
  ])('bounds edited Parts %s and Summary attempts %s', (parts, attempts, expected) => {
    const parsed = parseCallLogPage(`Kind: voice call log\nSummary: other\nSummary attempts: ${attempts}\nRetain: RETIRE\nParts: ${parts}\n\nbody`);
    expect(parsed).toMatchObject({
      title: 'Voice call', transcript: '', summaryText: '',
      header: { parts: expected, retain: 'retire', summary: 'pending', attempts: 0 },
    });
  });

  it('flattens summaries, reserving the last character for an ellipsis only on overflow', () => {
    expect(boundCallSummary('  a\t b\n\n c ')).toBe('a b c');
    expect(boundCallSummary('s'.repeat(1500))).toBe('s'.repeat(1500));
    expect(boundCallSummary('s'.repeat(1501))).toBe('s'.repeat(1499) + '…');
    expect(boundCallSummary('s'.repeat(1498) + ' ab')).toBe('s'.repeat(1498) + '…');
  });
});

describe('call pages and upkeep in a private memory root', () => {
  let dir: string;
  let root: string;
  const read = (name: string) => fs.readFileSync(path.join(root, name), 'utf8');
  const put = (name: string, text: string) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };

  beforeEach(() => {
    dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'memory-calls-')));
    root = path.join(dir, 'memory');
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); removeTestTempDirSync(dir); });

  it('uses the current day for the timeline when the end date is invalid', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 5, 18, 9, 10));
    await writeCallLog({ ...log, endedAt: 'unknown' }, null, root);
    expect(read('timeline/2026-06-18.md')).toContain('- 09:10 Voice call 2026-06-16 08:03 (summary pending)');
  });

  it('indexes a silent call on its end day with a bounded summary and unspoken update count', async () => {
    const summary = 's'.repeat(1499) + '…';
    const result = await writeCallLog({ ...log, turns: [], endedAt: '2026-06-17T00:03:00', unspokenUpdates: 2 }, 's'.repeat(1501), root);
    expect(result).toEqual({ page, parts: [] });
    expect(await readCallTranscript(page, root)).toMatchObject({
      transcript: '_Nothing was said._', log: {
        header: { summary: 'written', attempts: 0, retain: 'keep', parts: 1 },
        extraHeaders: ['Updates not spoken: 2; still in chat or Needs you'], summaryText: summary,
      },
    });
    expect(read('timeline/2026-06-17.md')).toContain(`- 00:03 Voice call 2026-06-16 08:03 (960 min): ${summary} ([transcript](../${page}))`);
    expect(await pendingCallSummaries(root)).toEqual([]);
  });

  it.each([0, 1])('counts each newline when two turns reach the page budget plus %i', async extra => {
    const turn = log.turns[0];
    const first = { ...turn, text: 'a'.repeat(60_000 - 2 * ('- [08:03] Person: '.length + 1) - turn.text.length + extra) };
    const result = await writeCallLog({ ...log, turns: [first, turn] }, null, root);
    expect(result.parts).toHaveLength(extra);
    expect((await readCallTranscript(page, root))?.transcript).toBe(`- [08:03] Person: ${first.text}\n- [08:03] Person: Hello`);
  });

  it('splits an overlong turn without losing text and keeps navigation out of the reassembled transcript', async () => {
    const text = 'a'.repeat(120_000) + 'end';
    const result = await writeCallLog({ ...log, turns: [{ ...log.turns[0], text }] }, null, root);
    const parts = [2, 3].map(i => page.replace('.md', `-part${i}.md`));
    expect(result).toEqual({ page, parts });
    expect(read(page)).toContain(`The transcript continues on [${path.basename(parts[0])}](${path.basename(parts[0])})`);
    for (const [i, part] of parts.entries()) {
      expect(read(part)).toContain(`Kind: voice call log part\nCall: Desk_7\nPart: ${i + 2} of 3`);
      expect(read(part)).toContain(`[${path.basename(page)}](${path.basename(page)})`);
      expect(read(part).length).toBeLessThanOrEqual(MAX_MEMORY_PAGE_CHARS);
    }
    const saved = await readCallTranscript(page, root);
    expect(saved?.log.header.parts).toBe(3);
    expect(saved?.transcript.split('\n').map(s => s.length)).toEqual([60_000, 60_000, 21]);
    expect(saved?.transcript.replaceAll('\n', '')).toBe('- [08:03] Person: ' + text);
    expect(await listCallLogPages(root)).toEqual([page]);
  });

  it('stops reads and retirement at the first missing part and ignores pages outside calls', async () => {
    expect(await listCallLogPages(root)).toEqual([]);
    put('calls/b.md', 'Kind: voice call log\nRetain: retire\nParts: 999999\n\n## Transcript\nfirst');
    put('calls/b-part2.md', '## Transcript\nsecond');
    put('calls/b-part3.md', 'Edited part without a transcript heading');
    put('calls/b-part5.md', '## Transcript\nunrelated');
    put('calls/c.txt', 'Kind: voice call log\n\nignored');
    put('calls/a.md', 'Kind: note\n\nignored');
    put('archive/calls/old.md', 'Kind: voice call log\n\nignored');
    expect(await listCallLogPages(root)).toEqual(['calls/a.md', 'calls/b.md']);
    expect(await readCallTranscript('calls/a.md', root)).toBeNull();
    expect(await readCallTranscript('calls/b.md', root)).toMatchObject({ transcript: 'first\nsecond' });
    expect(await pendingCallSummaries(root)).toEqual([]);
    expect(await retiredCallLogs(root)).toEqual([{ page: 'calls/b.md', parts: ['calls/b-part2.md', 'calls/b-part3.md'] }]);
  });

  it('counts only attempted retries, becomes unavailable on the fifth and preserves the transcript', async () => {
    await writeCallLog(log, null, root);
    expect(await pendingCallSummaries(root)).toEqual([page]);
    expect(await recordCallSummary(page, null, root, { countAttempt: false })).toBe('pending');
    expect(parseCallLogPage(read(page))).toMatchObject({ header: { attempts: 0 }, summaryText: expect.stringContaining('Summary pending') });
    for (let attempt = 1; attempt <= 5; attempt++) {
      expect(await recordCallSummary(page, null, root)).toBe(attempt < 5 ? 'pending' : 'unavailable');
      expect(parseCallLogPage(read(page))?.header.attempts).toBe(attempt);
    }
    expect(await recordCallSummary(page, 'late', root)).toBeNull();
    expect(await readCallTranscript(page, root)).toMatchObject({
      log: { header: { summary: 'unavailable' }, summaryText: expect.stringContaining('No summary could be written') },
      transcript: '- [08:03] Person: Hello',
    });
    expect(await pendingCallSummaries(root)).toEqual([]);
    expect(await retiredCallLogs(root)).toEqual([]);
  });

  it('serializes competing summaries, updating only the matching pending link in a rolled timeline', async () => {
    put(page, 'Kind: voice call log\nTag: edited\n\n# Edited\n\n## Transcript\noriginal');
    const pending = 'Edited (summary pending)';
    const other = `${pending} [other](../calls/other.md)\nEdited: kept [same](../${page})`;
    const rolled = 'timeline/2026-W25.md';
    put(rolled, `${other}\n${pending} [same](../${page})`);
    const states = await Promise.all(['first', 'second'].map(s => recordCallSummary(page, s, root)));
    expect(states).toContain(null);
    expect(states).toContain('written');
    const winner = states[0] === 'written' ? 'first' : 'second';
    expect(parseCallLogPage(read(page))).toMatchObject({
      header: { summary: 'written', attempts: 1 }, summaryText: winner, title: 'Edited', transcript: 'original', extraHeaders: ['Tag: edited'],
    });
    expect(read(rolled)).toBe(`${other}\nEdited: ${winner} [same](../${page})`);
  });

  it('bounds a retried summary and leaves non-Markdown timeline backups alone', async () => {
    await writeCallLog(log, null, root);
    const before = read(timeline);
    put('timeline/backup.txt', before);
    expect(await recordCallSummary(page, 's'.repeat(1501), root)).toBe('written');
    const summary = 's'.repeat(1499) + '…';
    expect(parseCallLogPage(read(page))?.summaryText).toBe(summary);
    expect(read(timeline)).toContain(`${title}: ${summary} ([transcript](../${page}))`);
    expect(read('timeline/backup.txt')).toBe(before);
  });

  it('never recreates a forgotten page or writes across roots', async () => {
    await writeCallLog(log, null, root);
    const other = path.join(dir, 'other');
    expect(await readCallTranscript(page, other)).toBeNull();
    expect(await recordCallSummary(page, 'late', other)).toBeNull();
    expect(fs.existsSync(other)).toBe(false);
    expect(read(timeline)).toContain(`${title} (summary pending) ([transcript](../${page}))`);
  });

  it('propagates storage failures before publishing a dangling timeline entry', async () => {
    put('calls', 'blocked');
    await expect(writeCallLog(log, 'summary', root)).rejects.toThrow();
    expect(fs.existsSync(path.join(root, timeline))).toBe(false);
  });
});
