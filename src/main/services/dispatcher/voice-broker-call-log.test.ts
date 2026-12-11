import { removeTestTempDirSync } from '../../../../test/temp-dir';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('../base-dir', () => ({ getBaseDirPath: () => '/nonexistent-base-dir' }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../voice/voice-credentials', async (importActual) => ({
  ...(await importActual<typeof import('../voice/voice-credentials')>()),
  isVoiceEnabled: () => true,
  isRemoteVoiceCallsAllowed: () => true,
  resolveVoiceKey: () => null,
}));
vi.mock('../voice/dispatcher-port', () => ({ createDispatcherPort: () => { throw new Error('the real port is not used in tests'); } }));
vi.mock('../voice/voice-backends', () => ({ selectedVoiceBackend: () => { throw new Error('the real backend is not used in tests'); } }));

import { GPT_LIVE_DESCRIPTOR } from '../../../shared/voice';
import type { VoiceBrokerCaller } from '../../../shared/voice-broker';
import type { VoiceCallSummaryCard, VoiceCallTurn } from '../../../shared/voice-call-log';
import { createAnnexVoiceBroker } from '../annex-voice-broker';
import type { VoiceCallLog as StoredCallLog } from '../voice/voice-call-log';
import { _setCallLogDepsForTesting, storeCallLog, type CallSummarizer } from './dispatcher-voice-call-log';
import { renderTranscriptLines } from './dispatcher-memory-calls';
import { createBrokerCallLog, type BrokerCallLogDeps, type VoiceCallCardPort } from './voice-broker-call-log';

const PHONE: VoiceBrokerCaller = { deviceId: 'phone-a', pairingIncarnation: 'pair-1' };
const OTHER: VoiceBrokerCaller = { deviceId: 'phone-b', pairingIncarnation: 'pair-9' };
const REPAIRED: VoiceBrokerCaller = { deviceId: 'phone-a', pairingIncarnation: 'pair-2' };
const ID = `vb_${'a'.repeat(32)}`;
const UNKNOWN = `vb_${'f'.repeat(32)}`;
const STARTED = '2026-12-07T14:00:00.000Z';
const ENDED = '2026-12-07T14:03:00.000Z';

function turn(speaker: 'person' | 'voice', text: string, second = 1): VoiceCallTurn {
  return { speaker, at: `2026-12-07T14:00:${String(second).padStart(2, '0')}.000Z`, text };
}

/** A fake store and page reader standing in for the Dispatcher's call log, recording every write. */
function fakeStore(opts: { status?: 'written' | 'pending' | 'unavailable'; summary?: string } = {}) {
  const writes: StoredCallLog[] = [];
  const pages = new Map<string, { status: 'written' | 'pending' | 'unavailable'; summaryText: string; transcript: string }>();
  let release: () => void = () => undefined;
  const summaryDone = new Promise<void>((resolve) => { release = resolve; });
  const store = vi.fn<BrokerCallLogDeps['store']>(async (log) => {
    writes.push(log);
    const page = `calls/${log.callId}.md`;
    pages.set(page, { status: 'pending', summaryText: 'Summary pending.', transcript: renderTranscriptLines(log.turns).join('\n') });
    void summaryDone.then(() => {
      const p = pages.get(page);
      if (p) pages.set(page, { ...p, status: opts.status ?? 'written', summaryText: opts.summary ?? 'Asked about checkout.' });
    });
    return { page, summary: summaryDone };
  });
  const read = vi.fn<BrokerCallLogDeps['read']>(async (page) => pages.get(page) ?? null);
  return { store, read, writes, pages, settle: () => release() };
}

function fakeCard() {
  const posted: VoiceCallSummaryCard[] = [];
  const updated: Array<{ id: string; card: VoiceCallSummaryCard }> = [];
  const port: VoiceCallCardPort = {
    post: vi.fn(async (card) => { posted.push(card); return 'msg-1'; }),
    update: vi.fn(async (id, card) => { updated.push({ id, card }); }),
  };
  return { port, posted, updated };
}

async function begun(log = createBrokerCallLog({})) {
  await log.begin(ID, { owner: PHONE, chainId: ID, startedAt: STARTED });
  return log;
}

describe('the broker call log over the Dispatcher call log', () => {
  it('binds a call to the device AND pairing that began it; a later begin cannot rebind it', async () => {
    const s = fakeStore();
    const log = await begun(createBrokerCallLog({ store: s.store, read: s.read }));
    await log.begin(ID, { owner: OTHER, chainId: ID, startedAt: STARTED });
    expect((await log.record(ID))?.owner).toEqual(PHONE);
    // The record's owner is a copy: changing it changes nothing.
    const rec = await log.record(ID);
    rec!.owner.deviceId = 'phone-b';
    expect((await log.record(ID))?.owner).toEqual(PHONE);
  });

  it('keeps every turn as said while the call is live, the person\'s words verbatim', async () => {
    const log = await begun(createBrokerCallLog({ store: fakeStore().store }));
    const said = [turn('person', 'um, so, uh — the cart  page?\nAnd payment', 1), turn('voice', 'The cart page is done.', 2), turn('person', '   ', 3)];
    for (const t of said) await log.append(ID, t);
    expect(await log.turns(ID, 0, 10)).toEqual({ turns: said, total: 3 });
    expect(await log.turns(ID, 1, 1)).toEqual({ turns: [said[1]], total: 3 });
    expect((await log.record(ID))?.status).toBe('pending');
  });

  it('hands the finished call to the store exactly once, however often or concurrently finish is called', async () => {
    const s = fakeStore();
    const log = await begun(createBrokerCallLog({ store: s.store, read: s.read }));
    await log.append(ID, turn('person', 'How is checkout going?'));
    const ending = { endedAt: ENDED, endReason: 'hangup' as const };
    const a = log.finish(ID, ending);
    const b = log.finish(ID, ending);
    s.settle();
    const [ra, rb] = await Promise.all([a, b]);
    const rc = await log.finish(ID, { endedAt: ENDED, endReason: 'revoked' });
    expect(s.store).toHaveBeenCalledTimes(1);
    expect(ra).toEqual(rb);
    expect(rc).toEqual(ra);
    expect(s.writes[0]).toEqual({ callId: ID, startedAt: STARTED, endedAt: ENDED, endReason: 'hangup', turns: [turn('person', 'How is checkout going?')] });
    // Turns after the end are not added to a stored call.
    await log.append(ID, turn('person', 'late'));
    expect(s.store).toHaveBeenCalledTimes(1);
  });

  it('reads the record and transcript back from the stored page once it is written', async () => {
    const s = fakeStore();
    const log = await begun(createBrokerCallLog({ store: s.store, read: s.read }));
    await log.append(ID, turn('person', 'How is checkout going?', 1));
    await log.append(ID, turn('voice', 'The cart page is done.', 2));
    const finishing = log.finish(ID, { endedAt: ENDED, endReason: 'hangup' });
    s.settle();
    expect(await finishing).toEqual({ status: 'written', cardMessageId: null });
    expect(await log.record(ID)).toEqual({ owner: PHONE, status: 'written', summary: 'Asked about checkout.', endedAt: ENDED, endReason: 'hangup' });
    expect(await log.turns(ID, 0, 10)).toEqual({ turns: [turn('person', 'How is checkout going?', 1), turn('voice', 'The cart page is done.', 2)], total: 2 });
    expect(s.read).toHaveBeenCalled();
  });

  it('reads a call whose page was retired into the archive as unknown', async () => {
    const s = fakeStore();
    const log = await begun(createBrokerCallLog({ store: s.store, read: s.read }));
    await log.append(ID, turn('person', 'hello'));
    s.settle();
    await log.finish(ID, { endedAt: ENDED, endReason: 'hangup' });
    s.pages.clear();
    expect(await log.record(ID)).toBeNull();
    expect(await log.turns(ID, 0, 10)).toBeNull();
  });

  it.each([
    ['the store stores nothing (voice off)', async () => null],
    ['the store fails', async () => { throw new Error('disk full'); }],
  ])('when %s, the summary is unavailable and the transcript stays readable', async (_label, store) => {
    const log = await begun(createBrokerCallLog({ store: vi.fn(store) as BrokerCallLogDeps['store'] }));
    await log.append(ID, turn('person', 'still here'));
    expect(await log.finish(ID, { endedAt: ENDED, endReason: 'revoked' })).toEqual({ status: 'unavailable', cardMessageId: null });
    expect(await log.record(ID)).toEqual({ owner: PHONE, status: 'unavailable', endedAt: ENDED, endReason: 'revoked' });
    expect(await log.turns(ID, 0, 10)).toEqual({ turns: [turn('person', 'still here')], total: 1 });
  });

  it('answers unknown sessions and bad reads with null, and ignores bad input', async () => {
    const log = await begun(createBrokerCallLog({ store: fakeStore().store }));
    expect(await log.record(UNKNOWN)).toBeNull();
    expect(await log.turns(UNKNOWN, 0, 10)).toBeNull();
    expect(await log.turns(ID, -1, 10)).toBeNull();
    expect(await log.turns(ID, 0.5, 10)).toBeNull();
    expect(await log.finish(UNKNOWN, { endedAt: ENDED, endReason: 'hangup' })).toEqual({ status: 'unavailable', cardMessageId: null });
    await log.begin('not-a-session', { owner: PHONE, chainId: ID, startedAt: STARTED });
    expect(await log.record('not-a-session')).toBeNull();
    await log.append(ID, { speaker: 'robot', at: STARTED, text: 'x' } as never);
    expect(await log.turns(ID, 0, 10)).toEqual({ turns: [], total: 0 });
  });

  it('forgets the oldest finished calls past its cap, never a live one', async () => {
    const s = fakeStore();
    const log = createBrokerCallLog({ store: s.store, read: s.read, maxSessions: 2 });
    const id = (n: number) => `vb_${String(n).repeat(32)}`;
    await log.begin(id(1), { owner: PHONE, chainId: id(1), startedAt: STARTED });
    await log.begin(id(2), { owner: PHONE, chainId: id(2), startedAt: STARTED });
    await log.begin(id(3), { owner: PHONE, chainId: id(3), startedAt: STARTED });
    // All live: nothing is forgotten.
    expect(await log.record(id(1))).not.toBeNull();
    s.settle();
    await log.finish(id(1), { endedAt: ENDED, endReason: 'hangup' });
    expect(await log.record(id(1))).toBeNull();
    expect(await log.record(id(2))).not.toBeNull();
    expect(await log.record(id(3))).not.toBeNull();
  });
});

describe('the summary card through a card port', () => {
  it('posts exactly one card, pending, then updates that same message in place', async () => {
    const s = fakeStore();
    const c = fakeCard();
    const log = await begun(createBrokerCallLog({ store: s.store, read: s.read, card: c.port }));
    await log.append(ID, turn('person', 'hello'));
    const a = log.finish(ID, { endedAt: ENDED, endReason: 'hangup' });
    const b = log.finish(ID, { endedAt: ENDED, endReason: 'hangup' });
    await vi.waitFor(() => expect(c.posted).toHaveLength(1));
    expect(c.posted[0]).toEqual({
      kind: 'voice_call_summary', sessionId: ID, startedAt: STARTED, endedAt: ENDED, durationMs: 180_000,
      status: 'pending', transcriptRef: { sessionId: ID }, memoryPage: `calls/${ID}.md`,
    });
    s.settle();
    expect(await a).toEqual({ status: 'written', cardMessageId: 'msg-1' });
    expect(await b).toEqual({ status: 'written', cardMessageId: 'msg-1' });
    await log.record(ID);
    expect(c.port.post).toHaveBeenCalledTimes(1);
    expect(c.updated).toEqual([{ id: 'msg-1', card: { ...c.posted[0], status: 'written', summary: 'Asked about checkout.' } }]);
  });

  it('brings the card up to date when the summary is written later, still in place', async () => {
    // The summary helper couldn't run: the page stays pending for memory upkeep.
    const s = fakeStore({ status: 'pending', summary: 'Summary pending.' });
    const c = fakeCard();
    const log = await begun(createBrokerCallLog({ store: s.store, read: s.read, card: c.port }));
    await log.append(ID, turn('person', 'hello'));
    s.settle();
    expect(await log.finish(ID, { endedAt: ENDED, endReason: 'hangup' })).toEqual({ status: 'pending', cardMessageId: 'msg-1' });
    expect(c.updated).toEqual([]);
    expect((await log.record(ID))?.status).toBe('pending');
    // Upkeep later writes it; the next read brings the same card up to date, once.
    s.pages.set(`calls/${ID}.md`, { ...s.pages.get(`calls/${ID}.md`)!, status: 'written', summaryText: 'Written at upkeep.' });
    expect(await log.record(ID)).toMatchObject({ status: 'written', summary: 'Written at upkeep.' });
    await log.record(ID);
    await vi.waitFor(() => expect(c.updated).toHaveLength(1));
    expect(c.port.post).toHaveBeenCalledTimes(1);
    expect(c.updated[0]).toMatchObject({ id: 'msg-1', card: { status: 'written', summary: 'Written at upkeep.' } });
  });

  it('never posts a second card when the first post fails', async () => {
    const s = fakeStore();
    const port: VoiceCallCardPort = { post: vi.fn(async () => { throw new Error('chat closed'); }), update: vi.fn(async () => undefined) };
    const log = await begun(createBrokerCallLog({ store: s.store, read: s.read, card: port }));
    await log.append(ID, turn('person', 'hello'));
    s.settle();
    expect(await log.finish(ID, { endedAt: ENDED, endReason: 'hangup' })).toEqual({ status: 'written', cardMessageId: null });
    await log.record(ID);
    expect(port.post).toHaveBeenCalledTimes(1);
    expect(port.update).not.toHaveBeenCalled();
  });

  it('posts no card by default (the Dispatcher\'s call log posts its own)', async () => {
    const s = fakeStore();
    const log = await begun(createBrokerCallLog({ store: s.store, read: s.read }));
    await log.append(ID, turn('person', 'hello'));
    s.settle();
    expect((await log.finish(ID, { endedAt: ENDED, endReason: 'hangup' })).cardMessageId).toBeNull();
  });
});

describe('through the broker: another caller\'s call reads exactly like an unknown one', () => {
  function broker(callLog: ReturnType<typeof createBrokerCallLog>) {
    return createAnnexVoiceBroker({
      // Every caller here is paired and allowed: only the call's owner binding tells them apart.
      authorize: () => 'ok',
      emit: () => undefined,
      callLog,
      backend: { info: GPT_LIVE_DESCRIPTOR, create: async () => { throw new Error('not started in this test'); } },
      callsAllowed: () => true,
      voiceEnabled: () => true,
      hasKey: () => true,
      desktopVoiceBusy: () => false,
      registerBusy: () => undefined,
    });
  }

  it.each([['another device', OTHER], ['the same device re-paired', REPAIRED]])('%s gets session_gone for summary and transcript, as for an unknown id', async (_label, stranger) => {
    const s = fakeStore();
    const log = await begun(createBrokerCallLog({ store: s.store, read: s.read }));
    await log.append(ID, turn('person', 'private words'));
    s.settle();
    await log.finish(ID, { endedAt: ENDED, endReason: 'hangup' });
    const b = broker(log);
    // The owner reads it.
    expect((await b.summary(PHONE, { sessionId: ID })).status).toBe(200);
    expect((await b.transcript(PHONE, { sessionId: ID })).status).toBe(200);
    // Anyone else gets exactly the unknown id's answer.
    for (const read of ['summary', 'transcript'] as const) {
      const theirs = await b[read](stranger, { sessionId: ID });
      const unknown = await b[read](stranger, { sessionId: UNKNOWN });
      expect(theirs).toEqual(unknown);
      expect(theirs).toMatchObject({ status: 410, body: { code: 'session_gone' } });
      expect(JSON.stringify(theirs)).not.toContain('private');
    }
    await b.dispose();
  });
});

describe('over the real Dispatcher call log: one write, read back', () => {
  let base: string;
  let root: string;

  beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'broker-call-log-'));
    root = path.join(base, 'memory');
    const summarize = vi.fn<CallSummarizer>(async () => ({ ok: true, text: 'Asked about checkout; the cart page is done.' }));
    _setCallLogDepsForTesting({ enabled: () => true, memoryRoot: () => root, summarize });
  });

  afterEach(() => {
    _setCallLogDepsForTesting(null);
    removeTestTempDirSync(base);
  });

  it('stores one page through storeCallLog, and reads the record and the verbatim transcript back from it', async () => {
    const store = vi.fn<BrokerCallLogDeps['store']>((log) => storeCallLog(log));
    const log = await begun(createBrokerCallLog({ store, memoryRoot: () => root }));
    const said = [turn('person', 'um, how is, uh, checkout going?', 1), turn('voice', 'The cart page is done.', 2)];
    for (const t of said) await log.append(ID, t);
    const first = log.finish(ID, { endedAt: ENDED, endReason: 'hangup' });
    const again = log.finish(ID, { endedAt: ENDED, endReason: 'hangup' });
    expect(await first).toEqual({ status: 'written', cardMessageId: null });
    expect(await again).toEqual(await first);
    expect(store).toHaveBeenCalledTimes(1);
    const pages = fs.readdirSync(path.join(root, 'calls'));
    expect(pages).toHaveLength(1);
    expect(await log.record(ID)).toEqual({ owner: PHONE, status: 'written', summary: 'Asked about checkout; the cart page is done.', endedAt: ENDED, endReason: 'hangup' });
    expect(await log.turns(ID, 0, 10)).toEqual({ turns: said, total: 2 });
  });
});
