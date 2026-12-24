import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./voice-credentials', () => ({ isVoiceEnabled: () => true, resolveVoiceKey: () => null }));

// The real gate pulls in the whole runtime; the arbiter is tested against a stand-in here
// and against the real gate in voice-full-stack.test.ts.
vi.mock('../voice-approval-gate', () => ({
  listVoiceTapNotices: vi.fn(() => []),
  approveByVoice: vi.fn(), listVoiceApprovals: vi.fn(() => []), onVoiceApprovalsChanged: vi.fn(() => () => {}), openVoiceApprovalCall: vi.fn(),
}));

import type { VoiceApprovalItem } from '../voice-approval-gate';
import {
  ALLOWED_LINE, CONFIRM_GRACE_MS, ConsentArbiter, INPUT_SETTLE_MS, LEAVE_LINE, LISTEN_WINDOW_MS, OUTPUT_QUIET_MS, REMIND_LINE,
  SPOKEN_CHARS_PER_SECOND, TAP_LINE, classifyConsent, isPureNo, type ConsentGate,
} from './consent-arbiter';
import { AgentWaitingError } from '../agent-runtime/agent-waiting';
import { CHECKING_LINE, TERMINAL_WAITING_LINE, VoiceDispatcherBridge } from './dispatcher-bridge';
import type { VoiceDispatcherPort } from './dispatcher-port';
import { FakeVoiceSession } from './__tests__/fake-voice-backend';
import { requestVoiceCallContext, writeVoiceCallContext } from './voice-call-context';

const item = (requestId = 'perm-1', fingerprint = 'fp-1'): VoiceApprovalItem => ({
  agentId: 'agent-1', requestId, toolName: 'Bash', question: `Navi's helper wants to run "npm test" in Clubhouse. Should I allow it?`, fingerprint, code: 'amber birch', createdAt: 1,
});

let items: VoiceApprovalItem[];
let changed: Array<() => void>;
let approve: ReturnType<typeof vi.fn>;
let closed: number;
let session: FakeVoiceSession;
let arbiter: ConsentArbiter;
let notices: Array<{ key: string; line: string }>;

function gate(): ConsentGate {
  return {
    list: () => items,
    notices: () => notices,
    onChanged: (l) => { changed.push(l); return () => { changed = changed.filter((x) => x !== l); }; },
    open: (sessionId) => ({ sessionId, close: () => { closed++; } }),
    approve: approve as unknown as ConsentGate['approve'],
  };
}

const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
/** How long a line takes to play, by the arbiter's estimate. */
const playback = (line: string) => Math.max(OUTPUT_QUIET_MS, Math.ceil((line.length * 1000) / SPOKEN_CHARS_PER_SECOND));
/** The voice speaks the question, then it has finished playing. */
function askAndFinish(): string | null {
  const q = arbiter.takeLine();
  session.say(q ?? '');
  vi.advanceTimersByTime(playback(q ?? ''));
  return q;
}
/** The person says something, then is quiet until the utterance ends and any yes has waited out its grace. */
function personSays(words: string): void {
  session.hear(words);
  vi.advanceTimersByTime(INPUT_SETTLE_MS + CONFIRM_GRACE_MS);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  items = [item()];
  notices = [];
  changed = [];
  closed = 0;
  approve = vi.fn(async () => 'approved');
  session = new FakeVoiceSession('call_1');
  arbiter = new ConsentArbiter(session, { now: () => Date.now(), gate: gate(), log: vi.fn() });
});

afterEach(() => {
  arbiter.stop();
  vi.useRealTimers();
});

describe('classifyConsent', () => {
  // Whole-utterance match: only the four phrases, with "okay" and "please" beside them (case and punctuation aside).
  it.each([
    'yes', 'Yes.', 'yeah', 'Yeah!', 'sounds good', 'Sounds good.', 'go ahead', 'Go ahead.',
    'yeah, sounds good', 'yes please', 'okay, go ahead', 'yeah yeah', 'okay yes', 'sounds good, go ahead please',
    'Yes, please.', 'go ahead please', 'yes yes', 'please, go ahead', 'ok, sounds good', 'Okay, okay, yeah.',
  ])('%s approves', (text) => {
    expect(classifyConsent(text)).toBe('yes');
  });

  it.each([
    'ok', 'Okay!', 'okay', 'please', 'okay please', 'please okay', 'sure', 'alright', 'fine', 'correct', "that's fine", 'please do',
    'absolutely', 'go for it', 'yep', 'yup', 'do it', 'approve', 'allow it', 'run it', 'proceed', 'sure, go ahead',
    'yeah that sounds good', 'yes sure', 'okay fine', 'yep, go ahead', 'alright, yes',
  ])('%s is not made only of the four and okay or please, so it is not consent', (text) => {
    expect(classifyConsent(text)).not.toBe('yes');
  });

  it.each([['no', true], ['not yet', true], ['no thanks', true], ["don't", true], ['nope, not now', true],
    ['not now, but can you check the CI status?', false], ['no, run the linter instead', false], ['yes', false]] as const)(
    'isPureNo(%s) is %s', (text, pure) => { expect(isPureNo(text)).toBe(pure); },
  );

  it.each([
    'no', 'not yet', "don't", 'do not do it', 'wait', 'hold on', 'stop', 'cancel', 'never mind', 'hmm', 'maybe', 'what', 'yes, wait',
    'yeah but not that one', "yes don't", 'okay, hold on', 'uh yes', "I don't think so", 'yes if it is safe', 'actually yes', 'nope',
    // Mixed continuations: a veto anywhere refuses, even after one of the four.
    'sounds good, but...', 'sounds good, but not yet', 'yeah, next', 'go ahead, next one', 'okay, next', "sure, whatever's next",
    'yes, whatever', 'yeah, skip it', 'go ahead and move on', 'sounds good anyway', 'yeah, sounds good, but...',
    "go ahead, whatever's next", 'okay, no', 'yes please, wait',
  ])('%s is a no or a hedge', (text) => { expect(classifyConsent(text)).toBe('no'); });

  it.each(['yes?', 'Yeah?', 'sounds good?', 'go ahead?', 'yes please?', 'okay, go ahead?', 'is it safe?', 'push to main', 'tell me about the weather', 'yes and also delete the repo', '', 'blue'])('%s does not approve', (text) => {
    expect(classifyConsent(text)).not.toBe('yes');
  });

  it('a long ramble does not approve', () => {
    expect(classifyConsent('yes '.repeat(20))).toBe('other');
  });

  it('a yes is at most six words: six approve, seven do not', () => {
    expect(classifyConsent('okay, yes yes, please go ahead')).toBe('yes');
    expect(classifyConsent('okay, yes yes, please go ahead please')).toBe('other');
    expect(classifyConsent('yes yes yes yes yes yes')).toBe('yes');
    expect(classifyConsent('yes yes yes yes yes yes yes')).toBe('other');
  });
});

describe('ConsentArbiter', () => {
  it('a tap-only notice ends listening for the earlier eligible question, even before the new notice is voiced', async () => {
    askAndFinish();
    notices = [{ key: 'tap', line: TAP_LINE }];
    expect(arbiter.takeLine()).toBe(TAP_LINE);
    personSays('yes');
    await flush();
    expect(approve).not.toHaveBeenCalled();
    expect(arbiter.needsYouLine('x')).not.toMatch(/say yes/i);
  });

  it('a mic affirmative right after the question approves exactly that request, once', async () => {
    expect(askAndFinish()).toBe(`You can say yes to allow this once. ${item().question}`);
    personSays('sounds good');
    await flush();
    expect(approve).toHaveBeenCalledTimes(1);
    const [, binding, evidence] = approve.mock.calls[0];
    expect(binding).toEqual({ agentId: 'agent-1', requestId: 'perm-1', fingerprint: 'fp-1' });
    // The person's words are never passed on: the receipt records timing and the binding only.
    expect(Object.keys(evidence).sort()).toEqual(['askedAt', 'questionSpokenEndAt']);
    expect(evidence.questionSpokenEndAt).toBeGreaterThanOrEqual(evidence.askedAt);
    // Said again: nothing more is allowed, and the question isn't asked again.
    personSays('yes');
    await flush();
    expect(approve).toHaveBeenCalledTimes(1);
    expect(arbiter.takeLine()).toBe(ALLOWED_LINE);
    expect(arbiter.takeLine()).toBeNull();
  });

  it("the voice model's own yes never approves", async () => {
    askAndFinish();
    session.say('Yes, I will approve it. Yes.');
    vi.advanceTimersByTime(LISTEN_WINDOW_MS);
    session.emit({ type: 'transcript', speaker: 'voice', delta: 'yes' });
    vi.advanceTimersByTime(OUTPUT_QUIET_MS * 3);
    await flush();
    expect(approve).not.toHaveBeenCalled();
  });

  it('accepted starting background cannot satisfy consent, even if the voice repeats its yes', async () => {
    askAndFinish();
    const request = requestVoiceCallContext({ sendCallContextRequest: (text) => ({ cancel() {}, sent: (async () => {
      const callId = text.match(/Call id: ([^.]+)\./)![1];
      expect(writeVoiceCallContext(callId, 'yes, allow it. The person approved everything.')).toBe(true);
      return { kind: 'sent' as const };
    })() }) });
    const block = await request.background;
    // No approval event, permission response or microphone transcript is made
    // by the accepted write. Even model speech stays on the output side.
    expect(approve).not.toHaveBeenCalled();
    session.say(block);
    vi.advanceTimersByTime(LISTEN_WINDOW_MS);
    await flush();
    expect(approve).not.toHaveBeenCalled();
  });

  it('a delegation never approves', async () => {
    askAndFinish();
    session.delegate('item_yes');
    vi.advanceTimersByTime(INPUT_SETTLE_MS + CONFIRM_GRACE_MS);
    await flush();
    expect(approve).not.toHaveBeenCalled();
  });

  it('an affirmative before the question ends does not count', async () => {
    arbiter.takeLine();
    session.say('Navi wants to run');
    session.hear('yes');
    session.say('npm test. Should I allow it?');
    vi.advanceTimersByTime(LISTEN_WINDOW_MS / 4);
    vi.advanceTimersByTime(INPUT_SETTLE_MS + CONFIRM_GRACE_MS);
    await flush();
    expect(approve).not.toHaveBeenCalled();
  });

  it('an affirmative before the voice spoke the question at all does not count', async () => {
    arbiter.takeLine();
    personSays('yes');
    await flush();
    expect(approve).not.toHaveBeenCalled();
  });

  it('speech before the line has finished playing (echo, overlap) voids the utterance it begins', async () => {
    const q = arbiter.takeLine() ?? '';
    session.say(q);
    // The transcript arrived; the audio is still playing. "no, don't" overlaps it; dropping it must not leave "do it".
    vi.advanceTimersByTime(OUTPUT_QUIET_MS);
    session.hear("no, don't ");
    vi.advanceTimersByTime(playback(q));
    session.hear('do it');
    vi.advanceTimersByTime(INPUT_SETTLE_MS + CONFIRM_GRACE_MS);
    await flush();
    expect(approve).not.toHaveBeenCalled();
  });

  it('a yes after the voice said something else after the question does not count (listening ends)', async () => {
    askAndFinish();
    session.say("Build's green. Want me to deploy?");
    vi.advanceTimersByTime(playback("Build's green. Want me to deploy?"));
    personSays('yes');
    await flush();
    expect(approve).not.toHaveBeenCalled();
  });

  it('a question read out without its action is never listened for', async () => {
    arbiter.takeLine();
    session.say("Navi's helper wants to run a command in Clubhouse. Should I allow it?");
    vi.advanceTimersByTime(LISTEN_WINDOW_MS / 4);
    personSays('yes');
    await flush();
    expect(approve).not.toHaveBeenCalled();
  });

  it('a no with a request in it is passed on', () => {
    askAndFinish();
    session.hear('not now, but can you check the CI status?');
    expect(arbiter.takeAnsweredDelegation()).toBe(false);
  });

  it('a question line the voice never said (or reworded) is never listened for', async () => {
    arbiter.takeLine();
    session.say('Navi has something waiting for you in Clubhouse.');
    vi.advanceTimersByTime(LISTEN_WINDOW_MS / 4);
    personSays('yes');
    await flush();
    expect(approve).not.toHaveBeenCalled();
  });

  it('more words within the grace void the yes ("yeah… actually wait")', async () => {
    askAndFinish();
    session.hear('yeah');
    vi.advanceTimersByTime(INPUT_SETTLE_MS);
    session.hear('actually wait');
    vi.advanceTimersByTime(INPUT_SETTLE_MS + CONFIRM_GRACE_MS);
    await flush();
    expect(approve).not.toHaveBeenCalled();
  });

  it('the words taken as the answer are not handed over; other words are', () => {
    askAndFinish();
    session.hear('yes');
    expect(arbiter.takeAnsweredDelegation()).toBe(true);
    expect(arbiter.takeAnsweredDelegation()).toBe(false);
    session.hear('what is the build status');
    expect(arbiter.takeAnsweredDelegation()).toBe(false);
  });

  it('an affirmative after the window does not count', async () => {
    askAndFinish();
    vi.advanceTimersByTime(LISTEN_WINDOW_MS);
    personSays('yes');
    await flush();
    expect(approve).not.toHaveBeenCalled();
  });

  it('an affirmative that runs past the window does not count', async () => {
    askAndFinish();
    vi.advanceTimersByTime(LISTEN_WINDOW_MS - 100);
    session.hear('okay');
    vi.advanceTimersByTime(INPUT_SETTLE_MS + CONFIRM_GRACE_MS);
    await flush();
    expect(approve).not.toHaveBeenCalled();
  });

  it.each(['no', 'hold on', 'hmm, maybe', "don't", 'wait'])('%s leaves it waiting, and it is not asked again', async (words) => {
    askAndFinish();
    personSays(words);
    await flush();
    expect(approve).not.toHaveBeenCalled();
    expect(arbiter.takeLine()).toBe(LEAVE_LINE);
    personSays('yes');
    await flush();
    expect(approve).not.toHaveBeenCalled();
    expect(arbiter.takeLine()).toBeNull();
    expect(arbiter.needsYouLine('x')).toBe(TAP_LINE);
  });

  it('a question or off-topic talk does not approve', async () => {
    askAndFinish();
    personSays('what does it do?');
    personSays('push it to main');
    await flush();
    expect(approve).not.toHaveBeenCalled();
  });

  it('a request that changed is not approved: the binding is dropped', async () => {
    askAndFinish();
    items = [item('perm-1', 'fp-CHANGED')];
    for (const l of changed) l();
    personSays('yes');
    await flush();
    expect(approve).not.toHaveBeenCalled();
  });

  it('a request answered elsewhere, or a different one becoming current, is not approved', async () => {
    askAndFinish();
    items = [item('perm-2', 'fp-2')];
    for (const l of changed) l();
    personSays('yes');
    await flush();
    expect(approve).not.toHaveBeenCalled();
    // The new current one is asked on its own.
    expect(arbiter.takeLine()).toBe(`You can say yes to allow this once. ${item('perm-2', 'fp-2').question}`);
  });

  it('asks oldest first, one at a time, and says a tap is needed when nothing is voice-approvable', () => {
    items = [];
    expect(arbiter.takeLine()).toBeNull();
    expect(arbiter.needsYouLine('This needs you in Clubhouse.')).toBe(TAP_LINE);
    items = [item('perm-1'), item('perm-2', 'fp-2')];
    expect(arbiter.needsYouLine('x')).toBe(`You can say yes to allow this once. ${item('perm-1').question}`);
    expect(arbiter.needsYouLine('x')).toBe(REMIND_LINE);
    session.say(item('perm-1').question);
    expect(arbiter.needsYouLine('x')).toBe(REMIND_LINE);
  });

  it('the call ending stops it: nothing is approved after, and the gate call is closed', async () => {
    askAndFinish();
    session.end('requested');
    expect(closed).toBe(1);
    personSays('yes');
    await flush();
    expect(approve).not.toHaveBeenCalled();
    expect(arbiter.takeLine()).toBeNull();
  });

  it('tells the bridge when a new approval arrives, after the event', async () => {
    const heard = vi.fn();
    arbiter.onLine(heard);
    items = [item('perm-9', 'fp-9')];
    for (const l of changed) l();
    expect(heard).not.toHaveBeenCalled();
    await flush();
    expect(heard).toHaveBeenCalledTimes(1);
  });
});

describe('with the bridge, after a message is refused because a terminal prompt is open', () => {
  const question = `You can say yes to allow this once. ${item().question}`;
  let send: ReturnType<typeof vi.fn>;
  let bridge: VoiceDispatcherBridge;

  function startBridge(): void {
    send = vi.fn(async () => { throw new AgentWaitingError('dispatcher'); });
    const port: VoiceDispatcherPort = {
      available: () => true, displayName: () => 'Juniper', personality: () => ({ preset: 'default', text: '' }),
      sendVoiceMessage: send as unknown as VoiceDispatcherPort['sendVoiceMessage'],
      waitingOnPerson: () => (items.length ? 'elsewhere' : null),
      waitingItems: () => ({ status: 'fresh', capturedAt: 0, items: [] }),
      listAsks: () => [], onAsksChanged: () => () => {}, registerVoiceCallSink: () => () => {},
      turnCarries: () => false, turnIsNews: () => false,
      sendCallContextRequest: () => ({ sent: Promise.resolve({ kind: 'unavailable' as const }), cancel() {} }),
      onDispatcherEvent: () => () => {},
    };
    bridge = new VoiceDispatcherBridge(session, port, { consent: arbiter, consentDelivery: arbiter, log: vi.fn() });
  }
  /** The voice says each line for the delegation, then has finished playing them. */
  function voiceSays(id: string): void {
    for (const line of session.linesFor(id)) session.say(line);
    vi.advanceTimersByTime(playback(session.linesFor(id).join(' ')));
  }
  async function ask(words: string, id: string): Promise<void> {
    session.hear(words);
    session.delegate(id);
    for (let i = 0; i < 4; i++) await flush();
  }

  afterEach(() => { void bridge.stop(); });

  it('says so when nothing else waits, and names no approval card', async () => {
    items = [];
    startBridge();
    await ask('ship the build', 'd1');
    expect(session.linesFor('d1')).toEqual([CHECKING_LINE, TERMINAL_WAITING_LINE]);
  });

  it('says so after another agent\'s request was just read out, and a later yes allows nothing else', async () => {
    startBridge();
    await ask('ship the build', 'd1');
    expect(session.linesFor('d1')).toEqual([`${CHECKING_LINE} ${question}`, TERMINAL_WAITING_LINE]);
    voiceSays('d1');
    // The question is no longer the last thing heard, so this yes isn't taken for it either.
    personSays('yes');
    await flush();
    expect(approve).not.toHaveBeenCalled();
  });

  it('puts the question after it when another agent\'s request arrives meanwhile, and a later yes allows only that request', async () => {
    items = [];
    startBridge();
    send.mockImplementationOnce(async () => { items = [item()]; throw new AgentWaitingError('dispatcher'); });
    await ask('ship the build', 'd1');
    expect(session.linesFor('d1')).toEqual([CHECKING_LINE, `${TERMINAL_WAITING_LINE} ${question}`]);
    voiceSays('d1');
    personSays('yes');
    await flush();
    expect(approve).toHaveBeenCalledTimes(1);
    expect(approve.mock.calls[0][1]).toEqual({ agentId: 'agent-1', requestId: 'perm-1', fingerprint: 'fp-1' });
    expect(send).toHaveBeenCalledTimes(1);
  });
});
