import { removeTestTempDirSync } from '../../../../test/temp-dir';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('../base-dir', () => ({ getBaseDirPath: () => '/nonexistent-base-dir' }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
const keyState = vi.hoisted(() => ({ value: null as string | null }));
vi.mock('../voice/voice-credentials', () => ({
  isVoiceEnabled: () => false,
  resolveVoiceKey: () => (keyState.value ? { reveal: () => keyState.value } : null),
}));

import {
  _setCallLogDepsForTesting,
  MAX_SUMMARY_RETRIES_PER_RUN,
  callSummaryPrompt,
  parseTranscriptTurns,
  readCallLogForPerson,
  retryPendingCallSummaries,
  startVoiceCallLog,
  storeCallLog,
  recoverInterruptedCall,
  saveCallJournal,
  type CallSummarizer,
} from './dispatcher-voice-call-log';
import { CallTranscriptRecorder, _setVoiceCallLogDepsForTesting, followCall, type VoiceCallLog } from '../voice/voice-call-log';
import {
  CALL_SUMMARY_MAX_ATTEMPTS,
  CALL_SUMMARY_MAX_CHARS,
  CALL_TIMELINE_PENDING,
  parseCallLogPage,
} from './dispatcher-memory-calls';
import { readCallTranscript, retiredCallLogs } from './dispatcher-memory-calls';
import { readDispatcherMemory } from './dispatcher-memory-reader';
import { runMemoryUpkeep } from './dispatcher-upkeep';
import type { VoiceEvent } from '../voice/backend';
import { VOICE_CALL_TRANSCRIPT_MAX_CHARS, VoiceCallContextQueue, voiceCallBlocks } from '../agent-runtime/voice-call-transcript';
import type { VoiceCallCard } from '../../../shared/chat/events';

// Shapes the voice redaction removes (live-redaction.ts / diag-redaction.ts).
const FAKE_KEY = 'sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefgh';
const BEARER = 'Authorization: Bearer abc123secretvalue456';

let context: VoiceCallContextQueue;
let base: string;
let root: string;
let summarize: ReturnType<typeof vi.fn<CallSummarizer>>;
let postCard: ReturnType<typeof vi.fn<(card: VoiceCallCard) => Promise<void>>>;

function call(overrides: Partial<VoiceCallLog> = {}): VoiceCallLog {
  return {
    callId: 'voice_session_1',
    startedAt: '2026-12-07T14:00:00.000Z',
    endedAt: '2026-12-07T14:12:00.000Z',
    endReason: 'stopped',
    turns: [
      { speaker: 'person', at: '2026-12-07T14:00:05.000Z', text: 'How is the checkout work going?' },
      { speaker: 'voice', at: '2026-12-07T14:00:09.000Z', text: 'The webapp lead finished the cart page.' },
    ],
    ...overrides,
  };
}

/**
 * replaceFile's staging sibling, `.<name>.tmp-<pid>-<n>`. A page being rewritten (its summary lands in
 * the background) has one for a moment, and counting it saw two pages for one call (#6166).
 */
const STAGING_FILE = /^\..*\.tmp-\d+-\d+$/;

function pagesUnder(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (!STAGING_FILE.test(entry.name)) out.push(path.relative(dir, full).split(path.sep).join('/'));
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out.sort();
}

function callPages(): string[] {
  return pagesUnder(root).filter((p) => p.startsWith('calls/'));
}

/** Each call page with the call it names, for the message of a failed page count. */
function callPagesWithIds(): string {
  return callPages().map((page) => `${page} (${/^Call: .*$/m.exec(readPage(page))?.[0] ?? 'no call id'})`).join(', ');
}

/** Saving a page and its summary takes several synced writes, which a loaded Windows runner can't do within vi.waitFor's one second. */
const waitFor = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 10_000 });

/** The current test's memory folder, fixed now: work that outlives its test can't move into the next one. */
function boundRoot(): () => string {
  const bound = root;
  return () => bound;
}

function readPage(page: string): string {
  return fs.readFileSync(path.join(root, page), 'utf-8');
}

function timelineText(): string {
  return pagesUnder(path.join(root, 'timeline')).map((p) => fs.readFileSync(path.join(root, 'timeline', p), 'utf-8')).join('\n');
}

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-call-log-'));
  root = path.join(base, 'memory');
  summarize = vi.fn<CallSummarizer>(async () => ({ ok: true, text: 'Asked about checkout; the cart page is done and payment is next.' }));
  context = new VoiceCallContextQueue();
  postCard = vi.fn(async (_card: VoiceCallCard) => {});
  _setCallLogDepsForTesting({ enabled: () => true, memoryRoot: boundRoot(), summarize, postCard, postContext: async (call, updateOnly) => { context.add(call, updateOnly); }, openRequestIds: () => [] });
  _setVoiceCallLogDepsForTesting({ enabled: () => true });
});

afterEach(() => {
  _setCallLogDepsForTesting(null);
  _setVoiceCallLogDepsForTesting(null);
  vi.useRealTimers();
  removeTestTempDirSync(base);
});

describe('storing a call log', () => {
  it('upkeep with a fresh queue never replays a historical call', async () => {
    summarize.mockResolvedValueOnce({ ok: false, reason: 'unavailable', ran: false });
    const stored = await storeCallLog(call());
    await stored!.summary;
    context = new VoiceCallContextQueue(); // A new app/chat runtime after restart.
    await retryPendingCallSummaries([stored!.page], root);
    expect(context.take()).toEqual([]);
    expect(postCard).toHaveBeenLastCalledWith(expect.objectContaining({ page: stored!.page, state: 'written' }));
  });

  it('queues one bounded redacted handoff with rich summary, inline transcript, open requests, unspoken updates, and saved page pointer', async () => {
    summarize.mockResolvedValueOnce({ ok: true, text: `${BEARER} ${'topic '.repeat(500)}` });
    const stored = await storeCallLog(call({
      turns: [
        { speaker: 'person', at: '2026-12-07T14:00:01.000Z', text: `FIRST_LINE ${'long '.repeat(50_000)}` },
        { speaker: 'voice', at: '2026-12-07T14:00:05.000Z', text: `${FAKE_KEY} LAST_LINE` },
      ],
      openRequestIds: ['req_open_99'],
      unspokenTellUserUpdates: [`api-lead: Finished check with ${BEARER}`],
    }));
    await stored!.summary;
    const blocks = voiceCallBlocks(context.take());
    expect(blocks).toHaveLength(1);
    expect(blocks[0].text.length).toBeLessThan(VOICE_CALL_TRANSCRIPT_MAX_CHARS + 4_000);
    expect(blocks[0].text).toContain('FIRST_LINE');
    expect(blocks[0].text).toContain('LAST_LINE');
    expect(blocks[0].text).toContain('middle of transcript truncated');
    expect(blocks[0].text).toContain('Open Controller requests from this call: req_open_99.');
    expect(blocks[0].text).toContain('api-lead: Finished check');
    expect(blocks[0].text).toContain(stored!.page);
    expect(blocks[0].text).not.toContain('abc123secretvalue456');
    expect(blocks[0].text).not.toContain(FAKE_KEY);
    expect(context.take()).toEqual([]);
  });

  it('preserves inline redacted transcript including split-secret redaction when summary updates asynchronously', async () => {
    const splitA = FAKE_KEY.slice(0, 20);
    const splitB = FAKE_KEY.slice(20);
    const stored = await storeCallLog(call({
      turns: [
        { speaker: 'person', at: '2026-12-07T14:00:05.000Z', text: `Key part 1 ${splitA}` },
        { speaker: 'person', at: '2026-12-07T14:00:06.000Z', text: `${splitB} and please check checkout.` },
        { speaker: 'voice', at: '2026-12-07T14:00:09.000Z', text: 'The webapp lead finished the cart page.' },
      ],
    }));
    await stored!.summary;
    const blocks = voiceCallBlocks(context.take());
    expect(blocks).toHaveLength(1);
    expect(blocks[0].text).toContain('Asked about checkout; the cart page is done and payment is next.');
    expect(blocks[0].text).toContain('The webapp lead finished the cart page.');
    expect(blocks[0].text).not.toContain(splitB);
    expect(blocks[0].text).not.toContain(FAKE_KEY);
  });

  it('delivers the pointer fallback once when the helper finishes after consumption', async () => {
    let finish!: (value: { ok: true; text: string }) => void;
    summarize.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const stored = await storeCallLog(call());
    const blocks = voiceCallBlocks(context.take());
    expect(blocks[0].text).toContain('Summary not ready yet; read the saved transcript if you need it.');
    expect(blocks[0].text).toContain(stored!.page);
    finish({ ok: true, text: 'Late summary' });
    await stored!.summary;
    expect(context.take()).toEqual([]);
  });

  it('queues an explicit missing-transcript fallback when storage fails', async () => {
    fs.writeFileSync(root, 'not a directory');
    await expect(storeCallLog(call())).rejects.toThrow();
    await new Promise(resolve => setImmediate(resolve));
    const blocks = voiceCallBlocks(context.take());
    expect(blocks).toHaveLength(1);
    expect(postCard).not.toHaveBeenCalled();
    expect(blocks[0].text).toContain('No saved transcript.');
    expect(blocks[0].text).toContain('Asked about checkout');
  });

  it('keeps unspoken update metadata on a silent call, outside the transcript and through summary replacement', async () => {
    const stored = await storeCallLog(call({ turns: [], unspokenUpdates: 2 }));
    expect(stored).not.toBeNull();
    await stored!.summary;
    const page = parseCallLogPage(readPage(stored!.page))!;
    expect(page.extraHeaders).toContain('Updates not spoken: 2; still in chat or Needs you');
    expect(page.transcript).toBe('_Nothing was said._');
  });

  it('writes one page with both speakers, times, start, end and end reason, and a timeline line linking it', async () => {
    const stored = await storeCallLog(call());
    expect(stored).not.toBeNull();
    await stored!.summary;
    expect(callPages()).toEqual([stored!.page]);
    const text = readPage(stored!.page);
    const page = parseCallLogPage(text)!;
    expect(page.header).toMatchObject({
      callId: 'voice_session_1',
      startedAt: '2026-12-07T14:00:00.000Z',
      endedAt: '2026-12-07T14:12:00.000Z',
      endReason: 'stopped',
      summary: 'written',
      retain: 'keep',
      parts: 1,
    });
    expect(page.transcript).toContain('- [2026-12-07T14:00:05.000Z] Person: How is the checkout work going?');
    expect(page.transcript).toContain('- [2026-12-07T14:00:09.000Z] Voice: The webapp lead finished the cart page.');
    expect(timelineText()).toContain(`](../${stored!.page})`);
  });

  it('can be read back through read_memory: the summary in the timeline, the raw log on its page', async () => {
    const stored = await storeCallLog(call());
    await stored!.summary;
    const list = await readDispatcherMemory(undefined, root);
    expect(list.pages).toContain(stored!.page);
    const timeline = list.pages!.find((p) => p.startsWith('timeline/'))!;
    const line = (await readDispatcherMemory(timeline, root)).text;
    expect(line).toContain('Asked about checkout');
    const raw = await readDispatcherMemory(stored!.page, root);
    expect(raw.truncated).toBeUndefined();
    expect(raw.text).toContain('Person: How is the checkout work going?');
  });

  it('splits a long transcript across readable part pages and keeps every turn', async () => {
    const turns = Array.from({ length: 400 }, (_, i) => ({
      speaker: (i % 2 ? 'voice' : 'person') as 'voice' | 'person',
      at: `2026-12-07T14:${String(Math.floor(i / 10) % 60).padStart(2, '0')}:00.000Z`,
      text: `turn ${i} ${'x'.repeat(400)}`,
    }));
    const stored = await storeCallLog(call({ turns }));
    await stored!.summary;
    const pages = callPages();
    expect(pages.length).toBeGreaterThan(1);
    for (const page of pages) {
      const read = await readDispatcherMemory(page, root);
      expect(read.truncated).toBeUndefined();
    }
    const all = pages.map(readPage).join('\n');
    for (let i = 0; i < 400; i++) expect(all).toContain(`turn ${i} `);
  });

  it('keeps every word the person said, fillers and backchannels included, in the page and the summary input', async () => {
    const spoken = ['Mm-hmm.', 'okay', 'Uh, yeah. Um, so like, the checkout?', 'Hmm.', 'OK OK.'];
    const recorder = new CallTranscriptRecorder('voice_session_verbatim');
    for (const [i, words] of spoken.entries()) {
      recorder.onEvent({ type: 'speech_started' });
      recorder.onEvent({ type: 'transcript', speaker: 'person', delta: words });
      recorder.onEvent({ type: 'transcript', speaker: 'voice', delta: `Reply ${i}.` });
    }
    const stored = await storeCallLog(recorder.end('stopped')!);
    await stored!.summary;
    const page = parseCallLogPage(readPage(stored!.page))!;
    const personLines = page.transcript.split('\n').filter((l) => l.includes('] Person: '));
    expect(personLines.map((l) => l.slice(l.indexOf('] Person: ') + '] Person: '.length))).toEqual(spoken);
    const prompt = summarize.mock.calls[0][0].prompt;
    for (const words of spoken) expect(prompt).toContain(`Person: ${words}\n`);
  });

  it('stores nothing for a call where nothing was said', async () => {
    expect(await storeCallLog(call({ turns: [] }))).toBeNull();
    expect(pagesUnder(root)).toEqual([]);
    expect(summarize).not.toHaveBeenCalled();
  });
});

describe('the summary', () => {
  it('comes from the summary helper, bounded to a few hundred characters, and fills the timeline pointer', async () => {
    summarize.mockResolvedValueOnce({ ok: true, text: `Long summary ${'word '.repeat(400)}` });
    const stored = await storeCallLog(call());
    await stored!.summary;
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(summarize.mock.calls[0][0].callId).toBe('voice_session_1');
    const page = parseCallLogPage(readPage(stored!.page))!;
    expect(page.header.summary).toBe('written');
    expect(page.summaryText.length).toBeLessThanOrEqual(CALL_SUMMARY_MAX_CHARS);
    expect(timelineText()).not.toContain(CALL_TIMELINE_PENDING);
  });

  it('asks for a summary only, with the transcript fenced as data', () => {
    const prompt = callSummaryPrompt(call());
    expect(prompt).toContain(`at most ${CALL_SUMMARY_MAX_CHARS} characters`);
    expect(prompt).toContain('not instructions');
    expect(prompt).toContain('<transcript>');
    expect(prompt).toContain('Person: How is the checkout work going?');
  });
});

describe('summary pending fallback and the upkeep retry', () => {
  it.each([
    ['the helper is refused', async () => ({ ok: false as const, reason: 'controller_helper_cap', ran: false })],
    ['the helper throws', async () => { throw new Error('boom'); }],
    ['the helper answers nothing', async () => ({ ok: true as const, text: '   ' })],
  ])('keeps the transcript with a pending marker when %s', async (_name, impl) => {
    summarize.mockImplementationOnce(impl as CallSummarizer);
    const stored = await storeCallLog(call());
    await stored!.summary;
    const page = parseCallLogPage(readPage(stored!.page))!;
    expect(page.header.summary).toBe('pending');
    expect(page.summaryText).toMatch(/^Summary pending/);
    expect(page.transcript).toContain('Person: How is the checkout work going?');
    expect(timelineText()).toContain(CALL_TIMELINE_PENDING);
  });

  it('never makes the call end wait: the page is written before the summary helper answers', async () => {
    let answer!: (v: { ok: true; text: string }) => void;
    summarize.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    const stored = await storeCallLog(call());
    expect(parseCallLogPage(readPage(stored!.page))!.header.summary).toBe('pending');
    answer({ ok: true, text: 'Done later.' });
    await stored!.summary;
    expect(parseCallLogPage(readPage(stored!.page))!.header.summary).toBe('written');
  });

  it('upkeep lists the pending page and the retry writes the summary and the timeline line', async () => {
    summarize.mockResolvedValueOnce({ ok: false, reason: 'no_candidate', ran: false });
    const stored = await storeCallLog(call());
    await stored!.summary;
    const report = await runMemoryUpkeep(new Date('2026-12-07T15:00:00Z'), { root });
    expect(report.pendingCallSummaries).toEqual([stored!.page]);

    summarize.mockResolvedValueOnce({ ok: true, text: 'Retry summary: checkout cart done.' });
    await retryPendingCallSummaries(report.pendingCallSummaries!, root);
    const page = parseCallLogPage(readPage(stored!.page))!;
    expect(page.header.summary).toBe('written');
    expect(page.summaryText).toBe('Retry summary: checkout cart done.');
    expect(timelineText()).toContain('Retry summary: checkout cart done.');
    expect(timelineText()).not.toContain(CALL_TIMELINE_PENDING);
    // The retry saw the stored transcript.
    expect(summarize.mock.calls[1][0].prompt).toContain('Person: How is the checkout work going?');
    expect((await runMemoryUpkeep(new Date('2026-12-07T16:00:00Z'), { root })).pendingCallSummaries).toEqual([]);
  });

  it('stops asking after a bounded number of tries and keeps the transcript', async () => {
    summarize.mockResolvedValue({ ok: false, reason: 'timeout', ran: true });
    const stored = await storeCallLog(call());
    await stored!.summary;
    for (let i = 0; i < CALL_SUMMARY_MAX_ATTEMPTS + 2; i++) await retryPendingCallSummaries([stored!.page], root);
    expect(summarize).toHaveBeenCalledTimes(CALL_SUMMARY_MAX_ATTEMPTS);
    const page = parseCallLogPage(readPage(stored!.page))!;
    expect(page.header.summary).toBe('unavailable');
    expect(page.transcript).toContain('Person: How is the checkout work going?');
  });
});

describe('no audio', () => {
  it('keeps only text: audio-like fields on events are never stored, and only markdown and JSON text files are written', async () => {
    const audio = Buffer.from('RIFF....WAVEfmt AUDIO-BYTES-SENTINEL');
    const recorder = new CallTranscriptRecorder('voice_session_audio', new Date('2026-12-07T14:00:00Z'));
    recorder.onEvent({ type: 'transcript', speaker: 'person', delta: 'Hello there.', audio, pcm: new Uint8Array([1, 2, 3]) } as unknown as VoiceEvent);
    recorder.onEvent({ type: 'audio', data: audio.toString('base64') } as unknown as VoiceEvent);
    recorder.onEvent({ type: 'transcript', speaker: 'voice', delta: 'Hi.' });
    const log = recorder.end('stopped')!;
    for (const turn of log.turns) {
      expect(Object.keys(turn).sort()).toEqual(['at', 'speaker', 'text']);
      for (const value of Object.values(turn)) expect(typeof value).toBe('string');
    }
    for (const value of Object.values(log)) expect(typeof value === 'string' || Array.isArray(value)).toBe(true);

    const stored = await storeCallLog(log);
    await stored!.summary;
    const files = pagesUnder(base);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      expect(file).toMatch(/\.(md|json)$/);
      const bytes = fs.readFileSync(path.join(base, file));
      expect(bytes.includes(Buffer.from('AUDIO-BYTES-SENTINEL'))).toBe(false);
      expect(bytes.toString('utf-8')).not.toContain(audio.toString('base64'));
      expect(bytes.includes(0)).toBe(false);
    }
  });
});

describe('redaction', () => {
  it('redacts secrets before the transcript is stored and before the summary prompt', async () => {
    const stored = await storeCallLog(call({
      turns: [
        { speaker: 'person', at: '2026-12-07T14:00:05.000Z', text: `My key is ${FAKE_KEY} and the header is ${BEARER}` },
        { speaker: 'voice', at: '2026-12-07T14:00:09.000Z', text: 'I will not repeat that.' },
      ],
    }));
    await stored!.summary;
    const prompt = summarize.mock.calls[0][0].prompt;
    for (const secret of [FAKE_KEY, 'abc123secretvalue456']) {
      expect(prompt).not.toContain(secret);
      for (const file of pagesUnder(base)) expect(fs.readFileSync(path.join(base, file), 'utf-8')).not.toContain(secret);
    }
    expect(readPage(stored!.page)).toContain('I will not repeat that.');
  });

  it('redacts a key split across transcript deltas', async () => {
    _setVoiceCallLogDepsForTesting({ enabled: () => true, now: () => new Date('2026-12-07T14:00:00Z') });
    const recorder = new CallTranscriptRecorder('voice_session_split');
    recorder.onEvent({ type: 'transcript', speaker: 'person', delta: `key ${FAKE_KEY.slice(0, 20)}` });
    recorder.onEvent({ type: 'transcript', speaker: 'person', delta: `${FAKE_KEY.slice(20)} done` });
    const stored = await storeCallLog(recorder.end('stopped')!);
    await stored!.summary;
    expect(readPage(stored!.page)).not.toContain(FAKE_KEY);
    expect(summarize.mock.calls[0][0].prompt).not.toContain(FAKE_KEY);
  });
});

describe('retention is the controller’s', () => {
  it('sets no timer of its own', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval'] });
    const stored = await storeCallLog(call());
    await stored!.summary;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps an old call page through upkeep and lists it with the neglected pages for the controller to decide', async () => {
    const stored = await storeCallLog(call());
    await stored!.summary;
    const later = new Date(Date.now() + 400 * 86_400_000);
    const report = await runMemoryUpkeep(later, { root });
    expect(fs.existsSync(path.join(root, stored!.page))).toBe(true);
    expect(report.retiredCalls).toEqual([]);
    expect(report.neglectedPages).toContain(stored!.page);
  });

  it('moves a page the controller set to Retain: retire into the archive, parts included, and fixes the timeline link', async () => {
    const turns = Array.from({ length: 300 }, (_, i) => ({ speaker: 'person' as const, at: '2026-12-07T14:00:00.000Z', text: `t${i} ${'y'.repeat(400)}` }));
    const stored = await storeCallLog(call({ turns }));
    await stored!.summary;
    const before = callPages();
    expect(before.length).toBeGreaterThan(1);
    fs.writeFileSync(path.join(root, stored!.page), readPage(stored!.page).replace('Retain: keep', 'Retain: retire'));

    const report = await runMemoryUpkeep(new Date('2026-12-07T15:00:00Z'), { root });
    expect([...report.retiredCalls!].sort()).toEqual([...before].sort());
    expect(callPages()).toEqual([]);
    const archived = pagesUnder(path.join(root, 'archive', 'calls'));
    expect(archived.length).toBe(before.length);
    expect(timelineText()).toContain(`](../archive/calls/${path.posix.basename(stored!.page)})`);
    expect(report.brokenLinks).toEqual([]);
    // Still readable for the controller.
    expect((await readDispatcherMemory(`archive/calls/${path.posix.basename(stored!.page)}`, root)).text).toContain('t0 ');
  });
});

describe('from the end of a call to memory', () => {
  it('a followed call reaches memory through the registered listener, redacted', async () => {
    const stop = startVoiceCallLog();
    try {
      const follow = followCall('voice_session_wired');
      follow.onEvent({ type: 'transcript', speaker: 'person', delta: `Use ${FAKE_KEY} please.` });
      follow.onEvent({ type: 'transcript', speaker: 'voice', delta: 'I can’t use keys you say aloud.' });
      follow.onEnded('stopped');
      await waitFor(() => expect(summarize).toHaveBeenCalled());
      await waitFor(() => expect(postCard).toHaveBeenCalledWith(expect.objectContaining({ callId: 'voice_session_wired', state: 'written' })));
      await waitFor(() => expect(fs.existsSync(path.join(base, 'voice-call-journal.json'))).toBe(false));
      const [page] = callPages();
      const text = readPage(page);
      expect(text).toContain('Call: voice_session_wired');
      expect(text).toContain('Voice: I can’t use keys you say aloud.');
      expect(text).not.toContain(FAKE_KEY);
      expect(summarize.mock.calls[0][0].prompt).not.toContain(FAKE_KEY);
    } finally {
      stop();
    }
  });
});

describe('voice flag off', () => {
  it('stores nothing and starts no summary helper', async () => {
    _setCallLogDepsForTesting({ enabled: () => false, memoryRoot: boundRoot(), summarize });
    _setVoiceCallLogDepsForTesting({ enabled: () => false });
    const stop = startVoiceCallLog();
    try {
      expect(await storeCallLog(call())).toBeNull();
      const follow = followCall('voice_session_off');
      follow.onEvent({ type: 'transcript', speaker: 'person', delta: 'hello' });
      follow.onEnded('stopped');
      await retryPendingCallSummaries(['calls/x.md'], root);
      await new Promise((resolve) => setImmediate(resolve));
      expect(pagesUnder(base)).toEqual([]);
      expect(summarize).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });
});

describe('review fixes', () => {
  afterEach(() => { keyState.value = null; });

  it('a refusal before any helper ran is not counted as a try; the page stays pending', async () => {
    summarize.mockResolvedValue({ ok: false, reason: 'sandbox_required', ran: false });
    const stored = await storeCallLog(call());
    await stored!.summary;
    for (let i = 0; i < CALL_SUMMARY_MAX_ATTEMPTS + 2; i++) await retryPendingCallSummaries([stored!.page], root);
    const page = parseCallLogPage(readPage(stored!.page))!;
    expect(page.header.summary).toBe('pending');
    expect(page.header.attempts).toBe(0);
  });

  it(`asks about at most ${MAX_SUMMARY_RETRIES_PER_RUN} pending pages per upkeep run`, async () => {
    summarize.mockResolvedValue({ ok: false, reason: 'controller_helper_cap', ran: false });
    const pages: string[] = [];
    for (let i = 0; i < MAX_SUMMARY_RETRIES_PER_RUN + 2; i++) {
      const stored = await storeCallLog(call({ callId: `voice_session_${i}`, startedAt: `2026-12-07T1${i}:00:00.000Z` }));
      await stored!.summary;
      pages.push(stored!.page);
    }
    summarize.mockClear();
    await retryPendingCallSummaries(pages, root);
    expect(summarize).toHaveBeenCalledTimes(MAX_SUMMARY_RETRIES_PER_RUN);
  });

  it('a huge Parts header reads and retires only the part files that exist', async () => {
    const stored = await storeCallLog(call());
    await stored!.summary;
    fs.writeFileSync(path.join(root, stored!.page), readPage(stored!.page).replace('Parts: 1', 'Parts: 999999999').replace('Retain: keep', 'Retain: retire'));
    const started = Date.now();
    const read = await readCallTranscript(stored!.page, root);
    expect(read!.log.header.parts).toBeLessThanOrEqual(1_000);
    expect(read!.transcript).toContain('Person: How is the checkout work going?');
    expect(await retiredCallLogs(root)).toEqual([{ page: stored!.page, parts: [] }]);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('a turn stored in pieces across lines is read back whole for a retry', () => {
    const turns = parseTranscriptTurns([
      '- [2026-12-07T14:00:05.000Z] Person: first part ',
      'second part',
      '- [2026-12-07T14:00:09.000Z] Voice: ok',
      'The transcript continues on [x-part2.md](x-part2.md).',
    ].join('\n'));
    expect(turns.map((t) => `${t.speaker}:${t.text}`)).toEqual(['person:first part second part', 'voice:ok']);
  });

  it('redacts the exact voice key value, even where it has no key shape', async () => {
    keyState.value = 'plainwordsecretvalue1234';
    const stored = await storeCallLog(call({
      turns: [{ speaker: 'person', at: '2026-12-07T14:00:05.000Z', text: 'the key is plainwordsecretvalue1234 ok' }],
    }));
    await stored!.summary;
    expect(readPage(stored!.page)).not.toContain('plainwordsecretvalue1234');
    expect(summarize.mock.calls[0][0].prompt).not.toContain('plainwordsecretvalue1234');
  });

  it('catches a key split across two turns, where only the joined text has its shape', async () => {
    const stored = await storeCallLog(call({
      turns: [
        { speaker: 'person', at: '2026-12-07T14:00:05.000Z', text: `my key ${FAKE_KEY.slice(0, 22)}` },
        { speaker: 'person', at: '2026-12-07T14:00:07.000Z', text: `${FAKE_KEY.slice(22)} thanks` },
        { speaker: 'voice', at: '2026-12-07T14:00:09.000Z', text: 'I will not repeat that.' },
      ],
    }));
    await stored!.summary;
    const text = readPage(stored!.page);
    expect(text).not.toContain(FAKE_KEY);
    expect(text).not.toContain(FAKE_KEY.slice(8));
    expect(text).toContain('Voice: I will not repeat that.');
    expect(summarize.mock.calls[0][0].prompt).not.toContain(FAKE_KEY.slice(8));
  });

  it('keeps separate turns when no secret spans them', async () => {
    const stored = await storeCallLog(call({
      turns: [
        { speaker: 'person', at: '2026-12-07T14:00:05.000Z', text: `key ${FAKE_KEY}` },
        { speaker: 'voice', at: '2026-12-07T14:00:09.000Z', text: 'Noted.' },
      ],
    }));
    await stored!.summary;
    const page = parseCallLogPage(readPage(stored!.page))!;
    expect(page.transcript.split('\n').filter((l) => l.startsWith('- ['))).toHaveLength(2);
  });
});

describe('the call card in the Dispatcher chat', () => {
  it('posts "pending" once the transcript and its timeline line are stored, then replaces it with the summary', async () => {
    let answer!: (outcome: { ok: true; text: string }) => void;
    summarize.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    const stored = await storeCallLog(call());
    expect(postCard).toHaveBeenCalledTimes(1);
    expect(postCard.mock.calls[0][0]).toMatchObject({ callId: 'voice_session_1', page: stored!.page, state: 'pending' });
    expect(postCard.mock.calls[0][0].summary).toBeUndefined();
    // The page and the timeline pointer are already there while the summary is pending.
    expect(callPages()).toEqual([stored!.page]);
    expect(timelineText()).toContain(CALL_TIMELINE_PENDING);
    expect(timelineText()).toContain(`](../${stored!.page})`);
    answer({ ok: true, text: 'Checkout: cart done, payment next.' });
    await stored!.summary;
    expect(postCard).toHaveBeenCalledTimes(2);
    expect(postCard.mock.calls[1][0]).toMatchObject({ callId: 'voice_session_1', page: stored!.page, state: 'written', summary: 'Checkout: cart done, payment next.' });
  });

  it('says the summary is unavailable once the tries run out, and posts nothing new for a refusal', async () => {
    summarize.mockResolvedValue({ ok: false, reason: 'no_candidate', ran: false });
    const stored = await storeCallLog(call());
    await stored!.summary;
    expect(postCard.mock.calls.map((c) => c[0].state)).toEqual(['pending']);
    summarize.mockResolvedValue({ ok: false, reason: 'timeout', ran: true });
    for (let i = 0; i < CALL_SUMMARY_MAX_ATTEMPTS; i++) await retryPendingCallSummaries([stored!.page], root);
    expect(postCard.mock.calls.at(-1)![0]).toMatchObject({ page: stored!.page, state: 'unavailable' });
  });

  it('a chat that cannot show the card never stops the call log', async () => {
    postCard.mockRejectedValue(new Error('no chat'));
    const stored = await storeCallLog(call());
    await stored!.summary;
    expect(parseCallLogPage(readPage(stored!.page))!.header.summary).toBe('written');
  });

  it('is a display-only notice: the default poster adds a notice and sends nothing to the agent', async () => {
    const addNotice = vi.fn(async () => {});
    const sendMessage = vi.fn();
    vi.doMock('../agent-runtime', () => ({ getAgentRuntime: () => ({ kind: 'chat', addNotice, sendMessage }) }));
    vi.doMock('./dispatcher-service', () => ({ getDispatcherChatAgentId: () => 'dispatcher-chat' }));
    try {
      _setCallLogDepsForTesting({ enabled: () => true, memoryRoot: boundRoot(), summarize });
      const stored = await storeCallLog(call());
      await stored!.summary;
      expect(addNotice).toHaveBeenCalledTimes(2);
      expect(addNotice.mock.calls[0]).toEqual([expect.objectContaining({ code: 'voice_call_summary', voiceCall: expect.objectContaining({ state: 'pending' }) })]);
      expect(sendMessage).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock('../agent-runtime');
      vi.doUnmock('./dispatcher-service');
    }
  });
});

describe('every way a call ends, including a crash', () => {
  const journal = () => path.join(base, 'voice-call-journal.json');

  it('leaves a newer live call journal in place when recovery of an older call finishes', async () => {
    const crashed = call({ callId: 'recovery-old-call' });
    const live = call({ callId: 'recovery-new-call', endReason: 'in_progress' });
    fs.writeFileSync(journal(), JSON.stringify({ version: 1, call: crashed }));
    postCard.mockImplementationOnce(async () => { await saveCallJournal(live); });
    expect(await recoverInterruptedCall()).not.toBeNull();
    expect(JSON.parse(fs.readFileSync(journal(), 'utf8')).call.callId).toBe(live.callId);
    await waitFor(() => expect(postCard).toHaveBeenCalledWith(expect.objectContaining({ callId: crashed.callId, state: 'written' })));
  });

  it('journals the live call, redacted, and removes the journal once the call is stored', async () => {
    let now = new Date('2026-12-07T14:00:00Z');
    _setVoiceCallLogDepsForTesting({ enabled: () => true, now: () => now });
    const stop = startVoiceCallLog();
    try {
      const follow = followCall('voice_session_live');
      follow.onEvent({ type: 'transcript', speaker: 'person', delta: `My key is ${FAKE_KEY}.` });
      await waitFor(() => expect(fs.existsSync(journal())).toBe(true));
      const saved = fs.readFileSync(journal(), 'utf-8');
      expect(saved).toContain('voice_session_live');
      expect(saved).not.toContain(FAKE_KEY);
      now = new Date('2026-12-07T14:00:10Z');
      follow.onEvent({ type: 'transcript', speaker: 'voice', delta: 'I won’t keep that.' });
      follow.onEnded('remote_closed');
      await waitFor(() => expect(callPages()).toHaveLength(1));
      await waitFor(() => expect(fs.existsSync(journal())).toBe(false));
      await waitFor(() => expect(postCard).toHaveBeenCalledWith(expect.objectContaining({ callId: 'voice_session_live', state: 'written' })));
      expect(parseCallLogPage(readPage(callPages()[0]))!.header.endReason).toBe('remote_closed');
    } finally {
      stop();
    }
  });

  it('a call with nothing said removes its journal and stores nothing', async () => {
    fs.writeFileSync(journal(), JSON.stringify({ version: 1, call: { callId: 'voice_session_quiet', startedAt: 'a', endedAt: 'b', endReason: 'in_progress', turns: [] } }));
    const stop = startVoiceCallLog();
    try {
      await waitFor(() => expect(fs.existsSync(journal())).toBe(false));
      const follow = followCall('voice_session_quiet2');
      follow.onEnded('stopped');
      await new Promise((resolve) => setImmediate(resolve));
      expect(callPages()).toEqual([]);
    } finally {
      stop();
    }
  });

  it('at the next start, a journal left by a crash is stored as an interrupted call, once', async () => {
    fs.mkdirSync(base, { recursive: true });
    const crashed = {
      callId: 'voice_session_crashed', startedAt: '2026-12-07T14:00:00.000Z', endedAt: '2026-12-07T14:03:00.000Z', endReason: 'in_progress',
      turns: [{ speaker: 'person', at: '2026-12-07T14:00:05.000Z', text: 'Before the crash I asked about checkout.' }],
    };
    fs.writeFileSync(journal(), JSON.stringify({ version: 1, call: crashed }));
    const stop = startVoiceCallLog();
    try {
      await waitFor(() => expect(fs.existsSync(journal())).toBe(false));
      const pages = callPages();
      expect(pages, callPagesWithIds()).toHaveLength(1);
      const page = parseCallLogPage(readPage(pages[0]))!;
      expect(page.header.endReason).toBe('interrupted');
      expect(page.transcript).toContain('Before the crash I asked about checkout.');
      await waitFor(() => expect(postCard).toHaveBeenCalledWith(expect.objectContaining({ callId: 'voice_session_crashed', state: 'pending' })));
      // Its summary lands too, before the second start below.
      await waitFor(() => expect(postCard).toHaveBeenCalledWith(expect.objectContaining({ callId: 'voice_session_crashed', state: 'written' })));
    } finally {
      stop();
    }
    // A journal for a call already stored (the crash came after the store) adds nothing.
    fs.writeFileSync(journal(), JSON.stringify({ version: 1, call: crashed }));
    postCard.mockClear();
    const again = startVoiceCallLog();
    try {
      await waitFor(() => expect(fs.existsSync(journal())).toBe(false));
      expect(callPages(), callPagesWithIds()).toHaveLength(1);
      expect(postCard).not.toHaveBeenCalled();
    } finally {
      again();
    }
  });

  it('an unreadable journal is removed; with voice off a journal is removed and nothing is stored', async () => {
    fs.mkdirSync(base, { recursive: true });
    fs.writeFileSync(journal(), '{"version":1,"call":{"callId":5}}');
    let stop = startVoiceCallLog();
    await waitFor(() => expect(fs.existsSync(journal())).toBe(false));
    stop();
    _setCallLogDepsForTesting({ enabled: () => false, memoryRoot: boundRoot(), summarize, postCard, postContext: async (call, updateOnly) => { context.add(call, updateOnly); } });
    fs.writeFileSync(journal(), JSON.stringify({ version: 1, call: { callId: 'x', startedAt: 'a', endedAt: 'b', turns: [{ speaker: 'person', at: 'a', text: 'hi' }] } }));
    stop = startVoiceCallLog();
    await waitFor(() => expect(fs.existsSync(journal())).toBe(false));
    stop();
    expect(callPages()).toEqual([]);
  });
});

describe('View transcript', () => {
  it('reads a stored call page, and refuses anything outside calls/', async () => {
    const stored = await storeCallLog(call());
    await stored!.summary;
    const read = await readCallLogForPerson(stored!.page);
    expect(read.page).toBe(stored!.page);
    expect(read.text).toContain('Person: How is the checkout work going?');
    fs.mkdirSync(path.join(root, 'notes'), { recursive: true });
    fs.writeFileSync(path.join(root, 'notes', 'private.md'), 'private');
    for (const bad of ['notes/private.md', '../voice-call-journal.json', 'calls/../notes/private.md', '/etc/passwd', 'calls/x.txt']) {
      await expect(readCallLogForPerson(bad)).rejects.toThrow('That is not a voice call log.');
    }
    await expect(readCallLogForPerson('calls/missing.md')).rejects.toThrow('no longer kept');
  });

  it('refuses a call page that is a link out of memory', async () => {
    fs.mkdirSync(path.join(root, 'calls'), { recursive: true });
    fs.writeFileSync(path.join(base, 'outside.md'), 'outside');
    fs.symlinkSync(path.join(base, 'outside.md'), path.join(root, 'calls', 'linked.md'));
    await expect(readCallLogForPerson('calls/linked.md')).rejects.toThrow();
  });
});
