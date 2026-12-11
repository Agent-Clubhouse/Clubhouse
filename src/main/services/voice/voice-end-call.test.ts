import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../log-service', () => ({ appLog: vi.fn() }));

import { FakeVoiceSession } from './__tests__/fake-voice-backend';
import { appLog } from '../log-service';
import { CHECKING_LINE, VoiceDispatcherBridge } from './dispatcher-bridge';
import type { VoiceDispatcherPort } from './dispatcher-port';
import {
  CONFIRM_INPUT_QUIET_MS, END_CALL_CONFIRM_MS, END_CALL_INSTRUCTION, GOODBYE_CAP_MS, GOODBYE_GRACE_MS, GOODBYE_LINE, STAYING_LINE, VoiceEndCall,
  WAITING_PERSON_LINE, WAITING_REQUEST_LINE, isConfirmYes, isHangUp, unclearHangUp, unclearHangUpLine,
} from './voice-end-call';

/** Manual timers. */
const clock = { now: 0, timers: [] as Array<{ at: number; fn: () => void; live: boolean }> };
function advance(ms: number) {
  const until = clock.now + ms;
  for (;;) {
    const next = clock.timers.filter((t) => t.live && t.at <= until).sort((a, b) => a.at - b.at)[0];
    if (!next) break;
    clock.now = next.at;
    next.live = false;
    next.fn();
  }
  clock.now = until;
}
const timers = {
  setTimer: (fn: () => void, ms: number) => { const t = { at: clock.now + ms, fn, live: true }; clock.timers.push(t); return t; },
  clearTimer: (t: unknown) => { if (t) (t as { live: boolean }).live = false; },
};

let session: FakeVoiceSession;
let end: ReturnType<typeof vi.fn<() => void>>;
let pending: number;
let waiting: boolean;
let endCall: VoiceEndCall;

/** The person says something, then the voice model hands it on. */
function personAsks(id: string, words: string): boolean | string {
  session.speechStarted();
  session.hear(words);
  return endCall.delegated(id, words);
}

beforeEach(() => {
  clock.now = 0;
  clock.timers = [];
  session = new FakeVoiceSession('live_end');
  end = vi.fn<() => void>();
  pending = 0;
  waiting = false;
  endCall = new VoiceEndCall(session, { pendingRequests: () => pending, waitingOnPerson: () => waiting, end, ...timers });
});

describe('what counts as hanging up', () => {
  it.each(['Bye.', 'okay, bye', 'Goodbye!', 'Hang up, please.', "that's all, thanks, bye", 'that’s all, thanks', 'You can hang up.', 'End the call.', 'bye for now', 'Alright, thank you, bye.'])('"%s" is a hang-up', (text) => {
    expect(isHangUp(text)).toBe(true);
  });
  it.each(['', 'okay', 'thanks', 'Say bye to the helper.', 'Hang up the build job', 'Is that all?', 'Stop the tests', 'bye the way, what failed?', 'yes'])('"%s" is not', (text) => {
    expect(isHangUp(text)).toBe(false);
  });
  it('a yes is plain: "yes", "yeah, hang up anyway"; not "yes but wait"', () => {
    expect(isConfirmYes('Yes.')).toBe(true);
    expect(isConfirmYes('Yeah')).toBe(true);
    expect(isConfirmYes('Yes, hang up anyway.')).toBe(true);
    expect(isConfirmYes('yes but wait')).toBe(false);
    expect(isConfirmYes('no')).toBe(false);
  });
  it('the instruction line and every spoken line have no Dispatcher or controller words', () => {
    for (const text of [END_CALL_INSTRUCTION, GOODBYE_LINE, WAITING_REQUEST_LINE, WAITING_PERSON_LINE, STAYING_LINE]) {
      expect(text).not.toMatch(/\bdispatcher\b|\bcontroller\b/i);
    }
  });
});

describe('hanging up by voice', () => {
  it.each(['bye', 'goodbye', "that's all, thanks, bye", 'hang up'])('ends after a goodbye line for %s', (text) => {
    expect(personAsks('goodbye', text)).toBe(true);
    expect(session.answers.at(-1)?.text).toBe(GOODBYE_LINE);
    advance(GOODBYE_GRACE_MS);
    expect(end).toHaveBeenCalledTimes(1);
  });

  it('records only decision metadata for rejected and deferred requests', () => {
    vi.mocked(appLog).mockClear();
    expect(personAsks('other', 'Check my private task')).toBe(false);
    pending = 1;
    expect(personAsks('bye', 'bye')).toBe(true);
    expect(appLog).toHaveBeenNthCalledWith(1, 'voice:end-call', 'info', 'Voice end-call decision', { meta: { outcome: 'refused', reason: 'not_hang_up' } });
    expect(appLog).toHaveBeenNthCalledWith(2, 'voice:end-call', 'info', 'Voice end-call decision', { meta: { outcome: 'deferred', reason: 'pending_request' } });
  });

  it('intent → goodbye → one end, after the goodbye has had time', () => {
    expect(personAsks('d1', 'Okay, bye.')).toBe(true);
    expect(session.answers).toEqual([{ delegationId: 'd1', text: GOODBYE_LINE, kind: 'final' }]);
    expect(end).not.toHaveBeenCalled();
    advance(GOODBYE_GRACE_MS);
    expect(end).toHaveBeenCalledTimes(1);
  });

  it('a second hang-up (or any request) while ending is a no-op that is consumed', () => {
    personAsks('d1', 'Bye.');
    expect(personAsks('d2', 'Bye!')).toBe(true);
    expect(personAsks('d3', 'What is the build status?')).toBe(true);
    advance(GOODBYE_GRACE_MS * 3);
    expect(end).toHaveBeenCalledTimes(1);
    expect(session.answers.map((a) => a.text)).toEqual([GOODBYE_LINE]);
  });

  it('anything else is left to the bridge', () => {
    expect(personAsks('d1', 'What is the build status?')).toBe(false);
    expect(session.answers).toEqual([]);
    advance(60_000);
    expect(end).not.toHaveBeenCalled();
  });

  it('a session that closes first cancels the pending end', () => {
    personAsks('d1', 'Bye.');
    session.end('requested');
    advance(GOODBYE_GRACE_MS);
    expect(end).not.toHaveBeenCalled();
  });
});

describe('a hang-up after other words (#5375)', () => {
  it.each([
    'Awesome. Thank you. Hang up',
    'Perfect, thanks so much. Bye.',
    'Sounds good, goodbye.',
    'Got it. Thanks. Hang up.',
    'Great, appreciate it, bye now',
    // Every earlier sentence only a closing or a plain acknowledgement (#5375 review).
    'Goodbye. Hang up.',
    'Bye. Hang up.',
    'Hang up. Bye.',
    "That's it. Bye bye.",
    'Thanks, that is all. Hang up.',
    'That is all. Talk to you later.',
    'OK. Thanks. That is it. Hang up.',
    'Yeah. Bye.',
    'Okay. I think that is it for now. Bye.',
    'Thanks. Goodbye. Talk to you later.',
    'Talk to you later. Bye.',
  ])('a pleasantry or closing before a hang-up ends the call with no question: "%s"', (text) => {
    expect(unclearHangUp(text)).toBeNull();
    expect(isHangUp(text)).toBe(true);
    expect(personAsks('d1', text)).toBe(true);
    expect(session.answers).toEqual([{ delegationId: 'd1', text: GOODBYE_LINE, kind: 'final' }]);
    advance(GOODBYE_GRACE_MS);
    expect(end).toHaveBeenCalledTimes(1);
  });

  it.each([
    "Don't hang up.",
    'Not yet.',
    'Not yet. Hang up?',
    "Wait. Don't hang up.",
    'Before you hang up, check the build.',
    'Should I hang up?',
    'Should I hang up? Bye.',
    'If the tests pass then hang up.',
    'If the tests pass. Then hang up.',
    'Once it lands. Bye.',
    'No. Bye.',
    // Every n't contraction, with or without the apostrophe: each would otherwise be asked about.
    "Can't stop now. Bye.", 'Cant stop now. Bye.', "Won't take long. Bye.", 'Wont take long. Bye.',
    "Isn't it done. Hang up.", 'Isnt it done. Hang up.', "Didn't finish. Bye.", 'Didnt finish. Bye.',
    "Wasn't me. Bye.", 'Wasnt me. Bye.', "Shouldn't matter. Hang up.", 'Shouldnt matter. Hang up.',
    "Couldn't hear you. Bye.", 'Couldnt hear you. Bye.', "Wouldn't do that. Bye.", 'Wouldnt do that. Bye.',
    "Doesn't matter. Bye.", "Aren't they done. Bye.", "Haven't heard back. Bye.", 'I cannot stay. Bye.',
  ])('a negation, condition or question never ends the call and asks nothing: "%s"', (text) => {
    expect(isHangUp(text)).toBe(false);
    expect(unclearHangUp(text)).toBeNull();
    expect(personAsks('d1', text)).toBe(false);
    expect(session.answers).toEqual([]);
    advance(60_000);
    expect(end).not.toHaveBeenCalled();
  });

  it.each([
    ['Check the build. Hang up.', 'Check the build'],
    ['Awesome. File that bug. Then hang up.', 'File that bug'],
    ['Tell the phone team. Thanks. Bye.', 'Tell the phone team'],
  ])('other words first: "%s" is asked about, naming them, and never dropped silently', (text, rest) => {
    expect(unclearHangUp(text)).toBe(rest);
    expect(personAsks('d1', text)).toBe(true);
    expect(session.answers).toEqual([{ delegationId: 'd1', text: unclearHangUpLine(rest), kind: 'final' }]);
    expect(session.answers[0].text).toContain(rest);
    expect(end).not.toHaveBeenCalled();
  });

  it('a yes to that question hangs up, read from the microphone; a no keeps the call', () => {
    personAsks('d1', 'Check the build. Hang up.');
    expect(personAsks('d2', 'Yes')).toBe(true);
    expect(session.linesFor('d2')).toEqual([GOODBYE_LINE]);
    advance(GOODBYE_GRACE_MS);
    expect(end).toHaveBeenCalledTimes(1);
  });

  it('a no to that question sends the earlier words on as the request, and keeps the call', () => {
    personAsks('d1', 'Check the build. Hang up.');
    expect(personAsks('d2', 'No')).toBe('Check the build');
    expect(session.linesFor('d2')).toEqual([]);
    advance(60_000);
    expect(end).not.toHaveBeenCalled();
  });

  it('a no to "hang up anyway?" (nothing named) is only acknowledged', () => {
    pending = 1;
    personAsks('d1', 'Bye.');
    expect(personAsks('d2', 'No')).toBe(true);
    expect(session.linesFor('d2')).toEqual([STAYING_LINE]);
  });

  it('the question repeats only so much of their words', () => {
    const long = `Check ${'the very long build name '.repeat(20)}now`;
    const line = unclearHangUpLine(long);
    expect(line.length).toBeLessThan(220);
    expect(line).toContain('…');
    expect(line).not.toMatch(/\bdispatcher\b|\bcontroller\b/i);
  });
});

describe('deferred while something is waiting', () => {
  it.each(
    [
      { kind: 'waiting-request', requests: 1, person: false, question: WAITING_REQUEST_LINE },
      { kind: 'waiting-person', requests: 0, person: true, question: WAITING_PERSON_LINE },
    ].flatMap((state) => ['Yes.', 'No.'].map((answer) => ({ ...state, answer }))),
  )('$kind: after the voice speaks its question, the person’s $answer is consumed', ({ requests, person, question, answer }) => {
    pending = requests;
    waiting = person;
    expect(personAsks('d1', 'Bye.')).toBe(true);
    expect(session.linesFor('d1')).toEqual([question]);
    session.say(question);
    expect(end).not.toHaveBeenCalled();
    expect(personAsks('d2', answer)).toBe(true);
    expect(session.linesFor('d2')).toEqual([answer === 'Yes.' ? GOODBYE_LINE : STAYING_LINE]);
    advance(GOODBYE_GRACE_MS);
    expect(end).toHaveBeenCalledTimes(answer === 'Yes.' ? 1 : 0);
  });

  it('a request still waiting on its answer: asks first, and ends only on the person’s spoken yes', () => {
    pending = 1;
    expect(personAsks('d1', 'Bye.')).toBe(true);
    expect(session.answers).toEqual([{ delegationId: 'd1', text: WAITING_REQUEST_LINE, kind: 'final' }]);
    advance(GOODBYE_GRACE_MS * 2);
    expect(end).not.toHaveBeenCalled();
    expect(personAsks('d2', 'Yes.')).toBe(true);
    expect(session.linesFor('d2')).toEqual([GOODBYE_LINE]);
    advance(GOODBYE_GRACE_MS);
    expect(end).toHaveBeenCalledTimes(1);
  });

  it('voice output never answers its own question; only later person input can confirm without a hand-off', () => {
    pending = 1;
    personAsks('d1', 'Bye.');
    session.say(WAITING_REQUEST_LINE);
    session.say('Yes.');
    advance(CONFIRM_INPUT_QUIET_MS);
    expect(end).not.toHaveBeenCalled();
    session.speechStarted();
    session.hear('Yes.');
    advance(CONFIRM_INPUT_QUIET_MS);
    expect(end).toHaveBeenCalledTimes(1);
  });

  it('collects the person’s later transcript fragments before deciding a yes without a hand-off', () => {
    waiting = true;
    personAsks('d1', 'Bye.');
    session.say(WAITING_PERSON_LINE);
    session.speechStarted();
    session.hear('Yes');
    advance(CONFIRM_INPUT_QUIET_MS - 1);
    session.hear(' but wait.');
    advance(CONFIRM_INPUT_QUIET_MS * 2);
    expect(end).not.toHaveBeenCalled();
  });

  it('something waiting on the person: says so', () => {
    waiting = true;
    personAsks('d1', 'Hang up.');
    expect(session.linesFor('d1')).toEqual([WAITING_PERSON_LINE]);
    expect(end).not.toHaveBeenCalled();
  });

  it('the yes is read from the microphone, never from the request text', () => {
    pending = 1;
    personAsks('d1', 'Bye.');
    session.speechStarted();
    session.hear('Hmm, what was the last thing?');
    // The request says yes, but the person didn't.
    expect(endCall.delegated('d2', 'Yes.')).toBe(false);
    advance(GOODBYE_GRACE_MS);
    expect(end).not.toHaveBeenCalled();
  });

  it('a yes heard and answered by the voice without a hand-off still ends, once', () => {
    pending = 1;
    personAsks('d1', 'Bye.');
    session.speechStarted();
    session.hear('Yeah.');
    session.say('Okay.');
    session.say(' Hanging up.');
    advance(CONFIRM_INPUT_QUIET_MS);
    expect(end).toHaveBeenCalledTimes(1);
  });

  it('lapses after the confirm window', () => {
    pending = 1;
    personAsks('d1', 'Bye.');
    advance(END_CALL_CONFIRM_MS);
    expect(personAsks('d2', 'Yes.')).toBe(false);
    advance(GOODBYE_GRACE_MS);
    expect(end).not.toHaveBeenCalled();
  });

  it('lapses on any other request, which goes on as usual; a no is only acknowledged', () => {
    pending = 1;
    personAsks('d1', 'Bye.');
    expect(personAsks('d2', 'Actually, what failed?')).toBe(false);
    expect(personAsks('d3', 'Yes.')).toBe(false);
    personAsks('d4', 'Bye.');
    expect(personAsks('d5', 'No.')).toBe(true);
    expect(session.linesFor('d5')).toEqual([STAYING_LINE]);
    advance(END_CALL_CONFIRM_MS * 2);
    expect(end).not.toHaveBeenCalled();
  });
});

describe('inside the voice boundary', () => {
  function spyPort(): VoiceDispatcherPort & Record<string, ReturnType<typeof vi.fn>> {
    return {
      available: vi.fn(() => true),
      displayName: vi.fn(() => 'Juniper'),
      personality: vi.fn(() => ({ preset: 'friendly', text: '' })),
      sendCallContextRequest: vi.fn(() => ({ sent: Promise.resolve({ kind: 'unavailable' as const }), cancel() {} })),
      sendVoiceMessage: vi.fn(async () => ({ kind: 'sent' as const })),
      addVoiceNote: vi.fn(async () => undefined),
      waitingOnPerson: vi.fn(() => null),
      waitingItems: vi.fn(() => ({ status: 'fresh' as const, capturedAt: 0, items: [] })),
      listAsks: vi.fn(() => []),
      onAsksChanged: vi.fn(() => (): void => undefined),
      turnCarries: vi.fn(() => false),
      turnIsNews: vi.fn(() => false),
      onDispatcherEvent: vi.fn(() => (): void => undefined),
    };
  }

  it('through the real bridge, a hang-up never reaches the Dispatcher: nothing sent, noted, queued or checked', async () => {
    const port = spyPort();
    const ender: VoiceEndCall = new VoiceEndCall(session, { pendingRequests: () => bridge.pending.length, waitingOnPerson: () => port.waitingOnPerson() !== null, end, ...timers });
    const bridge: VoiceDispatcherBridge = new VoiceDispatcherBridge(session, port, { endCall: (id, request) => ender.delegated(id, request), ...timers, now: () => clock.now });
    session.speechStarted();
    session.hear('Okay, bye.');
    session.delegate('d1');
    await new Promise((resolve) => setImmediate(resolve));
    expect(port.sendVoiceMessage).not.toHaveBeenCalled();
    expect(bridge.pending).toEqual([]);
    expect(session.linesFor('d1')).toEqual([GOODBYE_LINE]);
    expect(session.linesFor('d1')).not.toContain(CHECKING_LINE);
    advance(GOODBYE_GRACE_MS);
    expect(end).toHaveBeenCalledTimes(1);
    await bridge.stop();
  });

  it('through the real bridge, a no to an unclear hang-up sends its earlier words to the Dispatcher, not the "no"', async () => {
    const port = spyPort();
    const ender: VoiceEndCall = new VoiceEndCall(session, { pendingRequests: () => bridge.pending.length, waitingOnPerson: () => false, end, ...timers });
    const bridge: VoiceDispatcherBridge = new VoiceDispatcherBridge(session, port, { endCall: (id, request) => ender.delegated(id, request), ...timers, now: () => clock.now });
    session.speechStarted();
    session.hear('Check the build. Hang up.');
    session.delegate('d1');
    expect(session.linesFor('d1')).toEqual([unclearHangUpLine('Check the build')]);
    session.speechStarted();
    session.hear('No.');
    session.delegate('d2');
    await vi.waitFor(() => expect(port.sendVoiceMessage).toHaveBeenCalledTimes(1));
    expect(vi.mocked(port.sendVoiceMessage).mock.calls[0][0]).toBe('Check the build');
    expect(session.linesFor('d2')).toContain(CHECKING_LINE);
    advance(GOODBYE_GRACE_MS);
    expect(end).not.toHaveBeenCalled();
    await bridge.stop();
  });

  it('through the real bridge, a request waiting on its answer defers the hang-up, and other words still go to the Dispatcher', async () => {
    const port = spyPort();
    const ender: VoiceEndCall = new VoiceEndCall(session, { pendingRequests: () => bridge.pending.length, waitingOnPerson: () => false, end, ...timers });
    const bridge: VoiceDispatcherBridge = new VoiceDispatcherBridge(session, port, { endCall: (id, request) => ender.delegated(id, request), ...timers, now: () => clock.now });
    session.speechStarted();
    session.hear('Is the build green?');
    session.delegate('d1');
    await vi.waitFor(() => expect(port.sendVoiceMessage).toHaveBeenCalledTimes(1));
    session.speechStarted();
    session.hear('Bye.');
    session.delegate('d2');
    expect(session.linesFor('d2')).toEqual([WAITING_REQUEST_LINE]);
    expect(port.sendVoiceMessage).toHaveBeenCalledTimes(1);
    advance(GOODBYE_GRACE_MS);
    expect(end).not.toHaveBeenCalled();
    await bridge.stop();
  });
});

describe('waiting for goodbye playback to drain (#5254)', () => {
  it('waits past GOODBYE_GRACE_MS for playbackDrained() and ends once when it arrives', () => {
    const onGoodbyeStarted = vi.fn();
    const ender = new VoiceEndCall(session, { pendingRequests: () => 0, waitingOnPerson: () => false, end, onGoodbyeStarted, ...timers });
    // Premature drain before hang-up is ignored.
    ender.playbackDrained();
    expect(end).not.toHaveBeenCalled();

    session.speechStarted();
    session.hear('Okay, bye.');
    expect(ender.delegated('d1', 'Okay, bye.')).toBe(true);
    expect(session.linesFor('d1')).toEqual([GOODBYE_LINE]);
    expect(onGoodbyeStarted).toHaveBeenCalledTimes(1);

    // Still playing past the old 2.5 s grace window: must not cut off.
    advance(GOODBYE_GRACE_MS + 1_500);
    expect(end).not.toHaveBeenCalled();

    // Playback drains: ends immediately, once.
    ender.playbackDrained();
    expect(end).toHaveBeenCalledTimes(1);

    // Duplicate drain or safety cap firing later never ends twice.
    ender.playbackDrained();
    advance(GOODBYE_CAP_MS * 2);
    expect(end).toHaveBeenCalledTimes(1);
  });

  it('fires the safety cap when no playbackDrained() arrives', () => {
    const onGoodbyeStarted = vi.fn();
    const ender = new VoiceEndCall(session, { pendingRequests: () => 0, waitingOnPerson: () => false, end, onGoodbyeStarted, ...timers });
    session.speechStarted();
    session.hear('Bye.');
    expect(ender.delegated('d1', 'Bye.')).toBe(true);
    expect(onGoodbyeStarted).toHaveBeenCalledTimes(1);

    advance(GOODBYE_CAP_MS - 1);
    expect(end).not.toHaveBeenCalled();
    advance(1);
    expect(end).toHaveBeenCalledTimes(1);

    // Late drain after the cap is a no-op.
    ender.playbackDrained();
    expect(end).toHaveBeenCalledTimes(1);
  });

  it('user-pressed End (session close) cancels the pending cap and ignores late drain', () => {
    const onGoodbyeStarted = vi.fn();
    const ender = new VoiceEndCall(session, { pendingRequests: () => 0, waitingOnPerson: () => false, end, onGoodbyeStarted, ...timers });
    session.speechStarted();
    session.hear('Bye.');
    expect(ender.delegated('d1', 'Bye.')).toBe(true);

    // User presses End: session closes immediately.
    session.end('requested');
    ender.playbackDrained();
    advance(GOODBYE_CAP_MS * 2);
    expect(end).not.toHaveBeenCalled();
  });

  it('never ends before the GOODBYE_GRACE_MS floor even if playbackDrained() arrives early', () => {
    const onGoodbyeStarted = vi.fn();
    const ender = new VoiceEndCall(session, { pendingRequests: () => 0, waitingOnPerson: () => false, end, onGoodbyeStarted, ...timers });
    session.speechStarted();
    session.hear('Bye.');
    expect(ender.delegated('d1', 'Bye.')).toBe(true);

    // Early drain at 1 s: held until the 2.5 s floor elapses.
    advance(1_000);
    ender.playbackDrained();
    expect(end).not.toHaveBeenCalled();

    advance(GOODBYE_GRACE_MS - 1_001);
    expect(end).not.toHaveBeenCalled();
    advance(1);
    expect(end).toHaveBeenCalledTimes(1);

    // Safety cap later never ends a second time.
    advance(GOODBYE_CAP_MS * 2);
    expect(end).toHaveBeenCalledTimes(1);
  });

  it('the "hang up anyway?" delegated confirmation path speaks goodbye and waits for drain (with floor and cap)', () => {
    const onGoodbyeStarted = vi.fn();
    const ender = new VoiceEndCall(session, { pendingRequests: () => 1, waitingOnPerson: () => false, end, onGoodbyeStarted, ...timers });
    session.speechStarted();
    session.hear('Bye.');
    expect(ender.delegated('d1', 'Bye.')).toBe(true);
    expect(session.linesFor('d1')).toEqual([WAITING_REQUEST_LINE]);
    expect(onGoodbyeStarted).not.toHaveBeenCalled();

    session.speechStarted();
    session.hear('Yes.');
    expect(ender.delegated('d2', 'Yes.')).toBe(true);
    expect(session.linesFor('d2')).toEqual([GOODBYE_LINE]);
    expect(onGoodbyeStarted).toHaveBeenCalledTimes(1);

    advance(GOODBYE_GRACE_MS);
    expect(end).not.toHaveBeenCalled();
    ender.playbackDrained();
    expect(end).toHaveBeenCalledTimes(1);
  });

  it('the "hang up anyway?" non-delegated confirmation path ends immediately with no dead air', () => {
    const onGoodbyeStarted = vi.fn();
    const ender = new VoiceEndCall(session, { pendingRequests: () => 1, waitingOnPerson: () => false, end, onGoodbyeStarted, ...timers });
    session.speechStarted();
    session.hear('Bye.');
    expect(ender.delegated('d1', 'Bye.')).toBe(true);
    session.speechStarted();
    session.hear('Yeah.');
    session.say('Okay, hanging up.');
    advance(CONFIRM_INPUT_QUIET_MS);
    expect(onGoodbyeStarted).not.toHaveBeenCalled();
    expect(end).toHaveBeenCalledTimes(1);
    advance(GOODBYE_CAP_MS * 2);
    expect(end).toHaveBeenCalledTimes(1);
  });
});

describe('a clear goodbye: a one-word sign-off and a quick end (#5479)', () => {
  it.each([
    "Okay, that's it for now, bye",
    "Alright, that's all for now, goodbye.",
    'Great, thanks so much, bye bye',
  ])('"%s" is a hang-up whether its parts end in commas or periods', (text) => {
    expect(isHangUp(text)).toBe(true);
    expect(isHangUp(text.replace(/,/g, '.'))).toBe(true);
  });

  it.each([
    'Okay, run the tests, bye', "Not yet, that's all, bye", 'Thanks, check the build, then bye', 'Okay, so what failed, bye?', 'Yeah, bye?',
    // An affirmation answering a question, not a goodbye.
    "Yes, that's it.", "Yeah, that's all", "Yes. That's it.", "Sure, that's it",
  ])('"%s" is still not', (text) => {
    expect(isHangUp(text)).toBe(false);
  });

  it.each(['Yeah. Bye.', 'Sure, bye', 'Yes, hang up', "Okay, that's it for now, bye"])('"%s" is still a hang-up', (text) => {
    expect(isHangUp(text)).toBe(true);
  });

  it('the goodbye is one word, and the voice is told to say only what comes back', () => {
    expect(GOODBYE_LINE).toMatch(/^\S+$/);
    expect(END_CALL_INSTRUCTION).toContain('say exactly those words and nothing more');
  });

  function sayBye(onGoodbyeStarted = vi.fn()): VoiceEndCall {
    const ender = new VoiceEndCall(session, { pendingRequests: () => 0, waitingOnPerson: () => false, end, onGoodbyeStarted, ...timers });
    session.speechStarted();
    session.hear('Okay, bye.');
    expect(ender.delegated('d1', 'Okay, bye.')).toBe(true);
    return ender;
  }

  it('a goodbye that has played by 1.5 s ends the call then', () => {
    const ender = sayBye();
    advance(1_200);
    ender.playbackDrained();
    advance(299);
    expect(end).not.toHaveBeenCalled();
    advance(1);
    expect(end).toHaveBeenCalledTimes(1);
    expect(appLog).toHaveBeenCalledWith('voice:end-call', 'info', 'Voice hang-up ending the call', { meta: { after: 'drain' } });
  });

  it('with no drain reported (a caller that never sends it), the call still ends 4 s after the goodbye began', () => {
    sayBye();
    advance(3_999);
    expect(end).not.toHaveBeenCalled();
    advance(1);
    expect(end).toHaveBeenCalledTimes(1);
    expect(appLog).toHaveBeenCalledWith('voice:end-call', 'info', 'Voice hang-up ending the call', { meta: { after: 'cap' } });
  });
});
