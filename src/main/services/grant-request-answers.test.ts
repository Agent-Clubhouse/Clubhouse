import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { reviewApprovalView } from '../../shared/approval-routing';

const mocks = vi.hoisted(() => ({
  setAgentGrant: vi.fn(async () => ({ rows: [] })),
  applySelfGrantChange: vi.fn(async () => ({ view: { rows: [] }, beforeMode: 'off', afterMode: 'allow', historyEntryId: 'gh_1' })),
  deliver: vi.fn(async (_agentId: string, _text: string, _opts?: unknown): Promise<'delivered' | 'not_running' | 'stopping'> => 'delivered'),
  config: { name: 'Ada' } as { name: string } | null,
  saved: undefined as import('../../shared/agent-grant-changes').AgentGrantChanges | undefined,
  grants: [] as Array<{ action: string; target: unknown; mode: string }>,
}));
vi.mock('./agent-grants-service', () => ({ setAgentGrant: mocks.setAgentGrant, applySelfGrantChange: mocks.applySelfGrantChange }));
vi.mock('./clubhouse-mcp/tools/helper-delivery', () => ({ deliverHelperUpdate: mocks.deliver }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./agent-config', () => ({ getDurableConfig: vi.fn(async () => mocks.config) }));
vi.mock('./clubhouse-mcp/grant-check', () => ({ checkGrantRequestCaller: (): undefined => undefined, callerGrants: () => mocks.grants, connectionReadEvidence: (agentId: string) => ({ caller: { kind: 'agent', agentId }, grants: mocks.grants, saved: mocks.saved, verified: true }) }));
vi.mock('./clubhouse-mcp/tool-registry', () => ({ registerGlobalTool: vi.fn() }));

import { agentRegistry } from './agent-registry';
import { registerGlobalTool } from './clubhouse-mcp/tool-registry';
import { registerGrantRequestTools } from './clubhouse-mcp/tools/grant-request-tools';
import * as answers from './grant-request-answers';
import { answerGrantRequest } from './grant-request-answers';
import { emitAgentMcpConnected } from './clubhouse-mcp/connection-events';
import { dropGrantRequestsFor, listGrantRequests, recordGrantRequest, _resetGrantRequestsForTesting } from './grant-requests';
import { withSettingsSurface } from './settings-audit';
import { publishFromHookEvent, resetAppEventBus } from './app-event-bus';
import { AgentWaitingError, MAY_REPEAT, TypedNotSubmittedError } from './agent-runtime/terminal-input-guard';
import { terminalPromptState } from './terminal-prompt-state';

const DEFAULT_SELF_GRANTS = [
  { action: 'grant.request', target: { kind: 'self' }, mode: 'allow' },
  { action: 'grant.self.write', target: { kind: 'self' }, mode: 'ask' },
];
const asUi = <T,>(fn: () => T): T => withSettingsSurface('ui', undefined, fn);

type Handler = (agentId: string, args: Record<string, unknown>) => Promise<{ content: Array<{ text?: string }>; isError?: boolean }>;
let requestGrant: Handler;
const text = (r: { content: Array<{ text?: string }> }) => r.content[0].text ?? '';

beforeEach(() => {
  vi.clearAllMocks();
  _resetGrantRequestsForTesting();
  (answers as { _resetKeptAnswerDeliveryForTesting?: () => void })._resetKeptAnswerDeliveryForTesting?.();
  mocks.config = { name: 'Ada' };
  mocks.grants = [...DEFAULT_SELF_GRANTS];
  mocks.saved = undefined;
  for (const id of [...agentRegistry.getAllRegistrations().keys()]) agentRegistry.untrack(id);
  agentRegistry.register('a1', { projectPath: '/p', orchestrator: 'claude-code', runtime: 'chat' });
  registerGrantRequestTools();
  requestGrant = vi.mocked(registerGlobalTool).mock.calls[0][2] as unknown as Handler;
});

describe('request_grant (#2970)', () => {
  it('records a request with the agent\'s reason, and changes nothing', async () => {
    const r = await requestGrant('a1', { action: 'settings.app.write', target: 'app', reason: 'To set the cheap model for easy tasks.' });
    expect(r.isError).toBeFalsy();
    expect(text(r)).toContain('Nothing has changed yet');
    expect(listGrantRequests()).toEqual([expect.objectContaining({
      kind: 'grant', agentId: 'a1', agentName: 'Ada', actions: ['settings.app.write'], target: { kind: 'app' }, reason: 'To set the cheap model for easy tasks.',
    })]);
    expect(mocks.setAgentGrant).not.toHaveBeenCalled();
  });

  it('refuses a missing reason, an unknown action or target, and a fixed permission', async () => {
    expect((await requestGrant('a1', { action: 'settings.app.write', target: 'app', reason: ' ' })).isError).toBe(true);
    expect((await requestGrant('a1', { action: 'root.everything', target: 'app', reason: 'x' })).isError).toBe(true);
    expect((await requestGrant('a1', { action: 'settings.app.write', target: 'universe', reason: 'x' })).isError).toBe(true);
    expect((await requestGrant('a1', { action: 'action.run', target: 'action', reason: 'x' })).isError).toBe(true);
    expect(listGrantRequests()).toEqual([]);
  });

  it('says so when the agent already has it', async () => {
    mocks.grants = [...DEFAULT_SELF_GRANTS, { action: 'settings.app.write', target: { kind: 'app' }, mode: 'allow' }];
    const r = await requestGrant('a1', { action: 'settings.app.write', target: 'app', reason: 'x' });
    expect(text(r)).toContain('already have');
    expect(listGrantRequests()).toEqual([]);
  });

  it.each([
    { saved: undefined, held: true },
    { saved: { changes: [{ action: 'connection.read', target: { kind: 'self' }, mode: 'off' }] }, held: false },
    { saved: { changes: [], template: [{ action: 'connection.read', target: { kind: 'any' }, mode: 'ask' }] }, held: false },
    { saved: { changes: [{ action: 'connection.read', target: { kind: 'any' }, mode: 'allow' }] }, held: true },
  ] as const)('requests viewing using the shared fallback and explicit rows (held=$held)', async ({ saved, held }) => {
    mocks.grants = [...DEFAULT_SELF_GRANTS, { action: 'connection.manage', target: { kind: 'any' }, mode: 'allow' }];
    mocks.saved = saved && JSON.parse(JSON.stringify(saved));
    const result = await requestGrant('a1', { action: 'connection.read', target: 'any', reason: 'View saved connections.' });
    expect(text(result).includes('already have')).toBe(held);
    expect(listGrantRequests()).toHaveLength(held ? 0 : 1);
    if (!held) expect(listGrantRequests()[0]).toMatchObject({ actions: ['connection.read'], target: { kind: 'any' } });
    expect(mocks.setAgentGrant).not.toHaveBeenCalled();
  });

  it('does not say two literal-project view Allows grant viewing on any project', async () => {
    mocks.grants = [...DEFAULT_SELF_GRANTS];
    mocks.saved = { changes: ['/p', '/other/'].map(path => ({ action: 'connection.read', target: { kind: 'project', project: { path } }, mode: 'allow' })) };
    const result = await requestGrant('a1', { action: 'connection.read', target: 'any_project', reason: 'View connections in another project.' });
    expect(text(result)).not.toContain('already have');
    expect(listGrantRequests()).toEqual([expect.objectContaining({ actions: ['connection.read'], target: { kind: 'project', project: 'any' } })]);
  });

  it('refuses starting and removing helpers, which follow the approval setting', async () => {
    for (const [action, target] of [['agent.create', 'own_project'], ['agent.dispose', 'my_helpers']]) {
      const r = await requestGrant('a1', { action, target, reason: 'x' });
      expect(r.isError).toBe(true);
      expect(text(r)).toContain('approval setting');
    }
    expect(listGrantRequests()).toEqual([]);
  });

  it('refuses an agent with no saved settings', async () => {
    mocks.config = null;
    expect((await requestGrant('a1', { action: 'settings.app.write', target: 'app', reason: 'x' })).isError).toBe(true);
  });

  it('supports requesting agent.observe without changing grants until a human approves (#4750)', async () => {
    const r = await requestGrant('a1', { action: 'agent.observe', target: 'app', reason: 'To read Scribe episodes for this project.' });
    expect(r.isError).toBeFalsy();
    expect(text(r)).toContain('agent.observe');
    expect(text(r)).toContain('Nothing has changed yet');
    expect(listGrantRequests()).toEqual([expect.objectContaining({
      kind: 'grant', agentId: 'a1', actions: ['agent.observe'], target: { kind: 'app' },
    })]);
    expect(mocks.setAgentGrant).not.toHaveBeenCalled();
  });
});

describe('answering a request (#2970)', () => {
  const grantRequest = () => {
    const r = recordGrantRequest('g', { kind: 'grant', agentId: 'a1', agentName: 'Ada', projectPath: '/p', actions: ['settings.app.write'], target: { kind: 'app' }, where: 'the app' });
    if (!r.ok) throw new Error('not recorded');
    return r.request.requestId;
  };

  it('Allow on a permission request saves it as the user\'s change, and tells the agent', async () => {
    expect(await asUi(() => answerGrantRequest(grantRequest(), true))).toEqual({ ok: true });
    expect(mocks.setAgentGrant).toHaveBeenCalledWith('/p', 'a1', { action: 'settings.app.write', target: { kind: 'app' }, mode: 'allow' });
    expect(mocks.deliver).toHaveBeenCalledWith('a1', expect.stringContaining('allowed'), expect.objectContaining({ fromClubhouse: true }));
    expect(listGrantRequests()).toEqual([]);
  });

  it('Decline changes nothing and tells the agent', async () => {
    expect(await asUi(() => answerGrantRequest(grantRequest(), false))).toEqual({ ok: true });
    expect(mocks.setAgentGrant).not.toHaveBeenCalled();
    expect(mocks.deliver).toHaveBeenCalledWith('a1', expect.stringContaining('declined'), expect.anything());
  });

  it('a save that fails keeps the request, so the user can try again or decline', async () => {
    mocks.setAgentGrant.mockRejectedValueOnce(new Error('Agent not found'));
    const id = grantRequest();
    expect(await asUi(() => answerGrantRequest(id, true))).toEqual({ ok: false, error: 'Agent not found' });
    expect(listGrantRequests().map((r) => r.requestId)).toEqual([id]);
    expect(mocks.deliver).not.toHaveBeenCalled();
  });

  it('two answers at once: the first one counts, and the other is told it was already answered', async () => {
    const id = grantRequest();
    const [allowed, declined] = await Promise.all([
      asUi(() => answerGrantRequest(id, true)),
      asUi(() => answerGrantRequest(id, false)),
    ]);
    expect(allowed).toEqual({ ok: true });
    expect(declined).toMatchObject({ ok: false });
    expect(mocks.setAgentGrant).toHaveBeenCalledTimes(1);
    expect(mocks.deliver).toHaveBeenCalledTimes(1);
  });

  it('an unknown or answered request says so', async () => {
    const id = grantRequest();
    await asUi(() => answerGrantRequest(id, false));
    expect(await asUi(() => answerGrantRequest(id, true))).toMatchObject({ ok: false });
  });

  it('rejects non-human surfaces on all kind:grant requests (#5889)', async () => {
    const id = grantRequest();
    for (const surface of ['mcp', 'dispatcher', 'persona', 'cli', 'system'] as const) {
      expect(await withSettingsSurface(surface, 'a1', () => answerGrantRequest(id, true))).toMatchObject({
        ok: false,
        error: expect.stringContaining('human approval UI'),
      });
    }
    expect(await withSettingsSurface('mobile', 'phone-1', () => answerGrantRequest(id, true))).toMatchObject({ ok: false });
    expect(await withSettingsSurface('annex_desktop', undefined, () => answerGrantRequest(id, true, undefined, () => {}))).toMatchObject({ ok: false });
    expect(listGrantRequests()).toHaveLength(1);
    expect(await withSettingsSurface('mobile', 'phone-1', () => answerGrantRequest(id, true, undefined, () => {}))).toEqual({ ok: true });
  });

  it('Allow on a call request tells the agent to call again, and saves nothing', async () => {
    const r = recordGrantRequest('c', { kind: 'call', agentId: 'a1', agentName: 'Ada', projectPath: '/p', actions: ['settings.app.write'], where: 'the app', toolName: 'set_helper_presets' });
    if (!r.ok) throw new Error('not recorded');
    expect(await answerGrantRequest(r.request.requestId, true)).toEqual({ ok: true });
    expect(mocks.setAgentGrant).not.toHaveBeenCalled();
    expect(mocks.deliver).toHaveBeenCalledWith('a1', expect.stringContaining('same call again'), expect.anything());
  });
});

describe('an answer for an agent that isn\'t running (#4442)', () => {
  const ask = (id = 'g', kind: 'grant' | 'call' = 'grant') => {
    const r = recordGrantRequest(id, kind === 'grant'
      ? { kind, agentId: 'a1', agentName: 'Ada', projectPath: '/p', actions: ['settings.app.write'], target: { kind: 'app' }, where: 'the app' }
      : { kind, agentId: 'a1', agentName: 'Ada', projectPath: '/p', actions: ['settings.app.write'], where: 'the app', toolName: 'set_helper_presets' });
    if (!r.ok) throw new Error('not recorded');
    return r.request.requestId;
  };
  /** Let the delivery's promise chain run: it is all microtasks against the mock. */
  const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
  const texts = () => mocks.deliver.mock.calls.map((c) => c[1]);

  it('is kept, then given once when the agent next connects, saying it came while it was asleep', async () => {
    mocks.deliver.mockResolvedValueOnce('not_running');
    expect(await asUi(() => answerGrantRequest(ask(), true))).toEqual({ ok: true });
    await settle();
    expect(mocks.deliver).toHaveBeenCalledTimes(1);
    expect(mocks.setAgentGrant).toHaveBeenCalledTimes(1);

    emitAgentMcpConnected('a1');
    await settle();
    expect(mocks.deliver).toHaveBeenCalledTimes(2);
    expect(texts()[1]).toMatch(/^\[Clubhouse\] While you weren't running, the user answered the request you made at \d\d:\d\d UTC \(answered at \d\d:\d\d UTC\)\. The user allowed/);
    expect(mocks.deliver.mock.calls[1][0]).toBe('a1');

    emitAgentMcpConnected('a1');
    await settle();
    expect(mocks.deliver).toHaveBeenCalledTimes(2);
  });

  it('keeps a decline and a call answer too, and only for the agent that asked', async () => {
    mocks.deliver.mockResolvedValueOnce('stopping').mockResolvedValueOnce('not_running');
    await asUi(() => answerGrantRequest(ask('d'), false));
    await asUi(() => answerGrantRequest(ask('c', 'call'), true));
    await settle();
    emitAgentMcpConnected('other');
    await settle();
    expect(mocks.deliver).toHaveBeenCalledTimes(2);
    emitAgentMcpConnected('a1');
    await settle();
    expect(texts().slice(2)).toEqual([expect.stringContaining('The user declined'), expect.stringContaining('Make the same call again')]);
  });

  it('is kept again when it still can\'t be given on connect', async () => {
    mocks.deliver.mockResolvedValueOnce('not_running').mockResolvedValueOnce('not_running');
    await asUi(() => answerGrantRequest(ask(), false));
    await settle();
    emitAgentMcpConnected('a1');
    await settle();
    emitAgentMcpConnected('a1');
    await settle();
    expect(mocks.deliver).toHaveBeenCalledTimes(3);
    expect(texts()[2]).toContain('While you weren\'t running');
  });

  it('is kept again when the send throws, but not when the agent may have it already', async () => {
    const { SubmitUnconfirmedError } = await import('./agent-runtime/submit-unconfirmed');
    mocks.deliver.mockResolvedValueOnce('not_running').mockRejectedValueOnce(new Error('send failed'));
    await asUi(() => answerGrantRequest(ask(), false));
    await settle();
    emitAgentMcpConnected('a1');
    await settle();
    mocks.deliver.mockRejectedValueOnce(new SubmitUnconfirmedError('a1'));
    emitAgentMcpConnected('a1');
    await settle();
    expect(mocks.deliver).toHaveBeenCalledTimes(3);
    expect(texts()[2]).toContain('The user declined');
    emitAgentMcpConnected('a1');
    await settle();
    expect(mocks.deliver).toHaveBeenCalledTimes(3);
  });

  it('is dropped when the agent is deleted, and once its request would have expired', async () => {
    mocks.deliver.mockResolvedValue('not_running');
    await asUi(() => answerGrantRequest(ask(), false));
    await settle();
    dropGrantRequestsFor('a1');
    mocks.deliver.mockResolvedValue('delivered');
    emitAgentMcpConnected('a1');
    await settle();
    expect(mocks.deliver).toHaveBeenCalledTimes(1);

    mocks.deliver.mockResolvedValueOnce('not_running');
    await asUi(() => answerGrantRequest(ask('late'), false));
    await settle();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1000);
      emitAgentMcpConnected('a1');
    } finally { vi.useRealTimers(); }
    await settle();
    expect(mocks.deliver).toHaveBeenCalledTimes(2);
  });

  it('keeps at most the latest answers per agent', async () => {
    const { MAX_QUEUED_ANSWERS_PER_AGENT, queueAnswerFor, takeQueuedAnswers } = await import('./grant-requests');
    for (let i = 0; i < MAX_QUEUED_ANSWERS_PER_AGENT + 3; i++) queueAnswerFor('a1', { text: `n${i}`, until: Date.now() + 60_000 });
    const kept = takeQueuedAnswers('a1').map((a) => a.text);
    expect(kept).toHaveLength(MAX_QUEUED_ANSWERS_PER_AGENT);
    expect(kept.at(-1)).toBe(`n${MAX_QUEUED_ANSWERS_PER_AGENT + 2}`);
    expect(takeQueuedAnswers('a1')).toEqual([]);
  });

  describe('and for one that waits for an answer in its terminal', () => {
    beforeEach(() => { resetAppEventBus(); });
    const turnEnds = async () => {
      publishFromHookEvent('a1', { kind: 'notification', rawName: 'UserPromptSubmit' });
      await settle();
      publishFromHookEvent('a1', { kind: 'stop', rawName: 'Stop' });
      await settle();
    };

    it('is kept while it waits, then given once with its next turn', async () => {
      mocks.deliver.mockRejectedValueOnce(new AgentWaitingError('a1')).mockRejectedValueOnce(new AgentWaitingError('a1'));
      expect(await asUi(() => answerGrantRequest(ask(), true))).toEqual({ ok: true });
      await settle();
      expect(mocks.deliver).toHaveBeenCalledTimes(1);

      publishFromHookEvent('other', { kind: 'stop', rawName: 'Stop' });
      await settle();
      expect(mocks.deliver).toHaveBeenCalledTimes(1);

      // Refused again at the turn's start, so it stays kept; the turn's end takes it.
      await turnEnds();
      expect(mocks.deliver).toHaveBeenCalledTimes(3);
      expect(texts()[2]).toMatch(/^\[Clubhouse\] While you were waiting for an answer in your terminal, the user answered .* The user allowed/);

      await turnEnds();
      emitAgentMcpConnected('a1');
      await settle();
      expect(mocks.deliver).toHaveBeenCalledTimes(3);
    });

    it('is given again as a possible repeat when it was typed but not submitted', async () => {
      mocks.deliver.mockRejectedValueOnce(new TypedNotSubmittedError('a1')).mockRejectedValueOnce(new TypedNotSubmittedError('a1'));
      await asUi(() => answerGrantRequest(ask(), false));
      await settle();
      await turnEnds();
      expect(mocks.deliver).toHaveBeenCalledTimes(3);
      expect(texts()[2]).toContain('The user declined');
      expect(texts()[2].split(MAY_REPEAT)).toHaveLength(2);
      await turnEnds();
      expect(mocks.deliver).toHaveBeenCalledTimes(3);
    });

    it('is given when its prompt is dismissed, with no turn', async () => {
      terminalPromptState.hookTimedOut('a1');
      mocks.deliver.mockRejectedValueOnce(new AgentWaitingError('a1'));
      await asUi(() => answerGrantRequest(ask(), false));
      await settle();
      terminalPromptState.clear('a1');
      await settle();
      expect(mocks.deliver).toHaveBeenCalledTimes(2);
      expect(texts()[1]).not.toContain(MAY_REPEAT);
    });
  });

  it('a running agent is told at once and nothing is kept', async () => {
    await asUi(() => answerGrantRequest(ask(), true));
    await settle();
    emitAgentMcpConnected('a1');
    await settle();
    expect(mocks.deliver).toHaveBeenCalledTimes(1);
    expect(texts()[0]).not.toContain('While you weren\'t running');
  });
});

it.each(['mcp', 'dispatcher', 'mobile', 'annex_desktop', 'system'] as const)('a %s origin cannot answer a deletion batch', async (surface) => {
  const { withSettingsSurface } = await import('./settings-audit');
  const { callKey, consumeCallApprovalScope } = await import('./grant-requests');
  const key = callKey('a1', 'delete_agents', { items: [] });
  const recorded = recordGrantRequest(key, { kind: 'call', agentId: 'a1', agentName: 'Ada', projectPath: '/p', actions: ['agent.dispose'], where: 'batch', deleteReview: { items: [] } }, Date.now(), { context: 'exact', asks: [] });
  if (!recorded.ok) throw new Error('Could not record request');
  const answer = await withSettingsSurface(surface, 'a1', () => answerGrantRequest(recorded.request.requestId, true));
  expect(answer).toMatchObject({ ok: false, error: expect.stringContaining('human approval UI') });
  expect(listGrantRequests()).toHaveLength(1);
  expect(consumeCallApprovalScope(key)).toBeNull();
  expect(await withSettingsSurface('ui', undefined, () => answerGrantRequest(recorded.request.requestId, true))).toEqual({ ok: true });
  expect(consumeCallApprovalScope(key)?.scope.context).toBe('exact');
});

describe('a create another computer asked for (#3547)', () => {
  const remoteCreate = () => {
    const r = recordGrantRequest('rc', {
      kind: 'call', agentId: 'dispatcher', agentName: 'Dispatcher', projectPath: '/dispatcher', actions: ['connection.manage'],
      where: 'a new group project on this computer', toolName: 'remote_create_group_project', argumentsText: '{"machine":"aa","requestId":"rc_1"}',
      remoteCreateReview: { machine: 'aa', machineName: 'Desk', name: 'Launch', scopeLabel: 'the whole app', membershipLabel: 'none', excluded: [] },
    });
    if (!r.ok) throw new Error('not recorded');
    return r.request;
  };

  it('is answered on this computer or its phone, never from a desktop in the network: pairing doesn\'t approve it', async () => {
    const { withSettingsSurface } = await import('./settings-audit');
    const request = remoteCreate();
    const fromDesktop = await withSettingsSurface('annex_desktop', 'aa', () => answerGrantRequest(request.requestId, true));
    expect(fromDesktop).toEqual({ ok: false, error: expect.stringContaining('human approval UI') });
    expect(listGrantRequests()).toHaveLength(1);
    expect(await withSettingsSurface('ui', undefined, () => answerGrantRequest(request.requestId, true))).toEqual({ ok: true });
    // Remote surfaces require the transport authorization callback, not a claimed device label.
    {
      const fromPhone = remoteCreate();
      expect(await withSettingsSurface('mobile', 'desk-with-phone-icon', () => answerGrantRequest(fromPhone.requestId, false))).toMatchObject({ ok: false });
      expect(await withSettingsSurface('mobile', undefined, () => answerGrantRequest(fromPhone.requestId, false))).toMatchObject({ ok: false });
      expect(await withSettingsSurface('mobile', 'phone', () => answerGrantRequest(fromPhone.requestId, false, undefined, () => {}))).toEqual({ ok: true });
    }
    // A surface label alone never substitutes for transport authorization.
    const unchecked = remoteCreate();
    expect(await withSettingsSurface('mobile', 'phone', () => answerGrantRequest(unchecked.requestId, true))).toMatchObject({ ok: false });
  });

  it('doesn\'t tell the Dispatcher to call again: no agent made this call', async () => {
    const request = remoteCreate();
    const { withSettingsSurface } = await import('./settings-audit');
    await withSettingsSurface('ui', undefined, () => answerGrantRequest(request.requestId, true));
    expect(mocks.deliver).not.toHaveBeenCalled();
  });
});

it.each(['mcp', 'dispatcher', 'system', 'mobile', 'annex_desktop'] as const)('a %s origin cannot answer a by-hand handoff Ask without human UI authority', async surface => {
  const { withSettingsSurface } = await import('./settings-audit');
  const r = recordGrantRequest('handoff-key', { kind: 'call', agentId: 'a1', agentName: 'Ada', projectPath: '/p', actions: ['handoff.offer'], where: 'receiver', toolName: 'handoff.by_hand.offer_handoff' });
  if (!r.ok) throw new Error('not recorded');
  expect(await withSettingsSurface(surface, 'agent', () => answerGrantRequest(r.request.requestId, true))).toMatchObject({ ok: false });
  expect(listGrantRequests()).toHaveLength(1);
});

it.each(['ui', 'mobile', 'annex_desktop'] as const)('a human %s click answers the exact handoff Ask without telling an agent to run a tool', async surface => {
  const { withSettingsSurface } = await import('./settings-audit');
  const { callKey, consumeCallApprovalScope } = await import('./grant-requests');
  const key = callKey('a1', 'handoff.by_hand.offer_handoff', { to: 'receiver' });
  const r = recordGrantRequest(key, { kind: 'call', agentId: 'a1', agentName: 'Ada', projectPath: '/p', actions: ['handoff.offer'], where: 'receiver', toolName: 'handoff.by_hand.offer_handoff' }, Date.now(), { context: 'original exact call', asks: [{ action: 'handoff.offer', where: 'receiver' }] });
  if (!r.ok) throw new Error('not recorded');
  const current = vi.fn();
  expect(await withSettingsSurface(surface, surface === 'ui' ? undefined : 'phone', () => answerGrantRequest(r.request.requestId, true, undefined, current))).toEqual({ ok: true });
  expect(current).toHaveBeenCalled();
  expect(consumeCallApprovalScope(key)?.scope.context).toBe('original exact call');
  expect(mocks.deliver).not.toHaveBeenCalled();
});

describe('a permission change review and its digest', () => {
  const review = {
    action: 'settings.app.write' as const, actionLabel: 'Change app settings', target: { kind: 'app' as const }, targetLabel: 'the app',
    beforeMode: 'off' as const, afterMode: 'ask' as const, direction: 'raise' as const,
  };
  const change = () => {
    const r = recordGrantRequest('grant-change', {
      kind: 'grant', agentId: 'a1', agentName: 'Ada', projectPath: '/p', actions: ['settings.app.write'], where: 'the app', target: { kind: 'app' }, grantChangeReview: review,
    });
    if (!r.ok) throw new Error('not recorded');
    return r.request;
  };
  const answer = (surface: 'ui' | 'mobile' | 'annex_desktop', id: string, allow: boolean, digest?: string) =>
    withSettingsSurface(surface, surface === 'ui' ? undefined : 'peer', () => answerGrantRequest(id, allow, undefined, surface === 'ui' ? undefined : () => {}, digest));

  it.each(['ui', 'mobile', 'annex_desktop'] as const)('on %s, Allow needs the exact digest and Decline needs none', async (surface) => {
    for (const digest of [undefined, '0'.repeat(64)]) {
      const request = change();
      expect(await answer(surface, request.requestId, true, digest)).toEqual({ ok: false, error: 'The request changed or was not fully reviewed.' });
      expect(listGrantRequests()).toHaveLength(1);
      expect(await answer(surface, request.requestId, false, digest)).toEqual({ ok: true });
      expect(listGrantRequests()).toEqual([]);
    }
    expect(mocks.setAgentGrant).not.toHaveBeenCalled();
    const request = change();
    const digest = createHash('sha256').update(reviewApprovalView(request)!.canonical!).digest('hex');
    expect(await answer(surface, request.requestId, true, digest)).toEqual({ ok: true });
    expect(mocks.setAgentGrant).toHaveBeenCalledOnce();
  });

  it('Decline still needs a human surface', async () => {
    const request = change();
    expect(await withSettingsSurface('mcp', 'a1', () => answerGrantRequest(request.requestId, false))).toMatchObject({ ok: false, error: expect.stringContaining('human approval UI') });
    expect(listGrantRequests()).toHaveLength(1);
  });
});
