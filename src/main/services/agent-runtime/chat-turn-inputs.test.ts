import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatCapabilities, ChatDriverSession, ChatEventDataMap, ChatSendReceipt, ChatTurnInputReceipt } from '../../../shared/chat';

const federation = vi.hoisted(() => ({ inputUnknown: 0, turnUnknown: 0, rejected: [] as string[], confirms: true }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../dispatcher-federation-context', () => ({
  confirmFederationTurnInputReceipt: () => federation.confirms,
  federationAncestryKnown: () => true,
  federationTurnInputs: (): unknown[] => [],
  markFederationInputOwnershipUnknown: () => { federation.inputUnknown++; },
  markFederationTurnOwnershipUnknown: () => { federation.turnUnknown++; },
  rejectFederationTurnInputReceipt: (_agent: string, _session: string, turnId: string) => { federation.rejected.push(turnId); },
  settleFederationInputOwnership: () => true,
}));

import { newSessionRecord, type SessionRecord } from './chat-session-record';
import { TurnInputs } from './chat-turn-inputs';

type Trigger = ChatEventDataMap['turn_started']['trigger'];
const from = (messageId: string) => ({ messageId, source: 'user' as const });

/** The turn inputs of one agent on a driver with or without send receipts. */
function setUp({ receipts = false, reportsInputs = false, resumed = false, queueKind = 'client' as ChatCapabilities['queue'] } = {}) {
  let report: ((receipt: ChatTurnInputReceipt) => void) | undefined;
  const send = vi.fn(async (): Promise<ChatSendReceipt> => ({ delivery: 'prompt' }));
  const session = {
    ...(receipts ? { sendWithReceipt: send } : { send: vi.fn(async () => 'prompt') }),
    ...(reportsInputs && { onTurnInputReceipt: (listener: typeof report) => { report = listener; return () => {}; } }),
  } as unknown as ChatDriverSession;
  const run = { session: session as ChatDriverSession | undefined, turnId: undefined as string | undefined, ended: false, owner: Symbol() };
  const record: SessionRecord = newSessionRecord();
  const inputs = new TurnInputs({
    agentId: 'agent-1',
    session: () => run.session,
    sessionId: () => 'chat-1',
    turnId: () => run.turnId,
    ended: () => run.ended,
    ownsInput: (owner) => !run.ended && owner === run.owner,
    queueKind: () => queueKind,
    recordOf: () => record,
    unresolvedUncertain: () => 0,
  });
  inputs.sessionOpened(session, false, resumed);
  const start = (turnId: string, nativeTurnId?: string, trigger: Trigger = 'prompt') => {
    const observed = inputs.matchStart({ trigger, ...(nativeTurnId && { nativeTurnId }) });
    run.turnId = turnId;
    inputs.turnStarted(observed, trigger, turnId);
  };
  const end = (turnId = run.turnId) => {
    inputs.turnEnding(turnId);
    inputs.turnEnded(session, turnId);
    run.turnId = undefined;
  };
  /** Reserve a turn for a message and hand it to the driver. */
  const prompt = (messageId: string, nativeQueued = false) => {
    const token = inputs.reserveTurn(session, run.owner, Symbol(), nativeQueued);
    inputs.reserveInput(token, from(messageId));
    inputs.registerInputReceipt(session, `in-${messageId}`, token, from(messageId), []);
    return { token, sent: inputs.submit(session, [], 'prompt', run.owner, token, undefined, () => {}, undefined, {}) };
  };
  const carried = (turnId?: string) => inputs.getInputs(turnId).map((input) => input.messageId);
  return { inputs, run, session, send, record, start, end, prompt, carried, report: (receipt: ChatTurnInputReceipt) => report!(receipt) };
}

beforeEach(() => Object.assign(federation, { inputUnknown: 0, turnUnknown: 0, rejected: [], confirms: true }));

describe('TurnInputs on a driver without receipts', () => {
  it('gives a turn the one message that was waiting for it', async () => {
    const { inputs, session, start, end, prompt, carried } = setUp();
    await prompt('m1').sent;
    expect([inputs.awaitingTurnStart(session), inputs.pendingCount, inputs.waitingMessageIds()]).toEqual([true, 1, ['m1']]);

    start('t1');
    expect([inputs.awaitingTurnStart(session), inputs.pendingCount, inputs.waitingMessageIds()]).toEqual([false, 0, []]);
    expect(carried()).toEqual(['m1']);
    end();
    expect(carried('t1')).toEqual(['m1']);
    expect(carried()).toEqual([]);
  });

  it('says it does not know, rather than guess, once two messages overlap', async () => {
    const { inputs, start, end, prompt, carried } = setUp();
    await Promise.all([prompt('m1').sent, prompt('m2').sent]);
    expect(inputs.isOwnershipUnknown).toBe(true);
    expect(federation.inputUnknown).toBe(1);

    start('t1');
    end();
    start('t2');
    expect([carried('t1'), carried('t2')]).toEqual([[], []]);
    expect(inputs.pendingCount).toBe(0);
  });

  it('gives nothing to a turn the provider started itself', async () => {
    const { inputs, start, end, prompt, carried } = setUp();
    await prompt('m1').sent;
    start('own', undefined, 'system');
    expect([carried('own'), inputs.pendingCount]).toEqual([[], 1]);
    end();
    start('t1');
    expect(carried('t1')).toEqual(['m1']);
  });

  it('holds what follows a natively queued message until that message has its turn', async () => {
    const { inputs, run, session, start, end } = setUp({ queueKind: 'native' });
    start('t1', undefined, 'system');
    const token = inputs.reserveTurn(session, run.owner);
    expect(inputs.awaitsReceiptlessStart()).toBe(false);
    inputs.confirmQueuedStart(session, run.owner, token, 'queued');
    expect(inputs.awaitsReceiptlessStart()).toBe(true);
    await inputs.submit(session, [], 'queued', run.owner, token, undefined, () => {}, undefined, {});
    end();
    start('t2', undefined, 'queued');
    expect(inputs.awaitsReceiptlessStart()).toBe(false);
    // Its start already used the reservation up: a late confirmation holds nothing.
    inputs.confirmQueuedStart(session, run.owner, token, 'queued');
    expect(inputs.awaitsReceiptlessStart()).toBe(false);
  });

  it('reserves the turn a late steer started by itself, and gives up when another start came first', async () => {
    const promoted = setUp();
    promoted.start('ending', undefined, 'system');
    promoted.inputs.promoteSteer(promoted.session, promoted.run.owner, 'in-s', from('s'));
    expect(promoted.inputs.awaitsReceiptlessStart()).toBe(true);
    promoted.end();
    promoted.start('t2');
    expect(promoted.carried('t2')).toEqual(['s']);

    const lost = setUp();
    await lost.prompt('m1').sent;
    lost.start('t1');
    lost.inputs.loseSteer();
    expect(lost.carried('t1')).toEqual([]);
    expect(federation.rejected).toEqual(['t1']);
  });

  it('adds a steer to the running turn only when no other turn can have taken it', async () => {
    const { inputs, session, start, prompt, carried } = setUp();
    await prompt('m1').sent;
    start('t1');
    inputs.joinTurn(session, 't1', 'in-a', from('a'), false);
    expect(carried()).toEqual(['m1']);
    inputs.joinTurn(session, 't1', 'in-b', from('b'), true);
    inputs.joinTurn(session, 't1', 'in-b', from('b'), true);
    expect(carried()).toEqual(['m1', 'b']);
  });
});

describe('TurnInputs on a driver with send receipts', () => {
  it('waits for the very turn the receipt names', async () => {
    const { inputs, session, send, start, end, prompt, carried } = setUp({ receipts: true });
    send.mockResolvedValueOnce({ delivery: 'prompt', nativeTurn: { id: 'n1', completed: false } });
    await prompt('m1').sent;

    start('other', 'n0');
    expect([carried('other'), inputs.awaitingTurnStart(session)]).toEqual([[], true]);
    end();
    start('t1', 'n1');
    expect([carried('t1'), inputs.awaitingTurnStart(session)]).toEqual([['m1'], false]);
  });

  it('binds a message whose turn started before the receipt arrived', async () => {
    const { send, start, prompt, carried } = setUp({ receipts: true });
    let answer!: (receipt: ChatSendReceipt) => void;
    send.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    const { sent } = prompt('m1');
    start('t1', 'n1');
    expect(carried('t1')).toEqual([]);
    answer({ delivery: 'prompt', nativeTurn: { id: 'n1', completed: false } });
    await sent;
    expect(carried('t1')).toEqual(['m1']);
  });

  it('waits for nothing after a failed send, a finished turn, or a cleared conversation', async () => {
    const { inputs, run, session, send, record, start, prompt, carried } = setUp({ receipts: true });
    send.mockRejectedValueOnce(new Error('pipe closed'));
    await expect(prompt('m1').sent).rejects.toThrow('pipe closed');
    expect(inputs.pendingCount).toBe(0);

    send.mockResolvedValueOnce({ delivery: 'prompt', nativeTurn: { id: 'n1', completed: true } });
    await prompt('m2').sent;
    expect(inputs.pendingCount).toBe(0);

    send.mockResolvedValueOnce({ delivery: 'prompt', nativeTurn: { id: 'n3', completed: false } });
    const { token, sent } = prompt('m3');
    run.owner = Symbol();
    inputs.forgetReservations();
    await sent;
    // Before the next start, which would take a wrongly stored receipt out again.
    expect(record.submissions.pending.size).toBe(0);
    start('t3', 'n3');
    expect([inputs.pendingCount, inputs.waitingMessageIds(), carried('t3')]).toEqual([0, [], []]);
    await expect(inputs.submit(session, [], 'prompt', Symbol(), token, undefined, () => {}, undefined, {})).rejects.toThrow('changed before input dispatch');
  });

  it('marks a start as ended only by its own end', async () => {
    const { inputs, send, record, start, prompt } = setUp({ receipts: true });
    let answer!: (receipt: ChatSendReceipt) => void;
    send.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    const { sent } = prompt('m1');
    start('t1', 'n1');
    inputs.turnEnding('other');
    expect(record.submissions.observed.get('n1')?.ended).toBe(false);
    inputs.turnEnding('t1');
    expect([record.submissions.observed.get('n1')?.ended, record.submissions.current?.ended]).toEqual([true, true]);
    answer({ delivery: 'prompt' });
    await sent;
  });

  it('invents no owner when the start it names may have been forgotten', async () => {
    const { inputs, send, start, end, prompt } = setUp({ receipts: true });
    let answer!: (receipt: ChatSendReceipt) => void;
    send.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    const { sent } = prompt('m1');
    for (let i = 0; i < 65; i++) { start(`t${i}`, `n${i}`); end(); }
    answer({ delivery: 'prompt', nativeTurn: { id: 'n0', completed: false } });
    await sent;
    expect([inputs.pendingCount, inputs.waitingMessageIds(), federation.inputUnknown]).toEqual([0, [], 1]);
  });
});

describe('TurnInputs on a driver that lists what a turn consumed', () => {
  it('takes the list over its own reservations', async () => {
    const { inputs, start, prompt, carried, report } = setUp({ reportsInputs: true });
    await Promise.all([prompt('m1').sent, prompt('m2').sent]);
    start('t1');
    expect(carried()).toEqual([]);

    report({ turnId: 't1', inputIds: ['in-m1', 'in-m2'] });

    expect(carried()).toEqual(['m1', 'm2']);
    expect([inputs.isOwnershipUnknown, inputs.pendingCount]).toEqual([false, 0]);
  });

  it.each([
    ['input it was never given', ['in-m1', 'in-made-up']],
    ['the same input twice', ['in-m1', 'in-m1']],
    ['nothing', []],
  ])('refuses a list naming %s, for good', async (_name, inputIds) => {
    const { start, prompt, carried, report } = setUp({ reportsInputs: true });
    await prompt('m1').sent;
    start('t1');
    expect(carried()).toEqual(['m1']);
    report({ turnId: 't1', inputIds });
    expect(carried()).toEqual([]);
    report({ turnId: 't1', inputIds: ['in-m1'] });
    expect(carried()).toEqual([]);
  });

  it('keeps a turn unknown while the list may still grow', async () => {
    const { start, prompt, carried, report } = setUp({ reportsInputs: true });
    await Promise.all([prompt('m1').sent, prompt('m2').sent]);
    start('t1');
    report({ turnId: 't1', inputIds: ['in-m1'] });
    expect(carried()).toEqual([]);
    report({ turnId: 't1', inputIds: ['in-m1', 'in-m2'] });
    expect(carried()).toEqual(['m1', 'm2']);
  });
});

it.each([false, true])('distrusts turns of a resumed conversation that nobody here asked for (receipts: %s)', async (receipts) => {
  const resumed = setUp({ resumed: true, receipts });
  resumed.send.mockResolvedValue({ delivery: 'prompt', nativeTurn: { id: 'n2', completed: false } });
  resumed.start('t1');
  expect(federation.turnUnknown).toBe(1);
  await resumed.prompt('m1').sent;
  resumed.end();
  resumed.start('t2', 'n2');
  expect(federation.turnUnknown).toBe(1);

  setUp({ receipts }).start('t1');
  expect(federation.turnUnknown).toBe(1);
});
