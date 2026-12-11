/**
 * The session service over a backend that is not GPT-Live (the test voice
 * backend): it knows a backend only through the VoiceBackend interface.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const port = vi.hoisted(() => ({ available: vi.fn(() => true), displayName: vi.fn(() => 'Juniper'), waitingOnPerson: vi.fn(() => null), sendCallContextRequest: vi.fn() }));
const live = vi.hoisted(() => ({ create: vi.fn() }));
const bridges = vi.hoisted(() => [] as Array<{ stop: ReturnType<typeof vi.fn>; session: unknown; options: unknown }>);
const gptLive = vi.hoisted(() => ({ create: vi.fn() }));

vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('./dispatcher-port', () => ({ createDispatcherPort: () => port }));
vi.mock('./dispatcher-bridge', () => ({
  VoiceDispatcherBridge: class {
    stop = vi.fn(async () => undefined);
    pending: string[] = [];
    constructor(readonly session: unknown, _port: unknown, readonly options: unknown) { bridges.push(this); }
  },
}));
// GPT-Live is the build's backend; here it is only a spy, so nothing reaches it unless a test asks.
// The saved voice choice, per provider id.
const savedVoices = vi.hoisted(() => ({} as Record<string, string>));
vi.mock('./voice-backends', async () => {
  const { GPT_LIVE_DESCRIPTOR, resolveVoice } = await import('../../../shared/voice');
  return {
    selectedVoiceBackend: () => ({ info: GPT_LIVE_DESCRIPTOR, create: gptLive.create }),
    selectedVoice: (info: { id: string; voices: Array<{ id: string }>; defaultVoice: string }) => resolveVoice(info, savedVoices[info.id]),
    disclosureContextForBackend: undefined,
  };
});
const flags = vi.hoisted(() => ({ voice: true, disclosure: true, spokenApprovals: false }));
vi.mock('./voice-credentials', () => ({ isVoiceEnabled: () => flags.voice, isVoiceAzureEnabled: () => false }));
// Spoken approvals: its own opt-in, off by default as on a fresh profile. Tests about approvals turn it on.
vi.mock('../experimental-settings', async (original) => ({
  ...await original<typeof import('../experimental-settings')>(),
  getSettings: () => ({ voiceSpokenApprovals: flags.spokenApprovals }),
}));
vi.mock('./disclosure', () => ({ isVoiceDisclosureAccepted: () => flags.disclosure, sameVoiceDisclosureContext: () => true }));
// Voice approvals have their own suites (consent-arbiter, voice-full-stack); here only that a call gets one.
vi.mock('./consent-arbiter', () => ({
  ConsentArbiter: class {
    stopped = 0;
    stop(): void { this.stopped++; }
    onLine(): () => void { return () => {}; }
    takeLine(): null { return null; }
    needsYouLine(fallback: string): string { return fallback; }
    takeAnsweredDelegation(): boolean { return false; }
  },
}));
const order = vi.hoisted(() => ({ calls: [] as string[] }));
vi.mock('./voice-preview', () => ({ stopVoiceSample: vi.fn(async () => { order.calls.push('stopVoiceSample'); }) }));

import { GPT_LIVE_DESCRIPTOR, VOICE_STANDBY_END_MINUTES, type VoiceBackendEnd } from '../../../shared/voice';
import { localDay, type VoiceDayUsage } from './usage';
import { CALL_GREETING_INSTRUCTION, CALL_GREETING_TRIGGER } from './voice-greeting';
import {
  VoiceServiceError, _setVoiceBackendForTesting, _setVoiceUsageDepsForTesting, getVoiceUsageToday, isVoiceSessionActive, isVoiceSessionBusy, notifyVoicePlaybackDrained, onVoiceSessionEnded,
  onVoiceSessionEnding, onVoiceSessionMode, onVoiceSettingsChanged, setOtherVoiceBusy, startVoiceSession, stopVoiceSession,
  handOverVoiceSession,
} from './voice-session-service';
import { voiceInstructions } from './voice-instructions';
import { onVoiceCallLog, type VoiceCallLog } from './voice-call-log';
import { END_CALL_INSTRUCTION, GOODBYE_CAP_MS, GOODBYE_GRACE_MS, GOODBYE_LINE } from './voice-end-call';
import { FAKE_ANNOUNCING_VOICE_INFO, FAKE_CANCELLING_VOICE_INFO, FAKE_OPENING_PROMPT_VOICE_INFO, FAKE_VOICE_INFO, FakeVoiceSession, fakeVoiceBackend } from './__tests__/fake-voice-backend';

import { VOICE_CONTEXT_WAIT_MS, writeVoiceCallContext, voiceContextBlock } from './voice-call-context';
import { handoverProviderId } from './voice-handover';

const OFFER = { transport: 'webrtc', offerSdp: 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n' };
const CREATE_OPTIONS = { instructions: voiceInstructions(FAKE_VOICE_INFO, 'Juniper'), idleTimeoutS: FAKE_VOICE_INFO.standbyAfterS, voice: FAKE_VOICE_INFO.defaultVoice };
const START_MS = new Date(2026, 11, 7, 12, 0, 0).getTime();

/** A clock, timers and an in-memory usage store for the meter. */
const clock = { now: START_MS, timers: [] as Array<{ at: number; fn: () => void; live: boolean }>, saved: null as VoiceDayUsage | null };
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

/** Every test-backend session made so far. */
const sessions: FakeVoiceSession[] = [];
/** The backend moves every session to standby or back. */
function setMode(mode: 'active' | 'standby') {
  for (const s of sessions) s.mode(mode);
}
/** The backend ends every session, with this reason. */
function backendEnds(reason: VoiceBackendEnd) {
  for (const s of sessions) s.end(reason);
}

/** A test-backend session whose close and attach are spied. */
function fakeSession(attach: () => Promise<void> = async () => undefined) {
  const session = new FakeVoiceSession('live_1', 'v=0\r\nanswer', attach);
  const close = session.close.bind(session);
  const spied = Object.assign(session, { close: vi.fn(close) });
  sessions.push(spied);
  return spied;
}

beforeEach(async () => {
  await stopVoiceSession();
  _setVoiceBackendForTesting(fakeVoiceBackend(live.create));
  port.available.mockReturnValue(true);
  port.sendCallContextRequest.mockReturnValue({ sent: Promise.resolve({ kind: 'unavailable' }), cancel: vi.fn() });
  port.displayName.mockReturnValue('Juniper');
  for (const id of Object.keys(savedVoices)) delete savedVoices[id];
  flags.voice = true;
  flags.disclosure = true;
  flags.spokenApprovals = false;
  live.create.mockReset();
  gptLive.create.mockReset();
  sessions.length = 0;
  bridges.length = 0;
  clock.now = START_MS;
  clock.timers = [];
  clock.saved = null;
  _setVoiceUsageDepsForTesting({
    now: () => clock.now,
    elapsed: () => clock.now,
    setTimer: (fn, ms) => { const t = { at: clock.now + ms, fn, live: true }; clock.timers.push(t); return t; },
    clearTimer: (t) => { (t as { live: boolean }).live = false; },
    store: { get: () => clock.saved ?? { day: '', activeSeconds: 0, standbySeconds: 0 }, save: (u) => { clock.saved = { ...u }; } },
  });
});

describe('startVoiceSession', () => {
  it('asks for the greeting once per call, not again after standby, and sends the Dispatcher nothing for it', async () => {
    _setVoiceBackendForTesting(fakeVoiceBackend(live.create, FAKE_OPENING_PROMPT_VOICE_INFO));
    const session = fakeSession();
    live.create.mockResolvedValue(session);
    await startVoiceSession(OFFER);
    setMode('standby');
    setMode('active');
    session.say("Hey, what's going on?");
    expect(session.startPrompts).toEqual([CALL_GREETING_TRIGGER]);
    expect(session.answers).toEqual([]);
  });

  it('takes only the offer from the caller: no endpoint, fetch, socket or key can be passed in', async () => {
    live.create.mockResolvedValue(fakeSession());
    const started = await startVoiceSession(OFFER);
    expect(started).toEqual({ sessionId: 'live_1', answerSdp: 'v=0\r\nanswer' });
    expect(startVoiceSession.length).toBe(1);
    expect(live.create).toHaveBeenCalledTimes(1);
    expect(live.create.mock.calls[0]).toEqual([OFFER, CREATE_OPTIONS]);
  });

  it('stops any voice test before it creates the call session', async () => {
    order.calls.length = 0;
    live.create.mockImplementationOnce(async () => { order.calls.push('create'); return fakeSession(); });
    await startVoiceSession(OFFER);
    expect(order.calls).toEqual(['stopVoiceSample', 'create']);
  });

  it('passes a renderer object through as an invalid offer, never as settings', async () => {
    live.create.mockResolvedValue(fakeSession());
    const smuggled = { sdp: OFFER, baseUrl: 'http://127.0.0.1:1', deps: { baseUrl: 'http://evil' } };
    await startVoiceSession(smuggled);
    // The backend refuses an offer of another shape; it receives nothing else from the caller.
    expect(live.create.mock.calls[0]).toEqual([smuggled, CREATE_OPTIONS]);
    expect(live.create.mock.calls[0]).toHaveLength(2);
  });

  it('with Spoken approvals off (the default), no consent arbiter is made and the voice is told approvals need a tap', async () => {
    flags.spokenApprovals = false;
    live.create.mockResolvedValue(fakeSession());
    await startVoiceSession(OFFER);
    const { instructions } = live.create.mock.calls[0][1] as { instructions: string };
    expect(instructions).toContain('Every approval, including a tool or command permission, needs a tap on the call screen\'s approval card or in Needs you. A spoken yes never answers one, so never invite one.');
    expect(instructions).not.toContain('Should I allow it?');
    expect(instructions).not.toContain('spoken yes works');
    expect(bridges[0].options).not.toHaveProperty('consent');
    expect(bridges[0].options).not.toHaveProperty('consentDelivery');
  });

  it("with Spoken approvals on: a consent arbiter, the read-back approval rules in the backend's own delegation wording, and its standby time", async () => {
    flags.spokenApprovals = true;
    live.create.mockResolvedValue(fakeSession());
    await startVoiceSession(OFFER);
    expect(bridges[0].options).toMatchObject({ consent: expect.objectContaining({ takeLine: expect.any(Function) }), consentDelivery: expect.any(Object) });
    const { instructions, idleTimeoutS } = live.create.mock.calls[0][1] as { instructions: string; idleTimeoutS: number };
    expect(instructions).toContain(FAKE_VOICE_INFO.delegationInstruction);
    expect(instructions).not.toContain(GPT_LIVE_DESCRIPTOR.delegationInstruction);
    expect(instructions).toContain('You cannot approve anything yourself.');
    // An approval question is read verbatim, ahead of the first-person and no-code/paths rules.
    expect(instructions).toContain('When Clubhouse gives you a question that ends "Should I allow it?", read it out word for word, exactly as given');
    expect(instructions).toContain('That overrides the first-person rule and the rule against reading out code or paths');
    expect(idleTimeoutS).toBe(FAKE_VOICE_INFO.standbyAfterS);
    // The rules are the same for every backend: only the delegation wording differs.
    expect(voiceInstructions(GPT_LIVE_DESCRIPTOR, 'Juniper', { spokenApprovals: true }).replace(GPT_LIVE_DESCRIPTOR.delegationInstruction, ''))
      .toBe(instructions.replace(FAKE_VOICE_INFO.delegationInstruction, ''));
  });

  it("speaks as itself by its configured name, in the first person, delegates everything but small talk, and never claims what it didn't get", async () => {
    port.displayName.mockReturnValue('Juniper  Bell\n');
    live.create.mockResolvedValue(fakeSession());
    await startVoiceSession(OFFER);
    const { instructions } = live.create.mock.calls[0][1] as { instructions: string };
    expect(instructions).toBe([
      'You are Juniper Bell. You run coding agents in Clubhouse for the person you are talking with, and you are speaking with them by voice.',
      'Backchannel policy: Do not produce any backchannel interjections while the user is speaking. Backchanneling is entirely disallowed—stay silent until it is your turn to respond.',
      'While the person is talking or pausing, stay silent: never say "mm-hmm", "uh-huh", "okay", "ok", "right", "got it", "yeah" or similar. Speak only once they have finished.',
      'Avoid repeated acknowledgments.',
      'Keep listening while the person pauses to think. Never interrupt the person, including with acknowledgments or backchannels. Wait until they have clearly finished before speaking.',
      'If they ask who you are, say you are Juniper Bell, and you run their coding agents in Clubhouse.',
      'Answer greetings and small talk directly. Delegate everything else: status, any project (this one or another), agents and helpers, work items, routing or starting work, adding a project or an agent, and anything that needs tools, files, memory or Clubhouse. When unsure, delegate.',
      'When they answer a question you asked on your own with a plain yes, no or okay, that answer is not a request: handle it yourself and never delegate it. Delegate a reply to a question that came back from a delegation, and any reply that is itself a request.',
      FAKE_VOICE_INFO.delegationInstruction,
      'You do that work yourself, through delegation: your tools, memory and Clubhouse connections are reached only that way. Never claim a result, a status or a fact about their work that a delegation did not give you.',
      'While it runs, say only "Checking." or "Hold on."',
      'Speak every answer as yourself, in the first person ("I\'ll start that.", "I need your approval in Clubhouse."), even when what comes back names you or speaks of you in the third person.',
      'You cannot approve anything yourself. Clubhouse permissions, connections, deleting agents, access changes and other tap-only requests need a tap on the call screen\'s approval card or in Needs you. Never invite a spoken yes for those.',
      // Spoken approvals off (the default): approvals are tap-only.
      'Every approval, including a tool or command permission, needs a tap on the call screen\'s approval card or in Needs you. A spoken yes never answers one, so never invite one. Say an approval succeeded only when Clubhouse confirms it.',
      'Read waiting questions, approval notices and updates supplied by Clubhouse before continuing. If updates must wait for a delegation, say honestly that they are waiting for the next turn; never claim an update was spoken just because it appeared in chat.',
      'That includes a question an agent or helper asked: never pass on an answer to one. Say it needs them in Clubhouse.',
      'Never pass on a slash command; those are typed.',
      'Keep replies short and plain. Never read out code, file paths or option lists.',
      END_CALL_INSTRUCTION,
      CALL_GREETING_INSTRUCTION,
    ].join(' '));
    // Never the live-prompting template's default.
    expect(instructions).not.toMatch(/moderate backchannel/i);
    expect(instructions).not.toMatch(/Navi/);
  });

  it('puts the strict no-backchannel policy before delegation, keeping pauses silent', () => {
    const instructions = voiceInstructions(GPT_LIVE_DESCRIPTOR, 'Juniper');
    const policy = instructions.indexOf('Backchannel policy:');
    expect(policy).toBeGreaterThan(0);
    expect(policy).toBeLessThan(instructions.indexOf('Delegate everything else:'));
    expect(instructions).toContain('Backchanneling is entirely disallowed—stay silent until it is your turn to respond.');
    expect(instructions).toContain('While the person is talking or pausing, stay silent:');
    expect(instructions).toContain('Never interrupt the person, including with acknowledgments or backchannels.');
  });

  it('leaves the name out when it is blank', () => {
    expect(voiceInstructions(FAKE_VOICE_INFO, '  ')).toMatch(/^You run coding agents in Clubhouse for the person/);
  });

  it('hands the bridge the backend session itself, and never calls GPT-Live while another backend is set', async () => {
    const session = fakeSession();
    live.create.mockResolvedValue(session);
    await startVoiceSession(OFFER);
    expect(bridges[0].session).toBe(session);
    expect(gptLive.create).not.toHaveBeenCalled();
  });

  it.each([
    ['a backend that can do neither', FAKE_VOICE_INFO, false, false],
    ['a backend that can announce', FAKE_ANNOUNCING_VOICE_INFO, true, false],
    ['a backend that can stop speech', FAKE_CANCELLING_VOICE_INFO, false, true],
  ] as const)('tells the bridge, from the descriptor, what it can do: %s', async (_name, info, supportsAnnounce, supportsCancelSpeech) => {
    _setVoiceBackendForTesting({ info, create: live.create });
    live.create.mockResolvedValue(fakeSession());
    await startVoiceSession(OFFER);
    // And the call as its log names it, so the transcript header can point at the call's memory page.
    expect(bridges[0].options).toEqual({
      supportsAnnounce, supportsCancelSpeech,
      call: { callId: 'live_1', startedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) },
      endCall: expect.any(Function),
      // Spoken approvals off (the default): no consent arbiter.
      onPendingUpdates: expect.any(Function),
    });
  });

  it('GPT-Live can neither announce nor stop speech from main', () => {
    expect(GPT_LIVE_DESCRIPTOR.supportsAnnounce).toBe(false);
    expect(GPT_LIVE_DESCRIPTOR.supportsCancelSpeech).toBe(false);
  });

  it("uses the build's backend (GPT-Live), with its own wording and standby time, when no other is set", async () => {
    _setVoiceBackendForTesting();
    gptLive.create.mockResolvedValue(fakeSession());
    await startVoiceSession(OFFER);
    expect(live.create).not.toHaveBeenCalled();
    expect(gptLive.create.mock.calls[0]).toEqual([
      OFFER, { instructions: voiceInstructions(GPT_LIVE_DESCRIPTOR, 'Juniper'), idleTimeoutS: GPT_LIVE_DESCRIPTOR.standbyAfterS, voice: 'marin' },
    ]);
  });

  it('starts the call with the voice chosen for that provider, and its default for one no longer offered', async () => {
    savedVoices['test-voice'] = 'bright';
    live.create.mockResolvedValue(fakeSession());
    await startVoiceSession(OFFER);
    expect(live.create.mock.calls[0][1]).toMatchObject({ voice: 'bright' });
    await stopVoiceSession();
    savedVoices['test-voice'] = 'retired';
    live.create.mockResolvedValue(fakeSession());
    await startVoiceSession(OFFER);
    expect(live.create.mock.calls[1][1]).toMatchObject({ voice: 'plain' });
  });

  it('refuses when the Dispatcher is off, before any request', async () => {
    port.available.mockReturnValue(false);
    const err = await startVoiceSession(OFFER).catch((e) => e);
    expect(err).toBeInstanceOf(VoiceServiceError);
    expect((err as VoiceServiceError).code).toBe('dispatcher_off');
    expect(live.create).not.toHaveBeenCalled();
  });

  it('runs one session at a time', async () => {
    live.create.mockResolvedValue(fakeSession());
    await startVoiceSession(OFFER);
    const err = await startVoiceSession(OFFER).catch((e) => e);
    expect((err as VoiceServiceError).code).toBe('busy');
    expect(live.create).toHaveBeenCalledTimes(1);
  });

  it('is busy while the phone voice broker has a call, and says when it has one itself', async () => {
    let phoneCall = true;
    setOtherVoiceBusy(() => phoneCall);
    try {
      const err = await startVoiceSession(OFFER).catch((e) => e);
      expect((err as VoiceServiceError).code).toBe('busy');
      expect(live.create).not.toHaveBeenCalled();
      phoneCall = false;
      live.create.mockResolvedValue(fakeSession());
      expect(isVoiceSessionBusy()).toBe(false);
      await startVoiceSession(OFFER);
      expect(isVoiceSessionBusy()).toBe(true);
    } finally {
      setOtherVoiceBusy(null);
    }
  });

  it('closes the session when attach fails and starts no bridge', async () => {
    const session = fakeSession(async () => { throw new Error('attach failed'); });
    live.create.mockResolvedValue(session);
    await expect(startVoiceSession(OFFER)).rejects.toThrow('attach failed');
    expect(session.close).toHaveBeenCalled();
    expect(bridges).toHaveLength(0);
    expect(isVoiceSessionActive()).toBe(false);
  });

  it('stop ends the bridge and the session; a server-side end clears it too', async () => {
    const session = fakeSession();
    live.create.mockResolvedValue(session);
    await startVoiceSession(OFFER);
    expect(isVoiceSessionActive()).toBe(true);
    await stopVoiceSession();
    expect(bridges[0].stop).toHaveBeenCalled();
    expect(session.close).toHaveBeenCalled();
    expect(isVoiceSessionActive()).toBe(false);

    live.create.mockResolvedValue(fakeSession());
    await startVoiceSession(OFFER);
    backendEnds('expired');
    expect(isVoiceSessionActive()).toBe(false);
  });
});

describe('active and standby, for the call screen', () => {
  it('tells listeners each mode with the session id, and nothing once the session has ended', async () => {
    const heard: unknown[] = [];
    const off = onVoiceSessionMode((changed) => heard.push(changed));
    try {
      live.create.mockResolvedValue(fakeSession());
      await startVoiceSession(OFFER);
      setMode('standby');
      setMode('active');
      expect(heard).toEqual([{ sessionId: 'live_1', mode: 'standby' }, { sessionId: 'live_1', mode: 'active' }]);
      backendEnds('expired');
      setMode('standby');
      expect(heard).toHaveLength(2);
    } finally { off(); }
  });

  it('says nothing after Stop either, and a listener that throws leaves the call going', async () => {
    const heard: unknown[] = [];
    const offBad = onVoiceSessionMode(() => { throw new Error('boom'); });
    const off = onVoiceSessionMode((changed) => heard.push(changed));
    try {
      live.create.mockResolvedValue(fakeSession());
      await startVoiceSession(OFFER);
      setMode('standby');
      expect(heard).toEqual([{ sessionId: 'live_1', mode: 'standby' }]);
      expect(isVoiceSessionActive()).toBe(true);
      await stopVoiceSession();
      setMode('active');
      expect(heard).toHaveLength(1);
    } finally { offBad(); off(); }
  });
});

describe('Stop while starting', () => {
  it.each(['while the backend creates the session', 'while it attaches'] as const)('ends the new session %s and starts no bridge', async (when) => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const session = fakeSession(when === 'while it attaches' ? async () => { await gate; } : undefined);
    live.create.mockImplementation(async () => { if (when === 'while the backend creates the session') await gate; return session; });
    const started = startVoiceSession(OFFER).catch((e) => e);
    await vi.waitFor(() => expect(live.create).toHaveBeenCalled());
    await stopVoiceSession();
    release();
    const err = await started;
    expect((err as VoiceServiceError).code).toBe('cancelled');
    expect(session.close).toHaveBeenCalled();
    expect(bridges).toHaveLength(0);
    expect(isVoiceSessionActive()).toBe(false);
  });
});

describe('the end of a session', () => {
  function collectEnds() {
    const ends: Array<{ sessionId: string; reason: string }> = [];
    const off = onVoiceSessionEnded((e) => ends.push(e));
    return { ends, off };
  }

  it('reports Stop once, even when the session then closes', async () => {
    live.create.mockResolvedValue(fakeSession());
    await startVoiceSession(OFFER);
    const { ends, off } = collectEnds();
    await stopVoiceSession();
    backendEnds('requested');
    expect(ends).toEqual([{ sessionId: 'live_1', reason: 'stopped' }]);
    off();
  });

  it.each(['expired', 'provider_ended', 'connection_lost', 'other'] as const)('reports a backend end (%s) with its neutral reason', async (reason) => {
    live.create.mockResolvedValue(fakeSession());
    await startVoiceSession(OFFER);
    const { ends, off } = collectEnds();
    backendEnds(reason);
    expect(ends).toEqual([{ sessionId: 'live_1', reason }]);
    off();
  });

  it('stops only the named session', async () => {
    live.create.mockResolvedValue(fakeSession());
    await startVoiceSession(OFFER);
    await stopVoiceSession('window_closed', 'live_other');
    expect(isVoiceSessionActive()).toBe(true);
    await stopVoiceSession('window_closed', 'live_1');
    expect(isVoiceSessionActive()).toBe(false);
  });

  it.each([
    ['the voice flag', () => { flags.voice = false; }],
    ['the Dispatcher', () => { port.available.mockReturnValue(false); }],
  ])('ends voice when %s is turned off', async (_name, turnOff) => {
    const session = fakeSession();
    live.create.mockResolvedValue(session);
    await startVoiceSession(OFFER);
    const { ends, off } = collectEnds();
    await onVoiceSettingsChanged();
    expect(isVoiceSessionActive()).toBe(true);
    turnOff();
    await onVoiceSettingsChanged();
    expect(isVoiceSessionActive()).toBe(false);
    expect(session.close).toHaveBeenCalled();
    expect(ends).toEqual([{ sessionId: 'live_1', reason: 'turned_off' }]);
    off();
  });
});

describe('Turned off while starting', () => {
  it('cancels the start when the flag goes off before the session exists', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const session = fakeSession();
    live.create.mockImplementation(async () => { await gate; return session; });
    const started = startVoiceSession(OFFER).catch((e) => e);
    await vi.waitFor(() => expect(live.create).toHaveBeenCalled());
    flags.voice = false;
    await onVoiceSettingsChanged();
    release();
    expect(((await started) as VoiceServiceError).code).toBe('cancelled');
    expect(session.close).toHaveBeenCalled();
    expect(isVoiceSessionActive()).toBe(false);
  });
});

describe('disclosure and limits', () => {
  function collectEnds() {
    const ends: Array<{ sessionId: string; reason: string }> = [];
    const off = onVoiceSessionEnded((e) => ends.push(e));
    return { ends, off };
  }

  it('refuses before any request until the disclosure is accepted', async () => {
    flags.disclosure = false;
    const err = await startVoiceSession(OFFER).catch((e) => e);
    expect((err as VoiceServiceError).code).toBe('disclosure');
    expect(live.create).not.toHaveBeenCalled();
  });

  it('starts however much was used today: there are no spending limits', async () => {
    clock.saved = { day: localDay(START_MS), activeSeconds: 24 * 60 * 60, standbySeconds: 0 };
    const session = fakeSession();
    live.create.mockResolvedValue(session);
    await expect(startVoiceSession(OFFER)).resolves.toMatchObject({ sessionId: 'live_1' });
    const { ends, off } = collectEnds();
    // The person keeps talking, so the quiet end never comes.
    for (let i = 0; i < 45; i++) {
      advance(4 * 60_000);
      session.hear(`still here ${i}`);
    }
    expect(isVoiceSessionActive()).toBe(true);
    expect(ends).toEqual([]);
    off();
  });

  it('asks for the greeting once per call: in the instructions it is created with, and not again on resume from standby', async () => {
    live.create.mockResolvedValue(fakeSession());
    await startVoiceSession(OFFER);
    const { instructions } = live.create.mock.calls[0][1] as { instructions: string };
    expect(instructions.split(CALL_GREETING_INSTRUCTION)).toHaveLength(2);
    expect(instructions.endsWith(CALL_GREETING_INSTRUCTION)).toBe(true);
    setMode('standby');
    advance(5_000);
    setMode('active');
    expect(live.create).toHaveBeenCalledTimes(1);
    await stopVoiceSession();
    live.create.mockResolvedValue(fakeSession());
    await startVoiceSession(OFFER);
    expect(live.create).toHaveBeenCalledTimes(2);
    expect((live.create.mock.calls[1][1] as { instructions: string }).instructions.split(CALL_GREETING_INSTRUCTION)).toHaveLength(2);
  });

  it('counts standby at its own rate and ends a call left in standby with idle', async () => {
    const standbyEndMs = VOICE_STANDBY_END_MINUTES * 60_000;
    // The quiet end is pushed out to an hour here, so only standby's own end can come at 10:59.
    _setVoiceUsageDepsForTesting({
      now: () => clock.now,
      elapsed: () => clock.now,
      setTimer: (fn, ms) => { const t = { at: clock.now + ms, fn, live: true }; clock.timers.push(t); return t; },
      clearTimer: (t) => { (t as { live: boolean }).live = false; },
      store: { get: () => clock.saved ?? { day: '', activeSeconds: 0, standbySeconds: 0 }, save: (u) => { clock.saved = { ...u }; } },
      inactivityEndMinutes: 60,
    });
    const session = fakeSession();
    live.create.mockResolvedValue(session);
    await startVoiceSession(OFFER);
    const { ends, off } = collectEnds();
    advance(60_000);
    session.hear('one moment');
    setMode('standby');
    advance(standbyEndMs - 1_000);
    setMode('active');
    session.hear('back again');
    setMode('standby');
    // Talking again starts standby over: its end is at 5:59 + 5:00 = 10:59, the quiet end not until 65:59.
    const quietDeadline = clock.now + 60 * 60_000;
    advance(standbyEndMs - 1_000);
    expect(ends).toEqual([]);
    advance(1_000);
    expect(ends).toEqual([{ sessionId: 'live_1', reason: 'idle' }]);
    expect(clock.now).toBeLessThan(quietDeadline);
    expect(clock.saved?.activeSeconds).toBe(60);
    expect(clock.saved?.standbySeconds).toBe((standbyEndMs * 2 - 1_000) / 1000);
    off();
  });

  it('meters from the session\'s creation, and a failed attach still counts its seconds', async () => {
    live.create.mockResolvedValue(fakeSession(async () => { advance(4_000); throw new Error('attach failed'); }));
    await expect(startVoiceSession(OFFER)).rejects.toThrow('attach failed');
    expect(clock.saved).toMatchObject({ activeSeconds: 4 });
    expect(clock.timers.filter((t) => t.live)).toHaveLength(0);
  });

  it('reports today\'s use, including a call in progress', async () => {
    clock.saved = { day: localDay(START_MS), activeSeconds: 600, standbySeconds: 0 };
    expect(getVoiceUsageToday()).toEqual({ minutes: 10, dollars: expect.closeTo(0.5, 6) });
    live.create.mockResolvedValue(fakeSession());
    await startVoiceSession(OFFER);
    advance(120_000);
    expect(getVoiceUsageToday()).toEqual({ minutes: 12, dollars: expect.closeTo(0.6, 6) });
  });

  it('Stop saves the call’s seconds and stops metering', async () => {
    live.create.mockResolvedValue(fakeSession());
    await startVoiceSession(OFFER);
    advance(90_000);
    await stopVoiceSession();
    expect(clock.saved).toMatchObject({ activeSeconds: 90, standbySeconds: 0 });
    expect(clock.timers.filter((t) => t.live)).toHaveLength(0);
    advance(60 * 60_000);
    expect(clock.saved).toMatchObject({ activeSeconds: 90 });
  });
});

describe('the quiet end: 5 minutes with no real activity, on every backend', () => {
  const QUIET = VOICE_STANDBY_END_MINUTES * 60_000;
  function collectEnds() {
    const ends: Array<{ sessionId: string; reason: string }> = [];
    const off = onVoiceSessionEnded((e) => ends.push(e));
    return { ends, off };
  }

  describe.each([
    ['a backend with standby (GPT-Live)', FAKE_VOICE_INFO],
    ['a backend with no standby', { ...FAKE_VOICE_INFO, standbyAfterS: 0 }],
  ])('on %s', (_label, info) => {
    beforeEach(() => { _setVoiceBackendForTesting(fakeVoiceBackend(live.create, info)); });

    it('ends at 5:00 on noise only: speech starts, blank words, usage and mode never reset it', async () => {
      const session = fakeSession();
      live.create.mockResolvedValue(session);
      await startVoiceSession(OFFER);
      const { ends, off } = collectEnds();
      for (let i = 0; i < 4; i++) {
        advance(60_000);
        session.speechStarted();
        session.hear('  ');
        session.emit({ type: 'usage', seconds: 60 });
        session.mode('active');
      }
      advance(QUIET - 4 * 60_000 - 1_000);
      expect(ends).toEqual([]);
      advance(1_000);
      expect(ends).toEqual([{ sessionId: 'live_1', reason: 'idle' }]);
      off();
    });

    it('counts the 5 minutes from the person\'s last words', async () => {
      const session = fakeSession();
      live.create.mockResolvedValue(session);
      await startVoiceSession(OFFER);
      const { ends, off } = collectEnds();
      advance(4 * 60_000);
      session.speechStarted();
      session.hear('what is running?');
      advance(QUIET - 1_000);
      expect(ends).toEqual([]);
      advance(1_000);
      expect(ends).toEqual([{ sessionId: 'live_1', reason: 'idle' }]);
      off();
    });

    it('counts a delegation and the Dispatcher\'s answer, but not its unprompted words', async () => {
      const session = fakeSession();
      live.create.mockResolvedValue(session);
      await startVoiceSession(OFFER);
      const { ends, off } = collectEnds();
      advance(4 * 60_000);
      session.delegate('d1');
      advance(4 * 60_000);
      session.say('The build finished.');
      advance(4 * 60_000);
      expect(ends).toEqual([]);
      // A speech start with no words closes the answer: more words from the voice don't count.
      session.speechStarted();
      advance(30_000);
      session.say('More news.');
      advance(31_000);
      expect(ends).toEqual([{ sessionId: 'live_1', reason: 'idle' }]);
      off();
    });
  });
});

describe('a session that ends before start answers', () => {
  function collectEnds() {
    const ends: Array<{ sessionId: string; reason: string }> = [];
    const off = onVoiceSessionEnded((e) => ends.push(e));
    return { ends, off };
  }

  it('closed between attach and the answer: start refuses instead of answering ok, and ends it once', async () => {
    const session = fakeSession();
    session.attachImpl = async () => { session.isClosed = true; };
    live.create.mockResolvedValue(session);
    const { ends, off } = collectEnds();
    const err = await startVoiceSession(OFFER).catch((e) => e);
    expect((err as VoiceServiceError).code).toBe('cancelled');
    expect(isVoiceSessionActive()).toBe(false);
    expect(bridges[0].stop).toHaveBeenCalled();
    expect(session.close).toHaveBeenCalled();
    expect(ends).toEqual([{ sessionId: 'live_1', reason: 'connection_lost' }]);
    expect(clock.timers.filter((t) => t.live)).toHaveLength(0);
    off();
  });
});

describe('the call log at the end of a session', () => {
  let logs: VoiceCallLog[];
  let off: () => void;

  beforeEach(async () => {
    // Logs are handed on with setImmediate. Earlier tests end calls with words and never yield a
    // macrotask, so their logs are still queued: let them go before this describe starts listening.
    await new Promise((resolve) => setImmediate(resolve));
    logs = [];
    off = onVoiceCallLog((log) => logs.push(log));
  });
  afterEach(() => off());

  it('hands on what both sides said once the call ends, however it ends', async () => {
    const session = fakeSession();
    live.create.mockResolvedValue(session);
    await startVoiceSession(OFFER);
    session.speechStarted();
    session.hear('Is the build green?');
    session.say('Yes, it passed.');
    await stopVoiceSession();
    expect(isVoiceSessionActive()).toBe(false);
    // Handed on a later tick: the end path does no work for it.
    expect(logs).toHaveLength(0);
    await vi.waitFor(() => expect(logs).toHaveLength(1));
    expect(logs[0]).toMatchObject({ callId: 'live_1', endReason: 'stopped' });
    expect(logs[0].turns.map((t) => `${t.speaker}:${t.text}`)).toEqual(['person:Is the build green?', 'voice:Yes, it passed.']);

    const second = fakeSession();
    live.create.mockResolvedValue(second);
    await startVoiceSession(OFFER);
    second.hear('Still there?');
    backendEnds('expired');
    await vi.waitFor(() => expect(logs).toHaveLength(2));
    expect(logs[1].endReason).toBe('expired');
  });

  it('hanging up by voice: goodbye, waits for playback drain, then one end the red button’s way (#5254)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const ended: Array<{ sessionId: string; reason: string }> = [];
      const ending: Array<{ sessionId: string }> = [];
      const offEnded = onVoiceSessionEnded((e) => ended.push(e));
      const offEnding = onVoiceSessionEnding((e) => ending.push(e));
      const session = fakeSession();
      live.create.mockResolvedValue(session);
      await startVoiceSession(OFFER);
      const { endCall } = bridges[0].options as { endCall: (id: string, request: string) => boolean };
      session.speechStarted();
      session.hear('Okay, bye.');
      expect(endCall('d1', 'Okay, bye.')).toBe(true);
      expect(session.linesFor('d1')).toEqual([GOODBYE_LINE]);
      expect(ending).toEqual([{ sessionId: 'live_1' }]);
      expect(isVoiceSessionActive()).toBe(true);
      // A second hang-up is a no-op.
      expect(endCall('d2', 'Bye.')).toBe(true);
      // Still alive past the old 2.5 s grace window until playback drains.
      await vi.advanceTimersByTimeAsync(GOODBYE_GRACE_MS + 1_000);
      expect(isVoiceSessionActive()).toBe(true);
      // Playback drains: ends immediately, once.
      notifyVoicePlaybackDrained('live_1');
      await vi.waitFor(() => expect(isVoiceSessionActive()).toBe(false));
      expect(session.close).toHaveBeenCalledTimes(1);
      expect(bridges[0].stop).toHaveBeenCalledTimes(1);
      expect(ended).toEqual([{ sessionId: 'live_1', reason: 'stopped' }]);
      await vi.waitFor(() => expect(logs).toHaveLength(1));
      expect(logs[0]).toMatchObject({ callId: 'live_1', endReason: 'stopped' });
      // Duplicate drain or safety cap never ends twice.
      notifyVoicePlaybackDrained('live_1');
      await vi.advanceTimersByTimeAsync(GOODBYE_CAP_MS * 2);
      expect(session.close).toHaveBeenCalledTimes(1);
      offEnded();
      offEnding();
    } finally {
      vi.useRealTimers();
    }
  });

  it('hanging up by voice: fires the safety cap if playback never drains, and user End stays immediate (#5254)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const session = fakeSession();
      live.create.mockResolvedValue(session);
      await startVoiceSession(OFFER);
      const { endCall } = bridges[0].options as { endCall: (id: string, request: string) => boolean };
      session.speechStarted();
      session.hear('Bye.');
      expect(endCall('d1', 'Bye.')).toBe(true);
      await vi.advanceTimersByTimeAsync(GOODBYE_CAP_MS - 1);
      expect(isVoiceSessionActive()).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(() => expect(isVoiceSessionActive()).toBe(false));
      expect(session.close).toHaveBeenCalledTimes(1);

      // User-pressed End during goodbye is immediate and cancels the cap.
      const session2 = fakeSession();
      live.create.mockResolvedValue(session2);
      await startVoiceSession(OFFER);
      const { endCall: endCall2 } = bridges[1].options as { endCall: (id: string, request: string) => boolean };
      session2.speechStarted();
      session2.hear('Bye.');
      expect(endCall2('d1', 'Bye.')).toBe(true);
      await stopVoiceSession('stopped', session2.id);
      expect(isVoiceSessionActive()).toBe(false);
      expect(session2.close).toHaveBeenCalledTimes(1);
      notifyVoicePlaybackDrained(session2.id);
      await vi.advanceTimersByTimeAsync(GOODBYE_CAP_MS * 2);
      expect(session2.close).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('the voice is told how hanging up works', () => {
    expect(voiceInstructions(FAKE_VOICE_INFO)).toContain(END_CALL_INSTRUCTION);
  });

  it('hands on nothing when the voice flag is off', async () => {
    flags.voice = false;
    const session = fakeSession();
    live.create.mockResolvedValue(session);
    await startVoiceSession(OFFER);
    session.hear('Anything?');
    await stopVoiceSession();
    await new Promise((resolve) => setImmediate(resolve));
    expect(logs).toEqual([]);
  });
});


describe('desktop call-start background', () => {
  const sentId = () => (port.sendCallContextRequest.mock.calls[0][0] as string).match(/Call id: ([^.]+)\./)![1];

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    port.sendCallContextRequest.mockReturnValue({ sent: Promise.resolve({ kind: 'sent' }), cancel: vi.fn() });
    live.create.mockResolvedValue(fakeSession());
  });
  afterEach(async () => { await stopVoiceSession(); vi.useRealTimers(); });

  it('requests once, creates no provider session while connecting, and adds only accepted background after the rules', async () => {
    const started = startVoiceSession(OFFER);
    await vi.advanceTimersByTimeAsync(0);
    expect(port.sendCallContextRequest).toHaveBeenCalledTimes(1);
    expect(live.create).not.toHaveBeenCalled();
    expect(isVoiceSessionActive()).toBe(false);
    const id = sentId();
    expect(writeVoiceCallContext('wrong-call', 'wrong')).toBe(false);
    expect(live.create).not.toHaveBeenCalled();
    expect(writeVoiceCallContext(id, 'Current topic: release tests.')).toBe(true);
    expect(writeVoiceCallContext(id, 'duplicate')).toBe(false);
    await started;
    expect(live.create).toHaveBeenCalledExactlyOnceWith(OFFER, {
      ...CREATE_OPTIONS, instructions: CREATE_OPTIONS.instructions + voiceContextBlock('Current topic: release tests.'),
    });
    expect(writeVoiceCallContext(id, 'late')).toBe(false);
  });

  it('review of #5414 (a): a handover carries the call background it was started with, and its provider', async () => {
    const session = fakeSession();
    live.create.mockResolvedValue(session);
    const started = startVoiceSession(OFFER);
    await vi.advanceTimersByTimeAsync(0);
    expect(writeVoiceCallContext(sentId(), 'Current topic: release tests.')).toBe(true);
    await started;
    expect(handoverProviderId(session.id)).toBe(FAKE_VOICE_INFO.id);
    expect(handoverProviderId('another')).toBeNull();
    const handed = await handOverVoiceSession(session.id);
    expect(handed?.background).toBe(voiceContextBlock('Current topic: release tests.'));
    handed?.release();
  });

  it('times out at the budget with standard instructions only and refuses the late write', async () => {
    const started = startVoiceSession(OFFER);
    await vi.advanceTimersByTimeAsync(VOICE_CONTEXT_WAIT_MS - 1);
    const id = sentId();
    expect(live.create).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await started;
    expect(live.create).toHaveBeenCalledExactlyOnceWith(OFFER, CREATE_OPTIONS);
    expect(writeVoiceCallContext(id, 'late')).toBe(false);
  });

  it('falls back immediately on queued delivery and cancels only that setup request', async () => {
    const cancel = vi.fn();
    port.sendCallContextRequest.mockReturnValue({ sent: Promise.resolve({ kind: 'sent', messageId: 'context', delivery: 'queued' }), cancel });
    await startVoiceSession(OFFER);
    expect(live.create).toHaveBeenCalledExactlyOnceWith(OFFER, CREATE_OPTIONS);
    expect(cancel).toHaveBeenCalled();
  });

  it('falls back immediately on a send error without logging or propagating its text', async () => {
    port.sendCallContextRequest.mockImplementation(() => ({ sent: Promise.reject(new Error('upstream private detail')), cancel: vi.fn() }));
    await startVoiceSession(OFFER);
    expect(live.create).toHaveBeenCalledExactlyOnceWith(OFFER, CREATE_OPTIONS);
    expect(writeVoiceCallContext(sentId(), 'late')).toBe(false);
  });

  it('bounds even a send that never resolves', async () => {
    port.sendCallContextRequest.mockReturnValue({ sent: new Promise(() => {}), cancel: vi.fn() });
    const started = startVoiceSession(OFFER);
    await vi.advanceTimersByTimeAsync(VOICE_CONTEXT_WAIT_MS);
    await started;
    expect(live.create).toHaveBeenCalledExactlyOnceWith(OFFER, CREATE_OPTIONS);
  });

  it('hang-up cancels the wait immediately, creates nothing, refuses old ids on a new call', async () => {
    const started = startVoiceSession(OFFER).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    const oldId = sentId();
    await stopVoiceSession();
    expect(await started).toMatchObject({ code: 'cancelled' });
    expect(writeVoiceCallContext(oldId, 'stale')).toBe(false);
    expect(live.create).not.toHaveBeenCalled();
    port.sendCallContextRequest.mockClear();
    const next = startVoiceSession(OFFER);
    await vi.advanceTimersByTimeAsync(0);
    const nextId = sentId();
    expect(nextId).not.toBe(oldId);
    expect(writeVoiceCallContext(oldId, 'stale')).toBe(false);
    expect(writeVoiceCallContext(nextId, 'new topic')).toBe(true);
    await next;
  });
});

describe('handing a 1:1 call over to a group call (#5189, review of #5405)', () => {
  it('M10: the voice slot stays held after the handover: no second billed session can start until the group call lets it go', async () => {
    const session = fakeSession();
    live.create.mockResolvedValue(session);
    const ended: unknown[] = [];
    const off = onVoiceSessionEnded((e) => ended.push(e));
    try {
      await startVoiceSession(OFFER);
      const handed = await handOverVoiceSession(session.id);
      expect(handed).not.toBeNull();
      expect(session.isClosed).toBe(false);
      // Quiet: nobody is told the call ended.
      expect(ended).toEqual([]);
      expect(isVoiceSessionActive()).toBe(false);
      live.create.mockResolvedValue(fakeSession());
      const err = await startVoiceSession(OFFER).catch((e) => e);
      expect((err as VoiceServiceError).code).toBe('busy');
      expect(live.create).toHaveBeenCalledTimes(1);
      handed!.release();
      await startVoiceSession(OFFER);
      expect(live.create).toHaveBeenCalledTimes(2);
    } finally {
      off();
    }
  });

  it('nit 6: a session that closes while it is handed over is not handed over, frees the slot, and its window hears a normal end', async () => {
    const session = fakeSession();
    live.create.mockResolvedValue(session);
    const ended: Array<{ sessionId: string; reason: string }> = [];
    const off = onVoiceSessionEnded((e) => ended.push(e));
    try {
      await startVoiceSession(OFFER);
      bridges.at(-1)!.stop.mockImplementationOnce(async () => { session.end('connection_lost'); });
      expect(await handOverVoiceSession(session.id)).toBeNull();
      expect(ended).toEqual([{ sessionId: session.id, reason: 'connection_lost' }]);
      live.create.mockResolvedValue(fakeSession());
      await startVoiceSession(OFFER);
      expect(live.create).toHaveBeenCalledTimes(2);
    } finally {
      off();
    }
  });
});

