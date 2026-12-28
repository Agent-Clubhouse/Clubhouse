import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { A, B, as, down, registerNetworkSimHooks, sharedProject } from '../services/__tests__/group-project-network-sim';
import { availability, disclosure, pairing, records, revocation } from '../../../specs/fixtures/voice-calls.json';
import { boardPosts, publications } from '../../../specs/fixtures/group-projects-and-federation.json';
import { VOICE_DISCLOSURE_VERSION } from '../../shared/voice';
import type { VoiceBrokerCaller } from '../../shared/voice-broker';
import type { VoiceCallLog, VoiceCallRecord, VoiceCallTurn } from '../../shared/voice-call-log';
import { createAnnexVoiceBroker, type AnnexVoiceBroker, type AnnexVoiceBrokerDeps } from '../services/annex-voice-broker';
import { FakeVoiceSession, fakeVoiceBackend } from '../services/voice/__tests__/fake-voice-backend';
import { VoiceAdmissions } from '../services/annex-voice-admission';
import { azureVoiceLiveBackend } from '../services/voice/azure-voice-wiring';
import type { VoiceDispatcherPort } from '../services/voice/dispatcher-port';
import { receiveFederationController, type FederationControllerReplicaHost } from '../services/dispatcher-federation-network';

function expectNamedScenarios(feature: string, cases: readonly { scenario: string }[]) {
  const document = readFileSync(new URL(`../../../specs/${feature}.feature`, import.meta.url), 'utf8');
  const lines = document.split(/\r?\n/);
  for (const { scenario } of cases) {
    expect(lines.filter(line => line === `  Scenario: ${scenario}`)).toHaveLength(1);
  }
}

it('binds the host fixture cases to their behavior specs', () => {
  expectNamedScenarios('voice-call-availability-and-consent', [...availability, ...pairing, ...disclosure]);
  expectNamedScenarios('voice-call-session-and-after-call', [...revocation, ...records]);
  expectNamedScenarios('group-project-board-and-authority', boardPosts);
  expectNamedScenarios('federated-dispatchers', publications);
});

vi.mock('../services/voice/voice-backends', async original => ({
  ...await original<typeof import('../services/voice/voice-backends')>(),
  selectedVoice: (info: { defaultVoice: string }) => info.defaultVoice,
}));

const caller = { deviceId: 'phone', pairingIncarnation: 'original' };
const offer = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\n';
const startRequest = (id: string, version = VOICE_DISCLOSURE_VERSION) => ({
  offerSdp: offer, clientSessionId: id, disclosureVersion: version,
});

const port: VoiceDispatcherPort = {
  available: () => true,
  displayName: () => 'Dispatcher',
  personality: () => ({ preset: 'friendly', text: '' }),
  listAsks: () => [],
  onAsksChanged: () => () => {},
  waitingOnPerson: () => null,
  waitingItems: () => ({ status: 'fresh', capturedAt: 0, items: [] }),
  onDispatcherEvent: () => () => {},
  sendVoiceMessage: async () => ({ kind: 'unavailable' }),
  sendCallContextRequest: () => ({ sent: Promise.resolve({ kind: 'unavailable' }), cancel: () => {} }),
  turnCarries: () => false,
  turnIsNews: () => false,
};

describe('paired voice host', () => {
  const brokers: AnnexVoiceBroker[] = [];
  afterEach(async () => {
    for (const broker of brokers.splice(0)) await broker.dispose();
  });

  function setup(overrides: Partial<AnnexVoiceBrokerDeps> = {}, summary = '') {
    const stored = new Map<string, VoiceCallRecord>();
    const turns = new Map<string, VoiceCallTurn[]>();
    const callLog: VoiceCallLog = {
      begin: async (id, { owner }) => { stored.set(id, { owner, status: 'pending' }); turns.set(id, []); },
      append: async (id, turn) => { turns.get(id)?.push(turn); },
      finish: async (id, ending) => {
        const record = stored.get(id);
        if (!record) throw new Error('Expected a call record');
        stored.set(id, { ...record, ...ending, status: 'written', summary });
        return { status: 'written', cardMessageId: null };
      },
      record: async id => stored.get(id) ?? null,
      turns: async (id, offset, limit) => {
        const list = turns.get(id);
        return list ? { turns: list.slice(offset, offset + limit), total: list.length } : null;
      },
    };

    const session = new FakeVoiceSession();
    const create = vi.fn(async () => session);
    const backend = fakeVoiceBackend(create);
    const emit = vi.fn<AnnexVoiceBrokerDeps['emit']>();
    const env = { callsAllowed: true, pairing: caller.pairingIncarnation };
    let usage = { day: '2026-12-28', activeSeconds: 0, standbySeconds: 0 };
    const broker = createAnnexVoiceBroker({
      authorize: device => device.deviceId !== caller.deviceId || device.pairingIncarnation === env.pairing ? 'ok' : 'not_paired',
      emit,
      callLog,
      backend,
      callsAllowed: () => env.callsAllowed,
      voiceEnabled: () => true,
      hasKey: () => true,
      dispatcherPort: () => port,
      desktopVoiceBusy: () => false,
      registerBusy: () => {},
      createBridge: () => ({ stop: async () => {} }),
      usage: { store: { get: () => usage, save: next => { usage = next; } } },
      ...overrides,
    });
    brokers.push(broker);
    return { broker, create, session, emit, env };
  }

  async function startCall(broker: AnnexVoiceBroker, owner: VoiceBrokerCaller) {
    const response = await broker.start(owner, startRequest('client-start-0001'));
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    if (!('sessionId' in response.body)) throw new Error('Expected a live call');
    return response.body.sessionId;
  }

  it.each(availability)('$scenario', async ({ inputs, expected }) => {
    const owner = { deviceId: inputs.device, pairingIncarnation: inputs.pairing };
    const create = vi.fn(async () => new FakeVoiceSession());
    const desktop = setup({ backend: fakeVoiceBackend(create, azureVoiceLiveBackend.info) });
    expect(desktop.broker.availability(owner, inputs)).toMatchObject({
      status: 200, body: { voice: { enabled: expected.enabledBefore, reasons: expected.reasonsBefore } },
    });
    const start = { ...startRequest('client-azure-0001'), capabilities: inputs.capabilities };
    expect(await desktop.broker.start(owner, start)).toMatchObject({
      status: 409, body: { code: expected.reasonsBefore[0] },
    });
    expect(create).not.toHaveBeenCalled();
    const paired = setup();
    expect(paired.broker.availability(owner, inputs)).toMatchObject({
      status: 200, body: { voice: { enabled: expected.enabledAfter, reasons: expected.reasonsAfter } },
    });
  });

  it.each(pairing)('$scenario', ({ inputs, expected }) => {
    let current = inputs.oldPairing;
    const principal = { fingerprint: inputs.device, via: 'direct', pin: 'test-pin', role: 'controller' } as const;
    const admissions = new VoiceAdmissions({
      pairingIncarnationNow: () => current,
      stillAllowed: () => true,
      serverOn: () => true,
      serverGeneration: () => 1,
    });
    const { broker } = setup({ authorize: device => admissions.authorize(device) });
    const old = admissions.callerFor(principal, current);
    if (!old) throw new Error('Expected the original pairing');
    expect(broker.availability(old)).toMatchObject({ body: { voice: { enabled: true } } });
    const oldRequest = admissions.fence(old, () => true);
    expect(oldRequest()).toBe(true);

    current = inputs.currentPairing;
    admissions.endDevice(inputs.device);
    expect(oldRequest()).toBe(false);
    expect(broker.availability(old)).toMatchObject({ body: { code: expected.oldRefusal } });
    const replacement = admissions.callerFor(principal, current);
    if (!replacement) throw new Error('Expected the new pairing');
    expect(broker.availability(replacement)).toMatchObject({ body: { voice: { enabled: expected.currentEnabled } } });
  });

  it.each(disclosure)('$scenario', async ({ inputs, expected }) => {
    const { broker, create } = setup();
    const old = startRequest('client-old-000001', VOICE_DISCLOSURE_VERSION - inputs.versionsBehind);
    expect(await broker.start(caller, old)).toMatchObject({ body: { code: expected.refusal } });
    expect(create).toHaveBeenCalledTimes(expected.startsBeforeAcceptance);
    await startCall(broker, caller);
    expect(create).toHaveBeenCalledTimes(expected.startsAfterAcceptance);
  });

  it.each(revocation)('$scenario', async ({ inputs, expected }) => {
    const { broker, emit, env, session } = setup();
    env.callsAllowed = inputs.callsAllowedBefore;
    const sessionId = await startCall(broker, caller);
    env.callsAllowed = inputs.callsAllowedAfter;
    await broker.recheck();
    expect(emit).toHaveBeenCalledWith(caller, { type: 'voice.ended', sessionId, reason: expected.endReason });
    expect(session.isClosed).toBe(true);
    expect(broker.liveSessionIds()).toHaveLength(expected.remainingCalls);
    expect(await broker.start(caller, startRequest('client-next-0001'))).toMatchObject({ body: { code: expected.nextStartRefusal } });
  });

  it.each(records)('$scenario', async ({ inputs, expected }) => {
    const { broker, env, session } = setup({}, inputs.summary);
    const original = { deviceId: inputs.device, pairingIncarnation: inputs.pairing };
    env.pairing = inputs.pairing;
    const sessionId = await startCall(broker, original);
    for (const turn of inputs.turns) {
      if (turn.speaker === 'person') session.hear(turn.text);
      else session.say(turn.text);
    }
    expect(await broker.hangUp(original, { sessionId })).toMatchObject({ body: { ended: true } });
    await vi.waitFor(async () => {
      expect(await broker.summary(original, { sessionId })).toMatchObject({
        status: 200, body: { status: expected.summaryStatus, summary: inputs.summary },
      });
    });
    expect(await broker.transcript(original, { sessionId })).toMatchObject({ status: 200, body: { turns: inputs.turns } });

    const other = { deviceId: inputs.otherDevice, pairingIncarnation: inputs.pairing };
    const unknown = { sessionId: `vb_${'0'.repeat(32)}` };
    expect(await broker.summary(other, { sessionId })).toEqual(await broker.summary(other, unknown));
    expect(await broker.transcript(other, { sessionId })).toEqual(await broker.transcript(other, unknown));

    env.pairing = inputs.replacementPairing;
    const replacement = { ...original, pairingIncarnation: inputs.replacementPairing };
    expect(await broker.summary(replacement, { sessionId })).toMatchObject({ body: { code: expected.readRefusal } });
    expect(await broker.transcript(replacement, { sessionId })).toMatchObject({ body: { code: expected.readRefusal } });
  });
});

describe('network group board', () => {
  registerNetworkSimHooks();

  it.each(boardPosts)('$scenario', async ({ inputs, expected }) => {
    const group = await sharedProject();
    const author = { agentId: 'builder', label: 'Builder' };
    await as(A, h => h.groupProjectHost.updateMembership(group, draft => {
      draft.explicit.push({ address: `builder@${B.fp}`, kind: 'durable', addedAt: new Date().toISOString() });
    }));
    const existing = 'Review starts on Monday.';
    await as(A, h => h.groupProjectHost.post(group, 'user', inputs.topic, existing));
    await as(B, h => h.groupProjectHost.syncFrom(A.fp));
    down.add(A.name);
    const post = await as(B, h => h.groupProjectHost.post(group, author.label, inputs.topic, inputs.text, { author }));
    expect(post.pending?.waitingFor).toBe(A.name);
    expect((await as(B, h => h.groupProjectHost.operations(group))).operations).toMatchObject([
      { outcome: { status: expected.whileOffline } },
    ]);
    expect((await as(A, h => h.groupProjectHost.readTopic(group, inputs.topic))).map(row => row.body)).toEqual([existing]);

    A.host!.groupProjectHost.setRemoteWriteGate(() => inputs.ownerRefusal ?? undefined);
    down.delete(A.name);
    await as(B, h => h.groupProjectHost.flushOutbox(A.fp));
    expect((await as(B, h => h.groupProjectHost.operations(group))).operations).toMatchObject([
      { outcome: { status: expected.afterReconnect, ...(inputs.ownerRefusal && { reason: inputs.ownerRefusal }) } },
    ]);

    await as(B, h => h.groupProjectHost.syncFrom(A.fp));
    for (const computer of [A, B]) {
      const posts = await as(computer, h => h.groupProjectHost.readTopic(group, inputs.topic));
      expect(posts.map(row => row.body)).toEqual(expected.visibleOnBoard ? [existing, inputs.text] : [existing]);
    }
  });
});

it.each(publications)('$scenario', async ({ inputs, expected }) => {
  const local = { agentId: 'desk-dispatcher', name: 'Dispatcher controller', enabled: true };
  const remote = { ...local, agentId: inputs.controller };
  const epoch = { sender: inputs.receiverPairing, receiver: inputs.currentSenderPairing };
  const learn = vi.fn<FederationControllerReplicaHost['learn']>(async () => {});
  const host: FederationControllerReplicaHost = {
    self: () => A.fp,
    local: () => local,
    publication: () => ({ epoch, current: () => true }),
    learn,
    onLocalChanged: () => () => {},
  };
  const publish = (sender: string) => receiveFederationController(B.fp, {
    version: 1, read: false, records: [{ machine: B.fp, controller: remote }],
    epoch: { sender, receiver: inputs.receiverPairing },
  }, () => true, host);
  await expect(publish(inputs.oldSenderPairing)).rejects.toThrow(expected.outdatedRefusal);
  expect(learn).not.toHaveBeenCalled();
  await publish(inputs.currentSenderPairing);
  expect(learn).toHaveBeenCalledTimes(expected.learnedControllers);
  expect(learn).toHaveBeenCalledWith(B.fp, remote, expect.objectContaining({ epoch }));
});
