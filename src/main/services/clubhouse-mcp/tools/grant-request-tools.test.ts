import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Grant, GrantMode } from '../../../../shared/agent-grants';
import type { GrantChange } from '../../../../shared/agent-grant-changes';
import { GRANT_REQUEST_TTL_MS } from '../../../../shared/grant-requests';
import { IPC } from '../../../../shared/ipc-channels';
import type { InspectedGrantRow } from '../../agent-grants-service';
import type { McpToolHandler } from '../types';
import {
  _resetGrantRequestsForTesting, finishGrantAnswer, grantRequestKey, hasCallApproval,
  listGrantRequests, recordGrantRequest, takeGrantRequest, takenGrantRequestScope, withdrawGrantRequest,
} from '../../grant-requests';
import { pendingApprovalRow, registerGrantRequestTools } from './grant-request-tools';

// Exercise registered handlers with real normalization, grant evaluation and pending-request storage.
const tools = vi.hoisted(() => new Map<string, { handler: McpToolHandler; options: unknown }>());
vi.mock('../tool-registry', () => ({
  registerGlobalTool: (name: string, _definition: unknown, handler: McpToolHandler, options: unknown) =>
    tools.set(name, { handler, options }),
}));
const env = vi.hoisted(() => ({
  registry: vi.fn<(_id: string) => { projectPath: string } | undefined>(),
  config: vi.fn<() => Promise<{ scribe?: boolean } | null>>(),
  identity: vi.fn((projectPath: string, agentId: string) => ({ projectPath, agentId })),
  callerCheck: vi.fn((_id: string, remote: boolean) => remote ? 'remote origin' : undefined),
  grants: vi.fn<() => Grant[]>(),
  saved: vi.fn<() => { changes: GrantChange[]; template?: GrantChange[] } | undefined>(),
  dispatcher: false,
  inspect: vi.fn<() => Promise<InspectedGrantRow | undefined>>(),
  apply: vi.fn(),
  revision: vi.fn((id: string) => 'revision-' + id),
  attention: vi.fn(),
  remote: vi.fn(), origin: vi.fn(), management: vi.fn(),
  inScope: vi.fn(() => false), known: vi.fn(() => true), inputs: vi.fn<() => unknown[]>(),
  direct: vi.fn<(_id: string) => boolean>(), local: vi.fn<() => unknown[]>(), active: vi.fn(() => false),
  chat: vi.fn(), runtime: vi.fn(), hasChat: vi.fn(), queue: vi.fn(), knownAgent: vi.fn(), computers: vi.fn(),
}));
vi.mock('../../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../../grant-telemetry', () => ({ recordGrantRequest: vi.fn() }));
vi.mock('../../agent-config', () => ({ getDurableConfig: env.config }));
vi.mock('../../agent-registry', () => ({ agentRegistry: { get: env.registry } }));
vi.mock('../../agent-grants-store', () => ({ getAgentGrantRevision: env.revision }));
vi.mock('../../agent-grants-service', () => ({ inspectAgentGrantRow: env.inspect, applySelfGrantChange: env.apply }));
vi.mock('../../../util/ipc-broadcast', () => ({ broadcastToAllWindows: env.attention }));
vi.mock('../ask-first', () => ({ agentNameOf: async (id: string) => id.toUpperCase() }));
vi.mock('../grant-check', () => ({
  checkGrantRequestCaller: env.callerCheck,
  callerGrants: env.grants,
  connectionReadEvidence: () => ({ saved: env.saved(), grants: env.grants(), dispatcher: env.dispatcher }),
}));
vi.mock('../../dispatcher/dispatcher-service', () => ({
  resolveDispatcherIdentity: env.identity, isDispatcherAgentId: (id: string) => id === 'dispatcher',
}));
vi.mock('../../annex-agent-calls', () => ({ currentRemoteCaller: env.remote }));
vi.mock('../ask-origin', () => ({ remoteAskOrigin: env.origin }));
vi.mock('../../remote-management-authority', () => ({ captureRemoteManagementAuthority: env.management }));
vi.mock('../../dispatcher-federation-context', () => ({
  hasFederationInputScope: env.inScope, federationAncestryKnown: env.known, federationTurnInputs: env.inputs,
}));
vi.mock('../../dispatcher-federation-local-work', () => ({ localCallInputs: env.local, hasActiveLocalCausalInput: env.active }));
vi.mock('../../remote-turn-provenance', () => ({ hasDirectRemoteWireInput: env.direct }));
vi.mock('../../agent-runtime', () => ({ listChatRuntimes: env.chat, getAgentRuntime: env.runtime, hasChatRuntime: env.hasChat }));
vi.mock('../../app-event-sources', () => ({ knownAgent: env.knownAgent, peekKnownAgentName: () => undefined }));
vi.mock('../../annex-permission-queue', () => ({ listPending: env.queue }));
vi.mock('./remote-snapshots', () => ({ cachedComputers: env.computers }));
vi.mock('../../project-store', () => ({ list: async () => [{ path: '/work' }] }));
vi.mock('../../grant-request-places', () => ({ grantRequestPlaces: (projects: unknown[]) => ({ projects, dispatcher: null }) }));
vi.mock('../../mobile-grant-requests', () => ({
  grantRequestShown: (_places: unknown, request: { projectPath: string }) => request.projectPath === '/work',
}));

const now = Date.parse('2026-12-10T10:00:00Z');
const iso = (time: number) => new Date(time).toISOString();
const change = { action: 'settings.app.write', target: { kind: 'app' }, mode: 'allow' } as const;
function permissions(write: GrantMode = 'ask', request: GrantMode = 'allow'): Grant[] {
  return [
    { action: 'grant.request', target: { kind: 'self' }, mode: request },
    { action: 'grant.self.write', target: { kind: 'self' }, mode: write },
  ];
}
function ask(args: Record<string, unknown> = {}) {
  return tools.get('request_grant')!.handler('caller', { action: change.action, target: 'app', reason: 'edit', ...args });
}
async function pending() {
  const result = await tools.get('list_pending_approvals')!.handler('dispatcher', {});
  expect(result.isError).toBeUndefined();
  return JSON.parse(result.content[0].text!);
}
async function refused(args: Record<string, unknown>, error: RegExp) {
  const result = await ask(args);
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toMatch(error);
  expect(listGrantRequests()).toEqual([]);
  expect(env.apply).not.toHaveBeenCalled();
  expect(env.attention).not.toHaveBeenCalled();
}
function review() {
  const requests = listGrantRequests();
  expect(requests).toHaveLength(1);
  expect(env.apply).not.toHaveBeenCalled();
  return requests[0].grantChangeReview;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  env.registry.mockReturnValue({ projectPath: '/work' });
  env.config.mockResolvedValue({});
  env.inspect.mockResolvedValue({ mode: 'off' });
  env.grants.mockReturnValue(permissions());
  env.dispatcher = false;
  env.local.mockReturnValue([]);
  env.inputs.mockReturnValue([]);
  env.direct.mockReturnValue(false);
  env.apply.mockResolvedValue({ beforeMode: 'off', afterMode: 'allow', historyEntryId: 'history' });
  env.chat.mockReturnValue([]);
  env.queue.mockReturnValue([]);
  env.computers.mockReturnValue([]);
  registerGrantRequestTools();
});
afterEach(() => {
  _resetGrantRequestsForTesting();
  tools.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe('request_grant boundaries', () => {
  it('requires both self controls and reserves app-wide reads for the Dispatcher group', () => {
    expect(tools.get('request_grant')?.options).toEqual({
      grant: { actions: ['grant.request', 'grant.self.write'], target: 'self', askHandledByTool: true },
    });
    expect(tools.get('list_pending_approvals')?.options).toEqual({
      group: 'dispatcher', grant: { actions: ['agent.read'], target: 'app' },
    });
  });

  it.each(['remote', 'origin', 'management'] as const)('rejects %s authority before validating or looking up the agent', async origin => {
    env[origin].mockReturnValue({ machine: 'peer' });
    await refused({ reason: '' }, /remote origin/);
    expect(env.callerCheck).toHaveBeenCalledWith('caller', true);
    expect(env.registry).not.toHaveBeenCalled();
  });

  it.each([
    [{ reason: '  ' }, /reason is required/],
    [{ reason: 1 }, /reason is required/],
    [{ mode: null }, /mode must/],
    [{ target: '/work' }, /target must/],
    [{ target: { kind: 'project', project: { path: '/work' } } }, /target must/],
    [{ action: 'grant.root' }, /listed actions/],
    [{ target: 'action', action_id: ' ' }, /action_id/],
    [{ target: 'action', action_id: 'x'.repeat(201) }, /action_id/],
    [{ target: 'group_project', group_project_id: '../other' }, /group_project_id/],
    [{ target: 'group_project', group_project_id: 'g'.repeat(129) }, /group_project_id/],
    [{ target: 'group_project', group_project_id: 'group' }, /not valid/],
    [{ target: 'group_members' }, /not valid/],
    [{ target: 'created_by_me' }, /only valid/],
    [{ target: 'own_project', action: 'project.add' }, /cannot target/],
    [{ target: 'parent', action: 'agent.message', mode: 'off' }, /fixed/],
    [{ target: 'self', action: 'agent.grant' }, /yourself/],
    [{ target: 'any', action: 'grant.request' }, /only target/],
    [{ target: 'connected', action: 'grant.self.write' }, /only target/],
  ] as const)('rejects invalid or protected input %# before reading settings', async (args, error) => {
    await refused(args, error);
    expect(env.config).not.toHaveBeenCalled();
  });

  it.each([
    ['action.run', 'action', { action_id: ' ' + 'a'.repeat(200) + ' ' }, { kind: 'action', id: 'a'.repeat(200) }],
    ['group_project.read', 'group_project', { group_project_id: 'A-1_' + 'g'.repeat(124) },
      { kind: 'group_project', id: 'A-1_' + 'g'.repeat(124) }],
    ['agent.read', 'group_members', {}, { kind: 'group_members' }],
    ['connection.bootstrap', 'created_by_me', {}, { kind: 'created_by_me' }],
    ['project.add', 'any_project', {}, { kind: 'project', project: 'any' }],
    ['agent.read', 'own_project', {}, { kind: 'project', project: 'own' }],
  ] as const)('resolves %s on %s to the reviewed scope', async (action, target, ids, expected) => {
    expect((await ask({ action, target, ...ids })).isError).toBeUndefined();
    expect(review()).toMatchObject({ action, target: expected, direction: 'raise' });
  });

  it.each(['grant.request', 'grant.self.write'])('refuses when %s is missing even with the other allowed', async action => {
    env.grants.mockReturnValue(permissions('allow').filter(g => g.action !== action));
    await refused({}, /don't have/);
    expect(env.config).not.toHaveBeenCalled();
  });

  it.each(['grant.request', 'grant.self.write'])('cannot raise %s through its own approval flow', async action => {
    env.grants.mockReturnValue(permissions('ask', 'ask'));
    env.inspect.mockResolvedValue({ mode: 'ask' });
    await refused({ action, target: 'self' }, /can't raise/);
  });

  it('fails closed on lost registration, unreadable settings and saved scribe status', async () => {
    env.registry.mockReturnValueOnce(undefined);
    await refused({}, /saved settings/);
    expect(env.config).not.toHaveBeenCalled();
    env.config.mockRejectedValueOnce(new Error('locked'));
    await refused({}, /saved settings/);
    env.config.mockResolvedValueOnce({ scribe: true });
    await refused({}, /observe-only/);
    expect(env.inspect).not.toHaveBeenCalled();
  });

  it.each(['agent.create', 'agent.dispose'])('reserves %s controls for the user for ordinary agents', async action => {
    env.grants.mockReturnValue(permissions('allow'));
    await refused({ action, target: action === 'agent.create' ? 'own_project' : 'my_helpers' }, /only the user/);
  });
});

describe('approval and revision boundaries', () => {
  it('binds the visible review and private answer scope to canonical settings, ignoring caller-supplied authority', async () => {
    env.identity.mockReturnValue({ agentId: 'owner', projectPath: '/saved' });
    env.inspect.mockResolvedValue({ mode: 'ask' });
    const result = await ask({
      agentId: 'victim', projectPath: '/other', expectedGrantRevision: 'fake', beforeMode: 'allow',
      reason: '  ' + 'a'.repeat(501), target_id: 'victim', by: 'user',
    });
    expect(result.content[0].text).toMatch(/Nothing has changed/);
    expect(env.identity).toHaveBeenCalledWith('/work', 'caller');
    expect(env.config).toHaveBeenCalledWith('/saved', 'owner');
    expect(env.inspect).toHaveBeenCalledWith('/saved', 'owner', change);
    expect(review()).toMatchObject({
      action: change.action, target: change.target, beforeMode: 'ask', afterMode: 'allow', direction: 'raise',
    });
    const [row] = listGrantRequests();
    expect(row).toMatchObject({ agentId: 'owner', projectPath: '/saved', agentName: 'OWNER', reason: 'a'.repeat(500),
      actions: [change.action], target: change.target, kind: 'grant', where: 'The app' });
    const key = grantRequestKey(row.requestId)!;
    expect(key).toBe('grant\0owner\0settings.app.write@app');
    expect(takeGrantRequest(row.requestId, true)).toEqual(row);
    expect(takenGrantRequestScope(row.requestId)).toEqual({
      context: 'settings.app.write@app:ask->allow:revision-owner', asks: [{ action: change.action, where: 'The app' }],
      snapshot: { kind: 'grant_change', action: change.action, target: change.target,
        expectedBeforeMode: 'ask', afterMode: 'allow', expectedGrantRevision: 'revision-owner' },
    });
    expect(hasCallApproval(key)).toBe(false);
    finishGrantAnswer(row.requestId);
  });

  it('reuses concurrent identical asks and invalidates a superseded mode or revision', async () => {
    const results = await Promise.all([ask(), ask()]);
    expect(results.filter(r => r.content[0].text?.includes('asked already'))).toHaveLength(1);
    const [first] = listGrantRequests();
    await ask({ mode: 'ask' });
    expect(review()).toMatchObject({ afterMode: 'ask' });
    expect(takeGrantRequest(first.requestId, true)).toBeNull();
    const [second] = listGrantRequests();
    env.revision.mockReturnValue('new');
    await ask({ mode: 'ask' });
    expect(takeGrantRequest(second.requestId, true)).toBeNull();
    expect(listGrantRequests()).toHaveLength(1);
  });

  it('honors the pending quota and drops denied, withdrawn and expired requests from the tool', async () => {
    for (const action_id of ['a', 'b', 'c']) await ask({ action: 'action.run', target: 'action', action_id });
    const full = await ask();
    expect(full.isError).toBe(true);
    expect(full.content[0].text).toMatch(/3 requests waiting/);
    const [denied, cancelled, last] = listGrantRequests();
    expect(takeGrantRequest(denied.requestId, false)).toEqual(denied);
    finishGrantAnswer(denied.requestId);
    withdrawGrantRequest(cancelled.requestId);
    expect(takeGrantRequest(cancelled.requestId, true)).toBeNull();
    vi.advanceTimersByTime(GRANT_REQUEST_TTL_MS - 1);
    expect((await pending()).approvals).toEqual([pendingApprovalRow(last)]);
    vi.advanceTimersByTime(1);
    expect(await pending()).toEqual({ approvals: [] });
    expect(takeGrantRequest(last.requestId, true)).toBeNull();
    expect(env.apply).not.toHaveBeenCalled();
  });

  it('uses the canonical revision for a local automatic change and alerts only after success', async () => {
    env.identity.mockReturnValue({ agentId: 'owner', projectPath: '/saved' });
    env.grants.mockReturnValue(permissions('allow'));
    env.apply.mockRejectedValueOnce(new Error('revision changed'));
    expect(await ask()).toMatchObject({ isError: true, content: [{ text: 'revision changed' }] });
    expect(env.attention).not.toHaveBeenCalled();
    expect(listGrantRequests()).toEqual([]);
    const result = await ask({ reason: '  edit  ' });
    expect(result.content[0].text).toMatch(/active now/);
    expect(env.apply).toHaveBeenLastCalledWith('/saved', 'owner', change, {
      reason: 'edit', expectedBeforeMode: 'off', expectedGrantRevision: 'revision-owner',
    });
    expect(env.attention).toHaveBeenCalledExactlyOnceWith(IPC.APP.AGENT_ATTENTION, 'owner',
      expect.objectContaining({ title: expect.stringContaining('OWNER'), message: expect.stringMatching(/undo/) }));
    expect(listGrantRequests()).toEqual([]);
  });

  it('propagates inspection failure without attempting a write or creating a fallback approval', async () => {
    env.grants.mockReturnValue(permissions('allow'));
    env.inspect.mockRejectedValue(new Error('unreadable grant store'));
    await expect(ask()).rejects.toThrow('unreadable grant store');
    expect(env.apply).not.toHaveBeenCalled();
    expect(listGrantRequests()).toEqual([]);
  });

  it('requires a human when request is Ask even if self-write is Allow', async () => {
    env.grants.mockReturnValue(permissions('allow', 'ask'));
    await ask();
    expect(review()).toMatchObject({ direction: 'raise' });
  });

  it('requires human review of a Dispatcher disposal raise even with both controls allowed', async () => {
    env.dispatcher = true;
    env.grants.mockReturnValue(permissions('allow'));
    await ask({ action: 'agent.dispose', target: 'any' });
    expect(review()).toMatchObject({ direction: 'raise', action: 'agent.dispose' });
  });

  it('permits a local Dispatcher to lower disposal authority without a second approval', async () => {
    env.identity.mockReturnValue({ agentId: 'dispatcher', projectPath: '/dispatcher' });
    env.grants.mockReturnValue(permissions('allow'));
    env.inspect.mockResolvedValue({ mode: 'allow' });
    env.apply.mockResolvedValue({ beforeMode: 'allow', afterMode: 'off', historyEntryId: 'lower' });
    const result = await ask({ action: 'agent.dispose', target: 'any', mode: 'off' });
    expect(result.isError).toBeUndefined();
    expect(env.apply).toHaveBeenCalledWith('/dispatcher', 'dispatcher',
      { action: 'agent.dispose', target: { kind: 'any' }, mode: 'off' },
      expect.objectContaining({ expectedBeforeMode: 'allow' }));
    expect(listGrantRequests()).toEqual([]);
  });

  it.each([
    ['federation scope', () => env.inScope.mockReturnValue(true)],
    ['unknown ancestry', () => env.known.mockReturnValue(false)],
    ['federated turn', () => env.inputs.mockReturnValue([{}])],
    ['local call inputs', () => env.local.mockReturnValue([{}])],
    ['active local work', () => env.active.mockReturnValue(true)],
    ['unreadable ancestry', () => env.local.mockImplementation(() => { throw new Error('offline'); })],
    ['direct wire on caller', () => env.direct.mockImplementation(id => id === 'caller')],
    ['direct wire on canonical agent', () => env.direct.mockImplementation(id => id === 'owner')],
  ] as const)('routes %s to a disclosed human review', async (_case, arrange) => {
    env.grants.mockReturnValue(permissions('allow'));
    env.identity.mockReturnValue({ agentId: 'owner', projectPath: '/work' });
    arrange();
    await ask();
    expect(review()).toMatchObject({ triggeredByRemote: true, direction: 'raise' });
  });
});

describe('effective scope versus an explicit setting', () => {
  // Older service implementations lack row inspection. Exercise the tool's fallback
  // calculation here unless the case explicitly supplies an inspected row.
  beforeEach(() => { env.inspect.mockResolvedValue(undefined); });

  const read = { action: 'connection.read', target: 'self' };
  const connected = { action: 'agent.read', target: 'connected', mode: 'off' };

  it('honors a wider Allow and discloses a wider Ask only when turning a row off', async () => {
    env.inspect.mockResolvedValueOnce({ mode: 'ask', coveredBy: 'any', coveredByLabel: 'All agents' });
    await refused(connected, /wider permission.*All agents/);
    env.inspect.mockResolvedValue({ mode: 'ask', askedByLabel: 'Other scope' });
    await ask(connected);
    expect(review()).toMatchObject({ direction: 'lower', beforeMode: 'ask', afterMode: 'off', widerAskLabel: 'Other scope' });
    await ask({ ...connected, mode: 'allow' });
    expect(review()).not.toHaveProperty('widerAskLabel');
  });

  it('uses only wider grants for the same action when inspection is unavailable', async () => {
    env.grants.mockReturnValue([...permissions(),
      { action: 'agent.read', target: { kind: 'connected' }, mode: 'allow' },
      { action: 'agent.read', target: { kind: 'any' }, mode: 'ask' },
      { action: 'agent.read', target: { kind: 'group_members' }, mode: 'allow' },
      { action: 'agent.message', target: { kind: 'any' }, mode: 'allow' },
    ]);
    await ask(connected);
    expect(review()).toMatchObject({ beforeMode: 'allow', direction: 'lower', widerAskLabel: 'Every agent, project and library' });
  });

  it('inherits a connection read until explicitly pinned, distinguishing omitted mode from allow', async () => {
    env.grants.mockReturnValue([...permissions(), { action: 'connection.manage', target: { kind: 'self' }, mode: 'allow' }]);
    expect((await ask(read)).content[0].text).toMatch(/already have/);
    expect(listGrantRequests()).toEqual([]);
    await ask({ ...read, mode: 'allow' });
    expect(review()).toMatchObject({ direction: 'pin', beforeMode: 'allow', afterMode: 'allow' });
  });

  it('uses the inspected follow flag even when the effective read mode is off', async () => {
    env.inspect.mockResolvedValue({ mode: 'off', followsConnections: true });
    await ask({ ...read, mode: 'off' });
    expect(review()).toMatchObject({ direction: 'pin', beforeMode: 'off', afterMode: 'off' });
  });

  it('does not pin an explicit template read again or narrow a wider explicit Allow', async () => {
    env.saved.mockReturnValueOnce({ changes: [], template: [{ action: 'connection.read', target: { kind: 'any' }, mode: 'allow' }] });
    await refused({ ...read, mode: 'off' }, /wider permission/);
    env.saved.mockReturnValue({ changes: [], template: [{ action: 'connection.read', target: { kind: 'self' }, mode: 'ask' }] });
    expect((await ask({ ...read, mode: 'ask' })).content[0].text).toMatch(/already set/);
    expect(listGrantRequests()).toEqual([]);
  });

  it('pins own connection Ask only while it is still a default', async () => {
    const grant = { action: 'connection.manage', target: { kind: 'self' }, mode: 'ask' } as const;
    const args = { ...grant, target: 'self' };
    env.grants.mockReturnValue([...permissions(), grant]);
    await ask(args);
    expect(review()).toMatchObject({ direction: 'pin' });
    withdrawGrantRequest(listGrantRequests()[0].requestId);
    env.saved.mockReturnValue({ changes: [grant] });
    expect((await ask(args)).content[0].text).toMatch(/already set/);
    expect(listGrantRequests()).toEqual([]);
  });

  it('does not equate messaging connected agents with messaging another machine', async () => {
    env.grants.mockReturnValue([...permissions(), { action: 'agent.message', target: { kind: 'connected' }, mode: 'allow' }]);
    expect((await ask({ action: 'agent.message', target: 'connected' })).content[0].text).toContain('target="remote_dispatcher"');
    expect(listGrantRequests()).toEqual([]);
    await ask({ action: 'agent.message', target: 'remote_dispatcher' });
    expect(review()).toMatchObject({ beforeMode: 'off', target: { kind: 'remote_dispatcher' } });
  });
});

describe('read-only pending approvals', () => {
  const call = { kind: 'call', agentId: 'caller', agentName: 'Scout', projectPath: '/work', where: 'The app',
    toolName: 'edit', reason: 'private', argumentsText: 'private', details: 'private' } as const;
  const prompt = { requestId: 'same', toolName: ' Edit ', createdAt: now - 10, timeoutMs: 11, message: 'private' };

  it('caps display detail, copies action arrays and omits private fields and hidden requests', async () => {
    const detail = 'd'.repeat(500);
    recordGrantRequest('visible', { ...call, actions: [change.action], detail });
    recordGrantRequest('hidden', { ...call, actions: [change.action], projectPath: '/hidden' });
    const [request] = listGrantRequests();
    const row = pendingApprovalRow(request);
    expect(row.actions).not.toBe(request.actions);
    expect(pendingApprovalRow({ ...request, detail: detail + 'x' }).detail).toBe(detail + '…');
    expect(await pending()).toEqual({ approvals: [{
      kind: 'call', requestId: request.requestId, agentName: 'Scout', where: 'The app', toolName: 'edit',
      actions: [change.action], detail, createdAt: iso(now), expiresAt: iso(now + GRANT_REQUEST_TTL_MS),
    }] });
  });

  it('merges grants and live prompts oldest first, deduplicating by agent and excluding questions and mirrors', async () => {
    recordGrantRequest('one', { ...call, actions: [change.action] }, now - 5);
    const runtime = (agentId: string, running: boolean) => ({
      agentId, isRunning: () => running, listPendingPermissions: () => [
        prompt, prompt, { ...prompt, requestId: 'question', toolName: 'AskUserQuestion' },
      ],
    });
    env.chat.mockReturnValue([runtime('chat', true), runtime('gone', false)]);
    env.hasChat.mockImplementation(id => id === 'other-chat');
    env.runtime.mockImplementation(id => ({ isRunning: () => id !== 'stopped' }));
    env.queue.mockReturnValue([
      { ...prompt, agentId: 'chat', requestId: 'mirror' },
      { ...prompt, agentId: 'other-chat' },
      { ...prompt, agentId: 'linked', chatRequestId: 'old' },
      { ...prompt, agentId: 'stopped' },
      { ...prompt, agentId: 'expired', timeoutMs: 10 },
      { ...prompt, agentId: 'terminal', toolName: '  ', createdAt: NaN },
    ]);
    expect((await pending()).approvals).toEqual([
      { kind: 'cli_permission', agentId: 'chat', agentName: 'CHAT', toolName: 'Edit', createdAt: iso(now - 10) },
      pendingApprovalRow(listGrantRequests()[0]),
      { kind: 'cli_permission', agentId: 'terminal', agentName: 'TERMINAL', createdAt: iso(now) },
    ]);
  });

  it('uses controller target and live registry over stale visibility, hiding unknown agents', async () => {
    env.registry.mockImplementation(id => id === 'moved' ? { projectPath: '/hidden' } : undefined);
    env.runtime.mockReturnValue({ isRunning: () => true });
    env.knownAgent.mockImplementation(id => {
      if (id === 'moved') return { projectPath: '/work' };
      if (id === 'unknown') return undefined;
      return { controllerHelper: true, targetProjectPath: id === 'visible' ? '/work' : '/hidden', name: ' Helper ' };
    });
    env.queue.mockReturnValue(['moved', 'unknown', 'visible', 'hidden'].map(agentId => ({ ...prompt, agentId })));
    expect(await pending()).toEqual({ approvals: [
      { kind: 'cli_permission', agentId: 'visible', agentName: 'Helper', toolName: 'Edit', createdAt: iso(now - 10) },
    ] });
  });

  it('filters remote snapshots at the expiry instant and never relays a second machine to a remote caller', async () => {
    const row = { requestId: 'live', kind: 'grant', actions: ['agent.read'], where: 'The app', reason: 'private',
      agent: { name: 'Remote', agentId: 'private' }, detail: 'x'.repeat(501), requestedAt: iso(now - 20), expiresAt: iso(now + 1) };
    const freshness = { ageMs: 100 };
    env.computers.mockReturnValue([
      { machine: 'offline', freshness, data: null },
      { machine: 'online', freshness, data: { grantRequests: [row, { ...row, requestId: 'expired', expiresAt: iso(now) }] } },
    ]);
    expect((await pending()).other_computers).toEqual([
      { machine: 'offline', ageMs: 100, approvals: null },
      { machine: 'online', ageMs: 100, approvals: [{
        requestId: 'live', kind: 'grant', actions: ['agent.read'], where: 'The app', agentName: 'Remote',
        detail: 'x'.repeat(500) + '…', createdAt: iso(now - 20), expiresAt: iso(now + 1),
      }] },
    ]);
    env.remote.mockReturnValue({ machine: 'peer' });
    expect(await pending()).toEqual({ approvals: [] });
    expect(env.computers).toHaveBeenCalledOnce();
  });
});
