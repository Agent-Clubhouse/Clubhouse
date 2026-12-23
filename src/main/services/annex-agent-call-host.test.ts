import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as baseDir from './base-dir';
import type { AgentGrantChanges } from '../../shared/agent-grant-changes';
import type { Project } from '../../shared/types';
import type { Grant } from '../../shared/agent-grants';
import type { ActionRun } from '../../shared/actions';
import type { DeliveryOutboxItem } from './annex-delivery-store';

const mocks = vi.hoisted(() => ({
  projectChanges: undefined as AgentGrantChanges | undefined, projects: [{ id: 'visible', name: 'Visible', path: '/visible' }, { id: 'hidden', name: 'HIDDEN-NAME', path: '/PRIVATE-HIDDEN-PATH' }] as Project[], branch: vi.fn(async () => 'main' as string | null),
  savedDispatcher: false, dispatcherEnabled: true, grants: [] as Grant[], link: true, disabled: [] as string[], disposed: false,
  runtime: undefined as undefined | {
    kind: 'chat'; isRunning: () => boolean; getState: () => 'idle' | 'running';
    readTranscript: ReturnType<typeof vi.fn>; sendMessage: ReturnType<typeof vi.fn>;
  },
  records: new Map<string, ActionRun>(), record: vi.fn(), ready: true,
  settingsRead: vi.fn(async () => ({ targets: [{ model: 'safe-model' }] })),
  permissionHash: 'approved', member: true, peerPending: false, controller: 'controller', controllerEnabled: true, published: true, dispatcherCaller: false, noDirection: false, namesController: true, hostOff: false, observeChanges: undefined as AgentGrantChanges | undefined, configRead: vi.fn(async () => ({ instructions: { text: 'Rules' } })),
}));
vi.mock('./agent-grants-service', () => ({ effectiveAgentGrants: async () => mocks.grants }));
vi.mock('./agent-registry', () => ({ agentRegistry: { get: () => undefined } }));
vi.mock('./agent-config', () => ({
  peekDurableConfigs: async (dir: string) => dir === '/dispatcher' ? (mocks.savedDispatcher ? [{ id: 'saved-controller' }] : []) : [{ id: 'sender' }],
  getDurableConfig: async (_dir: string, id: string) => ({ id, ...(mocks.disposed && { disposedAt: '2026-01-01T00:00:00Z' }) }),
}));
vi.mock('./connection-grants-store', () => {
  const direction = () => mocks.noDirection ? undefined : ({ link: mocks.link ? {} : undefined, disabledTools: mocks.disabled });
  return { getConnectionDirection: direction, connectionAuthority: direction };
});
vi.mock('./dispatcher/dispatcher-service', () => ({ getDispatcherPath: () => '/dispatcher', getDispatcherState: () => ({ enabled: mocks.dispatcherEnabled, path: mocks.dispatcherCaller ? '/dispatcher' : null }), isDispatcherAgentId: () => mocks.dispatcherCaller, isDispatcherChatAgentId: () => false }));
vi.mock('./project-store', () => ({ peekProjects: vi.fn(async () => mocks.projects), peekProjectsChecked: vi.fn(async (_options?: { strict?: boolean }) => ({ projects: mocks.projects, readable: true })), projectRegistryMutationState: () => ({ generation: 0, pending: false }) }));
vi.mock('./agent-runtime', () => ({ getAgentRuntime: () => mocks.runtime }));
vi.mock('./actions', () => ({ actionsReady: () => mocks.ready, recordExternalRun: mocks.record }));
vi.mock('./dispatcher-federation-policy', () => ({ federationMessageDirection: () => mocks.link ? {} : undefined, federationRequestRouter: () => undefined }));
vi.mock('./dispatcher-remote-permissions', () => ({ remoteDispatcherPermissionHash: () => mocks.permissionHash }));
vi.mock('./dispatcher-federation-runtime', () => ({ federatedRequests: () => ({ namesController: () => mocks.namesController }) }));

vi.mock('./annex-agent-calls', () => ({ isNetworkComputer: () => mocks.member }));
vi.mock('./annex-peers', () => ({ listPeers: () => mocks.member ? [{ fingerprint: 'peer', role: 'member', kind: 'desktop', networkPending: mocks.peerPending }] : [] }));
vi.mock('./dispatcher-federation', () => ({ remoteFederationController: () => mocks.published ? ({ enabled: mocks.controllerEnabled, agentId: mocks.controller }) : undefined }));
vi.mock('./agent-config-reader', () => ({ readAgentConfig: mocks.configRead }));
vi.mock('./agent-grants-store', () => ({ getAgentGrantRevision: () => 'fixture-revision', getAgentGrantChanges: (address: string) => address === 'reader@peer' ? mocks.projectChanges : mocks.observeChanges !== undefined ? mocks.observeChanges : mocks.hostOff ? { changes: [{ action: 'agent.read', target: { kind: 'any' }, mode: 'off' }, { action: 'agent.read', target: { kind: 'connected' }, mode: 'off' }] } : undefined }));

vi.mock('./remote-settings-reader', () => ({ readRemoteSettings: mocks.settingsRead }));
vi.mock('./git-service', () => ({ getDefaultBranch: mocks.branch }));
vi.mock('./annex-identity', () => ({ getIdentity: () => ({ fingerprint: 'host' }) }));
vi.mock('./annex-settings', () => ({ peekStatusSettings: () => ({ alias: 'Recipient computer' }) }));
import { callerGrants } from './clubhouse-mcp/grant-check';
import { readHeldAgentIdentity } from './held-agent-identity';
import { peekProjects, peekProjectsChecked } from './project-store';
import { AgentWaitingError } from './agent-runtime/terminal-input-guard';
import { isConfigDispatcher, decideRemoteObserveGrant, readObservedEventsForRemoteCaller, readConfigForRemoteCaller, readProjectsForRemoteCaller, authorizeQueuedAnnexCall, reportAnnexDeliveryFailure } from './annex-agent-call-host';
import { _resetScribeEventCollectorForTesting, readObservedEventsForCaller, registerScribeTargets } from './scribe/event-collector';
import { publishAppEvent } from './app-event-bus';

const item: DeliveryOutboxItem = {
  id: 'call', machine: 'peer', queuedAt: new Date().toISOString(),
  body: { v: 1, callId: 'call', from: { agentId: 'sender', name: 'Sender' }, to: 'receiver', tool: 'send_message', args: { message: 'SECRET_PAYLOAD' } },
};
const notice = {
  callId: 'call', callerId: 'sender', targetId: 'receiver@peer', tool: 'send_message', state: 'expired' as const,
  queuedAt: new Date(Date.now() - 7 * 86400_000).toISOString(), updatedAt: new Date().toISOString(), attempts: 5, reason: 'expired',
};

beforeEach(() => {
  vi.clearAllMocks(); mocks.records.clear(); mocks.runtime = undefined; mocks.ready = true;
  mocks.savedDispatcher = false; mocks.dispatcherEnabled = true;
  mocks.link = true; mocks.disabled = []; mocks.disposed = false;
  mocks.permissionHash = 'approved'; mocks.member = true; mocks.peerPending = false; mocks.controller = 'controller'; mocks.controllerEnabled = true; mocks.published = true; mocks.dispatcherCaller = false; mocks.noDirection = false; mocks.namesController = true; mocks.hostOff = false; mocks.observeChanges = undefined;
  mocks.projects = [{ id: 'visible', name: 'Visible', path: '/visible' }, { id: 'hidden', name: 'HIDDEN-NAME', path: '/PRIVATE-HIDDEN-PATH' }];
  mocks.projectChanges = undefined; mocks.branch.mockResolvedValue('main');
  mocks.grants = [{ action: 'agent.message', target: { kind: 'connected' }, mode: 'allow' }];
  mocks.record.mockImplementation(async (run: ActionRun) => { mocks.records.set(run.id, run); });
});

describe('durable Annex host integration', () => {
  it('reauthorizes held work under its original saved project, with Allow only', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'held-source-policy-'));
    try {
      await fs.mkdir(path.join(root, '.clubhouse'));
      await fs.writeFile(path.join(root, '.clubhouse', 'agents.json'), JSON.stringify([{ id: 'sender', name: 'Sender', createdAt: 'original', worktreePath: root }]));
      mocks.projects = [{ id: 'source', name: 'Source', path: root }];
      const held: DeliveryOutboxItem = { ...item, heldSender: readHeldAgentIdentity(root, 'sender')!, body: { ...item.body, heldMessage: { version: 1, issuedAt: new Date().toISOString() } } };
      expect(await authorizeQueuedAnnexCall(held)).toEqual({ allowed: true });
      mocks.grants[0].mode = 'ask'; expect(await authorizeQueuedAnnexCall(held)).toMatchObject({ allowed: false });
      mocks.grants[0].mode = 'off'; expect(await authorizeQueuedAnnexCall(held)).toMatchObject({ allowed: false });
      mocks.grants[0].mode = 'allow';
      mocks.projects = [{ id: 'other', name: 'Other', path: '/another-project' }];
      expect(await authorizeQueuedAnnexCall(held)).toMatchObject({ allowed: false });
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });
  it('authorizes a saved sleeping Dispatcher while its identity cache is unloaded', async () => {
    mocks.savedDispatcher = true;
    const controller = { ...item, body: { ...item.body, from: { agentId: 'saved-controller', name: 'Controller' } } };
    expect(await authorizeQueuedAnnexCall(controller)).toEqual({ allowed: true });
    mocks.grants = [];
    expect(await authorizeQueuedAnnexCall(controller)).toMatchObject({ allowed: false });
    mocks.grants = [{ action: 'agent.message', target: { kind: 'connected' }, mode: 'allow' }];
    mocks.dispatcherEnabled = false;
    expect(await authorizeQueuedAnnexCall(controller)).toMatchObject({ allowed: false });
    mocks.dispatcherEnabled = true; mocks.disposed = true;
    expect(await authorizeQueuedAnnexCall(controller)).toMatchObject({ allowed: false });
  });
  it('still refuses an unknown sender without saved identity or a disposed sender', async () => {
    expect(await authorizeQueuedAnnexCall({ ...item, body: { ...item.body, from: { agentId: 'unknown', name: 'Unknown' } } })).toMatchObject({ allowed: false });
    mocks.disposed = true;
    expect(await authorizeQueuedAnnexCall(item)).toMatchObject({ allowed: false });
  });
  it('retains an admitted Ask-first remote send across recovery, but never an off or changed grant', async () => {
    const direct = { ...item, remoteDispatcherAuthorization: { policyHash: 'approved' } };
    mocks.grants = [{ action: 'agent.message', target: { kind: 'remote_dispatcher' }, mode: 'ask' }];
    expect(await authorizeQueuedAnnexCall(direct)).toEqual({ allowed: true });
    mocks.permissionHash = 'changed';
    expect(await authorizeQueuedAnnexCall(direct)).toMatchObject({ allowed: false });
    mocks.permissionHash = 'approved'; mocks.grants = [];
    expect(await authorizeQueuedAnnexCall(direct)).toMatchObject({ allowed: false });
    mocks.grants = [{ action: 'agent.message', target: { kind: 'remote_dispatcher' }, mode: 'allow' }]; mocks.link = false;
    expect(await authorizeQueuedAnnexCall(direct)).toMatchObject({ allowed: false });
    mocks.link = true;
    expect(await authorizeQueuedAnnexCall({ ...direct, body: { ...item.body, tool: 'wake_agent' } })).toMatchObject({ allowed: false });
  });
  describe('a receiving Dispatcher that is restarting (#3829)', () => {
    const direct = { ...item, remoteDispatcherAuthorization: { policyHash: 'approved' } };
    beforeEach(() => {
      mocks.grants = [{ action: 'agent.message', target: { kind: 'remote_dispatcher' }, mode: 'allow' }];
      mocks.link = false; mocks.controller = 'receiver';
    });

    it('waits, without refusing, while the member has published no controller', async () => {
      mocks.published = false;
      expect(await authorizeQueuedAnnexCall(direct)).toEqual({ allowed: false, reason: expect.any(String), notReady: true });
    });
    it('waits while the published controller is the target but not yet enabled', async () => {
      mocks.controllerEnabled = false;
      expect(await authorizeQueuedAnnexCall(direct)).toMatchObject({ allowed: false, notReady: true });
    });
    it('delivers once the controller link is published', async () => {
      mocks.controllerEnabled = false;
      expect(await authorizeQueuedAnnexCall(direct)).toMatchObject({ notReady: true });
      mocks.controllerEnabled = true; mocks.link = true;
      expect(await authorizeQueuedAnnexCall(direct)).toEqual({ allowed: true });
    });
    it.each([
      ['a different controller was published', () => { mocks.controller = 'replacement'; mocks.controllerEnabled = false; }],
      ['an enabled controller still has no link', () => { mocks.controllerEnabled = true; }],
      ['the member was removed', () => { mocks.published = false; mocks.member = false; }],
      ['the sender grant was withdrawn', () => { mocks.published = false; mocks.grants = []; }],
      ['the approved sender permission changed', () => { mocks.published = false; mocks.permissionHash = 'changed'; }],
      ['the tool is not a message', () => { mocks.published = false; }],
    ])('stays final when %s', async (name, change) => {
      change();
      const queued = name === 'the tool is not a message' ? { ...direct, body: { ...direct.body, tool: 'wake_agent' } } : direct;
      const answer = await authorizeQueuedAnnexCall(queued);
      expect(answer).toMatchObject({ allowed: false });
      expect(answer).not.toHaveProperty('notReady');
    });
  });
  describe('this Dispatcher\'s controller link to a restarting member (#3829)', () => {
    beforeEach(() => { mocks.dispatcherCaller = true; mocks.noDirection = true; mocks.published = false; mocks.dispatcherEnabled = true; });
    const handOff = { ...item, body: { ...item.body, tool: 'hand_off_request' } };
    it('waits while the member has published no controller', async () => {
      mocks.dispatcherEnabled = true;
      expect(await authorizeQueuedAnnexCall(handOff)).toMatchObject({ allowed: false, notReady: true });
    });
    it.each([
      ['the member published a controller (another one, or the link is gone)', () => { mocks.published = true; }],
      ['the member was removed', () => { mocks.member = false; }],
      ['the sender is not this Dispatcher', () => { mocks.dispatcherCaller = false; }],
      ['the sender grant was withdrawn', () => { mocks.grants = []; }],
      ['the item is not addressed to that member\'s controller', () => { mocks.namesController = false; }],
    ])('stays final when %s', async (_name, change) => {
      change();
      const answer = await authorizeQueuedAnnexCall(handOff);
      expect(answer).toMatchObject({ allowed: false });
      expect(answer).not.toHaveProperty('notReady');
    });
  });
  it('uses a sleeping sender saved permissions and rechecks removed links/tools and Ask-first grants', async () => {
    expect(await authorizeQueuedAnnexCall(item)).toEqual({ allowed: true });
    mocks.link = false;
    expect(await authorizeQueuedAnnexCall(item)).toMatchObject({ allowed: false });
    mocks.link = true; mocks.disabled = ['send_message'];
    expect(await authorizeQueuedAnnexCall(item)).toMatchObject({ allowed: false });
    mocks.disabled = []; mocks.grants[0].mode = 'ask';
    expect(await authorizeQueuedAnnexCall(item)).toMatchObject({ allowed: false });
    mocks.grants = [];
    expect(await authorizeQueuedAnnexCall(item)).toMatchObject({ allowed: false });
  });

  it('records one deterministic, sender-owned terminal receipt and leaves sleeping notices pending', async () => {
    expect(await reportAnnexDeliveryFailure(notice)).toBe(false);
    expect(await reportAnnexDeliveryFailure(notice)).toBe(false);
    expect(mocks.records.size).toBe(1);
    expect(mocks.records.get('annex-delivery:call')).toMatchObject({
      externalSource: 'annex_delivery', owner: { kind: 'agent', agentId: 'sender' }, outcome: 'expired',
      startedAt: Date.parse(notice.updatedAt), steps: [{ agentId: 'receiver@peer', outcome: 'failed' }],
    });
    expect(JSON.stringify([...mocks.records.values()])).not.toContain('SECRET_PAYLOAD');
    await reportAnnexDeliveryFailure({ ...notice, reason: 'SECRET_REMOTE_ERROR' });
    expect(JSON.stringify([...mocks.records.values()])).not.toContain('SECRET_REMOTE_ERROR');
  });

  it('records an actionable sleeping refusal for an offline delivery without exposing remote text', async () => {
    await reportAnnexDeliveryFailure({ ...notice, state: 'refused', reason: 'target_sleeping' });
    const record = JSON.stringify(mocks.records.get('annex-delivery:call'));
    expect(record).toContain('recipient is sleeping. Wake it first, then send new work');
    expect(record).toContain('This delivery will not retry');
    expect(record).not.toContain('SECRET_PAYLOAD');
  });

  it('leaves the notice pending, without an error, while its sender waits for an answer', async () => {
    const sendMessage = vi.fn(async () => { throw new AgentWaitingError('sender'); });
    mocks.runtime = { agentId: 'sender', kind: 'pty', isRunning: () => true, getState: () => 'idle', sendMessage } as never;
    expect(await reportAnnexDeliveryFailure(notice)).toBe(false);
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it('records why a recipient that waits for an answer took nothing', async () => {
    await reportAnnexDeliveryFailure({ ...notice, state: 'refused', reason: 'target_waiting_for_answer' });
    const record = JSON.stringify(mocks.records.get('annex-delivery:call'));
    expect(record).toContain('waiting for an answer in its terminal. Send new work once someone has answered it there');
    expect(record).toContain('This delivery will not retry');
  });

  it.each(['stopping', 'ordinary'] as const)('propagates notice send errors: %s', async mode => {
    const error = mode === 'stopping' ? Object.assign(new Error('stopping'), { code: 'agent_stopping' }) : new Error('ordinary');
    mocks.runtime = { kind: 'chat', isRunning: () => true, getState: () => 'idle',
      readTranscript: vi.fn(async () => ({ events: [] })),
      sendMessage: vi.fn(async () => { throw error; }),
    };
    await expect(reportAnnexDeliveryFailure(notice)).rejects.toBe(error);
  });

  it('does not re-inject a native notice already persisted under its correlation after a restart', async () => {
    mocks.runtime = {
      kind: 'chat', isRunning: () => true, getState: () => 'idle',
      readTranscript: vi.fn(async () => ({ events: [] })),
      sendMessage: vi.fn(async () => ({ delivery: 'prompt' })),
    };
    expect(await reportAnnexDeliveryFailure(notice)).toBe(true);
    expect(mocks.runtime.sendMessage).toHaveBeenCalledWith(expect.stringContaining('delivery_id=call'), expect.objectContaining({ clientCommandId: 'annex-delivery:call' }));
    mocks.runtime.readTranscript.mockResolvedValue({ events: [{ type: 'user_message', data: { clientCommandId: 'annex-delivery:call' } }] });
    expect(await reportAnnexDeliveryFailure(notice)).toBe(true);
    expect(mocks.runtime.sendMessage).toHaveBeenCalledTimes(1);
    expect(mocks.records.size).toBe(1);
  });

  it('keeps a raced queued notice pending without resending until its dispatch receipt is persisted', async () => {
    mocks.runtime = {
      kind: 'chat', isRunning: () => true, getState: () => 'idle',
      readTranscript: vi.fn(async () => ({ events: [] })),
      sendMessage: vi.fn(async () => ({ delivery: 'queued' })),
    };
    expect(await reportAnnexDeliveryFailure(notice)).toBe(false);
    const message = { type: 'user_message', data: { clientCommandId: 'annex-delivery:call', messageId: 'notice-1', delivery: 'queued' } };
    mocks.runtime.readTranscript.mockResolvedValue({ events: [message] });
    expect(await reportAnnexDeliveryFailure(notice)).toBe(false);
    expect(mocks.runtime.sendMessage).toHaveBeenCalledTimes(1);
    mocks.runtime.readTranscript.mockResolvedValue({ events: [message, { type: 'queue_state', data: { transition: { messageIds: ['notice-1'], status: 'delivered' } } }] });
    expect(await reportAnnexDeliveryFailure(notice)).toBe(true);
    expect(mocks.runtime.sendMessage).toHaveBeenCalledTimes(1);
  });
});

describe('remote configuration host grants', () => {
  it('reads a connected ordinary target under the host agent.read grant', async () => {
    expect((await readConfigForRemoteCaller('peer', 'sender', 'receiver')).isError).toBeFalsy();
    expect(mocks.configRead).toHaveBeenCalledWith('receiver');
  });
  it('allows only the authenticated member controller to read without a connection', async () => {
    mocks.link = false;
    expect((await readConfigForRemoteCaller('peer', 'controller', 'receiver')).isError).toBeFalsy();
    expect((await readConfigForRemoteCaller('peer', 'sender', 'receiver')).isError).toBe(true);
    mocks.controller = 'replacement';
    expect(isConfigDispatcher('peer', 'controller')).toBe(false);
    expect((await readConfigForRemoteCaller('peer', 'controller', 'receiver')).isError).toBe(true);
  });
  it('honors host saved Off for an ordinary agent and the unconnected controller', async () => {
    mocks.hostOff = true;
    expect((await readConfigForRemoteCaller('peer', 'sender', 'receiver')).isError).toBe(true);
    mocks.link = false;
    expect((await readConfigForRemoteCaller('peer', 'controller', 'receiver')).isError).toBe(true);
    expect(mocks.configRead).not.toHaveBeenCalled();
  });
  it('rejects a non-member and rechecks revocation before returning content', async () => {
    mocks.member = false;
    expect((await readConfigForRemoteCaller('peer', 'controller', 'receiver')).isError).toBe(true);
    mocks.member = true;
    mocks.configRead.mockImplementationOnce(async () => { mocks.member = false; return { instructions: { text: 'Private' } }; });
    expect((await readConfigForRemoteCaller('peer', 'controller', 'receiver')).isError).toBe(true);
  });
});

describe('remote settings host grants (#3656)', () => {
  it.each(['read_settings', 'list_settings'] as const)('refuses an ordinary connected member agent for %s', async (tool) => {
    const result = await readConfigForRemoteCaller('peer', 'sender', 'receiver', tool, tool === 'read_settings' ? { select: ['agent.cli.model'] } : {});
    expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('Only a Dispatcher can read another agent') }] });
    expect(mocks.settingsRead).not.toHaveBeenCalled();
  });

  it('rechecks the authenticated Dispatcher identity before returning settings', async () => {
    mocks.settingsRead.mockImplementationOnce(async () => { mocks.controller = 'replacement'; return { targets: [{ model: 'PRIVATE' }] }; });
    const result = await readConfigForRemoteCaller('peer', 'controller', 'receiver', 'read_settings', { select: ['agent.cli.model'] });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain('PRIVATE');
  });

  it.each(['read_settings', 'list_settings'] as const)('lets the host agent.read grant decide %s', async (tool) => {
    const args = tool === 'read_settings' ? { select: ['agent.cli.model'] } : {};
    expect((await readConfigForRemoteCaller('peer', 'controller', 'receiver', tool, args)).isError).toBeFalsy();
    expect(mocks.settingsRead).toHaveBeenCalledWith('receiver', tool, args);
    mocks.settingsRead.mockClear(); mocks.hostOff = true;
    expect((await readConfigForRemoteCaller('peer', 'controller', 'receiver', tool, args)).isError).toBe(true);
    expect(mocks.settingsRead).not.toHaveBeenCalled();
    mocks.hostOff = false; mocks.disabled = [tool];
    expect((await readConfigForRemoteCaller('peer', 'controller', 'receiver', tool, args)).isError).toBe(true);
  });

  it('rechecks host revocation before returning any settings bytes', async () => {
    mocks.settingsRead.mockImplementationOnce(async () => { mocks.hostOff = true; return { targets: [{ model: 'PRIVATE' }] }; });
    const result = await readConfigForRemoteCaller('peer', 'controller', 'receiver', 'read_settings', { select: ['agent.cli.model'] });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain('PRIVATE');
  });
});

describe('recipient project-read catalog under the actual foreign principal defaults', () => {
  const read = async (current: () => void = () => {}) => (await readProjectsForRemoteCaller('peer', 'reader', current)).result;
  const pathGrant = (path: string, mode: 'allow' | 'off' | 'ask') => ({ action: 'project.read' as const, target: { kind: 'project' as const, project: { path } }, mode });
  const body = async () => JSON.parse(((await read()).content[0] as { text: string }).text);
  it('has no inferred foreign project.read ANY default and returns only an aggregate hidden count', async () => {
    expect(callerGrants('reader@peer').filter(grant => grant.action === 'project.read')).toEqual([
      expect.objectContaining({ target: { kind: 'project', project: 'own' }, mode: 'allow' }),
    ]);
    const result = await body();
    expect(result).toMatchObject({ projects: [], hiddenCount: 2, access: { denied: true, askFirst: false, approvalRequested: false } });
    expect(JSON.stringify(result)).not.toMatch(/HIDDEN|PRIVATE|visible/);
    expect(mocks.branch).not.toHaveBeenCalled();
  });
  it('does not promote an explicit recipient agent.read grant to project.read', async () => {
    mocks.projectChanges = { changes: [{ action: 'agent.read', target: { kind: 'any' }, mode: 'allow' }] };
    expect(await body()).toMatchObject({ projects: [], hiddenCount: 2, access: { denied: true, askFirst: false, approvalRequested: false } });
    expect(mocks.branch).not.toHaveBeenCalled();
  });
  it('returns exactly allowed registered paths with machine/age and no foreign-home markers', async () => {
    mocks.projectChanges = { changes: [pathGrant('/visible', 'allow')] };
    const result = await body();
    expect(result).toEqual({ machine: { fingerprint: 'host', name: 'Recipient computer' }, observedAt: expect.any(String),
      projects: [{ id: 'visible', name: 'Visible', path: '/visible', defaultBranch: 'main' }], hiddenCount: 1,
      access: { denied: true, askFirst: false, approvalRequested: false } });
    expect(Number.isFinite(Date.parse(result.observedAt))).toBe(true);
    expect(result.projects[0]).not.toHaveProperty('yours'); expect(result.projects[0]).not.toHaveProperty('sameRepository');
    expect(JSON.stringify(result)).not.toMatch(/HIDDEN|PRIVATE/);
    expect(mocks.branch).toHaveBeenCalledExactlyOnceWith('/visible');
  });
  it('distinguishes Ask from denial while creating no fabricated approval request or target details', async () => {
    mocks.projectChanges = { changes: [pathGrant('/visible', 'ask'), pathGrant('/PRIVATE-HIDDEN-PATH', 'off')] };
    const result = await body();
    expect(result).toMatchObject({ projects: [], hiddenCount: 2, access: { denied: true, askFirst: true, approvalRequested: false } });
    expect(JSON.stringify(result)).not.toMatch(/HIDDEN|PRIVATE|visible|requestId/);
    expect(mocks.branch).not.toHaveBeenCalled();
  });
  it.each(['authority', 'grant', 'registration'])('discards every project byte when original %s retires during metadata I/O', async change => {
    mocks.projectChanges = { changes: [pathGrant('/visible', 'allow')] };
    let allowed = true;
    mocks.branch.mockImplementationOnce(async () => {
      if (change === 'authority') allowed = false;
      if (change === 'grant') mocks.projectChanges = { changes: [pathGrant('/visible', 'off')] };
      if (change === 'registration') mocks.projects = [{ id: 'replacement', name: 'Replacement', path: '/moved' }];
      return 'main';
    });
    const result = await read(() => { if (!allowed) throw new Error('retired'); });
    expect(result.isError).toBe(true); expect(JSON.stringify(result)).not.toMatch(/Visible|visible|PRIVATE|moved/);
  });
  it('rechecks authority after registration discovery and never probes metadata for a denied row', async () => {
    const peek = vi.mocked(peekProjectsChecked);
    peek.mockImplementationOnce(async () => { mocks.member = false; return { projects: mocks.projects, readable: true }; });
    expect((await read(() => { if (!mocks.member) throw new Error('retired'); })).isError).toBe(true);
    expect(mocks.branch).not.toHaveBeenCalled();
  });
});

describe('recipient catalog with actual strict primary reader and temporary registry state', () => {
  const privateRow = { id: 'REMOVED-PRIVATE-ID', name: 'REMOVED-PRIVATE-NAME', path: '/visible' };
  const read = async () => (await readProjectsForRemoteCaller('peer', 'reader', () => {})).result;
  it.each(['torn-primary', 'directory-primary', 'backup-only', 'both-torn'])('rejects initial %s without metadata probes or backup content', async mode => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'recipient-catalog-primary-'));
    vi.spyOn(baseDir, 'getBaseDirPath').mockReturnValue(dir);
    const actual = await vi.importActual<typeof import('./project-store')>('./project-store');
    vi.mocked(peekProjects).mockImplementation(() => actual.peekProjects());
    vi.mocked(peekProjectsChecked).mockImplementation(options => actual.peekProjectsChecked(options));
    mocks.projectChanges = { changes: [{ action: 'project.read', target: { kind: 'project', project: { path: '/visible' } }, mode: 'allow' }] };
    try {
      await fs.writeFile(path.join(dir, 'projects.json.bak'), mode === 'both-torn' ? '{broken-backup' : JSON.stringify([privateRow]));
      if (mode === 'directory-primary') await fs.mkdir(path.join(dir, 'projects.json'));
      else if (mode !== 'backup-only') await fs.writeFile(path.join(dir, 'projects.json'), '{broken-primary');
      const before = await fs.readdir(dir);
      const result = await read();
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toMatch(/REMOVED-PRIVATE|visible|"projects"/);
      expect(mocks.branch).not.toHaveBeenCalled();
      expect(await fs.readdir(dir)).toEqual(before);
      expect(await fs.readFile(path.join(dir, 'projects.json.bak'), 'utf8')).toBe(mode === 'both-torn' ? '{broken-backup' : JSON.stringify([privateRow]));
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  });
  it.each(['removed-primary-with-stale-backup', 'unreadable-primary-and-backup'])('rejects final %s instead of disclosing the originally authorized row', async mode => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'recipient-catalog-final-'));
    vi.spyOn(baseDir, 'getBaseDirPath').mockReturnValue(dir);
    const actual = await vi.importActual<typeof import('./project-store')>('./project-store');
    vi.mocked(peekProjects).mockImplementation(() => actual.peekProjects());
    vi.mocked(peekProjectsChecked).mockImplementation(options => actual.peekProjectsChecked(options));
    mocks.projectChanges = { changes: [{ action: 'project.read', target: { kind: 'project', project: { path: '/visible' } }, mode: 'allow' }] };
    try {
      await fs.writeFile(path.join(dir, 'projects.json'), JSON.stringify([privateRow]));
      await fs.writeFile(path.join(dir, 'projects.json.bak'), JSON.stringify([privateRow]));
      mocks.branch.mockImplementationOnce(async () => {
        await fs.rm(path.join(dir, 'projects.json')); // Only this disposable fixture registry.
        if (mode === 'unreadable-primary-and-backup') {
          await fs.mkdir(path.join(dir, 'projects.json'));
          await fs.writeFile(path.join(dir, 'projects.json.bak'), '{broken-backup');
        }
        return 'main';
      });
      const result = await read();
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toMatch(/REMOVED-PRIVATE|visible|"projects"/);
      expect(mocks.branch).toHaveBeenCalledOnce();
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  });
});

describe('cross-computer host agent.observe grant checks (#4750)', () => {
  const targetAgent = { kind: 'agent' as const, agentId: 'receiver', projectPath: '/visible' };

  it('allows an authenticated remote federated Dispatcher by default and respects host saved Ask/Off overrides', () => {
    expect(decideRemoteObserveGrant('peer', 'controller', targetAgent).outcome).toBe('allow');
    expect(decideRemoteObserveGrant('peer', 'controller', { kind: 'app' }).outcome).toBe('allow');
    mocks.observeChanges = { changes: [{ action: 'agent.observe', target: { kind: 'any' }, mode: 'ask' }] };
    expect(decideRemoteObserveGrant('peer', 'controller', targetAgent).outcome).toBe('ask');
    mocks.observeChanges = { changes: [{ action: 'agent.observe', target: { kind: 'any' }, mode: 'off' }] };
    expect(decideRemoteObserveGrant('peer', 'controller', targetAgent)).toEqual({ outcome: 'refuse', reason: 'no_grant' });
  });

  it('defaults ordinary remote callers to refuse, enforces host-saved target scopes, and ignores spoofed connected relations', () => {
    expect(decideRemoteObserveGrant('peer', 'sender', targetAgent)).toEqual({ outcome: 'refuse', reason: 'no_grant' });
    mocks.observeChanges = { changes: [{ action: 'agent.observe', target: { kind: 'connected' }, mode: 'allow' }] };
    expect(decideRemoteObserveGrant('peer', 'sender', targetAgent).outcome).toBe('allow');
    // Without a real host connection, caller-supplied relations: ['connected'] must not grant access.
    mocks.link = false;
    expect(decideRemoteObserveGrant('peer', 'sender', { ...targetAgent, relations: ['connected'] })).toEqual({ outcome: 'refuse', reason: 'no_grant' });
    // Project-scoped grant matches only that project.
    mocks.observeChanges = { changes: [{ action: 'agent.observe', target: { kind: 'project', project: { path: '/visible' } }, mode: 'allow' }] };
    expect(decideRemoteObserveGrant('peer', 'sender', targetAgent).outcome).toBe('allow');
    expect(decideRemoteObserveGrant('peer', 'sender', { kind: 'agent', agentId: 'other', projectPath: '/other' })).toEqual({ outcome: 'refuse', reason: 'no_grant' });
  });

  it('refuses unpaired, revoked, or pending peers even when saved host grants exist', () => {
    mocks.observeChanges = { changes: [{ action: 'agent.observe', target: { kind: 'any' }, mode: 'allow' }] };
    // Revoked / unpaired machine
    mocks.member = false;
    expect(decideRemoteObserveGrant('peer', 'controller', targetAgent)).toEqual({ outcome: 'refuse', reason: 'no_grant' });
    expect(decideRemoteObserveGrant('peer', 'sender', { kind: 'app' })).toEqual({ outcome: 'refuse', reason: 'no_grant' });
    // Pending network membership
    mocks.member = true;
    mocks.peerPending = true;
    expect(decideRemoteObserveGrant('peer', 'controller', targetAgent)).toEqual({ outcome: 'refuse', reason: 'no_grant' });
    expect(decideRemoteObserveGrant('peer', 'sender', { kind: 'app' })).toEqual({ outcome: 'refuse', reason: 'no_grant' });
  });

  it('readObservedEventsForRemoteCaller enforces agent.observe parity with local readObservedEventsForCaller (read-only, no remote-only gates)', () => {
    try {
      registerScribeTargets('host-obs-test', [{ kind: 'agent', agentId: 'receiver' }]);
      publishAppEvent({ type: 'agent.awake', agentId: 'receiver', at: 1000 });
      publishAppEvent({ type: 'turn.ended', agentId: 'receiver', via: 'chat', outcome: 'completed', at: 2000 });

      const remoteRes = readObservedEventsForRemoteCaller('peer', 'controller', targetAgent, { agentId: 'receiver' });
      const localRes = readObservedEventsForCaller('controller', targetAgent, { agentId: 'receiver', isDispatcher: true });
      expect(remoteRes.isError).toBeUndefined();
      expect(localRes.isError).toBeUndefined();
      expect(JSON.parse(remoteRes.content[0].text)).toEqual(JSON.parse(localRes.content[0].text));
      expect(JSON.parse(remoteRes.content[0].text).events.map((e: { type: string }) => e.type)).toEqual(['agent.awake', 'turn.ended']);

      // Unconnected ordinary remote caller with no grant is refused identically to local.
      const deniedRemote = readObservedEventsForRemoteCaller('peer', 'sender', targetAgent, { agentId: 'receiver' });
      expect(deniedRemote.isError).toBe(true);
      expect(deniedRemote.content[0].text).not.toContain('turn.ended');

      // Revoked peer is refused even if saved host grants allow.
      mocks.observeChanges = { changes: [{ action: 'agent.observe', target: { kind: 'any' }, mode: 'allow' }] };
      mocks.member = false;
      const revoked = readObservedEventsForRemoteCaller('peer', 'controller', targetAgent, { agentId: 'receiver' });
      expect(revoked.isError).toBe(true);
    } finally {
      _resetScribeEventCollectorForTesting();
    }
  });
});
