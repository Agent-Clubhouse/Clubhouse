/**
 * The group call service's production wiring (#5189), with every collaborator
 * faked: no backend is reached and nothing is billed. Pins INFO 1 from #5325:
 * the real host bridge runs with no consent arbiter, end-call handler or call
 * log, and a settings change ends a call once its flag is off.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeVoiceBackend, FakeVoiceSession, fakeInfo, fakeOffer } from '../../../../../test/fake-voice-backend';

const h = vi.hoisted(() => ({
  enabled: true,
  dispatcherOn: true,
  disclosure: true,
  intendedHost: 'api.openai.com',
  otherBusy: false,
  reserved: false,
  backend: null as unknown,
  /** Every backend this computer has; null: only the selected one. */
  available: null as unknown[] | null,
  bridgeOptions: [] as unknown[],
  stopSample: vi.fn(async () => undefined),
  instructionOptions: [] as unknown[],
  meters: [] as Array<{ deps: Record<string, unknown>; started: number; stopped: number; modes: string[]; onIdle: () => void }>,
}));

vi.mock('./group-call-flag', () => ({ isVoiceGroupCallsEnabled: () => h.enabled }));
vi.mock('../dispatcher-port', () => ({
  createDispatcherPort: () => ({ available: () => h.dispatcherOn, displayName: () => 'Atlas' }),
}));
vi.mock('../dispatcher-bridge', () => ({
  VoiceDispatcherBridge: class {
    constructor(_session: unknown, _port: unknown, options: unknown) { h.bridgeOptions.push(options); }
    stop = vi.fn(async () => undefined);
  },
}));
vi.mock('../disclosure', () => ({ isVoiceDisclosureAccepted: () => h.disclosure }));
vi.mock('../voice-backends', () => ({
  selectedVoiceBackend: () => h.backend,
  availableVoiceBackends: () => h.available ?? [h.backend],
  selectedVoice: () => 'gpt-live-voice-b',
  disclosureContextForBackend: () => ({ intendedHost: h.intendedHost }),
}));
vi.mock('../voice-preview', () => ({ stopVoiceSample: h.stopSample }));
vi.mock('../usage', () => ({
  VoiceUsageMeter: class {
    readonly rec: { deps: Record<string, unknown>; started: number; stopped: number; modes: string[]; onIdle: () => void };
    constructor(onIdle: () => void, deps: Record<string, unknown>) { this.rec = { deps, started: 0, stopped: 0, modes: [], onIdle }; h.meters.push(this.rec); }
    start(): void { this.rec.started++; }
    stop(): void { this.rec.stopped++; }
    setMode(mode: string): void { this.rec.modes.push(mode); }
  },
}));
vi.mock('../voice-reservation', () => ({
  reserveVoiceCall: () => {
    if (h.reserved) return null;
    h.reserved = true;
    return () => { h.reserved = false; };
  },
}));
vi.mock('../voice-instructions', () => ({
  voiceInstructions: (_info: unknown, name: string, options?: unknown) => { h.instructionOptions.push(options); return `rules for ${name}`; },
}));
vi.mock('../../log-service', () => ({ appLog: vi.fn() }));

import {
  LOCAL_GROUP_HOST_ID, _setGroupCallDepsForTesting, groupCallCoordinator, groupCallHosts, localMeter, onGroupCallSettingsChanged,
  productionGroupCallDeps, setGroupRemoteTransport, type GroupRemoteTransport,
} from './group-call-service';
import type { RemoteVoiceEvent } from '../../../../shared/voice-remote';
import { groupAvailabilityFromCatalog } from '../../../../shared/voice-remote';
import { checkGroupDispatcher } from './group-call-lifecycle';
import { installGroupRemoteTransport } from './group-remote-transport';
import { groupPhonePort } from './group-phone';
import { isAnyVoiceCallActive, notifyVoiceBusyChanged, onVoiceBusyChanged, setDesktopVoiceBusy, setOtherVoiceBusy } from '../voice-busy';
import { registerVoiceHandover } from '../voice-handover';

let backend: FakeVoiceBackend;

beforeEach(() => {
  Object.assign(h, { enabled: true, dispatcherOn: true, disclosure: true, intendedHost: 'api.openai.com', otherBusy: false, reserved: false, bridgeOptions: [] });
  h.stopSample.mockClear();
  backend = new FakeVoiceBackend(fakeInfo('gpt-live', 'GPT-Live'));
  h.backend = backend;
  setDesktopVoiceBusy(() => false);
  setOtherVoiceBusy(() => h.otherBusy);
  _setGroupCallDepsForTesting();
});

afterEach(() => {
  registerVoiceHandover(null, 'desktop');
  setGroupRemoteTransport(null);
  setDesktopVoiceBusy(() => false);
  setOtherVoiceBusy(null);
  _setGroupCallDepsForTesting();
});

async function start() {
  const c = groupCallCoordinator();
  const consent = c.prepare([LOCAL_GROUP_HOST_ID]);
  return c.start(consent.id, { [LOCAL_GROUP_HOST_ID]: fakeOffer('x') });
}

describe('group call service', () => {
  it('offers this computer\'s Dispatcher on its selected backend and voice', () => {
    expect(groupCallCoordinator().candidates()).toEqual([expect.objectContaining({
      hostId: LOCAL_GROUP_HOST_ID, label: 'Atlas', providerId: 'gpt-live', voice: 'gpt-live-voice-b',
    })]);
  });

  it('offers nothing while the Dispatcher is off or the provider disclosure is not accepted', () => {
    h.dispatcherOn = false;
    expect(groupCallCoordinator().candidates()).toEqual([]);
    h.dispatcherOn = true;
    h.disclosure = false;
    expect(groupCallCoordinator().candidates()).toEqual([]);
  });

  it('offers nothing when the provider has no endpoint (Azure without its resource set)', () => {
    h.intendedHost = '';
    expect(groupCallCoordinator().candidates()).toEqual([]);
  });

  it('says whether a confirmed host\'s offer needs a data channel, from its backend', () => {
    const c = groupCallCoordinator();
    expect(c.dataChannelNeeded(LOCAL_GROUP_HOST_ID)).toBeNull();
    c.prepare([LOCAL_GROUP_HOST_ID]);
    expect(c.dataChannelNeeded(LOCAL_GROUP_HOST_ID)).toBe(false);
    backend = new FakeVoiceBackend(fakeInfo('azure-voice-live', 'Azure Voice Live', { requiresDataChannel: true }));
    h.backend = backend;
    expect(c.dataChannelNeeded(LOCAL_GROUP_HOST_ID)).toBe(true);
    expect(c.dataChannelNeeded('elsewhere')).toBeNull();
  });

  it('INFO 1: runs the real bridge with no consent arbiter, end-call handler or call log', async () => {
    await start();
    // This host's own instructions, then the group call rules (group-instructions.ts).
    expect(backend.last.settings).toMatchObject({ voice: 'gpt-live-voice-b', instructions: expect.stringMatching(/^rules for Atlas\nThis is a group call/) });
    expect(h.bridgeOptions).toHaveLength(1);
    const options = h.bridgeOptions[0] as Record<string, unknown>;
    // Only the ruling-6 screen besides the backend's abilities.
    expect(Object.keys(options).sort()).toEqual(['screen', 'supportsAnnounce', 'supportsCancelSpeech']);
    expect(typeof options.screen).toBe('function');
    // Review of #5405 item 2: this computer's leg is told no greeting and no spoken hang-up.
    expect(h.instructionOptions.at(-1)).toEqual({ greeting: false, hangUp: false });
  });

  it('holds the one voice slot, stops a playing sample, and refuses while another voice call is on', async () => {
    await start();
    expect(h.reserved).toBe(true);
    expect(h.stopSample).toHaveBeenCalledTimes(1);
    await groupCallCoordinator().endAll();
    expect(h.reserved).toBe(false);

    h.otherBusy = true;
    await expect(start()).rejects.toMatchObject({ code: 'busy' });
    expect(backend.sessions).toHaveLength(1);
  });

  it('connects a loaded group call to the startup Dispatcher watcher', async () => {
    await checkGroupDispatcher();
    await start();
    await checkGroupDispatcher();
    expect(backend.last.isClosed).toBe(false);
    h.dispatcherOn = false;
    await checkGroupDispatcher();
    expect(backend.last.isClosed).toBe(true);
    expect(groupCallCoordinator().snapshot()).toMatchObject({ state: 'ended', endReason: 'turned_off' });
  });

  it('INFO 1: a settings change ends the call once group calls are off, and is a no-op before any call', async () => {
    await expect(onGroupCallSettingsChanged()).resolves.toBeUndefined();
    await start();
    await onGroupCallSettingsChanged();
    expect(backend.last.isClosed).toBe(false);
    h.enabled = false;
    await onGroupCallSettingsChanged();
    expect(backend.last.isClosed).toBe(true);
    expect(groupCallCoordinator().snapshot()).toMatchObject({ state: 'ended', endReason: 'turned_off' });
  });
});

describe('review of #5345: admission drains first', () => {
  it('waits for a playing sample to drain before opening a group backend', async () => {
    let drained!: () => void;
    h.stopSample.mockImplementationOnce(() => new Promise<void>((resolve) => { drained = resolve; }));
    const starting = start();
    await vi.waitFor(() => expect(h.stopSample).toHaveBeenCalled());
    await Promise.resolve();
    expect(backend.sessions).toHaveLength(0);
    drained();
    await starting;
    expect(backend.sessions).toHaveLength(1);
    await groupCallCoordinator().endAll();
  });

  it('a call ended while the sample drains opens nothing, and frees the slot only after the drain', async () => {
    let drained!: () => void;
    h.stopSample.mockImplementationOnce(() => new Promise<void>((resolve) => { drained = resolve; }));
    const starting = start();
    await vi.waitFor(() => expect(h.stopSample).toHaveBeenCalled());
    const ending = groupCallCoordinator().endAll();
    await Promise.resolve();
    expect(h.reserved).toBe(true);
    drained();
    const result = await starting;
    await ending;
    expect(result.legs.every((l) => l.failed)).toBe(true);
    expect(backend.sessions).toHaveLength(0);
    expect(h.reserved).toBe(false);
  });
});

describe('review of #5405, item 1: a group call is metered and ends when quiet', () => {
  it('meters this computer\'s own leg like a 1:1 call (its provider and rates), and stops the meter when the call ends', async () => {
    h.meters.length = 0;
    await start();
    expect(h.meters).toHaveLength(1);
    expect(h.meters[0]).toMatchObject({ started: 1, stopped: 0 });
    expect(h.meters[0].deps).toMatchObject({ providerId: backend.info.id });
    backend.last.emit({ type: 'mode', mode: 'standby' });
    expect(h.meters[0].modes).toEqual(['standby']);
    await groupCallCoordinator().endAll();
    expect(h.meters[0].stopped).toBe(1);
  });

  it('review of #5414 (b): this leg\'s own standby never ends the call (the call-wide quiet end does)', async () => {
    h.meters.length = 0;
    await start();
    expect(h.meters[0].deps).toMatchObject({ standbyEndMinutes: Infinity });
  });

  it('review of #5414 (c): a leg is priced by its own provider, not the one selected now', () => {
    h.meters.length = 0;
    const other = new FakeVoiceBackend(fakeInfo('azure-voice-live', 'Azure Voice Live'));
    h.available = [backend, other];
    try {
      localMeter('azure-voice-live', () => undefined).stop();
    } finally {
      h.available = null;
    }
    expect(h.meters[0].deps).toMatchObject({
      providerId: 'azure-voice-live', activePerMin: other.info.activePerMin, standbyPerMin: other.info.standbyPerMin, standbyEndMinutes: Infinity,
    });
  });

  it('the meter\'s standby end ends the call as idle', async () => {
    h.meters.length = 0;
    await start();
    h.meters[0].onIdle();
    await vi.waitFor(() => expect(groupCallCoordinator().snapshot()).toMatchObject({ state: 'ended', endReason: 'idle' }));
    expect(backend.last.isClosed).toBe(true);
  });
});

describe('review of #5415: a paired leg\'s verdict reaches the paired-call transport (real wiring, portFor)', () => {
  it('a delegation naming that leg is answered proceed=true through transport.answerDelegation, once the words settle', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const listeners = new Set<(owner: number, machine: string, event: RemoteVoiceEvent) => void>();
    const transport: GroupRemoteTransport = {
      owner: 7,
      start: vi.fn(async () => ({ ok: true as const, sessionId: 'vb_1', answerSdp: 'v=0 b', expiresAt: '2030-01-01T00:00:00Z' })),
      stop: vi.fn(async () => undefined),
      availability: vi.fn(async () => ({
        ok: true as const,
        availability: {} as never,
        group: {
          version: 1, enabled: true, reasons: [], label: 'Nova', providerId: 'gpt-live', providerLabel: 'GPT-Live', audioRecipient: 'OpenAI',
          voice: 'v', voiceLabel: 'V', activePerMin: 0.1, requiresDataChannel: false,
        },
      })),
      onEvent: (l) => { listeners.add(l); return () => { listeners.delete(l); }; },
      answerDelegation: vi.fn(async () => undefined),
      computers: () => [{ machine: 'laptop', label: 'Laptop', state: 'connected' as const }],
    };
    try {
      setGroupRemoteTransport(async () => transport);
      const hosts = await groupCallHosts();
      expect(hosts.eligible.map((c) => c.hostId)).toEqual([LOCAL_GROUP_HOST_ID, 'peer:laptop']);
      const c = groupCallCoordinator();
      const consent = c.prepare([LOCAL_GROUP_HOST_ID, 'peer:laptop']);
      await c.start(consent.id, { [LOCAL_GROUP_HOST_ID]: fakeOffer('x'), 'peer:laptop': fakeOffer('y') });
      const words = 'nova, check the calendar';
      backend.last.emit({ type: 'speech_started' });
      backend.last.emit({ type: 'transcript', speaker: 'person', delta: words });
      const send = (event: RemoteVoiceEvent) => { for (const l of [...listeners]) l(7, 'laptop', event); };
      send({ type: 'voice.transcript', sessionId: 'vb_1', speaker: 'person', delta: words });
      send({ type: 'voice.group.delegation', sessionId: 'vb_1', delegationId: 'd1', heardChars: words.length });
      await vi.advanceTimersByTimeAsync(1_300);
      expect(transport.answerDelegation).toHaveBeenCalledWith(7, 'vb_1', 'd1', true);
      await c.endAll();
    } finally {
      setGroupRemoteTransport(null);
      vi.useRealTimers();
    }
  });
});

describe('#5640 phase 3: a reply reaches a paired computer\'s leg through transport.relay (real wiring)', () => {
  function transportWith(relayOnHost: boolean, relay?: GroupRemoteTransport['relay']): GroupRemoteTransport {
    return {
      owner: 7,
      start: vi.fn(async () => ({ ok: true as const, sessionId: 'vb_1', answerSdp: 'v=0 b', expiresAt: '2030-01-01T00:00:00Z' })),
      stop: vi.fn(async () => undefined),
      availability: vi.fn(async () => ({
        ok: true as const,
        availability: {} as never,
        group: {
          version: 1, enabled: true, reasons: [], label: 'Nova', providerId: 'gpt-live', providerLabel: 'GPT-Live', audioRecipient: 'OpenAI',
          voice: 'v', voiceLabel: 'V', activePerMin: 0.1, requiresDataChannel: false, ...(relayOnHost ? { relay: true } : {}),
        },
      })),
      onEvent: () => () => undefined,
      answerDelegation: vi.fn(async () => undefined),
      ...(relay ? { relay } : {}),
      computers: () => [{ machine: 'laptop', label: 'Laptop', state: 'connected' as const }],
    };
  }

  it('offered only when both hosts can take it; then this computer\'s heard reply is sent as { callId, from, text }', async () => {
    backend = new FakeVoiceBackend(fakeInfo('gpt-live', 'GPT-Live', { supportsRelay: true }));
    h.backend = backend;
    _setGroupCallDepsForTesting();
    const relay = vi.fn(async () => true);
    try {
      setGroupRemoteTransport(async () => transportWith(false, relay));
      await groupCallHosts();
      expect(groupCallCoordinator().prepare([LOCAL_GROUP_HOST_ID, 'peer:laptop']).relay).toBeUndefined();
      groupCallCoordinator().cancelPrepared();

      setGroupRemoteTransport(async () => transportWith(true, relay));
      await groupCallHosts();
      const c = groupCallCoordinator();
      const consent = c.prepare([LOCAL_GROUP_HOST_ID, 'peer:laptop']);
      expect(consent.relay?.line).toMatch(/hear each other/);
      const started = await c.start(consent.id, { [LOCAL_GROUP_HOST_ID]: fakeOffer('x'), 'peer:laptop': fakeOffer('y') }, { relayToken: consent.relay!.token });
      expect(c.snapshot()?.relay).toBe(true);
      const local = started.legs[0].id;
      backend.last.emit({ type: 'speech_started' });
      backend.last.emit({ type: 'transcript', speaker: 'person', delta: 'atlas, how is the build' });
      backend.last.emit({ type: 'transcript', speaker: 'voice', delta: 'the build is green' });
      c.playbackDrained(local);
      for (let i = 0; i < 10; i++) await Promise.resolve();
      expect(relay).toHaveBeenCalledWith(7, 'vb_1', { callId: started.callId, from: 'Atlas', text: 'the build is green' });
      await c.endAll();
    } finally {
      setGroupRemoteTransport(null);
    }
  });

  it('a host that says relay but a transport with no relay: never offered', async () => {
    backend = new FakeVoiceBackend(fakeInfo('gpt-live', 'GPT-Live', { supportsRelay: true }));
    h.backend = backend;
    _setGroupCallDepsForTesting();
    try {
      setGroupRemoteTransport(async () => transportWith(true));
      await groupCallHosts();
      expect(groupCallCoordinator().prepare([LOCAL_GROUP_HOST_ID, 'peer:laptop']).relay).toBeUndefined();
      groupCallCoordinator().cancelPrepared();
    } finally {
      setGroupRemoteTransport(null);
    }
  });
});

describe('#5734: a paired computer\'s relay support, from its raw catalog to the start (real parser)', () => {
  const groupBlock = (extra: Record<string, unknown>) => ({
    version: 1, enabled: true, reasons: [], label: 'Nova', providerId: 'gpt-live', providerLabel: 'GPT-Live', audioRecipient: 'OpenAI',
    voice: 'v', voiceLabel: 'V', activePerMin: 0.1, requiresDataChannel: false, ...extra,
  });
  // The catalog body as a paired computer sends it, read by the same parser the real caller uses (annex-voice-remote availability).
  function transportFromCatalog(body: unknown): GroupRemoteTransport {
    return {
      owner: 7,
      start: vi.fn(async () => ({ ok: true as const, sessionId: 'vb_1', answerSdp: 'v=0 b', expiresAt: '2030-01-01T00:00:00Z' })),
      stop: vi.fn(async () => undefined),
      availability: vi.fn(async () => {
        const group = groupAvailabilityFromCatalog(body);
        return { ok: true as const, availability: {} as never, ...(group && { group }) };
      }),
      onEvent: () => () => undefined,
      answerDelegation: vi.fn(async () => undefined),
      relay: vi.fn(async () => true),
      computers: () => [{ machine: 'laptop', label: 'Laptop', state: 'connected' as const }],
    };
  }
  const offeredRelay = async (body: unknown) => {
    setGroupRemoteTransport(async () => transportFromCatalog(body));
    await groupCallHosts();
    const consent = groupCallCoordinator().prepare([LOCAL_GROUP_HOST_ID, 'peer:laptop']);
    return consent;
  };

  beforeEach(() => {
    backend = new FakeVoiceBackend(fakeInfo('gpt-live', 'GPT-Live', { supportsRelay: true }));
    h.backend = backend;
    _setGroupCallDepsForTesting();
  });

  it.each([
    ['the capability omitted', { availability: { group: groupBlock({}) } }],
    ['the capability false', { availability: { group: groupBlock({ relay: false }) } }],
    ['the capability not exactly true', { availability: { group: groupBlock({ relay: 'true' }) } }],
  ])('%s: relay is never offered', async (_name, body) => {
    try {
      expect((await offeredRelay(body)).relay).toBeUndefined();
      groupCallCoordinator().cancelPrepared();
    } finally {
      setGroupRemoteTransport(null);
    }
  });

  it('an older computer with no group block is no group host at all: nothing is manufactured for it', async () => {
    try {
      setGroupRemoteTransport(async () => transportFromCatalog({ availability: {} }));
      const hosts = await groupCallHosts();
      expect(JSON.stringify(hosts)).not.toContain('"relay"');
      expect(() => groupCallCoordinator().prepare([LOCAL_GROUP_HOST_ID, 'peer:laptop'])).toThrow(/not available for a group call/);
    } finally {
      setGroupRemoteTransport(null);
      groupCallCoordinator().cancelPrepared();
    }
  });

  it('advertised: relay is offered, stays off without the exact token, and turns on with it', async () => {
    try {
      const consent = await offeredRelay({ availability: { group: groupBlock({ relay: true }) } });
      expect(consent.relay?.line).toMatch(/hear each other/);
      const c = groupCallCoordinator();
      // Default off: a start without the confirmation's token, or with another one, has no relay.
      const offers = { [LOCAL_GROUP_HOST_ID]: fakeOffer('x'), 'peer:laptop': fakeOffer('y') };
      await c.start(consent.id, offers, { relayToken: `${consent.relay!.token}x` });
      expect(c.snapshot()?.relay).toBeUndefined();
      await c.endAll();
      // The same length with one character changed, so the constant-time comparison itself decides.
      const sameLength = await offeredRelay({ availability: { group: groupBlock({ relay: true }) } });
      const token = sameLength.relay!.token;
      const flipped = `${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`;
      expect(flipped).toHaveLength(token.length);
      expect(flipped).not.toBe(token);
      await c.start(sameLength.id, offers, { relayToken: flipped });
      expect(c.snapshot()?.relay).toBeUndefined();
      await c.endAll();
      const again = await offeredRelay({ availability: { group: groupBlock({ relay: true }) } });
      await c.start(again.id, offers, { relayToken: again.relay!.token });
      expect(c.snapshot()?.relay).toBe(true);
      await c.endAll();
    } finally {
      setGroupRemoteTransport(null);
    }
  });
});

describe('#5640 §21: a paired computer\'s offerFloor, from its raw catalog to the leg\'s start body (real parser)', () => {
  const groupBlock = (extra: Record<string, unknown>) => ({
    version: 1, enabled: true, reasons: [], label: 'Nova', providerId: 'gpt-live', providerLabel: 'GPT-Live', audioRecipient: 'OpenAI',
    voice: 'v', voiceLabel: 'V', activePerMin: 0.1, requiresDataChannel: false, relay: true, ...extra,
  });
  function transportFromCatalog(body: unknown, withCue = true): GroupRemoteTransport {
    return {
      owner: 7,
      start: vi.fn(async () => ({ ok: true as const, sessionId: 'vb_1', answerSdp: 'v=0 b', expiresAt: '2030-01-01T00:00:00Z' })),
      stop: vi.fn(async () => undefined),
      availability: vi.fn(async () => {
        const group = groupAvailabilityFromCatalog(body);
        return { ok: true as const, availability: {} as never, ...(group && { group }) };
      }),
      onEvent: () => () => undefined,
      answerDelegation: vi.fn(async () => undefined),
      relay: vi.fn(async () => true),
      ...(withCue ? { cue: vi.fn(async () => true) } : {}),
      computers: () => [{ machine: 'laptop', label: 'Laptop', state: 'connected' as const }],
    };
  }
  /** The group start body the paired computer's leg was opened with, after a relay-consented start. */
  async function startBody(body: unknown, withCue = true): Promise<Record<string, unknown>> {
    const transport = transportFromCatalog(body, withCue);
    setGroupRemoteTransport(async () => transport);
    try {
      await groupCallHosts();
      const c = groupCallCoordinator();
      const consent = c.prepare([LOCAL_GROUP_HOST_ID, 'peer:laptop']);
      await c.start(consent.id, { [LOCAL_GROUP_HOST_ID]: fakeOffer('x'), 'peer:laptop': fakeOffer('y') }, { relayToken: consent.relay?.token });
      const group = vi.mocked(transport.start).mock.calls[0]?.[4] as unknown as Record<string, unknown>;
      await c.endAll();
      return group;
    } finally {
      setGroupRemoteTransport(null);
    }
  }

  beforeEach(() => {
    backend = new FakeVoiceBackend(fakeInfo('gpt-live', 'GPT-Live', { supportsRelay: true, supportsCue: true }));
    h.backend = backend;
    _setGroupCallDepsForTesting();
  });

  it('advertised, with relay consented and a transport that can cue: the start body carries offerFloor: true', async () => {
    expect(await startBody({ availability: { group: groupBlock({ offerFloor: true }) } })).toMatchObject({ offerFloor: true });
  });

  it.each([
    ['not advertised', groupBlock({}), true],
    ['advertised as not exactly true', groupBlock({ offerFloor: 'true' }), true],
    ['advertised without relay', groupBlock({ relay: false, offerFloor: true }), true],
    ['advertised, but this computer\'s transport cannot cue', groupBlock({ offerFloor: true }), false],
  ])('%s: the start body has no offerFloor', async (_name, block, withCue) => {
    expect(await startBody({ availability: { group: block } }, withCue)).not.toHaveProperty('offerFloor');
  });
});

describe('review of #5420, B1: the phone\'s way in sees paired computers with no desktop group IPC first', () => {
  it('a transport installed at startup is what the phone port\'s hosts() reads', async () => {
    const transport: GroupRemoteTransport = {
      owner: 7,
      start: vi.fn(async () => ({ ok: true as const, sessionId: 'vb_1', answerSdp: 'v=0 b', expiresAt: '2030-01-01T00:00:00Z' })),
      stop: vi.fn(async () => undefined),
      availability: vi.fn(async () => ({
        ok: true as const,
        availability: {} as never,
        group: {
          version: 1, enabled: true, reasons: [], label: 'Nova', providerId: 'gpt-live', providerLabel: 'GPT-Live', audioRecipient: 'OpenAI',
          voice: 'v', voiceLabel: 'V', activePerMin: 0.1, requiresDataChannel: false,
        },
      })),
      onEvent: () => () => undefined,
      answerDelegation: vi.fn(async () => undefined),
      computers: () => [{ machine: 'laptop', label: 'Laptop', state: 'connected' as const }],
    };
    // What registerVoiceGroupHandlers does at startup; no voiceGroup IPC handler has run.
    installGroupRemoteTransport(async () => transport);
    try {
      const phone = groupPhonePort(groupCallCoordinator, groupCallHosts);
      expect((await phone.hosts()).eligible.map((c) => c.hostId)).toContain('peer:laptop');
    } finally {
      installGroupRemoteTransport(null);
    }
  });
});

describe('voice-busy tracking for desktop-hosted group calls (#5929)', () => {
  function remoteTransport(): GroupRemoteTransport {
    return {
      owner: 9,
      start: vi.fn(async () => ({ ok: true as const, sessionId: 'vb_remote_1', answerSdp: 'v=0 remote', expiresAt: '2030-01-01T00:00:00Z' })),
      stop: vi.fn(async () => undefined),
      availability: vi.fn(async () => ({
        ok: true as const,
        availability: {} as never,
        group: {
          version: 1, enabled: true, reasons: [], label: 'Nova', providerId: 'gpt-live', providerLabel: 'GPT-Live', audioRecipient: 'OpenAI',
          voice: 'v', voiceLabel: 'V', activePerMin: 0.1, requiresDataChannel: false,
        },
      })),
      onEvent: () => () => undefined,
      answerDelegation: vi.fn(async () => undefined),
      computers: () => [{ machine: 'laptop', label: 'Laptop', state: 'connected' as const }],
    };
  }

  it('locks isAnyVoiceCallActive while a local group-call leg is active, unlocks on stop, and ignores idempotent double-stop', async () => {
    const events: boolean[] = [];
    const off = onVoiceBusyChanged((active) => { events.push(active); });
    try {
      expect(isAnyVoiceCallActive()).toBe(false);
      await start();
      expect(isAnyVoiceCallActive()).toBe(true);
      expect(events).toEqual([true]);

      await groupCallCoordinator().endAll();
      expect(isAnyVoiceCallActive()).toBe(false);
      expect(events).toEqual([true, false]);

      // Idempotent double stop on one local bridge must never underflow another active local bridge.
      const deps = productionGroupCallDeps();
      const s1 = new FakeVoiceSession('s1', { instructions: '', idleTimeoutS: 60, voice: 'v' }, fakeOffer('1'));
      const s2 = new FakeVoiceSession('s2', { instructions: '', idleTimeoutS: 60, voice: 'v' }, fakeOffer('2'));
      const b1 = deps.bridge({ legId: 'l1', hostId: LOCAL_GROUP_HOST_ID, epoch: 1, key: 'l1#1' }, s1);
      const b2 = deps.bridge({ legId: 'l2', hostId: LOCAL_GROUP_HOST_ID, epoch: 1, key: 'l2#1' }, s2);
      expect(isAnyVoiceCallActive()).toBe(true);
      await b1.stop();
      await b1.stop();
      expect(isAnyVoiceCallActive()).toBe(true);
      await b2.stop();
      expect(isAnyVoiceCallActive()).toBe(false);
    } finally {
      off();
    }
  });

  it('keeps isAnyVoiceCallActive continuously true without false flicker across 1:1-to-group handover (adopt)', async () => {
    let desktopActive = true;
    setDesktopVoiceBusy(() => desktopActive);
    const events: boolean[] = [];
    const off = onVoiceBusyChanged((active) => { events.push(active); });
    const adoptedSession = new FakeVoiceSession('s_1to1', { instructions: '', idleTimeoutS: 60, voice: 'v' }, fakeOffer('1to1'));
    adoptedSession.attached = true;
    const releaseSlot = vi.fn();
    registerVoiceHandover({
      handoverableId: () => 's_1to1',
      turns: () => [],
      providerId: () => 'gpt-live',
      handOver: async (sessionId) => {
        if (sessionId !== 's_1to1') return null;
        // Mirrors voice-session-service.ts ending the 1:1 call before returning the adopted session.
        desktopActive = false;
        notifyVoiceBusyChanged();
        return { session: adoptedSession, providerId: 'gpt-live', turns: [], background: '', release: releaseSlot };
      },
    }, 'desktop');
    setGroupRemoteTransport(async () => remoteTransport());

    try {
      expect(isAnyVoiceCallActive()).toBe(true);
      await groupCallHosts();
      const c = groupCallCoordinator();
      const consent = c.prepareAdd('peer:laptop');
      await c.add(consent.id, fakeOffer('remote'));

      // Never flickered false during handover, and remains locked while the group call runs.
      expect(isAnyVoiceCallActive()).toBe(true);
      expect(events).toEqual([]);

      await c.endAll();
      expect(isAnyVoiceCallActive()).toBe(false);
      expect(events).toEqual([false]);
      expect(releaseSlot).toHaveBeenCalledOnce();
    } finally {
      off();
    }
  });

  it('clears the adoption guard if handover returns null so voiceCallActive never sticks true', async () => {
    registerVoiceHandover({
      handoverableId: () => 's_gone',
      turns: () => [],
      providerId: () => 'gpt-live',
      handOver: async () => null,
    }, 'desktop');

    const deps = productionGroupCallDeps();
    expect(isAnyVoiceCallActive()).toBe(false);
    expect(await deps.adopt!('s_gone')).toBeNull();
    expect(isAnyVoiceCallActive()).toBe(false);
  });

  it('does not lock local Dispatcher Chat for a remote-only group call with no local leg', async () => {
    const events: boolean[] = [];
    const off = onVoiceBusyChanged((active) => { events.push(active); });
    setGroupRemoteTransport(async () => remoteTransport());
    try {
      await groupCallHosts();
      const c = groupCallCoordinator();
      const consent = c.prepare(['peer:laptop']);
      await c.start(consent.id, { 'peer:laptop': fakeOffer('remote-only') });
      expect(isAnyVoiceCallActive()).toBe(false);
      expect(events).toEqual([]);
      await c.endAll();
      expect(isAnyVoiceCallActive()).toBe(false);
      expect(events).toEqual([]);
    } finally {
      off();
    }
  });
});
