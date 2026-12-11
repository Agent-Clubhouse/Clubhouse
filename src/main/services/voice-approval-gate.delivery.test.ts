import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PendingPermissionRequest } from './agent-runtime/chat-runtime';
import type { ChatEvent } from '../../shared/chat';

const state = vi.hoisted(() => ({ requests: [] as PendingPermissionRequest[], respond: vi.fn(), events: new Set<() => void>() }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./experimental-settings', () => ({ getSettings: () => ({ voiceDispatcher: true, voiceSpokenApprovals: true }), isGraduatedFeatureOn: (key: string) => key === 'voiceDispatcher' }));
vi.mock('./voice/voice-credentials', () => ({ isVoiceEnabled: () => true, resolveVoiceKey: () => null }));
vi.mock('./agent-runtime/chat-event-bus', () => ({ onChatEvent: (fn: () => void) => { state.events.add(fn); return () => state.events.delete(fn); } }));
vi.mock('./agent-runtime/chat-runtime', () => ({ ChatAgentRuntime: class {
  agentId = 'requester';
  listPendingPermissions() { return state.requests; }
  getPendingSnapshot() { return { pendingQuestionIds: [] }; }
  respondPermission = state.respond;
} }));
vi.mock('./agent-runtime', async () => {
  const { ChatAgentRuntime } = await import('./agent-runtime/chat-runtime');
  const runtime = new ChatAgentRuntime({} as never);
  return { listChatRuntimes: () => [runtime], getAgentRuntime: () => runtime };
});
vi.mock('./app-event-sources', () => ({ knownAgent: (id: string) => ({
  requester: { name: 'Piper', projectPath: '/projects/Workshop' },
  target: { name: 'voice-test-1', projectPath: '/projects/Workshop' },
  opaque: { name: 'durable_private_identity', projectPath: '/projects/Workshop' },
} as Record<string, { name: string; projectPath: string }>)[id] }));
vi.mock('./dispatcher/dispatcher-service', () => ({
  dispatcherDisplayName: () => 'Juniper', getDispatcherAgentId: () => 'controller', getDispatcherChatAgentId: () => 'chat',
}));

import { _resetVoiceApprovalCallsForTesting, approveByVoice, listVoiceApprovals, listVoiceTapNotices, openVoiceApprovalCall, voiceApprovalFingerprint } from './voice-approval-gate';
import { _resetGrantRequestsForTesting, listGrantRequests, recordGrantRequest } from './grant-requests';
import { _resetDisposeRequestsForTesting, recordDisposeRequest } from './helper-dispose-requests';
import { _resetStartRequestsForTesting, recordStartRequest } from './helper-start-requests';
import { ConsentArbiter } from './voice/consent-arbiter';
import { VoiceDispatcherBridge } from './voice/dispatcher-bridge';
import { FakeVoiceSession } from './voice/__tests__/fake-voice-backend';
import type { VoiceDispatcherPort } from './voice/dispatcher-port';
import { followCall, onVoiceCallLog, type VoiceCallLog } from './voice/voice-call-log';

let stop: (() => void) | undefined;
beforeEach(() => { state.requests = []; state.respond.mockReset(); _resetVoiceApprovalCallsForTesting(); _resetGrantRequestsForTesting({ keepListeners: true }); _resetDisposeRequestsForTesting(); _resetStartRequestsForTesting(); });
afterEach(() => { stop?.(); stop = undefined; _resetGrantRequestsForTesting({ keepListeners: true }); _resetDisposeRequestsForTesting(); _resetStartRequestsForTesting(); _resetVoiceApprovalCallsForTesting(); });

function grant(agentId = 'requester', kind: 'call' | 'grant' = 'call') {
  return recordGrantRequest('connection', { kind, agentId, agentName: 'durable_do_not_say', projectPath: '/projects/Workshop',
    actions: ['connection.manage'], where: 'agents', toolName: 'connect_agents',
    argumentsText: JSON.stringify({ from: 'requester', to: 'target' }),
  });
}

function start(announce = false) {
  const session = new FakeVoiceSession();
  const consent = new ConsentArbiter(session);
  let dispatch: (event: ChatEvent) => void = () => {};
  const port: VoiceDispatcherPort = {
    available: () => true, displayName: () => 'Juniper', personality: () => ({ preset: 'default', text: '' }),
    sendVoiceMessage: async () => ({ kind: 'sent', messageId: 'm1' }), addVoiceNote: async () => {},
    waitingOnPerson: () => listGrantRequests().length ? 'dispatcher' : null,
    waitingItems: () => ({ status: 'fresh', capturedAt: 0, items: [] }),
    listAsks: () => [], onAsksChanged: () => () => {},
    turnCarries: () => false, turnIsNews: () => true,
    sendCallContextRequest: () => ({ sent: Promise.resolve({ kind: 'unavailable' as const }), cancel() {} }),
    onDispatcherEvent: (listener) => { dispatch = (event) => listener(event, 'chat'); return () => {}; },
  };
  const counts: number[] = [];
  const bridge = new VoiceDispatcherBridge(session, port, { consent, consentDelivery: consent, supportsAnnounce: announce, onPendingUpdates: (n) => counts.push(n) });
  stop = () => { consent.stop(); void bridge.stop(); };
  return { session, bridge, counts, dispatch };
}

describe('approval speech and its independent gate', () => {
  function report(dispatch: (event: ChatEvent) => void, text: string, turnId = 'report') {
    const base = { v: 2, agentId: 'chat', sessionId: 's1', seq: 1, ts: 1, turnId } as const;
    dispatch({ ...base, type: 'agent_message', data: { messageId: turnId, text } });
    dispatch({ ...base, type: 'turn_ended', data: { stopReason: 'end_turn' } });
  }

  it('retains unheard tap notices in a silent call log after a server-side connection_lost close', async () => {
    const { session, bridge, counts } = start();
    const log = followCall('server-close');
    const saved: VoiceCallLog[] = [];
    const off = onVoiceCallLog((call) => saved.push(call));
    session.onEvent(log.onEvent);
    // The service observes close after the arbiter and bridge, as it does in production.
    session.onClosed((closed) => {
      log.setUnspokenUpdates(bridge.pendingUpdates);
      log.onEnded(closed.reason);
    });
    try {
      grant(); await Promise.resolve();
      expect(bridge.pendingUpdates).toBe(1);
      session.end('connection_lost');
      await new Promise((resolve) => setImmediate(resolve));
      expect(listVoiceTapNotices()).toEqual([]); // The approval gate really did close.
      expect(counts.at(-1)).toBe(1);
      expect(bridge.pendingUpdates).toBe(1);
      expect(saved).toEqual([expect.objectContaining({ endReason: 'connection_lost', turns: [], unspokenUpdates: 1 })]);
      expect(listGrantRequests()).toHaveLength(1);
    } finally { off(); }
  });

  it('confirms a non-Latin report only after matching output in that script', () => {
    const { session, bridge, dispatch } = start(true);
    report(dispatch, '构建通过。');
    expect(bridge.pendingUpdates).toBe(1);
    session.say('Hello.');
    expect(bridge.pendingUpdates).toBe(1);
    session.say('构建通过。');
    expect(bridge.pendingUpdates).toBe(0);
  });

  it('never confirms an empty normalized target from unrelated or punctuation-only output', () => {
    const { session, bridge, dispatch } = start(true);
    report(dispatch, '… !!!');
    expect(bridge.pendingUpdates).toBe(1);
    session.say('Hello.');
    expect(bridge.pendingUpdates).toBe(1);
    session.say('… !!!');
    expect(bridge.pendingUpdates).toBe(1);
  });

  it.each([true, false])('retries a tap notice held during person speech at the next voice-output boundary (announce=%s)', async (announce) => {
    const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
    const { session } = start(announce);
    await flush();
    if (!announce) {
      session.hear('status'); session.delegate('d1');
      await flush();
    }
    session.speechStarted();
    grant(); await flush();
    const before = [...session.announced, ...session.linesFor('d1')];
    expect(before.join(' ')).not.toContain('connect Piper');
    session.say('I am listening.');
    await flush();
    const after = [...session.announced, ...session.linesFor('d1')];
    expect(after.filter((line) => line.includes('connect Piper'))).toHaveLength(1);
    expect(after.join(' ')).toContain('A spoken yes cannot approve it');
  });

  it('queues a tell-user report with no open delegation, retains overflow, and records every unheard item at hang-up', async () => {
    const { session, bridge, counts, dispatch } = start();
    for (let i = 1; i <= 5; i++) report(dispatch, `Report ${i}.`, `report-${i}`);
    expect(session.answers).toEqual([]);
    expect(bridge.pendingUpdates).toBe(5);
    session.hear('what is new'); session.delegate('d1');
    expect(session.linesFor('d1')[0]).toContain('Report 1. Report 2. Report 3.');
    expect(session.linesFor('d1')[0]).toContain("I've got 2 updates waiting");
    // Handed to the backend is not the same as heard: only output transcript confirms it.
    expect(bridge.pendingUpdates).toBe(5);
    session.say('Report 1. Report 2. Report 3.');
    expect(bridge.pendingUpdates).toBe(2);
    await bridge.stop();
    expect(counts.at(-1)).toBe(2);
  });

  it('puts approvals ahead of queued reports and retains a refused announcement for the next turn', async () => {
    const { session, bridge, dispatch } = start(true);
    session.announce = () => { throw new Error('not attached'); };
    report(dispatch, 'The build passed.');
    grant(); await Promise.resolve();
    expect(bridge.pendingUpdates).toBeGreaterThan(0);
    session.hear('what is waiting'); session.delegate('d1');
    expect(session.linesFor('d1')[0]).toContain('connect Piper');
    expect(session.linesFor('d1')[0]).not.toContain('The build passed.');
    expect(session.linesFor('d1')[0]).toContain('updates waiting');
  });

  it('speaks a new Clubhouse connection approval promptly on an open delegation, with display names, effect and tap location', async () => {
    const { session } = start();
    session.hear('status'); session.delegate('d1');
    await Promise.resolve();
    grant();
    await Promise.resolve();
    const line = session.linesFor('d1').at(-1)!;
    expect(line).toContain('Piper in Workshop is waiting');
    expect(line).toContain('connect Piper in Workshop with voice test 1 in Workshop');
    expect(line).toContain('once; its permissions stay the same');
    expect(line).toContain("call screen's approval card, or in Needs you");
    expect(line).toContain('A spoken yes cannot approve it');
    expect(line).not.toMatch(/durable_|connect_agents|connection\.manage|say yes to allow/);
  });

  it('never announces a report ahead of an approval added in the same tick', async () => {
    const { session, dispatch } = start(true);
    grant();
    report(dispatch, 'The build passed.');
    await Promise.resolve();
    expect(session.announced[0]).toContain('connect Piper');
    expect(session.announced[0]).not.toContain('The build passed.');
  });

  it('queues an approval with no open delegation, and a backend with announce speaks it immediately', async () => {
    const { session, bridge } = start();
    grant(); await Promise.resolve();
    expect(session.announced).toEqual([]); expect(session.answers).toEqual([]);
    expect(bridge.pendingUpdates).toBeGreaterThan(0);
    session.hear('what needs me'); session.delegate('d1');
    expect(session.linesFor('d1')[0]).toContain('A spoken yes cannot approve it');
    stop?.();
    _resetGrantRequestsForTesting({ keepListeners: true });
    const next = start(true);
    grant(); await Promise.resolve();
    expect(next.session.announced.join(' ')).toContain('connect Piper');
  });

  it('uses an agent fallback when its record contains an id, and explains lasting grants', () => {
    const call = openVoiceApprovalCall('call');
    grant('opaque', 'grant');
    const line = listVoiceTapNotices()[0].line;
    expect(line).toContain('An agent in Workshop');
    expect(line).toContain('until you remove it');
    expect(line).not.toMatch(/durable_|connection\.manage/);
    call.close();
  });

  it('speaks helper start and disposal requests without reading their setup or task, and neither is voice-approvable', async () => {
    const { session } = start(true);
    recordDisposeRequest('/projects/Workshop', 'target', 'requester', {
      projectPath: '/projects/Workshop', orchestratorId: 'requester', helperId: 'target', helperName: 'durable_untrusted_label',
      checks: { dirty: 0, unpushed: 0, unmerged: 0 }, forceRequested: false,
    });
    recordStartRequest('/projects/Workshop', 'requester', 'durable_untrusted_label', { name: 'Private setup name', task: 'private raw task /private/path' });
    await Promise.resolve();
    const speech = session.announced.join(' ');
    expect(speech).toContain('remove voice test 1 in Workshop');
    expect(speech).toContain('creates and starts the helper');
    expect(speech).toContain('A spoken yes cannot approve it');
    expect(speech).not.toMatch(/durable_|private raw task|\/private\/path/);
    expect(listVoiceApprovals()).toEqual([]);
    expect(state.respond).not.toHaveBeenCalled();
  });

  it('refuses a fabricated voice binding to a real Clubhouse grant at the gate itself', async () => {
    const call = openVoiceApprovalCall('call');
    const request = grant(); expect(request.ok).toBe(true);
    if (!request.ok) throw new Error('fixture');
    expect(await approveByVoice(call, { agentId: 'requester', requestId: request.request.requestId, fingerprint: 'model-claims-yes' },
      { utterance: 'yes', askedAt: 1, questionSpokenEndAt: 2 })).toBe('stale');
    expect(listGrantRequests()).toHaveLength(1); expect(state.respond).not.toHaveBeenCalled(); call.close();
  });

  it.each([
    ['mcpToolCall', { tool: 'connect_agents' }], ['permissions', { network: { enabled: true } }],
    ['commandExecution', { command: 'npm test', networkApprovalContext: { host: 'example.com' } }],
  ])('refuses %s even with an exact fingerprint and claimed spoken yes', async (toolName, rawInput) => {
    const call = openVoiceApprovalCall('call');
    const request: PendingPermissionRequest = { requestId: 'r1', provider: 'codex-cli', title: 'request', toolName, rawInput,
      options: [{ optionId: 'allow', kind: 'allow_once', label: 'Allow' }], createdAt: 1 };
    state.requests = [request];
    expect(await approveByVoice(call, { agentId: 'requester', requestId: 'r1', fingerprint: voiceApprovalFingerprint('requester', request) },
      { utterance: 'yes', askedAt: 1, questionSpokenEndAt: 2 })).toBe('stale');
    expect(state.respond).not.toHaveBeenCalled(); call.close();
  });

  it('keeps the eligible command path through the same gate', async () => {
    const call = openVoiceApprovalCall('call');
    state.requests = [{ requestId: 'r1', provider: 'codex-cli', title: 'command', toolName: 'commandExecution', rawInput: { command: 'npm test' },
      options: [{ optionId: 'allow', kind: 'allow_once', label: 'Allow' }], createdAt: 1 }];
    expect(await approveByVoice(call, listVoiceApprovals()[0], { utterance: 'yes', askedAt: 1, questionSpokenEndAt: 2 })).toBe('approved');
    expect(state.respond).toHaveBeenCalledWith('r1', 'allow', undefined, 'voice'); call.close();
  });
});
