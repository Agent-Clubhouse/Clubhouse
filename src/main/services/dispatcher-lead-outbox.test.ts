/** Messages typed while the lead Dispatcher's computer is offline (#3353). */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LEAD_OUTBOX_EXPIRY_MS, LEAD_OUTBOX_MAX } from '../../shared/dispatcher-lead';

const files = vi.hoisted(() => new Map<string, unknown>());
const saves = vi.hoisted(() => ({ afterSave: undefined as ((value: unknown) => Promise<void>) | undefined }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./settings-store', () => ({
  createSettingsStore: <T>(file: string, defaults: T) => ({
    get: () => (files.get(file) as T | undefined) ?? defaults,
    save: async (value: T) => { files.set(file, structuredClone(value)); await saves.afterSave?.(value); },
  }),
}));

import { appLog } from './log-service';
import {
  _resetLeadOutboxForTesting, dismissLeadOutboxNotice, flushLeadOutbox, leadOutboxState, queueForLead, startLeadOutbox,
} from './dispatcher-lead-outbox';

let connected = false;
let agentId: string | undefined = 'lead-chat';
let reply: (command: Record<string, unknown>) => unknown;
const attempts: Array<{ text: unknown; commandId: string }> = [];
const sent: Array<{ text: unknown; commandId: string }> = [];
let connect: ((machine: string) => void) | undefined;
let live = true;
let loseReply = false;
const woken: Array<{ text: unknown; commandId: string }> = [];
let wakeReply: (message: string) => unknown = () => ({ status: 'completed', result: { started: true } });
const receiptReads: Array<{ epoch: string; commandId: string }> = [];
const receipts = new Map<string, { payload: string; receipt: unknown }>();
function leadReceipt(commandId: string, command: Record<string, unknown>, run: () => unknown): unknown {
  const payload = JSON.stringify(command);
  const kept = receipts.get(commandId);
  if (kept) return kept.payload === payload ? kept.receipt : { status: 'rejected', error: { code: 'command_conflict' } };
  const receipt = run();
  receipts.set(commandId, { payload, receipt });
  return receipt;
}

beforeEach(() => {
  saves.afterSave = undefined; attempts.length = 0; loseReply = false; receiptReads.length = 0;
  files.clear(); sent.length = 0; woken.length = 0; live = true; receipts.clear();
  wakeReply = () => ({ status: 'completed', result: { started: true } });
  connected = false; agentId = 'lead-chat';
  reply = () => ({ status: 'completed', result: { delivery: 'prompt' } });
  _resetLeadOutboxForTesting();
  startLeadOutbox({
    epoch: async () => 'original-epoch',
    receipt: async (_machine, epoch, commandId) => { receiptReads.push({ epoch, commandId }); return (receipts.get(commandId)?.receipt ?? null) as import('../../shared/mobile-control').MobileReceipt | null; },
    connected: () => connected,
    dispatcherAgentId: () => agentId,
    chatSession: async () => ({ sessionId: 'sess', live }),
    // Like the lead's MobileCommandService: a command id's receipt is kept, refusals included,
    // and the same id with other content is command_conflict.
    send: async (_machine, command, commandId) => { attempts.push({ text: command.text, commandId }); const receipt = leadReceipt(commandId, command, () => { sent.push({ text: command.text, commandId }); return reply(command); }); if (loseReply) throw new Error('lost reply'); return receipt; },
    wake: async (_machine, agentId, message, commandId) => { const receipt = leadReceipt(commandId, { type: 'agent.start', agentId, message }, () => { woken.push({ text: message, commandId }); return wakeReply(message); }); if (loseReply) throw new Error('lost reply'); return receipt; },
    onConnected: (listener) => { connect = listener; return () => { connect = undefined; }; },
  });
});

// Relative to the real clock: automatic flushes and leadOutboxState() default to Date.now(),
// so a fixed date expires these fixtures once it is a day old.
const NOW = Date.now();

/** Dismiss, as the window showing the notice now would. */
const dismissShown = () => dismissLeadOutboxNotice(leadOutboxState(null).notice!);
const keptIds = () => (files.get('dispatcher-lead-outbox.json') as { items: Array<{ id: string }> }).items.map(item => item.id);

describe('the lead outbox (#3353)', () => {
  it('keeps messages while the lead is offline and sends them in order, once each, when it is back', async () => {
    await queueForLead('LAPTOP', 'first', NOW);
    await queueForLead('laptop', 'second', NOW + 1);
    expect(sent).toEqual([]);
    expect(leadOutboxState('laptop', NOW + 2)).toMatchObject({ waiting: 2, oldestAt: new Date(NOW).toISOString() });
    connected = true;
    connect!('laptop');
    await vi.waitFor(() => expect(sent.map((s) => s.text)).toEqual(['first', 'second']));
    expect(leadOutboxState('laptop').waiting).toBe(0);
    await flushLeadOutbox('laptop');
    expect(sent).toHaveLength(2);
  });

  it.each(['chat.send', 'agent.start'])('does not redeliver %s after a lost reply and lead restart (#4375)', async kind => {
    live = kind === 'chat.send';
    const delivered = live ? sent : woken;
    const original = await queueForLead('laptop', 'same instruction', NOW);
    connected = true; loseReply = true;
    await flushLeadOutbox('laptop', NOW);
    expect(delivered).toHaveLength(1);
    // The lead loses its per-launch receipt cache. Its real delivery already happened.
    receipts.clear(); loseReply = false;
    await flushLeadOutbox('laptop', NOW);
    expect(delivered).toHaveLength(1);
    expect(receiptReads).toEqual([{ epoch: 'original-epoch', commandId: original.id }]);
    expect(leadOutboxState('laptop')).toMatchObject({ waiting: 0, failed: expect.stringContaining('may have been delivered') });
    expect(files.get('dispatcher-lead-outbox.json')).toMatchObject({ items: [{ id: original.id, text: 'same instruction' }] });
    // Identical text with a distinct delivery identity is a new instruction.
    connected = false;
    await queueForLead('laptop', 'same instruction', NOW + 1);
    connected = true;
    await flushLeadOutbox('laptop', NOW + 1);
    expect(delivered).toHaveLength(2);
    expect(delivered[1].commandId).not.toBe(original.id);
  });

  it('recovers a lost reply by reading the original receipt without another send', async () => {
    await queueForLead('laptop', 'hello', NOW);
    connected = true; loseReply = true;
    await flushLeadOutbox('laptop', NOW);
    loseReply = false;
    await flushLeadOutbox('laptop', NOW);
    expect(sent).toHaveLength(1);
    expect(attempts).toHaveLength(1);
    expect(leadOutboxState('laptop').waiting).toBe(0);
  });

  it('retains an unconfirmed attempt across local restart, expiry and the existing cap until dismissed', async () => {
    const original = await queueForLead('laptop', 'check this message', NOW);
    connected = true; loseReply = true;
    await flushLeadOutbox('laptop', NOW);
    const persisted = structuredClone(files.get('dispatcher-lead-outbox.json'));
    _resetLeadOutboxForTesting();
    connected = false;
    files.set('dispatcher-lead-outbox.json', persisted);
    // Simulate app restart with new hooks and no receipt after the lead also restarted.
    startLeadOutbox({
      connected: () => connected, dispatcherAgentId: () => 'lead-chat',
      chatSession: async () => ({ sessionId: 'new-session', live: true }),
      epoch: async () => 'new-epoch', receipt: async () => null,
      send: async () => { throw new Error('must not POST'); },
      wake: async () => { throw new Error('must not wake'); },
      onConnected: () => () => {},
    });
    await new Promise<void>(resolve => setImmediate(resolve));
    connected = true;
    await flushLeadOutbox('laptop', NOW + LEAD_OUTBOX_EXPIRY_MS + 1);
    expect(sent).toHaveLength(1);
    expect(files.get('dispatcher-lead-outbox.json')).toMatchObject({ items: [{ id: original.id, uncertain: true, attemptEpoch: 'original-epoch' }] });
    connected = false;
    for (let i = 1; i < LEAD_OUTBOX_MAX; i++) await queueForLead('laptop', `new ${i}`, NOW + LEAD_OUTBOX_EXPIRY_MS + 1);
    await expect(queueForLead('laptop', 'full', NOW + LEAD_OUTBOX_EXPIRY_MS + 1)).rejects.toThrow('20 messages');
    await dismissShown();
    expect((files.get('dispatcher-lead-outbox.json') as { items: unknown[] }).items).toHaveLength(19);
    await queueForLead('laptop', 'space after dismissal', NOW + LEAD_OUTBOX_EXPIRY_MS + 1);
  });

  it('saves the attempt to disk before sending', async () => {
    const original = await queueForLead('laptop', 'never duplicate', NOW);
    let release!: () => void, entered!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const saving = new Promise<void>(resolve => { entered = resolve; });
    saves.afterSave = async value => {
      const attempt = (value as { items: Array<{ attemptEpoch?: string }> }).items[0];
      if (!attempt?.attemptEpoch) return;
      saves.afterSave = undefined; entered(); await held;
    };
    connected = true;
    const delivery = flushLeadOutbox('laptop', NOW);
    try {
      await saving;
      expect(sent).toEqual([]);
      expect(files.get('dispatcher-lead-outbox.json')).toMatchObject({ items: [{ id: original.id, attemptEpoch: 'original-epoch', unsent: false }] });
    } finally { release(); }
    await delivery;
    expect(sent).toHaveLength(1);
  });

  it('keeps pre-upgrade entries uncertain because their original outcome is unavailable', async () => {
    files.set('dispatcher-lead-outbox.json', { items: [{ id: 'old-id', machine: 'laptop', text: 'old instruction', queuedAt: new Date(NOW - LEAD_OUTBOX_EXPIRY_MS - 1).toISOString() }], expired: 0, failed: null });
    connected = true;
    await flushLeadOutbox('laptop', NOW);
    expect(sent).toEqual([]);
    expect(leadOutboxState('laptop')).toMatchObject({ waiting: 0, expired: 0, failed: expect.stringContaining('may have been delivered') });
    expect(files.get('dispatcher-lead-outbox.json')).toMatchObject({ items: [{ id: 'old-id', uncertain: true }] });
  });

  it.each(['attempted', 'pre-upgrade'])('makes expired %s entries uncertain and dismissable without resending them', async kind => {
    files.set('dispatcher-lead-outbox.json', { items: Array.from({ length: LEAD_OUTBOX_MAX }, (_, i) => ({
      id: `expired-${i}`, machine: 'laptop', text: `check this original message ${i}`,
      queuedAt: new Date(NOW - LEAD_OUTBOX_EXPIRY_MS - 1).toISOString(),
      ...(kind === 'attempted' ? { unsent: false, attemptEpoch: 'original-epoch' } : {}),
    })), expired: 0, failed: null });
    // Even while offline, expiry runs when another message is queued.
    await expect(queueForLead('laptop', 'new message', NOW)).rejects.toThrow('20 messages');
    expect(leadOutboxState('laptop', NOW)).toMatchObject({ waiting: 0, expired: 0, failed: expect.stringContaining('check this original message 0') });
    expect((files.get('dispatcher-lead-outbox.json') as { items: Array<{ uncertain: boolean }> }).items.every(item => item.uncertain)).toBe(true);
    expect(sent).toEqual([]); expect(woken).toEqual([]);
    await dismissShown();
    const kept = (files.get('dispatcher-lead-outbox.json') as { items: Array<{ id: string }> }).items;
    expect(kept).toHaveLength(19);
    expect(kept.some(item => item.id === 'expired-0')).toBe(false);
    expect(leadOutboxState('laptop', NOW).failed).toContain('check this original message 1');
    await queueForLead('laptop', 'new message', NOW);
    expect(sent).toEqual([]); expect(woken).toEqual([]);
  });

  it.each(['failed', 'rejected'])('shows a saved %s outcome before uncertainty and only dismisses what was shown', async status => {
    await queueForLead('laptop', 'uncertain first', NOW);
    await queueForLead('laptop', 'refused instruction', NOW);
    await queueForLead('laptop', 'uncertain second', NOW);
    reply = command => command.text === 'refused instruction'
      ? { status, error: { code: 'not_allowed', message: 'The lead refused this instruction.' } } : null;
    connected = true;
    await flushLeadOutbox('laptop', NOW);
    expect(leadOutboxState('laptop').failed).toBe('The lead refused this instruction.');
    await dismissShown();
    expect(leadOutboxState('laptop').failed).toContain('“uncertain first” may have been delivered');
    expect((files.get('dispatcher-lead-outbox.json') as { items: unknown[] }).items).toHaveLength(2);
    await dismissShown();
    expect(leadOutboxState('laptop').failed).toContain('“uncertain second” may have been delivered');
    expect((files.get('dispatcher-lead-outbox.json') as { items: unknown[] }).items).toHaveLength(1);
    await dismissShown();
    expect(leadOutboxState('laptop').failed).toBeNull();
  });

  it('bounds and normalizes the uncertain message preview', async () => {
    await queueForLead('laptop', `first\n  words ${'x'.repeat(200)}`, NOW);
    connected = true; loseReply = true;
    await flushLeadOutbox('laptop', NOW);
    const notice = leadOutboxState('laptop').failed!;
    expect(notice).toContain('“first words ');
    expect(notice).toContain('…” may have been delivered');
    expect(notice).not.toContain('\n');
    expect(notice.length).toBeLessThan(210);
  });

  it('waits while the lead’s Dispatcher is off there', async () => {
    await queueForLead('laptop', 'hello', NOW);
    connected = true; agentId = undefined;
    await flushLeadOutbox('laptop', NOW);
    expect(sent).toEqual([]);
    expect(leadOutboxState('laptop').waiting).toBe(1);
  });

  it('drops a refused message and says why, then sends the next', async () => {
    await queueForLead('laptop', 'bad', NOW);
    await queueForLead('laptop', 'good', NOW);
    connected = true;
    reply = (command) => (command.text === 'bad'
      ? { status: 'rejected', error: { code: 'invalid_command', message: 'The lead refused it.' } }
      : { status: 'completed' });
    await flushLeadOutbox('laptop', NOW);
    expect(sent.map((s) => s.text)).toEqual(['bad', 'good']);
    expect(leadOutboxState('laptop')).toMatchObject({ waiting: 0, failed: 'The lead refused it.' });
    await dismissShown();
    expect(leadOutboxState('laptop').failed).toBeNull();
  });

  it.each(['chat.send', 'agent.start'])('keeps a failed %s terminal while delivering the next distinct message (#4360)', async kind => {
    live = kind === 'chat.send';
    const delivered = live ? sent : woken;
    const failed = await queueForLead('laptop', 'bad', NOW);
    await queueForLead('laptop', 'good', NOW);
    connected = true;
    const receipt = { status: 'failed', error: { code: 'command_failed', message: 'Could not deliver it.' } };
    reply = command => command.text === 'bad' ? receipt : { status: 'completed' };
    wakeReply = message => message === 'bad' ? receipt : { status: 'completed' };
    await flushLeadOutbox('laptop', NOW);
    expect(delivered.map(item => item.text)).toEqual(['bad', 'good']);
    await flushLeadOutbox('laptop', NOW);
    expect(delivered.map(item => item.text)).toEqual(['bad', 'good']);
    expect(delivered[0].commandId).toBe(failed.id);
    expect(leadOutboxState('laptop')).toMatchObject({ waiting: 0, failed: 'Could not deliver it.' });
    expect(files.get('dispatcher-lead-outbox.json')).toMatchObject({ items: [{ id: failed.id, text: 'bad', failure: receipt }] });
    // A repeated request still gets the true stored failure, never another execution.
    expect(leadReceipt(failed.id, live ? { type: 'chat.send', agentId: 'lead-chat', sessionId: 'sess', text: 'bad', delivery: 'auto' } : { type: 'agent.start', agentId: 'lead-chat', message: 'bad' }, () => { throw new Error('must not rerun'); })).toEqual(receipt);
    await flushLeadOutbox('laptop', NOW + LEAD_OUTBOX_EXPIRY_MS + 1);
    expect(files.get('dispatcher-lead-outbox.json')).toMatchObject({ items: [{ id: failed.id, text: 'bad', failure: receipt }] });
    await dismissShown();
    expect(files.get('dispatcher-lead-outbox.json')).toMatchObject({ items: [], failed: null });
  });

  it('drops what waited more than a day, counting it, without sending it', async () => {
    await queueForLead('laptop', 'old', NOW);
    connected = true;
    await flushLeadOutbox('laptop', NOW + LEAD_OUTBOX_EXPIRY_MS);
    expect(sent).toEqual([]);
    expect(leadOutboxState('laptop')).toMatchObject({ waiting: 0, expired: 1 });
  });

  it('counts retained failures inside the existing cap and releases them only on dismissal', async () => {
    for (let i = 0; i < LEAD_OUTBOX_MAX; i++) await queueForLead('laptop', `m${i}`, NOW);
    connected = true; reply = () => ({ status: 'failed', error: { code: 'command_failed' } });
    await flushLeadOutbox('laptop', NOW);
    expect(leadOutboxState('laptop').waiting).toBe(0);
    expect((files.get('dispatcher-lead-outbox.json') as { items: unknown[] }).items).toHaveLength(LEAD_OUTBOX_MAX);
    await expect(queueForLead('laptop', 'one more', NOW)).rejects.toThrow('20 messages');
    await dismissShown();
    connected = false;
    await queueForLead('laptop', 'now there is room', NOW);
  });

  it('polls a pending receipt with the same id and never executes it twice', async () => {
    vi.useFakeTimers();
    try {
      const item = await queueForLead('laptop', 'pending', NOW);
      connected = true; reply = () => ({ status: 'pending' });
      await flushLeadOutbox('laptop', NOW);
      expect(leadOutboxState('laptop').waiting).toBe(1);
      receipts.get(item.id)!.receipt = { status: 'completed' };
      await vi.advanceTimersByTimeAsync(5_000);
      expect(attempts.map(attempt => attempt.commandId)).toEqual([item.id]);
      expect(sent).toHaveLength(1);
      expect(leadOutboxState('laptop').waiting).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('does not resurrect a delivered item while queueing also expires another item', async () => {
    await queueForLead('laptop', 'expired', NOW - LEAD_OUTBOX_EXPIRY_MS + 1);
    await queueForLead('laptop', 'deliverable', NOW);
    let release!: () => void, entered!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const saving = new Promise<void>(resolve => { entered = resolve; });
    saves.afterSave = async value => {
      if ((value as { expired: number }).expired !== 1) return;
      saves.afterSave = undefined; entered(); await hold;
    };
    const queueing = queueForLead('laptop', 'new', NOW + 2);
    try {
      await saving; connected = true;
      await flushLeadOutbox('laptop', NOW + 2);
      expect(sent.map(item => item.text)).toEqual(['deliverable']);
      release(); await queueing;
      await vi.waitFor(() => expect(leadOutboxState('laptop').waiting).toBe(0));
      expect(sent.map(item => item.text)).toEqual(['deliverable', 'new']);
      expect(attempts.map(item => item.text)).toEqual(['deliverable', 'new']);
    } finally { release(); await queueing; }
  });

  it('logs a sent message by its id, never its text', async () => {
    const { id } = await queueForLead('laptop', 'private words', NOW);
    connected = true;
    await flushLeadOutbox('laptop', NOW);
    expect(appLog).toHaveBeenCalledWith('core:dispatcher', 'info', 'Waiting message sent to the lead Dispatcher', { meta: { id } });
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('private words');
  });

  describe('dismissing what was shown (#5064)', () => {
    const old = (id: string) => ({ id, machine: 'laptop', text: `words of ${id}`, queuedAt: new Date(NOW - 1_000).toISOString(), uncertain: true });

    it('clears only that notice when Dismiss arrives twice', async () => {
      files.set('dispatcher-lead-outbox.json', { items: [old('first'), old('second')], expired: 0, failed: null });
      const shown = leadOutboxState(null).notice!;
      // The second arrives while the first is still being written: the cache has changed, the window hasn't.
      await Promise.all([dismissLeadOutboxNotice(shown), dismissLeadOutboxNotice(shown)]);
      expect(keptIds()).toEqual(['second']);
      expect(leadOutboxState(null).failed).toContain('“words of second”');
      expect(appLog).toHaveBeenCalledWith('core:dispatcher', 'info', 'Lead Dispatcher notice dismissed',
        { meta: { category: 'uncertain', cleared: true, remaining: { failed: 0, uncertain: 1, expired: 0 } } });
      expect(appLog).toHaveBeenCalledWith('core:dispatcher', 'info', 'Lead Dispatcher notice dismissed',
        { meta: { category: 'uncertain', cleared: false, remaining: { failed: 0, uncertain: 1, expired: 0 } } });
      expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('words of');
    });

    it('leaves a refusal and a failure that arrived after the notice was shown', async () => {
      files.set('dispatcher-lead-outbox.json', { items: [old('first')], expired: 0, failed: null });
      const shown = leadOutboxState(null).notice!;
      await queueForLead('laptop', 'refused', NOW);
      connected = true;
      reply = () => ({ status: 'rejected', error: { code: 'invalid_command', message: 'The lead refused it.' } });
      await flushLeadOutbox('laptop', NOW);
      await dismissLeadOutboxNotice(shown);
      expect(keptIds()).not.toContain('first');
      expect(leadOutboxState(null).failed).toBe('The lead refused it.');
      const refusal = leadOutboxState(null).notice!;
      connected = false;
      await queueForLead('laptop', 'failing', NOW);
      connected = true;
      reply = () => ({ status: 'failed', error: { code: 'command_failed', message: 'Could not deliver it.' } });
      await flushLeadOutbox('laptop', NOW);
      expect(await dismissLeadOutboxNotice(refusal)).toBe(false);
      expect(leadOutboxState(null).failed).toBe('Could not deliver it.');
    });

    it('leaves expiries it did not count', async () => {
      files.set('dispatcher-lead-outbox.json', { items: [], expired: 1, failed: null });
      const shown = leadOutboxState(null).notice!;
      files.set('dispatcher-lead-outbox.json', { items: [], expired: 2, failed: null });
      expect(await dismissLeadOutboxNotice(shown)).toBe(false);
      expect(leadOutboxState(null).expired).toBe(2);
      expect(await dismissShown()).toBe(true);
      expect(leadOutboxState(null)).toMatchObject({ expired: 0, failed: null });
      expect(leadOutboxState(null).notice).toBeUndefined();
    });

    it('still shows and clears a refusal saved before it said which message it was about', async () => {
      files.set('dispatcher-lead-outbox.json', { items: [], expired: 0, failed: 'Refused before.' });
      expect(leadOutboxState(null)).toMatchObject({ failed: 'Refused before.', notice: { category: 'failed', ids: [], expired: 0 } });
      expect(await dismissShown()).toBe(true);
      expect(leadOutboxState(null).failed).toBeNull();
    });
  });

  it('is bounded', async () => {
    for (let i = 0; i < LEAD_OUTBOX_MAX; i++) await queueForLead('laptop', `m${i}`, NOW);
    await expect(queueForLead('laptop', 'one more', NOW)).rejects.toThrow(`${LEAD_OUTBOX_MAX} messages are already waiting`);
    await expect(queueForLead('laptop', '   ', NOW)).rejects.toThrow('nothing to send');
    await expect(queueForLead('laptop', 'x'.repeat(40_000), NOW)).rejects.toThrow('too long');
  });

  it('sends each message to the computer it was written for', async () => {
    await queueForLead('laptop', 'for laptop', NOW);
    await queueForLead('desk', 'for desk', NOW);
    connected = true;
    await flushLeadOutbox('desk', NOW);
    expect(sent.map((s) => s.text)).toEqual(['for desk']);
    expect(leadOutboxState('laptop').waiting).toBe(1);
  });

  it('wakes a lead chat that is asleep there with the waiting message as its first', async () => {
    await queueForLead('laptop', 'wake up', NOW);
    connected = true; live = false;
    await flushLeadOutbox('laptop', NOW);
    expect(sent).toEqual([]);
    expect(woken.map((w) => w.text)).toEqual(['wake up']);
    expect(leadOutboxState('laptop').waiting).toBe(0);
  });

  it('keeps a message the lead answered “not now”, and tries again shortly', async () => {
    vi.useFakeTimers();
    try {
      await queueForLead('laptop', 'later', NOW);
      connected = true;
      reply = () => ({ status: 'rejected', error: { code: 'session_mismatch' } });
      await flushLeadOutbox('laptop', NOW);
      expect(leadOutboxState('laptop', NOW)).toMatchObject({ waiting: 1, failed: null });
      reply = () => ({ status: 'completed' });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(sent.map((s) => s.text)).toEqual(['later', 'later']);
      // A new command, so the lead doesn't answer with the kept refusal.
      expect(sent[1].commandId).not.toBe(sent[0].commandId);
      expect(leadOutboxState('laptop', NOW).waiting).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('wakes again with a new command after the lead said its chat was already starting', async () => {
    vi.useFakeTimers();
    try {
      await queueForLead('laptop', 'hello', NOW);
      connected = true; live = false;
      wakeReply = () => ({ status: 'rejected', error: { code: 'agent_already_running' } });
      await flushLeadOutbox('laptop', NOW);
      expect(leadOutboxState('laptop', NOW)).toMatchObject({ waiting: 1, failed: null });
      live = true;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(sent.map((s) => s.text)).toEqual(['hello']);
      expect(sent[0].commandId).not.toBe(woken[0].commandId);
      expect(leadOutboxState('laptop', NOW)).toMatchObject({ waiting: 0, failed: null });
    } finally {
      vi.useRealTimers();
    }
  });
});
