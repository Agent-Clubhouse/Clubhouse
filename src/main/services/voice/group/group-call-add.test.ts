/**
 * Group voice calls (#5189): remote legs to a paired computer's Dispatcher,
 * the in-place Add that turns a live 1:1 call into a group call, the leave
 * grace, notices, seq and keepalive. Scripted backends and a fake paired-call
 * transport only: no network, audio or paid session.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GROUP_CALL_LEAVE_GRACE_MS, GROUP_CALL_SNAPSHOT_KEEPALIVE_MS, GROUP_LOCAL_HOST_ID,
  type GroupCallSnapshot,
} from '../../../../shared/voice-group';
import { VOICE_BROKER_GROUP_DELEGATION_WAIT_MS, type VoiceBrokerGroupAvailability, type VoiceBrokerGroupStart } from '../../../../shared/voice-broker';
import type { RemoteVoiceEvent, RemoteVoiceStartResult } from '../../../../shared/voice-remote';
import type { VoiceTranscriptTurn } from '../../../../shared/voice';
import type { VoiceBackendSession } from '../backend';
import { FakeVoiceBackend, fakeInfo, fakeOffer, type FakeVoiceSession } from '../../../../../test/fake-voice-backend';
import { GroupCallCoordinator, type GroupAdopted, type GroupCallDeps } from './group-call-coordinator';
import { GROUP_DELEGATION_DECLINED, localLegSource, type GroupLegSource } from './group-leg';
import { RemoteLegSession, groupCodeForRemote, remoteCandidate, remoteLegSource, unavailableReasonOf, type RemoteLegPort } from './group-remote-leg';

const PEER = 'peer:laptop-fp';

function groupBlock(overrides: Partial<VoiceBrokerGroupAvailability> = {}): VoiceBrokerGroupAvailability {
  return {
    version: 1, enabled: true, reasons: [], label: 'Nova', providerId: 'gpt-live', providerLabel: 'GPT-Live',
    audioRecipient: 'GPT-Live Inc.', voice: 'gpt-live-voice-a', voiceLabel: 'GPT-Live A', activePerMin: 0.1, requiresDataChannel: false,
    ...overrides,
  };
}

/** The paired-call transport, scripted: what the other computer answers, and its events. */
function fakePort() {
  const listeners = new Set<(machine: string, event: RemoteVoiceEvent) => void>();
  const starts: Array<{ machine: string; offerSdp: string; group: VoiceBrokerGroupStart }> = [];
  const stops: string[] = [];
  const verdicts: Array<[string, string, boolean]> = [];
  /** What that computer's bridge has heard since its last delegation. */
  const bHeard = { text: '', complete: false };
  let answer: RemoteVoiceStartResult = { ok: true, sessionId: 'vb_1', answerSdp: 'v=0 answer remote', expiresAt: '2030-01-01T00:00:00Z' };
  const port: RemoteLegPort = {
    start: vi.fn(async (machine, offerSdp, group) => { starts.push({ machine, offerSdp, group }); return answer; }),
    stop: vi.fn(async (sessionId) => { stops.push(sessionId); }),
    onEvent: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    answerDelegation: vi.fn(async (sessionId: string, delegationId: string, proceed: boolean) => { verdicts.push([sessionId, delegationId, proceed]); }),
  };
  return {
    port, starts, stops, verdicts,
    answerWith: (next: RemoteVoiceStartResult) => { answer = next; },
    /**
     * That computer's events. A delegation without `heardChars` gets the count B's own bridge would send: the
     * person's words since its last delegation (started again when the person speaks after the voice did), trimmed.
     */
    send: (machine: string, event: RemoteVoiceEvent) => {
      if (event.type === 'voice.transcript') {
        if (event.speaker === 'person') { if (bHeard.complete) { bHeard.text = ''; bHeard.complete = false; } bHeard.text += event.delta; }
        else if (bHeard.text) bHeard.complete = true;
      }
      let out = event;
      if (event.type === 'voice.group.delegation') {
        if (!('heardChars' in event)) out = { ...event, heardChars: bHeard.text.trim().length };
        bHeard.text = '';
        bHeard.complete = false;
      }
      for (const l of [...listeners]) l(machine, out);
    },
    listenerCount: () => listeners.size,
  };
}

function setup(overrides: Partial<GroupCallDeps> = {}) {
  const local = new FakeVoiceBackend(fakeInfo('azure-voice-live', 'Azure Voice Live', { supportsAnnounce: false }));
  const remote = fakePort();
  const localSource = localLegSource(local, { hostId: GROUP_LOCAL_HOST_ID, label: 'Atlas', instructions: () => 'atlas rules', voice: () => 'azure-voice-live-voice-b' });
  const peerSource = remoteLegSource('laptop-fp', remoteCandidate('laptop-fp', 'Laptop', groupBlock()), remote.port);
  let sources: GroupLegSource[] = [localSource, peerSource];
  // The live 1:1 call with this computer's Dispatcher.
  const oneToOne = { session: null as FakeVoiceSession | null, live: true };
  const turns: VoiceTranscriptTurn[] = [
    { seq: 0, speaker: 'person', at: 500, text: 'what is the build doing' },
    { seq: 1, speaker: 'voice', at: 600, text: 'it is green' },
  ];
  const released = vi.fn();
  const adopt = vi.fn(async (sessionId: string): Promise<GroupAdopted | null> => (
    oneToOne.live && oneToOne.session && sessionId === oneToOne.session.id ? { session: oneToOne.session, turns, release: released } : null
  ));
  let clock = 1_000;
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  let ids = 0;
  const bridged: string[] = [];
  const deps: GroupCallDeps = {
    isEnabled: () => true,
    sources: () => sources,
    bridge: ({ hostId }) => { bridged.push(hostId); return { stop: async () => undefined }; },
    reserve: () => vi.fn(),
    upgradable: () => (oneToOne.live && oneToOne.session ? { sessionId: oneToOne.session.id, turns: () => turns } : null),
    adopt,
    redact: (text) => text.replace(/sk-[a-z0-9]+/g, '[redacted]'),
    now: () => clock,
    setTimer: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
    clearTimer: (t) => { (t as { cleared: boolean }).cleared = true; },
    newId: () => `id${++ids}`,
    log: vi.fn(),
    ...overrides,
  };
  const call = new GroupCallCoordinator(deps);
  const snaps: GroupCallSnapshot[] = [];
  call.onSnapshot((s) => snaps.push(s));
  return {
    call, local, remote, oneToOne, adopt, released, timers, snaps, bridged, turns,
    setSources: (next: GroupLegSource[]) => { sources = next; },
    tick: (ms: number) => { clock += ms; },
    /** Run the live timers due at `ms` (grace, keepalive). */
    fire: (ms: number) => { for (const t of timers.filter((x) => !x.cleared && x.ms === ms)) { t.cleared = true; t.fn(); } },
    last: () => call.snapshot()!,
    startOneToOne: async () => {
      const session = await local.create(fakeOffer('one-to-one'), { instructions: '1:1', idleTimeoutS: 60, voice: 'azure-voice-live-voice-b' }) as FakeVoiceSession;
      await session.attach();
      oneToOne.session = session;
      return session;
    },
  };
}

const flush = async (): Promise<void> => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

beforeEach(() => { vi.clearAllMocks(); });

describe('remote leg: the paired-call transport, refusals and events', () => {
  it('maps each paired-call refusal to a fixed group code', () => {
    expect(groupCodeForRemote('group_calls_off')).toBe('group_calls_off');
    expect(groupCodeForRemote('voice_off')).toBe('voice_calls_off');
    expect(groupCodeForRemote('key_missing')).toBe('voice_not_configured');
    expect(groupCodeForRemote('dispatcher_off')).toBe('voice_not_configured');
    expect(groupCodeForRemote('provider_unsupported_for_paired_calls')).toBe('provider_needs_data_channel');
    expect(groupCodeForRemote('unreachable')).toBe('host_offline');
    expect(groupCodeForRemote('bad_request')).toBe('host_outdated');
    expect(groupCodeForRemote('busy')).toBe('busy');
    expect(groupCodeForRemote('rate_limited')).toBe('failed');
  });

  it('reads a host\'s catalog block: enabled, a reason, or outdated when it has none', () => {
    expect(unavailableReasonOf(groupBlock())).toBeNull();
    expect(unavailableReasonOf(groupBlock({ enabled: false, reasons: ['group_calls_off'] }))).toBe('group_calls_off');
    expect(unavailableReasonOf(null)).toBe('host_outdated');
    expect(unavailableReasonOf(groupBlock({ version: 0 }))).toBe('host_outdated');
    const c = remoteCandidate('Laptop-FP', 'Laptop', groupBlock({ requiresDataChannel: true }));
    expect(c).toMatchObject({ hostId: 'peer:laptop-fp', label: 'Nova', computerLabel: 'Laptop', phoneJoinable: false, requiresDataChannel: true });
  });

  it('#5639: a host\'s Dispatcher agent id goes on its candidate, and an older host without one adds none', () => {
    expect(remoteCandidate('laptop-fp', 'Laptop', groupBlock({ agentId: 'chat-b' })).agentId).toBe('chat-b');
    expect(remoteCandidate('laptop-fp', 'Laptop', groupBlock())).not.toHaveProperty('agentId');
  });

  it('the start carries the group call id, version and catch-up; a refusal throws its code and stops listening', async () => {
    const remote = fakePort();
    const source = remoteLegSource('laptop-fp', remoteCandidate('laptop-fp', 'Laptop', groupBlock()), remote.port);
    remote.answerWith({ ok: false, code: 'group_calls_off' });
    await expect(source.open(fakeOffer('l'), { callId: 'call-1', catchUp: 'You: hi' })).rejects.toMatchObject({ code: 'group_calls_off' });
    expect(remote.starts).toEqual([{ machine: 'laptop-fp', offerSdp: 'v=0 offer l', group: { version: 1, callId: 'call-1', catchUp: 'You: hi' } }]);
    expect(remote.listenerCount()).toBe(0);
  });

  it('feeds the other computer\'s words in as a session\'s events, and a provider drop as a lost connection', async () => {
    const remote = fakePort();
    const session = await remoteLegSource('laptop-fp', remoteCandidate('laptop-fp', 'Laptop', groupBlock()), remote.port)
      .open(fakeOffer('l'), { callId: 'c' }) as RemoteLegSession;
    const events: unknown[] = [];
    const closed: unknown[] = [];
    session.onEvent((e) => events.push(e));
    session.onClosed((c) => closed.push(c));
    expect(session.answerSdp).toBe('v=0 answer remote');
    remote.send('laptop-fp', { type: 'voice.transcript', sessionId: 'vb_1', speaker: 'person', delta: 'hey ' });
    remote.send('laptop-fp', { type: 'voice.transcript', sessionId: 'vb_1', speaker: 'person', delta: 'nova' });
    remote.send('laptop-fp', { type: 'voice.transcript', sessionId: 'vb_1', speaker: 'voice', delta: 'hi' });
    // Another session's, or another computer's, events are not this leg's.
    remote.send('laptop-fp', { type: 'voice.transcript', sessionId: 'vb_other', speaker: 'voice', delta: 'nope' });
    remote.send('desk-fp', { type: 'voice.transcript', sessionId: 'vb_1', speaker: 'voice', delta: 'nope' });
    expect(events).toEqual([
      { type: 'speech_started' },
      { type: 'transcript', speaker: 'person', delta: 'hey ' },
      { type: 'transcript', speaker: 'person', delta: 'nova' },
      { type: 'transcript', speaker: 'voice', delta: 'hi' },
    ]);
    remote.send('laptop-fp', { type: 'voice.ended', sessionId: 'vb_1', reason: 'provider_error' });
    expect(closed).toEqual([{ reason: 'connection_lost' }]);
    // Already ended there: closing here doesn't hang up again.
    await session.close();
    expect(remote.stops).toEqual([]);
  });

  it('closing a live remote leg hangs it up on the other computer', async () => {
    const remote = fakePort();
    const session = await remoteLegSource('laptop-fp', remoteCandidate('laptop-fp', 'Laptop', groupBlock()), remote.port).open(fakeOffer('l'), { callId: 'c' });
    await session.close();
    await session.close();
    expect(remote.stops).toEqual(['vb_1']);
    expect(session.isClosed).toBe(true);
  });
});

describe('Add: a live 1:1 call becomes a group call in place', () => {
  it('prepareAdd lists the 1:1 Dispatcher and the new one, names the call, and connects nothing', async () => {
    const t = setup();
    const one = await t.startOneToOne();
    const consent = t.call.prepareAdd(PEER);
    expect(consent.upgradeOf).toBe(one.id);
    expect(consent.participants.map((p) => p.hostId)).toEqual([GROUP_LOCAL_HOST_ID, PEER]);
    expect(t.remote.starts).toHaveLength(0);
    expect(t.adopt).not.toHaveBeenCalled();
  });

  it('without a live 1:1 call there is nothing to add to', () => {
    const t = setup();
    expect(() => t.call.prepareAdd(PEER)).toThrow(expect.objectContaining({ code: 'not_upgradable' }));
  });

  it('the new leg answers first, then the 1:1 session is adopted: same session, same call id, its words kept', async () => {
    const t = setup();
    const one = await t.startOneToOne();
    const consent = t.call.prepareAdd(PEER);
    const started = await t.call.add(consent.id, fakeOffer('peer'));
    expect(started.callId).toBe(one.id);
    expect(started.legs).toEqual([
      { id: `${one.id}-1`, hostId: GROUP_LOCAL_HOST_ID, adopted: true },
      { id: `${one.id}-2`, hostId: PEER, answerSdp: 'v=0 answer remote' },
    ]);
    // Opened before the adoption, with the call's words as catch-up.
    expect(t.remote.starts[0].group).toEqual({ version: 1, callId: one.id, catchUp: 'Person: what is the build doing\nAtlas: it is green' });
    expect(t.adopt).toHaveBeenCalledWith(one.id);
    expect(one.isClosed).toBe(false);
    // No new local session: the 1:1 one is the primary leg.
    expect(t.local.sessions).toHaveLength(1);
    const snap = t.last();
    expect(snap.callId).toBe(one.id);
    expect(snap.participants.map((p) => [p.label, p.primary, p.status])).toEqual([['Atlas', true, 'listening'], ['Nova', false, 'waiting']]);
    expect(snap.transcript.map((e) => [e.speaker, e.text, e.final])).toEqual([['You', 'what is the build doing', true], ['Atlas', 'it is green', true]]);
    expect(snap.notices.map((n) => [n.kind, n.label])).toEqual([['joined', 'Atlas'], ['joined', 'Nova']]);
    // The local leg runs this computer's bridge; the remote one runs on its own computer.
    expect(t.bridged).toEqual([GROUP_LOCAL_HOST_ID, PEER]);
  });

  it('the catch-up is redacted before it leaves this computer', async () => {
    const t = setup();
    await t.startOneToOne();
    t.turns.push({ seq: 2, speaker: 'person', at: 700, text: 'my key is sk-abc123' });
    const consent = t.call.prepareAdd(PEER);
    await t.call.add(consent.id, fakeOffer('peer'));
    expect(t.remote.starts[0].group.catchUp).toContain('[redacted]');
    expect(t.remote.starts[0].group.catchUp).not.toContain('sk-abc123');
  });

  it.each(['group_calls_off', 'voice_off', 'provider_unsupported_for_paired_calls', 'unreachable'] as const)(
    'ATOMIC: the other computer refuses (%s): the 1:1 call goes on unchanged, with no group call and no snapshot',
    async (refusal) => {
      const t = setup();
      const one = await t.startOneToOne();
      t.remote.answerWith({ ok: false, code: refusal });
      const consent = t.call.prepareAdd(PEER);
      await expect(t.call.add(consent.id, fakeOffer('peer'))).rejects.toMatchObject({ code: groupCodeForRemote(refusal) });
      expect(t.adopt).not.toHaveBeenCalled();
      expect(one.isClosed).toBe(false);
      expect(t.call.active).toBe(false);
      expect(t.call.snapshot()).toBeNull();
      expect(t.snaps).toEqual([]);
      expect(t.timers).toEqual([]);
      // The confirmation was used up.
      await expect(t.call.add(consent.id, fakeOffer('peer'))).rejects.toMatchObject({ code: 'no_consent' });
    },
  );

  it('ATOMIC: the 1:1 call ended while the new leg connected: the new leg is hung up and nothing starts', async () => {
    const t = setup();
    await t.startOneToOne();
    const consent = t.call.prepareAdd(PEER);
    t.oneToOne.live = false;
    await expect(t.call.add(consent.id, fakeOffer('peer'))).rejects.toMatchObject({ code: 'not_active' });
    expect(t.call.active).toBe(false);
    expect(t.snaps).toEqual([]);
  });

  it('a destination that changed after the confirmation refuses before anything connects', async () => {
    const t = setup();
    await t.startOneToOne();
    const consent = t.call.prepareAdd(PEER);
    const remote = fakePort();
    t.setSources([
      localLegSource(t.local, { hostId: GROUP_LOCAL_HOST_ID, label: 'Atlas', instructions: () => 'x', voice: () => 'azure-voice-live-voice-b' }),
      remoteLegSource('laptop-fp', remoteCandidate('laptop-fp', 'Laptop', groupBlock({ voice: 'gpt-live-voice-b' })), remote.port),
    ]);
    await expect(t.call.add(consent.id, fakeOffer('peer'))).rejects.toMatchObject({ code: 'consent_changed' });
    expect(remote.starts).toHaveLength(0);
    expect(t.adopt).not.toHaveBeenCalled();
  });

  it('a Start confirmation is not an Add confirmation, and the reverse', async () => {
    const t = setup();
    await t.startOneToOne();
    const add = t.call.prepareAdd(PEER);
    await expect(t.call.start(add.id, { [PEER]: fakeOffer('p') })).rejects.toMatchObject({ code: 'no_consent' });
    const start = t.call.prepare([PEER]);
    await expect(t.call.add(start.id, fakeOffer('p'))).rejects.toMatchObject({ code: 'no_consent' });
  });
});

describe('after an Add: mute, remove, the grace and the primary', () => {
  async function upgraded() {
    const t = setup();
    const one = await t.startOneToOne();
    const consent = t.call.prepareAdd(PEER);
    const started = await t.call.add(consent.id, fakeOffer('peer'));
    const [primary, peer] = started.legs.map((l) => l.id);
    return { t, one, primary, peer };
  }

  it('the remote leg\'s words go into the one transcript, here; words without the floor are not kept', async () => {
    const { t } = await upgraded();
    // The person talks to the primary; the remote voice talking over it is not kept.
    t.remote.send('laptop-fp', { type: 'voice.transcript', sessionId: 'vb_1', speaker: 'voice', delta: 'unasked' });
    expect(t.last().transcript.some((e) => e.text === 'unasked')).toBe(false);
    // Addressed, it takes the free floor and is heard.
    t.call.pickNext(t.last().participants[1].id);
    t.remote.send('laptop-fp', { type: 'voice.transcript', sessionId: 'vb_1', speaker: 'voice', delta: 'Nova here' });
    expect(t.last().transcript.at(-1)).toMatchObject({ speaker: 'Nova', text: 'Nova here' });
    expect(t.last().audibleId).toBe(t.last().participants[1].id);
  });

  it('removing the remote leg hangs it up on the other computer and leaves the 1:1 Dispatcher on', async () => {
    const { t, one, peer } = await upgraded();
    await t.call.endLeg(peer);
    expect(t.remote.stops).toEqual(['vb_1']);
    expect(one.isClosed).toBe(false);
    expect(t.last().state).toBe('active');
    expect(t.last().notices.at(-1)).toMatchObject({ kind: 'left', label: 'Nova' });
  });

  it('muting the remote leg takes it off the floor and the microphone', async () => {
    const { t, peer } = await upgraded();
    t.call.pickNext(peer);
    t.call.setMuted(peer, true);
    expect(t.last().participants[1].status).toBe('muted');
    expect(t.last().addressedId).not.toBe(peer);
  });

  it('ending the primary\'s leg ends the whole call, and the voice slot the 1:1 call held is let go', async () => {
    const { t, one, primary } = await upgraded();
    await t.call.endLeg(primary);
    expect(t.last()).toMatchObject({ state: 'ended', endReason: 'stopped' });
    expect(one.isClosed).toBe(true);
    expect(t.remote.stops).toEqual(['vb_1']);
    expect(t.released).toHaveBeenCalledTimes(1);
  });

  it('a dropped remote leg pauses, then leaves after the grace with a "left" notice; the call goes on', async () => {
    const { t, peer } = await upgraded();
    t.remote.send('laptop-fp', { type: 'voice.ended', sessionId: 'vb_1', reason: 'provider_error' });
    await flush();
    expect(t.last().participants.find((p) => p.id === peer)?.status).toBe('paused');
    t.fire(GROUP_CALL_LEAVE_GRACE_MS);
    await flush();
    expect(t.last().participants.find((p) => p.id === peer)?.status).toBe('left');
    expect(t.last().state).toBe('active');
    expect(t.last().notices.at(-1)).toMatchObject({ kind: 'left', participantId: peer, label: 'Nova' });
    // Gone for good: coming back is a fresh Add.
    await expect(t.call.rejoin(peer, fakeOffer('again'))).rejects.toMatchObject({ code: 'not_paused' });
    const again = t.call.prepareAdd(PEER);
    expect(again.participants.map((p) => p.hostId)).toEqual([GROUP_LOCAL_HOST_ID, PEER]);
  });

  it('a lost peer connection reported by the renderer pauses the leg the same way', async () => {
    const { t, peer } = await upgraded();
    await t.call.legMediaLost(peer);
    expect(t.last().participants[1].status).toBe('paused');
    expect(t.remote.stops).toEqual(['vb_1']);
  });

  it('the primary leaving past the grace ends the call', async () => {
    const { t, one } = await upgraded();
    one.end({ reason: 'connection_lost' });
    await flush();
    t.fire(GROUP_CALL_LEAVE_GRACE_MS);
    await flush();
    expect(t.last()).toMatchObject({ state: 'ended', endReason: 'backend' });
  });

  it('seq goes up on every change; the keepalive resends the same snapshot with the same seq', async () => {
    const { t, primary } = await upgraded();
    const before = t.last().seq;
    t.call.setMuted(primary, true);
    expect(t.last().seq).toBe(before + 1);
    const count = t.snaps.length;
    t.fire(GROUP_CALL_SNAPSHOT_KEEPALIVE_MS);
    expect(t.snaps).toHaveLength(count + 1);
    expect(t.snaps.at(-1)!.seq).toBe(before + 1);
    // It re-arms while active, and stops with the call.
    expect(t.timers.filter((x) => !x.cleared && x.ms === GROUP_CALL_SNAPSHOT_KEEPALIVE_MS)).toHaveLength(1);
    await t.call.endAll();
    expect(t.timers.filter((x) => !x.cleared && x.ms === GROUP_CALL_SNAPSHOT_KEEPALIVE_MS)).toHaveLength(0);
  });
});

describe('this computer\'s Dispatcher turned off or stopped', () => {
  async function inCall() {
    let dispatcherOn = true;
    const t = setup({ localDispatcherAvailable: () => dispatcherOn });
    const one = await t.startOneToOne();
    await t.call.add(t.call.prepareAdd(PEER).id, fakeOffer('peer'));
    return { t, one, off: () => { dispatcherOn = false; } };
  }

  it('ends the call, closing every leg (no billed microphone stays live), and lets the voice slot go', async () => {
    const { t, one, off } = await inCall();
    // Still on: nothing happens.
    await t.call.dispatcherChanged();
    expect(t.last().state).toBe('active');
    off();
    await t.call.dispatcherChanged();
    await flush();
    expect(t.last()).toMatchObject({ state: 'ended', endReason: 'turned_off' });
    expect(one.isClosed).toBe(true);
    expect(t.remote.stops).toEqual(['vb_1']);
    expect(t.released).toHaveBeenCalled();
  });

  it('a settings save checks it too, even with group calls still on', async () => {
    const { t, off } = await inCall();
    off();
    await t.call.settingsChanged();
    await flush();
    expect(t.last()).toMatchObject({ state: 'ended', endReason: 'turned_off' });
  });

  it('with no call it changes nothing', async () => {
    const idle = setup({ localDispatcherAvailable: () => false });
    await idle.call.dispatcherChanged();
    expect(idle.call.snapshot()).toBeNull();
  });
});

describe('all hear: every live leg gets the microphone, one is heard (1b)', () => {
  async function upgraded() {
    const t = setup();
    const one = await t.startOneToOne();
    const started = await t.call.add(t.call.prepareAdd(PEER).id, fakeOffer('peer'));
    const [primary, peer] = started.legs.map((l) => l.id);
    const person = (delta: string): void => {
      // Both legs hear the person; the remote leg starts its utterance on the first words.
      one.emit({ type: 'speech_started' });
      one.emit({ type: 'transcript', speaker: 'person', delta });
      t.remote.send('laptop-fp', { type: 'voice.transcript', sessionId: 'vb_1', speaker: 'person', delta });
    };
    const atlas = (delta: string): void => { one.emit({ type: 'transcript', speaker: 'voice', delta }); };
    const nova = (delta: string): void => { t.remote.send('laptop-fp', { type: 'voice.transcript', sessionId: 'vb_1', speaker: 'voice', delta }); };
    const heard = (text: string): boolean => t.last().transcript.some((e) => e.text === text);
    return { t, one, primary, peer, person, atlas, nova, heard };
  }

  it('every live leg hears the person, a muted one too; not while paused', async () => {
    const { t, primary, peer } = await upgraded();
    expect(t.last().participants.map((p) => p.hearsMic)).toEqual([true, true]);
    t.call.setMuted(peer, true);
    expect(t.last().participants.map((p) => [p.status, p.hearsMic])).toEqual([['listening', true], ['muted', true]]);
    t.call.setMuted(peer, false);
    await t.call.legMediaLost(peer);
    expect(t.last().participants.find((p) => p.id === peer)!.hearsMic).toBe(false);
    expect(t.last().participants.find((p) => p.id === primary)!.hearsMic).toBe(true);
    await t.call.endAll();
    expect(t.last().participants.every((p) => !p.hearsMic)).toBe(true);
  });

  it('the person\'s words appear once, though every leg heard them', async () => {
    const { t, person } = await upgraded();
    person('status please');
    expect(t.last().transcript.filter((e) => e.text === 'status please')).toHaveLength(1);
  });

  it('a name picks who answers: the named one is heard, the other is not', async () => {
    const { t, peer, person, atlas, nova, heard } = await upgraded();
    person('nova what is the deploy doing');
    expect(t.last().addressedId).toBe(peer);
    atlas('i can answer');
    expect(heard('i can answer')).toBe(false);
    nova('deploy is halfway');
    expect(heard('deploy is halfway')).toBe(true);
    expect(t.last().audibleId).toBe(peer);
  });

  it('MEDIUM 4: the computer\'s name, short words and generic words never pick a participant', async () => {
    const t = setup();
    const one = await t.startOneToOne();
    const remote = fakePort();
    t.setSources([
      localLegSource(t.local, { hostId: GROUP_LOCAL_HOST_ID, label: 'Atlas', instructions: () => 'atlas rules', voice: () => 'azure-voice-live-voice-b' }),
      remoteLegSource('laptop-fp', remoteCandidate('laptop-fp', 'Sam\'s MacBook Pro', groupBlock()), remote.port),
    ]);
    const started = await t.call.add(t.call.prepareAdd(PEER).id, fakeOffer('peer'));
    const [primary, peer] = started.legs.map((l) => l.id);
    const say = (text: string): string | null => {
      one.emit({ type: 'speech_started' });
      one.emit({ type: 'transcript', speaker: 'person', delta: text });
      return t.last().addressedId;
    };
    expect(say('what\'s the status')).toBe(primary);
    expect(say('is the pro plan on')).toBe(primary);
    expect(say('ask sam about the macbook')).toBe(primary);
    // The Dispatcher's own name, possessive included, does.
    expect(say('what is nova\'s take')).toBe(peer);
  });

  it('without a name, a follow-up goes to whoever said those words last; otherwise the last speaker', async () => {
    const { t, primary, peer, person, nova, heard } = await upgraded();
    person('nova anything new');
    nova('the pipeline cache is cold');
    t.call.playbackDrained(peer);
    person('why is the cache cold');
    expect(t.last().addressedId).toBe(peer);
    person('ok thanks');
    // Nothing named and no shared words: the last speaker.
    expect(t.last().addressedId).toBe(peer);
    expect(heard('the pipeline cache is cold')).toBe(true);
    expect(primary).not.toBe(peer);
  });

  it('the person speaking stops whoever is heard', async () => {
    const { t, one, primary, person, atlas } = await upgraded();
    person('atlas go on');
    atlas('here is a long answer');
    expect(t.last().audibleId).toBe(primary);
    const before = one.cancels;
    person('stop');
    expect(t.last().audibleId).toBeNull();
    expect(one.cancels).toBeGreaterThan(before);
  });

  it('MEDIUM 2: the participant not named is never heard answering, even once the named one is done', async () => {
    const { t, peer, person, atlas, nova, heard } = await upgraded();
    person('nova what do you think');
    nova('first view');
    t.call.playbackDrained(peer);
    atlas('my view too');
    expect(heard('my view too')).toBe(false);
    expect(t.last().audibleId).toBeNull();
  });

  it('MEDIUM 1: this computer\'s bridge reply can\'t take the floor from the one named before it answers', async () => {
    let atlasBridge: VoiceBackendSession | null = null;
    const t = setup({ bridge: ({ hostId }, session) => { if (hostId === GROUP_LOCAL_HOST_ID) atlasBridge = session; return { stop: async () => undefined }; } });
    const one = await t.startOneToOne();
    const [, peer] = (await t.call.add(t.call.prepareAdd(PEER).id, fakeOffer('peer'))).legs.map((l) => l.id);
    one.emit({ type: 'speech_started' });
    one.emit({ type: 'transcript', speaker: 'person', delta: 'nova how is the deploy' });
    // Atlas's bridge: a progress line (dropped) and a result (waits), while Nova has not started.
    atlasBridge!.answer('d0', 'checking', 'interim');
    atlasBridge!.answer('d0', 'build is green', 'final');
    expect(one.spoken).toEqual([]);
    expect(t.last().audibleId).toBeNull();
    t.remote.send('laptop-fp', { type: 'voice.transcript', sessionId: 'vb_1', speaker: 'voice', delta: 'halfway' });
    expect(t.last().audibleId).toBe(peer);
    expect(t.last().transcript.some((e) => e.text === 'halfway')).toBe(true);
    // Once Nova is done, Atlas's result goes.
    t.call.playbackDrained(peer);
    expect(one.spoken).toEqual([{ type: 'answer', delegationId: 'd0', text: 'build is green', kind: 'final' }]);
  });

  it('MEDIUM 3: a late person transcript from the other computer does not cut the answer or open an exchange', async () => {
    const { t, one, primary, person, atlas, heard } = await upgraded();
    person('atlas go on');
    atlas('here is the answer');
    expect(t.last().audibleId).toBe(primary);
    // Nova's own (unheard) voice ends that leg's person turn, so late person words there make up a speech start.
    t.remote.send('laptop-fp', { type: 'voice.transcript', sessionId: 'vb_1', speaker: 'voice', delta: 'unheard' });
    const cancels = one.cancels;
    // Words of the person's last turn arrive late on the paired computer's leg.
    t.remote.send('laptop-fp', { type: 'voice.transcript', sessionId: 'vb_1', speaker: 'person', delta: 'late words' });
    expect(t.last().audibleId).toBe(primary);
    expect(one.cancels).toBe(cancels);
    atlas(' still going');
    expect(heard('here is the answer still going')).toBe(true);
  });

  it('a name that arrives after the other one began answering hands it the floor', async () => {
    const { t, one, peer, atlas, nova, heard } = await upgraded();
    one.emit({ type: 'speech_started' });
    // Atlas (call order) starts before the person's words are in.
    atlas('sure');
    expect(heard('sure')).toBe(true);
    const before = one.cancels;
    one.emit({ type: 'transcript', speaker: 'person', delta: 'nova how is it going' });
    expect(t.last().addressedId).toBe(peer);
    expect(t.last().audibleId).toBeNull();
    expect(one.cancels).toBeGreaterThan(before);
    nova('fine');
    expect(heard('fine')).toBe(true);
  });
});

describe('review of #5405, item 1: the call ends after a quiet period (contract delta 3)', () => {
  const QUIET = 5 * 60_000;
  async function inCall() {
    const t = setup();
    const one = await t.startOneToOne();
    await t.call.add(t.call.prepareAdd(PEER).id, fakeOffer('peer'));
    const quiet = () => t.timers.filter((x) => !x.cleared && x.ms === QUIET);
    return { t, one, quiet };
  }

  it('ends as idle with nothing from the person for VOICE_STANDBY_END_MINUTES', async () => {
    const { t, one, quiet } = await inCall();
    expect(quiet()).toHaveLength(1);
    t.fire(QUIET);
    await flush();
    expect(t.last()).toMatchObject({ state: 'ended', endReason: 'idle' });
    expect(one.isClosed).toBe(true);
    expect(t.remote.stops).toEqual(['vb_1']);
  });

  it('the person\'s words (on any leg) or a request reset it; noise and agents talking among themselves do not', async () => {
    const { t, one, quiet } = await inCall();
    const first = quiet()[0];
    // Agent voice words alone, the remote leg's included, keep the same timer running.
    one.emit({ type: 'transcript', speaker: 'voice', delta: 'agent chatter' });
    t.remote.send('laptop-fp', { type: 'voice.transcript', sessionId: 'vb_1', speaker: 'voice', delta: 'more chatter' });
    expect(quiet()).toEqual([first]);
    // A speech start alone (noise fires it) and blank words don't either.
    one.emit({ type: 'speech_started' });
    one.emit({ type: 'transcript', speaker: 'person', delta: '  ' });
    expect(first.cleared).toBe(false);
    expect(quiet()).toEqual([first]);
    one.emit({ type: 'transcript', speaker: 'person', delta: 'hi' });
    expect(first.cleared).toBe(true);
    const second = quiet()[0];
    t.remote.send('laptop-fp', { type: 'voice.transcript', sessionId: 'vb_1', speaker: 'person', delta: 'hello' });
    expect(second.cleared).toBe(true);
    const third = quiet()[0];
    one.emit({ type: 'delegation', id: 'd1' });
    // The delegation passes ruling 6's screen once the person's words settle (Atlas is next: call order).
    t.tick(1_200);
    t.fire(1_200);
    expect(third.cleared).toBe(true);
    expect(quiet()).toHaveLength(1);
  });

  it('ends as idle in a noisy room: speech starts and blank words on every leg never reset it', async () => {
    const { t, one, quiet } = await inCall();
    const first = quiet()[0];
    for (let i = 0; i < 5; i++) {
      one.emit({ type: 'speech_started' });
      one.emit({ type: 'transcript', speaker: 'person', delta: ' ' });
      t.remote.send('laptop-fp', { type: 'voice.transcript', sessionId: 'vb_1', speaker: 'person', delta: '' });
    }
    expect(quiet()).toEqual([first]);
    t.fire(QUIET);
    await flush();
    expect(t.last()).toMatchObject({ state: 'ended', endReason: 'idle' });
    expect(one.isClosed).toBe(true);
  });

  it('stops with the call', async () => {
    const { t, quiet } = await inCall();
    await t.call.endAll();
    expect(quiet()).toHaveLength(0);
  });

  it('§9h: a one-leg group (the added leg ended) stays a group: same call, quiet end, and Add again', async () => {
    const { t, one, quiet } = await inCall();
    const callId = t.last().callId;
    const peer = t.last().participants[1].id;
    await t.call.endLeg(peer);
    expect(t.last()).toMatchObject({ state: 'active', callId });
    expect(one.isClosed).toBe(false);
    // Add again, on the same call.
    t.remote.answerWith({ ok: true, sessionId: 'vb_2', answerSdp: 'v=0 answer remote 2', expiresAt: '2030-01-01T00:00:00Z' });
    const again = await t.call.add(t.call.prepareAdd(PEER).id, fakeOffer('peer again'));
    expect(again.callId).toBe(callId);
    await t.call.endLeg(again.legs.find((l) => l.hostId !== GROUP_LOCAL_HOST_ID)!.id);
    expect(quiet()).toHaveLength(1);
    t.fire(QUIET);
    await flush();
    expect(t.last()).toMatchObject({ state: 'ended', endReason: 'idle', callId });
    expect(one.isClosed).toBe(true);
  });
});

describe('review of #5405: the handover, re-instruction and mutation-pass pins', () => {
  it('M5: the new leg is hung up when adopt finds the 1:1 call gone', async () => {
    const t = setup();
    const one = await t.startOneToOne();
    const consent = t.call.prepareAdd(PEER);
    t.adopt.mockResolvedValueOnce(null);
    await expect(t.call.add(consent.id, fakeOffer('peer'))).rejects.toMatchObject({ code: 'not_active' });
    expect(t.remote.starts).toHaveLength(1);
    expect(t.remote.stops).toEqual(['vb_1']);
    expect(t.call.active).toBe(false);
    expect(one.isClosed).toBe(false);
  });

  it('nit 7: the new leg is hung up when adopt throws', async () => {
    const t = setup();
    const one = await t.startOneToOne();
    const consent = t.call.prepareAdd(PEER);
    t.adopt.mockRejectedValueOnce(new Error('handover broke'));
    await expect(t.call.add(consent.id, fakeOffer('peer'))).rejects.toMatchObject({ code: 'not_active' });
    expect(t.remote.stops).toEqual(['vb_1']);
    expect(t.call.active).toBe(false);
    expect(one.isClosed).toBe(false);
  });

  it('M6: group calls turned off while the new leg connects: nothing is adopted and the new leg is hung up', async () => {
    let enabled = true;
    const t = setup({ isEnabled: () => enabled });
    const one = await t.startOneToOne();
    const consent = t.call.prepareAdd(PEER);
    const start = t.remote.port.start as unknown as ReturnType<typeof vi.fn>;
    const real = start.getMockImplementation() as (...args: unknown[]) => Promise<unknown>;
    start.mockImplementationOnce(async (...args: unknown[]) => { enabled = false; return real(...args); });
    await expect(t.call.add(consent.id, fakeOffer('peer'))).rejects.toMatchObject({ code: 'off' });
    expect(t.adopt).not.toHaveBeenCalled();
    expect(t.remote.stops).toEqual(['vb_1']);
    expect(t.call.active).toBe(false);
    expect(one.isClosed).toBe(false);
  });

  it('item 2: the adopted 1:1 session is given the group rules where its provider can change them', async () => {
    const t = setup();
    const one = await t.startOneToOne();
    const update = vi.fn((_text: string) => true);
    (one as unknown as { updateInstructions: (text: string) => boolean }).updateInstructions = update;
    await t.call.add(t.call.prepareAdd(PEER).id, fakeOffer('peer'));
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0][0]).toMatch(/^atlas rules\nThis is a group call/);
    expect(update.mock.calls[0][0]).not.toContain('<catch-up>');
  });

  it('item 2: a provider that fixes its instructions at start (no updateInstructions) still upgrades', async () => {
    const t = setup();
    await t.startOneToOne();
    const started = await t.call.add(t.call.prepareAdd(PEER).id, fakeOffer('peer'));
    expect(started.legs[0]).toMatchObject({ adopted: true });
    expect(t.last().state).toBe('active');
  });
});

describe('ruling 6: only the leg chosen to answer hands the request to its Dispatcher (this computer\'s leg)', () => {
  async function inCall() {
    const delegations: string[] = [];
    const t = setup({
      // As VoiceDispatcherBridge: the person's words since the last delegation go with it, and are screened.
      bridge: ({ hostId }, session, screen) => {
        let heard = '';
        session.onEvent((e) => {
          if (e.type === 'transcript' && e.speaker === 'person') heard += e.delta;
          if (e.type !== 'delegation') return;
          const words = heard;
          heard = '';
          const go = (ok: boolean): void => { if (ok) delegations.push(`${hostId}:${e.id}`); };
          const verdict = screen ? screen(e.id, words) : true;
          if (typeof verdict === 'boolean') go(verdict); else void verdict.then(go);
        });
        return { stop: async () => undefined };
      },
    });
    const one = await t.startOneToOne();
    await t.call.add(t.call.prepareAdd(PEER).id, fakeOffer('peer'));
    const person = (text: string): void => {
      one.emit({ type: 'speech_started' });
      one.emit({ type: 'transcript', speaker: 'person', delta: text });
    };
    return { t, one, delegations, person };
  }

  it('"Nova, delete that branch": this computer\'s leg does not act on it; its delegation is closed out at once', async () => {
    const { one, delegations, person } = await inCall();
    person('nova delete that branch');
    one.emit({ type: 'delegation', id: 'd1' });
    // Its words name another participant: declined at once.
    expect(delegations).toEqual([]);
    expect(one.spoken).toContainEqual({ type: 'answer', delegationId: 'd1', text: GROUP_DELEGATION_DECLINED, kind: 'final' });
  });

  it('a delegation that arrives before the name is transcribed waits for it', async () => {
    const { t, one, delegations } = await inCall();
    one.emit({ type: 'speech_started' });
    one.emit({ type: 'delegation', id: 'd2' });
    one.emit({ type: 'transcript', speaker: 'person', delta: 'atlas check the build' });
    expect(delegations).toEqual([]);
    t.tick(1_200);
    t.fire(1_200);
    await flush();
    expect(delegations).toEqual([`${GROUP_LOCAL_HOST_ID}:d2`]);
    expect(one.spoken).toEqual([]);
  });

  it('a muted leg hears but never delegates', async () => {
    const { t, one, delegations, person } = await inCall();
    t.call.setMuted(t.last().participants[0].id, true);
    person('atlas check the build');
    one.emit({ type: 'delegation', id: 'd3' });
    expect(delegations).toEqual([]);
    expect(one.spoken.map((x) => x.type === 'answer' && x.text)).toEqual([GROUP_DELEGATION_DECLINED]);
  });
});


describe('review of #5405: (e) and nit 9', () => {
  it('(e): turning this computer\'s provider switch off (Azure Voice Live) ends a call with its leg', async () => {
    let azureOn = true;
    const t = setup({ localProviderEnabled: (id) => id !== 'azure-voice-live' || azureOn });
    const one = await t.startOneToOne();
    await t.call.add(t.call.prepareAdd(PEER).id, fakeOffer('peer'));
    await t.call.settingsChanged();
    expect(t.last().state).toBe('active');
    azureOn = false;
    await t.call.settingsChanged();
    await flush();
    expect(t.last()).toMatchObject({ state: 'ended', endReason: 'turned_off' });
    expect(one.isClosed).toBe(true);
    expect(t.remote.stops).toEqual(['vb_1']);
  });

  it('nit 9: the paired computer is read again at Add; what it says now is what the confirmation is checked against', async () => {
    const refresh = vi.fn(async (_hostId: string) => undefined);
    const t = setup({ refresh });
    await t.startOneToOne();
    const consent = t.call.prepareAdd(PEER);
    // The other computer changed its voice since it was listed: the fresh read says so.
    refresh.mockImplementationOnce(async () => {
      const remote = fakePort();
      t.setSources([
        localLegSource(t.local, { hostId: GROUP_LOCAL_HOST_ID, label: 'Atlas', instructions: () => 'atlas rules', voice: () => 'azure-voice-live-voice-b' }),
        remoteLegSource('laptop-fp', remoteCandidate('laptop-fp', 'Laptop', groupBlock({ voice: 'gpt-live-voice-b', voiceLabel: 'GPT-Live B' })), remote.port),
      ]);
    });
    await expect(t.call.add(consent.id, fakeOffer('peer'))).rejects.toMatchObject({ code: 'consent_changed' });
    expect(refresh).toHaveBeenCalledWith(PEER);
    expect(t.remote.starts).toHaveLength(0);
    expect(t.adopt).not.toHaveBeenCalled();
  });
});

describe('1d: a paired computer\'s leg asks this computer before its Dispatcher acts (ruling 6)', () => {
  async function inCall() {
    const t = setup();
    const one = await t.startOneToOne();
    const started = await t.call.add(t.call.prepareAdd(PEER).id, fakeOffer('peer'));
    const [primary, peer] = started.legs.map((l) => l.id);
    /** The person speaks: both legs hear it (the remote one reports its words as events). */
    const person = (text: string): void => {
      one.emit({ type: 'speech_started' });
      one.emit({ type: 'transcript', speaker: 'person', delta: text });
      t.remote.send('laptop-fp', { type: 'voice.transcript', sessionId: 'vb_1', speaker: 'person', delta: text });
    };
    const novaDelegates = (id: string): void => { t.remote.send('laptop-fp', { type: 'voice.group.delegation', sessionId: 'vb_1', delegationId: id }); };
    return { t, one, primary, peer, person, novaDelegates };
  }

  it('words naming Nova: yes once the person\'s words settle (never before); naming Atlas: no at once', async () => {
    const { t, person, novaDelegates } = await inCall();
    person('nova, check the calendar. ');
    novaDelegates('r1');
    await flush();
    // A yes to the other computer can't be taken back: it waits for the same settle as this computer's leg.
    expect(t.remote.verdicts).toEqual([]);
    t.tick(1_200);
    t.fire(1_200);
    await flush();
    expect(t.remote.verdicts).toEqual([['vb_1', 'r1', true]]);
    person('atlas, check the build. ');
    novaDelegates('r2');
    await flush();
    expect(t.remote.verdicts).toEqual([['vb_1', 'r1', true], ['vb_1', 'r2', false]]);
  });

  it('words naming no one: only if Nova is the one chosen, once the person\'s words settle', async () => {
    const { t, peer, person, novaDelegates } = await inCall();
    person('what is the status');
    novaDelegates('r1');
    await flush();
    expect(t.remote.verdicts).toEqual([]);
    t.tick(1_200);
    t.fire(1_200);
    await flush();
    // Atlas is chosen (call order): Nova's is a no.
    expect(t.remote.verdicts).toEqual([['vb_1', 'r1', false]]);
    t.call.pickNext(peer);
    person('and the deploy');
    novaDelegates('r2');
    t.tick(1_200);
    t.fire(1_200);
    await flush();
    expect(t.remote.verdicts.at(-1)).toEqual(['vb_1', 'r2', true]);
  });

  it('the words it carries are those that leg heard since its last delegation, as its bridge keeps them', async () => {
    const { t, person, novaDelegates } = await inCall();
    person('nova, check the calendar. ');
    // Nova spoke; the person then says more: those words start again.
    t.remote.send('laptop-fp', { type: 'voice.transcript', sessionId: 'vb_1', speaker: 'voice', delta: 'on it' });
    person('thanks');
    novaDelegates('r1');
    t.tick(1_200);
    t.fire(1_200);
    await flush();
    // Only "thanks" goes with it: it names no one, and Nova (the last speaker) is chosen: yes.
    expect(t.remote.verdicts).toEqual([['vb_1', 'r1', true]]);
    person('atlas, check the build');
    novaDelegates('r2');
    novaDelegates('r3');
    await flush();
    // r3 carries nothing: nameless, the standing name is Atlas's now.
    t.tick(1_200);
    t.fire(1_200);
    await flush();
    expect(t.remote.verdicts.slice(1)).toEqual([['vb_1', 'r2', false], ['vb_1', 'r3', false]]);
  });

  it('decided inside the other computer\'s wait, even while the person keeps talking', async () => {
    const { t, one, person, novaDelegates } = await inCall();
    person('status');
    novaDelegates('r1');
    for (let i = 0; i < 3; i++) {
      t.tick(1_000);
      one.emit({ type: 'transcript', speaker: 'person', delta: ' more' });
      for (const x of t.timers.filter((y) => !y.cleared && y.ms <= 1_200)) { x.cleared = true; x.fn(); }
      await flush();
    }
    // Still talking at the deadline: a no, in time (the person asks again).
    expect(t.remote.verdicts).toEqual([['vb_1', 'r1', false]]);
    expect(VOICE_BROKER_GROUP_DELEGATION_WAIT_MS).toBe(3_000);
  });

  it('a muted Nova\'s delegations are a no; a leg with no screen answers nothing', async () => {
    const { t, peer, person, novaDelegates } = await inCall();
    t.call.setMuted(peer, true);
    person('nova, check the calendar');
    novaDelegates('r1');
    await flush();
    expect(t.remote.verdicts).toEqual([['vb_1', 'r1', false]]);
    const port = fakePort();
    const session = new RemoteLegSession('m', port.port);
    session.bind('vb_9', 'v=0');
    port.send('m', { type: 'voice.group.delegation', sessionId: 'vb_9', delegationId: 'x' });
    await flush();
    expect(port.verdicts).toEqual([]);
  });
});

describe('review of #5414 at ebd6a9cf0', () => {
  /** A meter that counts seconds from its start until it is stopped, on the test clock. */
  function countingMeters(clock: () => number) {
    const made: Array<{ leg: { legId: string; hostId: string; providerId: string }; seconds: () => number; stopped: boolean }> = [];
    const meter: NonNullable<GroupCallDeps['meter']> = (leg) => {
      const startedAt = clock();
      const rec = { leg, stopped: false, stoppedAt: 0, seconds: () => ((rec.stopped ? rec.stoppedAt : clock()) - startedAt) / 1000 };
      made.push(rec);
      return { setMode: () => undefined, stop: () => { if (!rec.stopped) { rec.stopped = true; rec.stoppedAt = clock(); } } };
    };
    return { made, meter };
  }

  it('(a) the adopted session keeps the Dispatcher\'s call background after the group rules', async () => {
    const t = setup();
    const one = await t.startOneToOne();
    t.adopt.mockImplementationOnce(async () => ({ session: one, turns: t.turns, background: '\n<background>the build is red</background>', release: t.released }));
    const update = vi.fn((_text: string) => true);
    (one as unknown as { updateInstructions: (text: string) => boolean }).updateInstructions = update;
    await t.call.add(t.call.prepareAdd(PEER).id, fakeOffer('peer'));
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0][0]).toMatch(/^atlas rules\nThis is a group call/);
    expect(update.mock.calls[0][0].endsWith('\n<background>the build is red</background>')).toBe(true);
  });

  it('(c) each leg is metered as its own provider', async () => {
    const clock = 0;
    const m = countingMeters(() => clock);
    const t = setup({ meter: m.meter, now: () => clock });
    await t.startOneToOne();
    await t.call.add(t.call.prepareAdd(PEER).id, fakeOffer('peer'));
    expect(m.made.map((r) => r.leg)).toEqual(expect.arrayContaining([
      expect.objectContaining({ hostId: GROUP_LOCAL_HOST_ID, providerId: 'azure-voice-live' }),
      expect.objectContaining({ hostId: PEER, providerId: 'gpt-live' }),
    ]));
  });

  it('(c) an Add to a 1:1 call on another provider than this computer\'s leg is refused, with fixed text, before anything opens', async () => {
    let providerId = 'gpt-live';
    const t = setup({ upgradable: () => (t.oneToOne.session ? { sessionId: t.oneToOne.session.id, providerId, turns: () => t.turns } : null) });
    await t.startOneToOne();
    expect(() => t.call.prepareAdd(PEER)).toThrow(expect.objectContaining({ code: 'not_upgradable', message: expect.stringContaining('different voice provider') }));
    // Same provider at prepare, changed by the add: still refused, and nothing is opened or adopted.
    providerId = 'azure-voice-live';
    const consent = t.call.prepareAdd(PEER);
    providerId = 'gpt-live';
    await expect(t.call.add(consent.id, fakeOffer('peer'))).rejects.toMatchObject({ code: 'not_upgradable' });
    expect(t.remote.starts).toHaveLength(0);
    expect(t.adopt).not.toHaveBeenCalled();
    expect(t.call.active).toBe(false);
  });

  it('(d) group calls turned off while the host is read again: no leg is opened', async () => {
    let enabled = true;
    const t = setup({ isEnabled: () => enabled, refresh: async () => { enabled = false; } });
    await t.startOneToOne();
    const consent = t.call.prepareAdd(PEER);
    await expect(t.call.add(consent.id, fakeOffer('peer'))).rejects.toMatchObject({ code: 'off' });
    expect(t.remote.starts).toHaveLength(0);
    expect(t.adopt).not.toHaveBeenCalled();
  });

  it('(e) a paused local leg stops being metered at once, before its grace runs out', async () => {
    let clock = 0;
    const m = countingMeters(() => clock);
    const t = setup({ meter: m.meter, now: () => clock });
    await t.startOneToOne();
    const started = await t.call.add(t.call.prepareAdd(PEER).id, fakeOffer('peer'));
    const local = m.made.find((r) => r.leg.hostId === GROUP_LOCAL_HOST_ID)!;
    clock += 5_000;
    expect(local.seconds()).toBe(5);
    await t.call.legMediaLost(started.legs[0].id);
    expect(t.last().participants.find((p) => p.hostId === GROUP_LOCAL_HOST_ID)?.status).toBe('paused');
    clock += 1_000;
    // Still paused (the grace hasn't run): its seconds stopped growing when it paused.
    expect(t.call.active).toBe(true);
    expect(local.seconds()).toBe(5);
  });
});

describe('review of #5415 at 27e509e6a: one decision per utterance binds both legs (ruling 6)', () => {
  /**
   * This computer's leg (Atlas) screened as its bridge does, and the paired
   * computer's leg (Nova) answered through its verdicts, on one clock whose
   * timers run when due. Both Dispatchers hear the person and may delegate.
   */
  async function bothLegs() {
    let clock = 1_000;
    const due: Array<{ at: number; fn: () => void; cleared: boolean }> = [];
    const acted: string[] = [];
    const t = setup({
      now: () => clock,
      setTimer: (fn, ms) => { const x = { at: clock + ms, fn, cleared: false }; due.push(x); return x; },
      clearTimer: (x) => { (x as { cleared: boolean }).cleared = true; },
      bridge: ({ hostId }, session, screen) => {
        let heard = '';
        session.onEvent((e) => {
          if (e.type === 'transcript' && e.speaker === 'person') heard += e.delta;
          if (e.type !== 'delegation') return;
          const words = heard;
          heard = '';
          const go = (ok: boolean): void => { if (ok) acted.push(`atlas:${e.id}`); };
          if (hostId !== GROUP_LOCAL_HOST_ID) return;
          const verdict = screen ? screen(e.id, words) : true;
          if (typeof verdict === 'boolean') go(verdict); else void verdict.then(go);
        });
        return { stop: async () => undefined };
      },
    });
    const one = await t.startOneToOne();
    const started = await t.call.add(t.call.prepareAdd(PEER).id, fakeOffer('peer'));
    const peer = started.legs[1].id;
    const both = (delta: string): void => {
      one.emit({ type: 'transcript', speaker: 'person', delta });
      t.remote.send('laptop-fp', { type: 'voice.transcript', sessionId: 'vb_1', speaker: 'person', delta });
    };
    const speak = (delta: string): void => { one.emit({ type: 'speech_started' }); both(delta); };
    /** Both Dispatchers take the request. */
    const delegate = (id: string): void => {
      one.emit({ type: 'delegation', id: `a-${id}` });
      t.remote.send('laptop-fp', { type: 'voice.group.delegation', sessionId: 'vb_1', delegationId: `n-${id}` });
    };
    const advance = async (ms: number): Promise<void> => {
      const end = clock + ms;
      while (clock < end) {
        clock = Math.min(end, clock + 50);
        for (const x of due.filter((y) => !y.cleared && y.at <= clock)) { x.cleared = true; x.fn(); }
        await flush();
      }
    };
    /** Who acted: this computer's Dispatcher (Atlas), and the paired one (Nova) where it was told yes. */
    const actors = (): string[] => [...acted, ...t.remote.verdicts.filter((v) => v[2]).map((v) => `nova:${v[1]}`)];
    return { t, one, peer, both, speak, delegate, advance, actors };
  }

  it('Z3: Nova is chosen, the person goes on past its deadline and ends ", Atlas": only Atlas acts', async () => {
    const { t, peer, both, speak, delegate, advance, actors } = await bothLegs();
    t.call.pickNext(peer);
    speak('delete that branch');
    delegate('1');
    for (const more of [' the old one', ' from last week', ' that we merged']) { await advance(1_000); both(more); }
    await advance(500);
    both(', atlas');
    await advance(3_000);
    expect(actors()).toEqual(['atlas:a-1']);
    // Nova was told no, in time: words were still coming at its deadline.
    expect(t.remote.verdicts).toEqual([['vb_1', 'n-1', false]]);
  });

  it('Z3b: the same with ", Atlas" inside Nova\'s deadline: only Atlas acts', async () => {
    const { t, peer, both, speak, delegate, advance, actors } = await bothLegs();
    t.call.pickNext(peer);
    speak('delete that branch');
    delegate('1');
    await advance(1_000);
    both(' the old one, atlas');
    await advance(4_000);
    expect(actors()).toEqual(['atlas:a-1']);
  });

  it('Z1: "Atlas, delete that branch": only Atlas acts', async () => {
    const { speak, delegate, advance, actors } = await bothLegs();
    speak('atlas, delete that branch');
    delegate('1');
    await advance(3_000);
    expect(actors()).toEqual(['atlas:a-1']);
  });

  it('Z2: naming no one, Atlas chosen (call order): only Atlas acts', async () => {
    const { speak, delegate, advance, actors } = await bothLegs();
    speak('delete that branch');
    delegate('1');
    await advance(3_000);
    expect(actors()).toEqual(['atlas:a-1']);
  });

  it('Z2b: "Nova, delete that branch": only Nova acts, after the words settle', async () => {
    const { t, speak, delegate, advance, actors } = await bothLegs();
    speak('nova, delete that branch');
    delegate('1');
    await advance(1_000);
    expect(t.remote.verdicts).toEqual([]);
    await advance(2_000);
    expect(actors()).toEqual(['nova:n-1']);
  });

  it('once one leg was told yes, the other is a no for that utterance, whoever the floor names after', async () => {
    const { t, one, peer, advance, actors } = await bothLegs();
    // Nova's computer missed the name: its words carry none, so only the one decision can stop it.
    one.emit({ type: 'speech_started' });
    one.emit({ type: 'transcript', speaker: 'person', delta: 'atlas, delete that branch' });
    t.remote.send('laptop-fp', { type: 'voice.transcript', sessionId: 'vb_1', speaker: 'person', delta: 'delete that branch' });
    one.emit({ type: 'delegation', id: 'a-1' });
    // Atlas was told yes. The person then picks Nova on the screen, and Nova's delegation for the same words arrives.
    t.call.pickNext(peer);
    t.remote.send('laptop-fp', { type: 'voice.group.delegation', sessionId: 'vb_1', delegationId: 'n-1' });
    await advance(3_000);
    expect(actors()).toEqual(['atlas:a-1']);
  });

  it('Y3: words that passed the kept length (their start lost) are a no for the paired leg, even ending in its name', async () => {
    const { t, peer, both, speak, advance } = await bothLegs();
    t.call.pickNext(peer);
    speak('x '.repeat(2_100));
    both(', nova');
    t.remote.send('laptop-fp', { type: 'voice.group.delegation', sessionId: 'vb_1', delegationId: 'n-y3' });
    await advance(3_000);
    expect(t.remote.verdicts).toEqual([['vb_1', 'n-y3', false]]);
  });
});

describe('review of #5415 at caffda22d: the yes binds the request, not the speech start', () => {
  async function bothLegs() {
    let clock = 1_000;
    const due: Array<{ at: number; fn: () => void; cleared: boolean }> = [];
    const acted: string[] = [];
    const t = setup({
      now: () => clock,
      setTimer: (fn, ms) => { const x = { at: clock + ms, fn, cleared: false }; due.push(x); return x; },
      clearTimer: (x) => { (x as { cleared: boolean }).cleared = true; },
      bridge: ({ hostId }, session, screen) => {
        let heard = '';
        session.onEvent((e) => {
          if (e.type === 'transcript' && e.speaker === 'person') heard += e.delta;
          if (e.type !== 'delegation') return;
          const words = heard;
          heard = '';
          if (hostId !== GROUP_LOCAL_HOST_ID) return;
          const go = (ok: boolean): void => { if (ok) acted.push(`atlas:${e.id}`); };
          const verdict = screen ? screen(e.id, words) : true;
          if (typeof verdict === 'boolean') go(verdict); else void verdict.then(go);
        });
        return { stop: async () => undefined };
      },
    });
    const one = await t.startOneToOne();
    const started = await t.call.add(t.call.prepareAdd(PEER).id, fakeOffer('peer'));
    const [primary, peer] = started.legs.map((l) => l.id);
    const both = (delta: string): void => {
      one.emit({ type: 'transcript', speaker: 'person', delta });
      t.remote.send('laptop-fp', { type: 'voice.transcript', sessionId: 'vb_1', speaker: 'person', delta });
    };
    const speak = (delta: string): void => { one.emit({ type: 'speech_started' }); both(delta); };
    const atlasDelegates = (id: string): void => { one.emit({ type: 'delegation', id }); };
    const novaDelegates = (id: string): void => { t.remote.send('laptop-fp', { type: 'voice.group.delegation', sessionId: 'vb_1', delegationId: id }); };
    const advance = async (ms: number): Promise<void> => {
      const end = clock + ms;
      while (clock < end) {
        clock = Math.min(end, clock + 50);
        for (const x of due.filter((y) => !y.cleared && y.at <= clock)) { x.cleared = true; x.fn(); }
        await flush();
      }
    };
    const actors = (): string[] => [...acted, ...t.remote.verdicts.filter((v) => v[2]).map((v) => `nova:${v[1]}`)];
    return { t, one, primary, peer, both, speak, atlasDelegates, novaDelegates, advance, actors };
  }

  it('PROBE-H1: Nova told yes, then a new speech start ", atlas" and Atlas\'s delegation naming Atlas: only Nova acts', async () => {
    const { t, peer, speak, atlasDelegates, novaDelegates, advance, actors } = await bothLegs();
    t.call.pickNext(peer);
    speak('delete that branch');
    novaDelegates('n-1');
    await advance(1_500);
    expect(actors()).toEqual(['nova:n-1']);
    speak(', atlas');
    atlasDelegates('a-1');
    await advance(3_000);
    expect(actors()).toEqual(['nova:n-1']);
  });

  it('N2: a duplicated speech start, then the person picks Atlas, with Atlas\'s nameless delegation in between: only Nova acts', async () => {
    const { t, one, primary, peer, speak, atlasDelegates, novaDelegates, advance, actors } = await bothLegs();
    t.call.pickNext(peer);
    speak('delete that branch');
    novaDelegates('n-1');
    await advance(1_500);
    one.emit({ type: 'speech_started' });
    t.call.pickNext(primary);
    atlasDelegates('a-1');
    await advance(3_000);
    expect(actors()).toEqual(['nova:n-1']);
  });

  it('Atlas\'s first delegation since the yes still carries the request: a no; its next, all said after the yes, goes', async () => {
    const { t, peer, speak, atlasDelegates, novaDelegates, advance, actors } = await bothLegs();
    t.call.pickNext(peer);
    speak('delete that branch');
    novaDelegates('n-1');
    await advance(1_500);
    speak('atlas, check the build');
    // Its bridge's words still begin with the request Nova was told yes for. A no; the person asks again.
    atlasDelegates('a-1');
    await advance(1_300);
    speak('atlas, check the build');
    atlasDelegates('a-2');
    await advance(100);
    expect(actors().sort()).toEqual(['atlas:a-2', 'nova:n-1']);
  });

  it('review of #5415 at ba76a58b6, B1\' Q1: a late delegation after the next exchange settled still can\'t act on the same request', async () => {
    const { t, peer, speak, atlasDelegates, novaDelegates, advance, actors } = await bothLegs();
    t.call.pickNext(peer);
    speak('delete that branch');
    novaDelegates('n-1');
    await advance(1_500);
    expect(actors()).toEqual(['nova:n-1']);
    speak(', atlas');
    await advance(1_500);
    // Atlas's tool call lands after the person stopped: its words are "delete that branch, atlas".
    atlasDelegates('a-1');
    await advance(3_000);
    expect(actors()).toEqual(['nova:n-1']);
  });

  it('B1\' Q2: a wordless duplicated speech start, a pick of Atlas, time, then Atlas\'s nameless delegation: only Nova acts', async () => {
    const { t, one, primary, peer, speak, atlasDelegates, novaDelegates, advance, actors } = await bothLegs();
    t.call.pickNext(peer);
    speak('delete that branch');
    novaDelegates('n-1');
    await advance(1_500);
    one.emit({ type: 'speech_started' });
    t.call.pickNext(primary);
    await advance(1_500);
    atlasDelegates('a-1');
    await advance(3_000);
    expect(actors()).toEqual(['nova:n-1']);
  });

  it('B1\' Q4: no reply, a minute, then a new request wholly said after the yes goes to Atlas', async () => {
    const { t, peer, speak, atlasDelegates, novaDelegates, advance, actors } = await bothLegs();
    t.call.pickNext(peer);
    speak('delete that branch');
    // Atlas's bridge delegated these words before the yes (not chosen): its words start afresh.
    atlasDelegates('a-0');
    novaDelegates('n-1');
    await advance(1_500);
    expect(actors()).toEqual(['nova:n-1']);
    await advance(60_000);
    speak('atlas, check the build');
    atlasDelegates('a-1');
    await advance(100);
    expect(actors().sort()).toEqual(['atlas:a-1', 'nova:n-1']);
  });

  it('P4: a delegation that arrived before the yes and is declined after it doesn\'t free its leg (only one sent after the yes does)', async () => {
    const { t, speak, both, atlasDelegates, novaDelegates, advance, actors } = await bothLegs();
    speak('delete that branch');
    novaDelegates('n-1');
    await advance(100);
    both(' the old one');
    atlasDelegates('a-1');
    await advance(2_000);
    // Nobody named: Atlas (call order) is told yes; Nova's n-1, decided after that yes, is a no.
    expect(actors()).toEqual(['atlas:a-1']);
    expect(t.remote.verdicts).toEqual([['vb_1', 'n-1', false]]);
    // Nova's words since n-1 still hold " the old one", said before the yes: still bound, a no.
    speak(' nova, do it');
    novaDelegates('n-2');
    await advance(3_000);
    expect(actors()).toEqual(['atlas:a-1']);
  });

  it('N5: the granted leg\'s reply playing out doesn\'t free Atlas\'s earlier words: a no, and asked again it goes', async () => {
    const { t, peer, speak, atlasDelegates, novaDelegates, advance, actors } = await bothLegs();
    t.call.pickNext(peer);
    speak('delete that branch');
    novaDelegates('n-1');
    await advance(1_500);
    expect(actors()).toEqual(['nova:n-1']);
    t.remote.send('laptop-fp', { type: 'voice.transcript', sessionId: 'vb_1', speaker: 'voice', delta: 'Deleted it.' });
    t.call.playbackDrained(peer);
    speak(' atlas, check the build');
    atlasDelegates('a-1');
    await advance(1_300);
    expect(actors()).toEqual(['nova:n-1']);
    speak('atlas, check the build');
    atlasDelegates('a-2');
    await advance(100);
    expect(actors().sort()).toEqual(['atlas:a-2', 'nova:n-1']);
  });

  it('a new request wholly said after the yes, naming the other leg, still goes to it (MEDIUM 3 stays)', async () => {
    const { t, peer, speak, atlasDelegates, novaDelegates, advance, actors } = await bothLegs();
    t.call.pickNext(peer);
    speak('delete that branch');
    novaDelegates('n-1');
    await advance(1_500);
    // Atlas's bridge had delegated nothing yet: give it its own words of the first request, as declined elsewhere.
    atlasDelegates('a-0');
    speak('and atlas, check the build');
    atlasDelegates('a-1');
    await advance(100);
    expect(actors().sort()).toEqual(['atlas:a-1', 'nova:n-1']);
  });

  it('N3: the call ending forgets the yes', async () => {
    const { t, peer, speak, novaDelegates, advance } = await bothLegs();
    t.call.pickNext(peer);
    speak('delete that branch');
    novaDelegates('n-1');
    await advance(1_500);
    expect((t.call as unknown as { toldYes: unknown }).toldYes).not.toBeNull();
    await t.call.endAll();
    expect((t.call as unknown as { toldYes: unknown }).toldYes).toBeNull();
  });

  it('item 3: a count that differs from the words rebuilt here (a frame lost), or none, is a no', async () => {
    const { t, peer, speak, advance } = await bothLegs();
    t.call.pickNext(peer);
    speak('nova, check the calendar');
    // That computer heard more than came here.
    t.remote.send('laptop-fp', { type: 'voice.group.delegation', sessionId: 'vb_1', delegationId: 'n-lost', heardChars: 'nova, check the calendar please'.length });
    t.remote.send('laptop-fp', { type: 'voice.group.delegation', sessionId: 'vb_1', delegationId: 'n-none', heardChars: undefined });
    await advance(3_000);
    expect(t.remote.verdicts).toEqual([['vb_1', 'n-lost', false], ['vb_1', 'n-none', false]]);
  });
});

describe('review of #5415 at caffda22d: the words handed to the screen', () => {
  it('are the person\'s words since the leg\'s last delegation, started again after its voice spoke', async () => {
    const port = fakePort();
    const session = new RemoteLegSession('m', port.port);
    const screen = vi.fn((_id: string, _words: string) => false);
    session.screenWith(screen);
    session.bind('vb_9', 'v=0');
    const send = (event: RemoteVoiceEvent) => port.send('m', event);
    send({ type: 'voice.transcript', sessionId: 'vb_9', speaker: 'person', delta: 'nova, check the calendar. ' });
    send({ type: 'voice.transcript', sessionId: 'vb_9', speaker: 'voice', delta: 'On it.' });
    send({ type: 'voice.transcript', sessionId: 'vb_9', speaker: 'person', delta: ' and the deploy ' });
    send({ type: 'voice.group.delegation', sessionId: 'vb_9', delegationId: 'd1' });
    send({ type: 'voice.transcript', sessionId: 'vb_9', speaker: 'person', delta: 'thanks' });
    send({ type: 'voice.group.delegation', sessionId: 'vb_9', delegationId: 'd2' });
    expect(screen.mock.calls).toEqual([['d1', 'and the deploy'], ['d2', 'thanks']]);
  });
});

describe('review of #5420, B3: a phone call\'s own time limit bounds the group call it becomes', () => {
  it('the confirmation, remainingS and the group\'s own end all follow the time left on the 1:1 call', async () => {
    let limitAt = 0;
    let clockNow = 0;
    const t = setup({
      now: () => clockNow,
      upgradable: () => (t.oneToOne.live && t.oneToOne.session
        ? { sessionId: t.oneToOne.session.id, turns: () => t.turns, remainingS: () => Math.max(0, (limitAt - clockNow) / 1000) }
        : null),
    });
    clockNow = 28 * 60_000;
    limitAt = 30 * 60_000;
    await t.startOneToOne();
    const consent = t.call.prepareAdd(PEER);
    expect(consent.capS).toBe(120);
    // The person takes 10 s to confirm: the group call still ends at the 30-minute mark.
    clockNow += 10_000;
    await t.call.add(consent.id, fakeOffer('peer'));
    expect(t.last().remainingS).toBe(110);
    expect(t.timers.some((x) => !x.cleared && x.ms === 110_000)).toBe(true);
    clockNow += 110_000;
    t.fire(110_000);
    await flush();
    expect(t.last()).toMatchObject({ state: 'ended', endReason: 'cap' });
  });
});

describe('follow-up to #5420 (review-group-ui LOW items)', () => {
  function limited(leftS: () => number) {
    let clockNow = 0;
    const t = setup({
      now: () => clockNow,
      upgradable: () => (t.oneToOne.live && t.oneToOne.session
        ? { sessionId: t.oneToOne.session.id, turns: () => t.turns, remainingS: leftS }
        : null),
    });
    return { t, tick: (ms: number) => { clockNow += ms; } };
  }

  it('L2: the group call\'s cap tells the adopted call it ended for its cap', async () => {
    const { t } = limited(() => 120.5);
    await t.startOneToOne();
    const consent = t.call.prepareAdd(PEER);
    expect(consent.capS).toBe(120);
    await t.call.add(consent.id, fakeOffer('peer'));
    t.fire(120_000);
    await vi.waitFor(() => expect(t.released).toHaveBeenCalled());
    expect(t.last()).toMatchObject({ state: 'ended', endReason: 'cap' });
    expect(t.released).toHaveBeenCalledWith('cap');
  });

  it('L4: with under 30 s left on the 1:1 call an Add is refused (not_upgradable), at the confirmation and again at the Add', async () => {
    let left = 29;
    const { t } = limited(() => left);
    await t.startOneToOne();
    expect(() => t.call.prepareAdd(PEER)).toThrow(expect.objectContaining({ code: 'not_upgradable', message: expect.stringContaining('time limit') }));
    left = 40;
    const consent = t.call.prepareAdd(PEER);
    // The person confirms 15 s later: 25 s are left now.
    left = 25;
    await expect(t.call.add(consent.id, fakeOffer('peer'))).rejects.toMatchObject({ code: 'not_upgradable' });
    expect(t.remote.starts).toHaveLength(0);
    expect(t.adopt).not.toHaveBeenCalled();
    expect(t.call.active).toBe(false);
  });

  it('L1: endAll while a teardown runs waits for it (the slot let go, the last snapshot out), never returning at once', async () => {
    const t = setup();
    await t.startOneToOne();
    const consent = t.call.prepareAdd(PEER);
    await t.call.add(consent.id, fakeOffer('peer'));
    const first = t.call.endAll('cap');
    const second = t.call.endAll();
    let secondDone = false;
    void second.then(() => { secondDone = true; });
    await Promise.resolve();
    expect(t.released).not.toHaveBeenCalled();
    expect(secondDone).toBe(false);
    await second;
    expect(t.released).toHaveBeenCalledWith('cap');
    expect(t.last()).toMatchObject({ state: 'ended', endReason: 'cap' });
    await first;
  });
});


describe('#5640 D2 hand-off (voice-group-v1 §21): a paired computer\'s leg and the offer of the floor', () => {
  function offerPort() {
    const remote = fakePort();
    const cues: Array<[string, { callId: string; cueSeq: number; from: string }]> = [];
    const port: RemoteLegPort = {
      ...remote.port,
      relay: vi.fn(async () => true),
      cue: vi.fn(async (sessionId: string, cue: { callId: string; cueSeq: number; from: string }) => { cues.push([sessionId, cue]); return true; }),
    };
    return { remote, port, cues };
  }
  const candidate = () => remoteCandidate('laptop-fp', 'Laptop', groupBlock({ relay: true, offerFloor: true }));

  it('turns the offer on only when that computer advertised it, the relay is on, and the transport can send the cue', () => {
    const { port, remote } = offerPort();
    expect(remoteLegSource('laptop-fp', candidate(), port, true, true).supportsOfferFloor).toBe(true);
    expect(remoteLegSource('laptop-fp', candidate(), port, false, true).supportsOfferFloor).toBe(false);
    expect(remoteLegSource('laptop-fp', candidate(), port, true, false).supportsOfferFloor).toBe(false);
    expect(remoteLegSource('laptop-fp', candidate(), { ...port, cue: undefined }, true, true).supportsOfferFloor).toBe(false);
    expect(remoteLegSource('laptop-fp', candidate(), remote.port, true, true).supportsOfferFloor).toBe(false);
  });

  it('puts offerFloor: true in the group start body only when asked and supported; never to an older computer', async () => {
    const { port, remote } = offerPort();
    await remoteLegSource('laptop-fp', candidate(), port, true, true).open(fakeOffer('l'), { callId: 'c1', offerFloor: true });
    await remoteLegSource('laptop-fp', candidate(), port, true, true).open(fakeOffer('l'), { callId: 'c2' });
    await remoteLegSource('laptop-fp', candidate(), port, true, false).open(fakeOffer('l'), { callId: 'c3', offerFloor: true });
    expect(remote.starts.map((s) => s.group)).toEqual([
      { version: 1, callId: 'c1', offerFloor: true },
      { version: 1, callId: 'c2' },
      { version: 1, callId: 'c3' },
    ]);
  });

  it('sends each cue with the next cueSeq, and hears its own session\'s offers only', async () => {
    const { port, remote, cues } = offerPort();
    const session = await remoteLegSource('laptop-fp', candidate(), port, true, true).open(fakeOffer('l'), { callId: 'c1', offerFloor: true }) as RemoteLegSession;
    await session.cueWords({ callId: 'c1', from: 'Atlas' });
    await session.cueWords({ callId: 'c1', from: 'Atlas' });
    expect(cues).toEqual([['vb_1', { callId: 'c1', cueSeq: 1, from: 'Atlas' }], ['vb_1', { callId: 'c1', cueSeq: 2, from: 'Atlas' }]]);
    const pins: unknown[] = [];
    const off = session.onOffer((pin) => pins.push(pin));
    remote.send('laptop-fp', { type: 'voice.group.offer', sessionId: 'vb_1', delegationId: 'd1', voiceAt: 4 });
    remote.send('laptop-fp', { type: 'voice.group.offer', sessionId: 'vb_other', delegationId: 'd2', voiceAt: 0 });
    remote.send('desk-fp', { type: 'voice.group.offer', sessionId: 'vb_1', delegationId: 'd3', voiceAt: 0 });
    off();
    remote.send('laptop-fp', { type: 'voice.group.offer', sessionId: 'vb_1', delegationId: 'd4', voiceAt: 9 });
    expect(pins).toEqual([{ delegationId: 'd1', voiceAt: 4 }]);
    await session.close();
    expect(await session.cueWords({ callId: 'c1', from: 'Atlas' })).toBe(false);
  });
});
