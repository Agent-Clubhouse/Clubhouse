import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as baseDir from './base-dir';
import type { AgentGrantChanges } from '../../shared/agent-grant-changes';
import type { Project } from '../../shared/types';
import type { Grant } from '../../shared/agent-grants';
import type { ActionRun } from '../../shared/actions';
import type { DeliveryOutboxItem } from './annex-delivery-store';
import type { RemoteGrantInput, RemoteGrantOutcome } from './remote-grant-approval';

const mocks = vi.hoisted(() => ({
  projectChanges: undefined as AgentGrantChanges | undefined,
  projects: [{ id: 'visible', name: 'Visible', path: '/visible' }, { id: 'hidden', name: 'HIDDEN-NAME', path: '/PRIVATE-HIDDEN-PATH' }] as Project[],
  projectsReadable: true,
  branch: vi.fn(async () => 'main' as string | null),
  savedDispatcher: false,
  dispatcherEnabled: true,
  dispatcherPath: '/dispatcher' as string | null,
  dispatcherChat: false,
  dispatcherAgents: undefined as undefined | Array<{ id: string; disposedAt?: string }>,
  projectAgents: [{ id: 'sender' }] as Array<{ id: string; disposedAt?: string }>,
  registryEntry: undefined as undefined | { projectPath: string },
  configMissing: false,
  parentAgentId: undefined as string | undefined,
  grants: [] as Grant[],
  effectiveGrantsHook: undefined as undefined | (() => void | Promise<void>),
  link: true,
  cardLink: false,
  agentLinks: [] as Array<{ from: string; to: string }>,
  disabled: [] as string[],
  disposed: false,
  runtime: undefined as undefined | {
    kind: 'chat' | 'pty';
    isRunning: () => boolean;
    getState: () => 'idle' | 'running';
    hasPendingWork?: () => boolean;
    readTranscript?: ReturnType<typeof vi.fn>;
    sendMessage: ReturnType<typeof vi.fn>;
  },
  records: new Map<string, ActionRun>(),
  record: vi.fn(),
  ready: true,
  settingsRead: vi.fn(async () => ({ targets: [{ model: 'safe-model' }] })),
  permissionHash: 'approved',
  member: true,
  controller: 'controller',
  controllerEnabled: true,
  published: true,
  dispatcherCaller: false,
  noDirection: false,
  namesController: true,
  hostOff: false,
  hostConnectedOnly: false,
  grantRevision: 'fixture-revision',
  hostIdentity: { fingerprint: 'host' } as { fingerprint: string } | undefined,
  alias: 'Recipient computer' as string | undefined,
  registryMutation: { generation: 0, pending: false },
  witnessCurrent: true,
  heldApprovalMatches: vi.fn((_item: unknown, _policy: unknown) => true),
  authorizeRemoteGrant: vi.fn<(input: RemoteGrantInput) => Promise<RemoteGrantOutcome>>(async () => ({ status: 'refused', code: 'grant_denied', reason: 'denied' })),
  configRead: vi.fn(async () => ({ instructions: { text: 'Rules' } })),
}));
vi.mock('./agent-grants-service', () => ({
  effectiveAgentGrants: async () => {
    await mocks.effectiveGrantsHook?.();
    return mocks.grants;
  },
}));
vi.mock('./agent-registry', () => ({ agentRegistry: { get: () => mocks.registryEntry } }));
vi.mock('./agent-config', () => ({
  peekDurableConfigs: async (dir: string) => dir === '/dispatcher'
    ? (mocks.dispatcherAgents ?? (mocks.savedDispatcher ? [{ id: 'saved-controller' }] : []))
    : mocks.projectAgents,
  getDurableConfig: async (_dir: string, id: string) => mocks.configMissing ? undefined : ({
    id,
    ...(mocks.disposed && { disposedAt: '2026-01-01T00:00:00Z' }),
    ...(mocks.parentAgentId && { parentAgentId: mocks.parentAgentId }),
  }),
}));
vi.mock('./connection-grants-store', () => {
  const direction = () => mocks.noDirection ? undefined : ({
    link: mocks.link ? {} : undefined,
    cardLink: mocks.cardLink ? {} : undefined,
    agentLinks: mocks.agentLinks,
    disabledTools: mocks.disabled,
  });
  return { getConnectionDirection: direction, connectionAuthority: direction };
});
vi.mock('./dispatcher/dispatcher-service', () => ({
  getDispatcherPath: () => '/dispatcher',
  getDispatcherState: () => ({ enabled: mocks.dispatcherEnabled, path: mocks.dispatcherCaller ? mocks.dispatcherPath : null }),
  isDispatcherAgentId: () => mocks.dispatcherCaller,
  isDispatcherChatAgentId: () => mocks.dispatcherChat,
}));
vi.mock('./project-store', () => ({
  peekProjects: vi.fn(async () => mocks.projects),
  peekProjectsChecked: vi.fn(async (_options?: { strict?: boolean }) => ({ projects: mocks.projects, readable: mocks.projectsReadable })),
  projectRegistryMutationState: () => mocks.registryMutation,
}));
vi.mock('./agent-runtime', () => ({ getAgentRuntime: () => mocks.runtime }));
vi.mock('./actions', () => ({ actionsReady: () => mocks.ready, recordExternalRun: mocks.record }));
vi.mock('./dispatcher-federation-policy', () => ({ federationMessageDirection: () => mocks.link ? {} : undefined, federationRequestRouter: () => undefined }));
vi.mock('./dispatcher-remote-permissions', () => ({ remoteDispatcherPermissionHash: () => mocks.permissionHash }));
vi.mock('./dispatcher-federation-runtime', () => ({ federatedRequests: () => ({ namesController: () => mocks.namesController }) }));
vi.mock('./held-message-approval', () => ({ heldMessageApprovalMatches: (item: unknown, policy: unknown) => mocks.heldApprovalMatches(item, policy) }));
vi.mock('./remote-grant-approval', () => ({ authorizeRemoteGrant: (input: RemoteGrantInput) => mocks.authorizeRemoteGrant(input) }));
vi.mock('./read-only-agent-target-witness', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./read-only-agent-target-witness')>();
  return {
    ...actual,
    captureReadOnlyProjectWitness: () => ({ current: () => mocks.witnessCurrent }),
  };
});

vi.mock('./annex-agent-calls', () => ({ isNetworkComputer: () => mocks.member }));
vi.mock('./annex-peers', () => ({ listPeers: () => mocks.member ? [{ fingerprint: 'peer', role: 'member', kind: 'desktop' }] : [] }));
vi.mock('./dispatcher-federation', () => ({ remoteFederationController: () => mocks.published ? ({ enabled: mocks.controllerEnabled, agentId: mocks.controller }) : undefined }));
vi.mock('./agent-config-reader', () => ({ readAgentConfig: mocks.configRead }));
vi.mock('./agent-grants-store', () => ({
  getAgentGrantRevision: () => mocks.grantRevision,
  getAgentGrantChanges: (address: string) => {
    if (address === 'reader@peer') return mocks.projectChanges;
    if (mocks.hostOff) return { changes: [{ action: 'agent.read', target: { kind: 'any' }, mode: 'off' }, { action: 'agent.read', target: { kind: 'connected' }, mode: 'off' }] };
    if (mocks.hostConnectedOnly) return { changes: [{ action: 'agent.read', target: { kind: 'any' }, mode: 'off' }, { action: 'agent.read', target: { kind: 'connected' }, mode: 'allow' }] };
    return undefined;
  },
}));

vi.mock('./remote-settings-reader', () => ({ readRemoteSettings: mocks.settingsRead }));
vi.mock('./git-service', () => ({ getDefaultBranch: mocks.branch }));
vi.mock('./annex-identity', () => ({ getIdentity: () => mocks.hostIdentity }));
vi.mock('./annex-settings', () => ({ peekStatusSettings: () => (mocks.alias === undefined ? {} : { alias: mocks.alias }) }));
import { callerGrants } from './clubhouse-mcp/grant-check';
import { readHeldAgentIdentity } from './held-agent-identity';
import { peekProjects, peekProjectsChecked } from './project-store';
import { AgentWaitingError } from './agent-runtime/terminal-input-guard';
import { isConfigDispatcher, readConfigForRemoteCaller, readProjectsForRemoteCaller, authorizeQueuedAnnexCall, reportAnnexDeliveryFailure } from './annex-agent-call-host';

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
  mocks.savedDispatcher = false; mocks.dispatcherEnabled = true; mocks.dispatcherPath = '/dispatcher'; mocks.dispatcherChat = false;
  mocks.dispatcherAgents = undefined; mocks.projectAgents = [{ id: 'sender' }]; mocks.registryEntry = undefined;
  mocks.configMissing = false; mocks.parentAgentId = undefined; mocks.effectiveGrantsHook = undefined;
  mocks.link = true; mocks.cardLink = false; mocks.agentLinks = []; mocks.disabled = []; mocks.disposed = false;
  mocks.permissionHash = 'approved'; mocks.member = true; mocks.controller = 'controller'; mocks.controllerEnabled = true;
  mocks.published = true; mocks.dispatcherCaller = false; mocks.noDirection = false; mocks.namesController = true;
  mocks.hostOff = false; mocks.hostConnectedOnly = false;
  mocks.grantRevision = 'fixture-revision'; mocks.hostIdentity = { fingerprint: 'host' }; mocks.alias = 'Recipient computer';
  mocks.registryMutation = { generation: 0, pending: false }; mocks.witnessCurrent = true;
  mocks.projects = [{ id: 'visible', name: 'Visible', path: '/visible' }, { id: 'hidden', name: 'HIDDEN-NAME', path: '/PRIVATE-HIDDEN-PATH' }];
  mocks.projectsReadable = true;
  mocks.projectChanges = undefined;
  mocks.branch.mockReset().mockResolvedValue('main');
  mocks.configRead.mockReset().mockResolvedValue({ instructions: { text: 'Rules' } });
  mocks.settingsRead.mockReset().mockResolvedValue({ targets: [{ model: 'safe-model' }] });
  mocks.heldApprovalMatches.mockReset().mockReturnValue(true);
  mocks.authorizeRemoteGrant.mockReset().mockResolvedValue({ status: 'refused', code: 'grant_denied', reason: 'denied' });
  mocks.grants = [{ action: 'agent.message', target: { kind: 'connected' }, mode: 'allow' }];
  mocks.record.mockReset().mockImplementation(async (run: ActionRun) => { mocks.records.set(run.id, run); });
  vi.mocked(peekProjects).mockImplementation(async () => mocks.projects);
  vi.mocked(peekProjectsChecked).mockImplementation(async () => ({ projects: mocks.projects, readable: mocks.projectsReadable }));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('durable Annex host integration', () => {
  it('reauthorizes held work under its original saved project, with Allow only, and rechecks sender identity before and after grants', async () => {
    const root = fsSync.realpathSync.native(await fs.mkdtemp(path.join(os.tmpdir(), 'held-source-policy-')));
    try {
      await fs.mkdir(path.join(root, '.clubhouse'));
      await fs.writeFile(path.join(root, '.clubhouse', 'agents.json'), JSON.stringify([{ id: 'sender', name: 'Sender', createdAt: 'original', worktreePath: root }]));
      mocks.projects = [{ id: 'source', name: 'Source', path: root }];
      const held: DeliveryOutboxItem = { ...item, heldSender: readHeldAgentIdentity(root, 'sender')!, body: { ...item.body, heldMessage: { version: 1, issuedAt: new Date().toISOString() } } };
      expect(await authorizeQueuedAnnexCall(held)).toEqual({ allowed: true });
      mocks.grants[0].mode = 'ask'; expect(await authorizeQueuedAnnexCall(held)).toMatchObject({ allowed: false });
      mocks.grants = []; expect(await authorizeQueuedAnnexCall(held)).toMatchObject({ allowed: false });
      mocks.grants = [{ action: 'agent.message', target: { kind: 'connected' }, mode: 'allow' }];
      // Missing heldSender refuses immediately before evaluating grants.
      const grantsSpy = vi.fn();
      mocks.effectiveGrantsHook = grantsSpy;
      expect(await authorizeQueuedAnnexCall({ ...held, heldSender: undefined })).toEqual({
        allowed: false, reason: 'The saved sender changed after this held message was admitted.',
      });
      expect(grantsSpy).not.toHaveBeenCalled();
      // Mismatched project refuses.
      mocks.effectiveGrantsHook = undefined;
      mocks.projects = [{ id: 'other', name: 'Other', path: '/another-project' }];
      expect(await authorizeQueuedAnnexCall(held)).toMatchObject({ allowed: false });
      mocks.projects = [{ id: 'source', name: 'Source', path: root }];
      // Saved sender changing during effectiveAgentGrants is caught by the post-grant recheck.
      mocks.effectiveGrantsHook = async () => {
        await fs.writeFile(path.join(root, '.clubhouse', 'agents.json'), JSON.stringify([{ id: 'sender', name: 'Sender', createdAt: 'mutated-mid-check', worktreePath: root }]));
      };
      expect(await authorizeQueuedAnnexCall(held)).toEqual({
        allowed: false, reason: 'The saved sender changed while checking this held message.',
      });
      // Saved sender already changed before entry is caught at entry before reading grants.
      grantsSpy.mockClear();
      mocks.effectiveGrantsHook = grantsSpy;
      expect(await authorizeQueuedAnnexCall(held)).toEqual({
        allowed: false, reason: 'The saved sender changed after this held message was admitted.',
      });
      expect(grantsSpy).not.toHaveBeenCalled();
      // Corrupt saved agents.json refuses cleanly at entry before reading grants.
      await fs.writeFile(path.join(root, '.clubhouse', 'agents.json'), '{broken');
      expect(await authorizeQueuedAnnexCall(held)).toEqual({
        allowed: false, reason: 'The saved sender is unavailable.',
      });
      expect(grantsSpy).not.toHaveBeenCalled();
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });
  it('authorizes a saved sleeping Dispatcher while its identity cache is unloaded and refuses chat/disabled/disposed controllers', async () => {
    mocks.savedDispatcher = true;
    const controller = { ...item, body: { ...item.body, from: { agentId: 'saved-controller', name: 'Controller' } } };
    expect(await authorizeQueuedAnnexCall(controller)).toEqual({ allowed: true });
    // Ignores non-matching or disposed entries in dispatcher durable configs.
    mocks.dispatcherAgents = [{ id: 'other-controller' }, { id: 'saved-controller', disposedAt: '2026-01-01T00:00:00Z' }];
    expect(await authorizeQueuedAnnexCall(controller)).toMatchObject({ allowed: false });
    mocks.dispatcherAgents = undefined;
    mocks.grants = [];
    expect(await authorizeQueuedAnnexCall(controller)).toMatchObject({ allowed: false });
    mocks.grants = [{ action: 'agent.message', target: { kind: 'connected' }, mode: 'allow' }];
    mocks.dispatcherEnabled = false;
    expect(await authorizeQueuedAnnexCall(controller)).toMatchObject({ allowed: false });
    mocks.dispatcherEnabled = true; mocks.disposed = true;
    expect(await authorizeQueuedAnnexCall(controller)).toMatchObject({ allowed: false });

    // Dispatcher chat is always refused, and live dispatcher requires both enabled and path.
    mocks.disposed = false;
    mocks.dispatcherChat = true;
    expect(await authorizeQueuedAnnexCall(item)).toMatchObject({ allowed: false });
    mocks.dispatcherChat = false;
    mocks.dispatcherCaller = true;
    mocks.dispatcherEnabled = false;
    expect(await authorizeQueuedAnnexCall(item)).toMatchObject({ allowed: false });
    mocks.dispatcherEnabled = true; mocks.dispatcherPath = null;
    expect(await authorizeQueuedAnnexCall(item)).toMatchObject({ allowed: false });
    mocks.dispatcherPath = '/dispatcher';
    expect(await authorizeQueuedAnnexCall(item)).toEqual({ allowed: true });
  });
  it('resolves project path from agentRegistry without falling back to dispatcher or project scans, ignores disposed entries, and refuses missing config', async () => {
    // Registry hit bypasses both dispatcher durable scan and project scan.
    mocks.savedDispatcher = true;
    mocks.dispatcherEnabled = false;
    mocks.registryEntry = { projectPath: '/registered-project' };
    vi.mocked(peekProjects).mockClear();
    expect(await authorizeQueuedAnnexCall({ ...item, body: { ...item.body, from: { agentId: 'saved-controller', name: 'Controller' } } })).toEqual({ allowed: true });
    expect(peekProjects).not.toHaveBeenCalled();
    mocks.savedDispatcher = false;
    mocks.dispatcherEnabled = true;

    // Multi-agent project list skips disposed matching entry and finds active one in another project.
    mocks.registryEntry = undefined;
    mocks.projects = [{ id: 'p1', name: 'P1', path: '/p1' }];
    mocks.projectAgents = [{ id: 'other' }, { id: 'sender' }];
    expect(await authorizeQueuedAnnexCall(item)).toEqual({ allowed: true });
    mocks.projectAgents = [{ id: 'other' }, { id: 'sender', disposedAt: '2026-01-01T00:00:00Z' }];
    expect(await authorizeQueuedAnnexCall(item)).toMatchObject({ allowed: false });

    // Missing durable config after locating project refuses.
    mocks.projectAgents = [{ id: 'sender' }];
    mocks.configMissing = true;
    expect(await authorizeQueuedAnnexCall(item)).toMatchObject({ allowed: false });
  });
  it('still refuses an unknown sender without saved identity or a disposed sender', async () => {
    expect(await authorizeQueuedAnnexCall({ ...item, body: { ...item.body, from: { agentId: 'unknown', name: 'Unknown' } } })).toMatchObject({ allowed: false });
    mocks.disposed = true;
    expect(await authorizeQueuedAnnexCall(item)).toMatchObject({ allowed: false });
  });
  it('evaluates parent relation grants and held-message approval receipts/spent flags accurately', async () => {
    // Helper sending to its parent on the remote peer uses the parent relation grant.
    mocks.parentAgentId = 'receiver@peer';
    mocks.grants = [{ action: 'agent.message', target: { kind: 'parent' }, mode: 'allow' }];
    expect(await authorizeQueuedAnnexCall(item)).toEqual({ allowed: true });
    mocks.parentAgentId = 'someone-else@peer';
    expect(await authorizeQueuedAnnexCall(item)).toMatchObject({ allowed: false });
    mocks.parentAgentId = undefined;

    // Held approval receipt allows an Ask grant only while matching and not refused or spent.
    const withReceipt: DeliveryOutboxItem = {
      ...item,
      heldApprovalReceipt: {
        version: 1, intentHash: 'a'.repeat(64), policyHash: 'b'.repeat(64), connectionHash: 'c'.repeat(64),
        grantRevision: 'fixture-revision', senderPolicyHash: 'd'.repeat(64), expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    };
    mocks.grants = [{ action: 'agent.message', target: { kind: 'connected' }, mode: 'ask' }];
    expect(await authorizeQueuedAnnexCall(withReceipt)).toEqual({ allowed: true });
    expect(mocks.heldApprovalMatches).toHaveBeenCalledWith(withReceipt, expect.objectContaining({ revision: 'fixture-revision' }));

    mocks.heldApprovalMatches.mockReturnValueOnce(false);
    expect(await authorizeQueuedAnnexCall(withReceipt)).toMatchObject({ allowed: false });

    // Refused grant (no matching effective grant) cannot be widened by a receipt.
    mocks.grants = [];
    expect(await authorizeQueuedAnnexCall(withReceipt)).toMatchObject({ allowed: false });

    // Spent approval refuses even if grant is now Allow (must not reuse spent receipt path).
    mocks.grants = [{ action: 'agent.message', target: { kind: 'connected' }, mode: 'allow' }];
    mocks.heldApprovalMatches.mockReturnValueOnce(false);
    expect(await authorizeQueuedAnnexCall({ ...item, heldApprovalSpent: true })).toMatchObject({ allowed: false });
  });
  it('retains an admitted Ask-first remote send across recovery for send_message and send_file, but never an off or changed grant', async () => {
    const direct = { ...item, remoteDispatcherAuthorization: { policyHash: 'approved' } };
    mocks.grants = [{ action: 'agent.message', target: { kind: 'remote_dispatcher' }, mode: 'ask' }];
    expect(await authorizeQueuedAnnexCall(direct)).toEqual({ allowed: true });
    expect(await authorizeQueuedAnnexCall({ ...direct, body: { ...item.body, tool: 'send_file' } })).toEqual({ allowed: true });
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
    it('delivers immediately when direction already exists instead of returning notReady', async () => {
      mocks.noDirection = false;
      expect(await authorizeQueuedAnnexCall(handOff)).toEqual({ allowed: true });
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

  it('returns false without recording when actions are not ready', async () => {
    mocks.ready = false;
    expect(await reportAnnexDeliveryFailure(notice)).toBe(false);
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it('records one deterministic, sender-owned terminal receipt and distinguishes dispatcher owner and unknown fallback reasons', async () => {
    expect(await reportAnnexDeliveryFailure(notice)).toBe(false);
    expect(await reportAnnexDeliveryFailure(notice)).toBe(false);
    expect(mocks.records.size).toBe(1);
    expect(mocks.records.get('annex-delivery:call')).toMatchObject({
      externalSource: 'annex_delivery', owner: { kind: 'agent', agentId: 'sender' }, outcome: 'expired',
      startedAt: Date.parse(notice.updatedAt), steps: [{ agentId: 'receiver@peer', outcome: 'failed' }],
    });
    expect(JSON.stringify([...mocks.records.values()])).not.toContain('SECRET_PAYLOAD');

    // Unknown reason falls back to sanitized text depending on indeterminate vs refused, and sets outcome 'failed'.
    await reportAnnexDeliveryFailure({ ...notice, state: 'refused', reason: 'SECRET_REMOTE_ERROR' });
    expect(mocks.records.get('annex-delivery:call')).toMatchObject({
      outcome: 'failed',
      reason: expect.stringContaining('The receiving computer refused this delivery.'),
    });
    expect(JSON.stringify([...mocks.records.values()])).not.toContain('SECRET_REMOTE_ERROR');

    mocks.dispatcherCaller = true;
    await reportAnnexDeliveryFailure({ ...notice, state: 'indeterminate', reason: undefined });
    expect(mocks.records.get('annex-delivery:call')).toMatchObject({
      owner: { kind: 'dispatcher' },
      outcome: 'failed',
      reason: expect.stringContaining('Input may have been accepted; automatic redelivery is disabled.'),
    });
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

  it('does not re-inject a native notice already persisted under its correlation after a restart, and ignores unrelated transcript events', async () => {
    const sendMessage = vi.fn(async () => ({ delivery: 'prompt' }));
    const readTranscript = vi.fn(async () => ({
      events: [
        { type: 'assistant_message', data: { clientCommandId: 'annex-delivery:call' } },
        { type: 'user_message', data: { clientCommandId: 'annex-delivery:other' } },
      ],
    }));
    mocks.runtime = { kind: 'chat', isRunning: () => true, getState: () => 'idle', readTranscript, sendMessage };
    expect(await reportAnnexDeliveryFailure(notice)).toBe(true);
    expect(sendMessage).toHaveBeenCalledWith(
      expect.stringContaining('Use get_delivery for the retained state.'),
      expect.objectContaining({
        clientCommandId: 'annex-delivery:call',
        routed: [expect.objectContaining({ fromClubhouse: true })],
      }),
    );

    // Indeterminate state sends inspect guidance instead of get_delivery guidance.
    sendMessage.mockClear();
    expect(await reportAnnexDeliveryFailure({ ...notice, callId: 'call-ind', state: 'indeterminate', reason: 'receiver_interrupted' })).toBe(true);
    expect(sendMessage).toHaveBeenCalledWith(
      expect.stringContaining('Inspect the target before sending new work under a new key.'),
      expect.objectContaining({ clientCommandId: 'annex-delivery:call-ind' }),
    );

    sendMessage.mockClear();
    // An assistant_message with the same clientCommandId before the user_message must not mask the persisted user_message.
    readTranscript.mockResolvedValue({
      events: [
        { type: 'assistant_message', data: { clientCommandId: 'annex-delivery:call' } },
        { type: 'user_message', data: { clientCommandId: 'annex-delivery:call' } },
      ],
    });
    expect(await reportAnnexDeliveryFailure(notice)).toBe(true);
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('waits when chat runtime is busy or has pending work, and checks queuedWith/queue_state accurately', async () => {
    const readTranscript = vi.fn(async () => ({ events: [] }));
    const sendMessage = vi.fn(async () => ({ delivery: 'queued' }));
    mocks.runtime = { kind: 'chat', isRunning: () => true, getState: () => 'running', readTranscript, sendMessage };
    expect(await reportAnnexDeliveryFailure(notice)).toBe(false);
    expect(sendMessage).not.toHaveBeenCalled();

    mocks.runtime = { kind: 'chat', isRunning: () => true, getState: () => 'idle', hasPendingWork: () => true, readTranscript, sendMessage };
    expect(await reportAnnexDeliveryFailure(notice)).toBe(false);
    expect(sendMessage).not.toHaveBeenCalled();

    mocks.runtime = { kind: 'chat', isRunning: () => true, getState: () => 'idle', hasPendingWork: () => false, readTranscript, sendMessage };
    expect(await reportAnnexDeliveryFailure(notice)).toBe(false);
    expect(sendMessage).toHaveBeenCalledTimes(1);

    // Missing or empty messageId/queuedWith returns false even if a queue_state event matches ''.
    readTranscript.mockResolvedValue({
      events: [
        { type: 'user_message', data: { clientCommandId: 'annex-delivery:call', messageId: '', delivery: 'queued' } },
        { type: 'queue_state', data: { transition: { messageIds: [''], status: 'delivered' } } },
      ],
    });
    expect(await reportAnnexDeliveryFailure(notice)).toBe(false);

    // messageId fallback works when queuedWith is absent.
    const msgIdOnly = { type: 'user_message', data: { clientCommandId: 'annex-delivery:call', messageId: 'notice-1', delivery: 'queued' } };
    readTranscript.mockResolvedValue({
      events: [msgIdOnly, { type: 'queue_state', data: { transition: { messageIds: ['notice-1'], status: 'delivered' } } }],
    });
    expect(await reportAnnexDeliveryFailure(notice)).toBe(true);

    // queuedWith takes precedence over messageId, and wrong status or wrong messageIds stays false.
    const queuedWithMsg = { type: 'user_message', data: { clientCommandId: 'annex-delivery:call', queuedWith: 'q-1', messageId: 'm-1', delivery: 'queued' } };
    readTranscript.mockResolvedValue({
      events: [
        queuedWithMsg,
        { type: 'queue_state', data: { transition: { messageIds: ['q-1'], status: 'queued' } } },
        { type: 'queue_state', data: { transition: { messageIds: ['m-1'], status: 'delivered' } } },
      ],
    });
    expect(await reportAnnexDeliveryFailure(notice)).toBe(false);

    readTranscript.mockResolvedValue({
      events: [queuedWithMsg, { type: 'queue_state', data: { transition: { messageIds: ['q-1'], status: 'delivered' } } }],
    });
    expect(await reportAnnexDeliveryFailure(notice)).toBe(true);
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });
});

describe('remote configuration host grants', () => {
  it('verifies isConfigDispatcher requires network membership, enabled controller, and exact id', () => {
    expect(isConfigDispatcher('peer', 'controller')).toBe(true);
    mocks.member = false;
    expect(isConfigDispatcher('peer', 'controller')).toBe(false);
    mocks.member = true; mocks.controllerEnabled = false;
    expect(isConfigDispatcher('peer', 'controller')).toBe(false);
    mocks.controllerEnabled = true;
    expect(isConfigDispatcher('peer', 'other')).toBe(false);
  });

  it('reads a connected ordinary target via link, cardLink, or activeAgentLinks under the host agent.read grant', async () => {
    expect((await readConfigForRemoteCaller('peer', 'sender', 'receiver')).isError).toBeFalsy();
    expect(mocks.configRead).toHaveBeenCalledWith('receiver');

    // cardLink or activeAgentLinks also satisfy connected relation when link is absent.
    mocks.hostConnectedOnly = true;
    mocks.link = false; mocks.cardLink = true;
    expect((await readConfigForRemoteCaller('peer', 'sender', 'receiver')).isError).toBeFalsy();

    mocks.cardLink = false; mocks.agentLinks = [{ from: 'sender', to: 'receiver' }];
    expect((await readConfigForRemoteCaller('peer', 'sender', 'receiver')).isError).toBeFalsy();

    // Unconnected controller is refused when host only allows connected agent.read.
    mocks.agentLinks = [];
    expect((await readConfigForRemoteCaller('peer', 'controller', 'receiver')).isError).toBe(true);
  });

  it('sanitizes read exceptions without leaking target config or native errors', async () => {
    mocks.configRead.mockRejectedValueOnce(new Error('/secret/path/config.json EACCES'));
    const result = await readConfigForRemoteCaller('peer', 'sender', 'receiver');
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain('/secret/path');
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
  const pathGrant = (p: string, mode: 'allow' | 'off' | 'ask') => ({ action: 'project.read' as const, target: { kind: 'project' as const, project: { path: p } }, mode });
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
  it('returns exactly allowed registered paths with displayName, lowercased fingerprint, alias fallback, and null branch on git error', async () => {
    mocks.hostIdentity = { fingerprint: 'HOST-UPPER' };
    mocks.alias = undefined;
    mocks.projects = [{ id: 'visible', name: 'RawName', displayName: 'Display Name', path: '/visible' }, { id: 'hidden', name: 'HIDDEN-NAME', path: '/PRIVATE-HIDDEN-PATH' }];
    mocks.projectChanges = { changes: [pathGrant('/visible', 'allow')] };
    mocks.branch.mockRejectedValueOnce(new Error('not a git repo'));
    const catalog = await readProjectsForRemoteCaller('peer', 'reader', () => {});
    const result = JSON.parse((catalog.result.content[0] as { text: string }).text);
    expect(result).toEqual({
      machine: { fingerprint: 'host-upper', name: 'host-upper' }, observedAt: expect.any(String),
      projects: [{ id: 'visible', name: 'Display Name', path: '/visible', defaultBranch: null }], hiddenCount: 1,
      access: { denied: true, askFirst: false, approvalRequested: false },
    });
    expect(Number.isFinite(Date.parse(result.observedAt))).toBe(true);
    expect(result.projects[0]).not.toHaveProperty('yours'); expect(result.projects[0]).not.toHaveProperty('sameRepository');
    expect(JSON.stringify(result)).not.toMatch(/HIDDEN|PRIVATE/);
    expect(mocks.branch).toHaveBeenCalledExactlyOnceWith('/visible');
    expect(() => catalog.assertCurrent()).not.toThrow();
    // Returned assertCurrent enforces every live check: identity, membership, policy, registry, and revision.
    mocks.hostIdentity = { fingerprint: 'other-host' }; expect(() => catalog.assertCurrent()).toThrow();
    mocks.hostIdentity = { fingerprint: 'HOST-UPPER' };
    mocks.member = false; expect(() => catalog.assertCurrent()).toThrow(); mocks.member = true;
    mocks.projectChanges = { changes: [pathGrant('/visible', 'off')] }; expect(() => catalog.assertCurrent()).toThrow();
    mocks.projectChanges = { changes: [pathGrant('/visible', 'allow')] };
    mocks.grantRevision = 'later-revision'; expect(() => catalog.assertCurrent()).toThrow();

    // When status alias is configured, machine.name uses the alias rather than the raw fingerprint.
    mocks.grantRevision = 'fixture-revision';
    mocks.alias = 'Recipient computer';
    const withAlias = JSON.parse(((await readProjectsForRemoteCaller('peer', 'reader', () => {})).result.content[0] as { text: string }).text);
    expect(withAlias.machine).toEqual({ fingerprint: 'host-upper', name: 'Recipient computer' });
  });
  it('fails closed before reading projects when entry authority, identity, membership, or registry mutation state is invalid', async () => {
    expect((await read(() => { throw new Error('entry-dead'); })).isError).toBe(true);
    expect(peekProjectsChecked).not.toHaveBeenCalled();

    mocks.hostIdentity = undefined;
    expect((await read()).isError).toBe(true);
    expect(peekProjectsChecked).not.toHaveBeenCalled();

    mocks.hostIdentity = { fingerprint: 'host' }; mocks.member = false;
    expect((await read()).isError).toBe(true);
    expect(peekProjectsChecked).not.toHaveBeenCalled();

    mocks.member = true; mocks.registryMutation = { generation: 0, pending: true };
    const unavail = await read();
    expect(unavail).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('unavailable') }] });
    expect(peekProjectsChecked).not.toHaveBeenCalled();
  });
  it('distinguishes Ask from denial while creating no fabricated approval request or target details', async () => {
    mocks.projectChanges = { changes: [pathGrant('/visible', 'ask'), pathGrant('/PRIVATE-HIDDEN-PATH', 'off')] };
    const result = await body();
    expect(result).toMatchObject({ projects: [], hiddenCount: 2, access: { denied: true, askFirst: true, approvalRequested: false } });
    expect(JSON.stringify(result)).not.toMatch(/HIDDEN|PRIVATE|visible|requestId/);
    expect(mocks.branch).not.toHaveBeenCalled();
  });
  it.each(['authority', 'grant', 'registration', 'identity', 'member', 'registryPending', 'registryGeneration', 'revision'] as const)('discards every project byte when original %s retires during metadata I/O', async change => {
    mocks.projectChanges = { changes: [pathGrant('/visible', 'allow')] };
    let allowed = true;
    mocks.branch.mockImplementationOnce(async () => {
      if (change === 'authority') allowed = false;
      if (change === 'grant') mocks.projectChanges = { changes: [pathGrant('/visible', 'off')] };
      if (change === 'registration') mocks.projects = [{ id: 'replacement', name: 'Replacement', path: '/moved' }];
      if (change === 'identity') mocks.hostIdentity = { fingerprint: 'other-host' };
      if (change === 'member') mocks.member = false;
      if (change === 'registryPending') mocks.registryMutation = { generation: 0, pending: true };
      if (change === 'registryGeneration') mocks.registryMutation = { generation: 1, pending: false };
      if (change === 'revision') mocks.grantRevision = 'changed-revision';
      return 'main';
    });
    const result = await read(() => { if (!allowed) throw new Error('retired'); });
    expect(result.isError).toBe(true); expect(JSON.stringify(result)).not.toMatch(/Visible|visible|PRIVATE|moved/);
  });
  it('rechecks authority after discovery, between multi-project probes, and on transient unreadable primary states', async () => {
    const peek = vi.mocked(peekProjectsChecked);
    // Retiring request-level assertAuthorized during initial peekProjectsChecked stops before beginning any approval request.
    mocks.projectChanges = { changes: [pathGrant('/visible', 'ask')] };
    let reqAuth = true;
    peek.mockImplementationOnce(async () => { reqAuth = false; return { projects: mocks.projects, readable: true }; });
    expect((await readProjectsForRemoteCaller('peer', 'reader', () => { if (!reqAuth) throw new Error('req-dead'); }, {
      epoch: { sender: 's-disc', receiver: 'r-disc' }, assertOperationCurrent: () => {},
    })).result.isError).toBe(true);
    expect(mocks.authorizeRemoteGrant).not.toHaveBeenCalled();

    // Transient unreadable initial read returns unavailable without probing branch even if second read would be readable.
    reqAuth = true;
    mocks.grantRevision = 'fixture-revision';
    mocks.projectChanges = { changes: [pathGrant('/visible', 'allow')] };
    peek.mockReset().mockImplementation(async () => ({ projects: mocks.projects, readable: mocks.projectsReadable }));
    peek.mockImplementationOnce(async () => ({ projects: mocks.projects, readable: false }));
    expect(await read()).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('unavailable') }] });
    expect(mocks.branch).not.toHaveBeenCalled();

    // Transient unreadable final read returns unavailable even when projects array still matches.
    peek.mockReset().mockImplementation(async () => ({ projects: mocks.projects, readable: mocks.projectsReadable }));
    peek.mockImplementationOnce(async () => ({ projects: mocks.projects, readable: true }));
    peek.mockImplementationOnce(async () => ({ projects: mocks.projects, readable: false }));
    expect(await read()).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('unavailable') }] });

    // Multi-project catalog stops immediately after the first getDefaultBranch before beginning approval for a subsequent Ask row.
    mocks.projectChanges = { changes: [pathGrant('/visible', 'allow'), pathGrant('/PRIVATE-HIDDEN-PATH', 'ask')] };
    mocks.branch.mockClear();
    mocks.authorizeRemoteGrant.mockClear();
    reqAuth = true;
    mocks.branch.mockImplementationOnce(async () => { reqAuth = false; return 'main'; });
    expect((await readProjectsForRemoteCaller('peer', 'reader', () => { if (!reqAuth) throw new Error('req-dead-mid-loop'); }, {
      epoch: { sender: 's-mid', receiver: 'r-mid' }, assertOperationCurrent: () => {},
    })).result.isError).toBe(true);
    expect(mocks.branch).toHaveBeenCalledTimes(1);
    expect(mocks.authorizeRemoteGrant).not.toHaveBeenCalled();

    // Also catches mid-discovery retirement after final peekProjectsChecked.
    mocks.grantRevision = 'fixture-revision';
    mocks.projectChanges = { changes: [pathGrant('/visible', 'allow')] };
    peek.mockImplementationOnce(async () => ({ projects: mocks.projects, readable: true }));
    peek.mockImplementationOnce(async () => { mocks.grantRevision = 'post-final-change'; return { projects: mocks.projects, readable: true }; });
    expect((await read()).isError).toBe(true);
  });

  describe('project-read human approval context and follow-up flow', () => {
    const future = () => new Date(Date.now() + 60_000).toISOString();

    it('begins approvals only for Ask rows, exposes handles, and enforces every authority fence on the approval callback', async () => {
      mocks.hostIdentity = { fingerprint: 'HOST-MIXED' };
      mocks.projectChanges = { changes: [pathGrant('/visible', 'ask'), pathGrant('/PRIVATE-HIDDEN-PATH', 'off')] };
      let capturedAssert!: () => void;
      mocks.authorizeRemoteGrant.mockImplementationOnce(async (input) => {
        capturedAssert = input.assertAuthorized;
        return { status: 'needs_approval', requestId: 'req-1', expiresAt: future() };
      });
      let opCurrent = true;
      const epoch = { sender: 's-begin', receiver: 'r-begin' };
      const started = await readProjectsForRemoteCaller('peer', 'reader', () => {}, {
        epoch,
        assertOperationCurrent: () => { if (!opCurrent) throw new Error('op-retired'); },
      });
      const parsed = JSON.parse((started.result.content[0] as { text: string }).text);
      expect(parsed.access).toMatchObject({
        denied: true, askFirst: true, approvalRequested: true,
        approvals: [{ operationId: expect.any(String), requestId: 'req-1', expiresAt: expect.any(String) }],
      });
      expect(mocks.authorizeRemoteGrant).toHaveBeenCalledOnce();
      expect(() => capturedAssert()).not.toThrow();

      // Verify every single fence inside projectReadApprovalAuthority.
      opCurrent = false; expect(() => capturedAssert()).toThrow('op-retired'); opCurrent = true;
      mocks.registryMutation = { generation: 0, pending: true }; expect(() => capturedAssert()).toThrow();
      mocks.registryMutation = { generation: 1, pending: false }; expect(() => capturedAssert()).toThrow();
      mocks.registryMutation = { generation: 0, pending: false };
      mocks.hostIdentity = { fingerprint: 'DIFFERENT' }; expect(() => capturedAssert()).toThrow();
      mocks.hostIdentity = { fingerprint: 'HOST-MIXED' };
      mocks.member = false; expect(() => capturedAssert()).toThrow(); mocks.member = true;
      mocks.grantRevision = 'new-rev'; expect(() => capturedAssert()).toThrow(); mocks.grantRevision = 'fixture-revision';
      mocks.projectChanges = { changes: [pathGrant('/visible', 'off')] }; expect(() => capturedAssert()).toThrow();
      mocks.projectChanges = { changes: [pathGrant('/visible', 'ask'), pathGrant('/PRIVATE-HIDDEN-PATH', 'off')] };
      mocks.witnessCurrent = false; expect(() => capturedAssert()).toThrow(); mocks.witnessCurrent = true;
      expect(() => capturedAssert()).not.toThrow();
    });

    it('omits handles when begin does not need approval and fails if authority changes during begin', async () => {
      mocks.projectChanges = { changes: [pathGrant('/visible', 'ask')] };
      mocks.authorizeRemoteGrant.mockResolvedValueOnce({ status: 'refused', code: 'grant_denied', reason: 'denied' });
      const res = await readProjectsForRemoteCaller('peer', 'reader', () => {}, {
        epoch: { sender: 's-none', receiver: 'r-none' },
        assertOperationCurrent: () => {},
      });
      expect(JSON.parse((res.result.content[0] as { text: string }).text).access).toMatchObject({
        approvalRequested: false, approvals: [],
      });

      mocks.projectChanges = { changes: [pathGrant('/visible', 'ask'), pathGrant('/PRIVATE-HIDDEN-PATH', 'ask')] };
      mocks.authorizeRemoteGrant.mockClear();
      let reqLive = true;
      mocks.authorizeRemoteGrant.mockImplementationOnce(async () => {
        reqLive = false;
        return { status: 'needs_approval', requestId: 'req-x', expiresAt: future() };
      });
      const failed = await readProjectsForRemoteCaller('peer', 'reader', () => { if (!reqLive) throw new Error('req-dead-begin'); }, {
        epoch: { sender: 's-fail-begin', receiver: 'r-fail-begin' },
        assertOperationCurrent: () => {},
      });
      expect(failed.result.isError).toBe(true);
      // Stops immediately after first begin() without asking for the second Ask project.
      expect(mocks.authorizeRemoteGrant).toHaveBeenCalledTimes(1);
    });

    it('resumes followUp across pending, approved (with live approvalCurrent), refused, and missing/mismatched targets', async () => {
      mocks.projectChanges = { changes: [pathGrant('/visible', 'ask')] };
      const epoch = { sender: 's-follow', receiver: 'r-follow' };
      let opCurrent = true;
      const ctxBase = { epoch, assertOperationCurrent: () => { if (!opCurrent) throw new Error('op-retired'); } };

      // Unknown followUp fails closed.
      const unknown = await readProjectsForRemoteCaller('peer', 'reader', () => {}, {
        ...ctxBase, followUp: { operationId: 'unknown-op', requestId: 'unknown-req' },
      });
      expect(unknown.result.isError).toBe(true);

      // Begin an approval handle.
      mocks.authorizeRemoteGrant.mockResolvedValueOnce({ status: 'needs_approval', requestId: 'req-follow', expiresAt: future() });
      const start = await readProjectsForRemoteCaller('peer', 'reader', () => {}, ctxBase);
      const handle = JSON.parse((start.result.content[0] as { text: string }).text).access.approvals[0];

      // Target row changed path or id refuses followUp.
      mocks.projects = [{ id: 'visible', name: 'Visible', path: '/moved-path' }];
      expect((await readProjectsForRemoteCaller('peer', 'reader', () => {}, { ...ctxBase, followUp: { operationId: handle.operationId, requestId: handle.requestId } })).result.isError).toBe(true);
      mocks.projects = [{ id: 'other-id', name: 'Visible', path: '/visible' }];
      expect((await readProjectsForRemoteCaller('peer', 'reader', () => {}, { ...ctxBase, followUp: { operationId: handle.operationId, requestId: handle.requestId } })).result.isError).toBe(true);
      mocks.projects = [{ id: 'visible', name: 'Visible', path: '/visible' }, { id: 'hidden', name: 'HIDDEN-NAME', path: '/PRIVATE-HIDDEN-PATH' }];

      // Follow-up selects the exact row matching BOTH id and path when decoy rows share either field, and does not begin new approvals for other Ask rows.
      mocks.projects = [
        { id: 'decoy-id', name: 'DecoyPath', path: '/visible' },
        { id: 'visible', name: 'DecoyId', path: '/decoy-path' },
        { id: 'visible', name: 'Visible', path: '/visible' },
        { id: 'hidden', name: 'HIDDEN-NAME', path: '/PRIVATE-HIDDEN-PATH' },
      ];
      mocks.authorizeRemoteGrant.mockClear();
      mocks.authorizeRemoteGrant.mockResolvedValueOnce({ status: 'needs_approval', requestId: 'req-follow', expiresAt: future() });
      const stillPending = await readProjectsForRemoteCaller('peer', 'reader', () => {}, {
        ...ctxBase, followUp: { operationId: handle.operationId, requestId: handle.requestId },
      });
      expect(mocks.authorizeRemoteGrant).toHaveBeenCalledTimes(1);
      expect(JSON.parse((stillPending.result.content[0] as { text: string }).text)).toMatchObject({
        projects: [], hiddenCount: 4,
        access: {
          askFirst: true, approvalRequested: true,
          approvals: [{ operationId: handle.operationId, requestId: 'req-follow' }],
          followUp: { operationId: handle.operationId, requestId: 'req-follow', status: 'needs_approval' },
        },
      });
      expect(mocks.branch).not.toHaveBeenCalled();

      // Restore 2-project catalog for consumed followUp.
      mocks.projects = [{ id: 'visible', name: 'Visible', path: '/visible' }, { id: 'hidden', name: 'HIDDEN-NAME', path: '/PRIVATE-HIDDEN-PATH' }];

      // Follow-up once approved discloses ONLY the approved row, marks consumed, and wires approvalCurrent into assertCurrent.
      mocks.authorizeRemoteGrant.mockResolvedValueOnce({ status: 'allow' });
      const consumed = await readProjectsForRemoteCaller('peer', 'reader', () => {}, {
        ...ctxBase, followUp: { operationId: handle.operationId, requestId: handle.requestId },
      });
      expect(JSON.parse((consumed.result.content[0] as { text: string }).text)).toMatchObject({
        projects: [{ id: 'visible', name: 'Visible', path: '/visible', defaultBranch: 'main' }],
        hiddenCount: 1,
        access: {
          denied: true, askFirst: false, approvalRequested: false, approvals: [],
          followUp: { operationId: handle.operationId, requestId: 'req-follow', status: 'consumed' },
        },
      });
      expect(() => consumed.assertCurrent()).not.toThrow();
      opCurrent = false;
      expect(() => consumed.assertCurrent()).toThrow('op-retired');
      opCurrent = true;

      // Retirement during resume stops before the final peekProjectsChecked.
      mocks.authorizeRemoteGrant.mockResolvedValueOnce({ status: 'needs_approval', requestId: 'req-retire-resume', expiresAt: future() });
      const startRetire = await readProjectsForRemoteCaller('peer', 'reader', () => {}, ctxBase);
      const hRetire = JSON.parse((startRetire.result.content[0] as { text: string }).text).access.approvals[0];
      vi.mocked(peekProjectsChecked).mockClear();
      mocks.authorizeRemoteGrant.mockImplementationOnce(async () => {
        mocks.grantRevision = 'retired-during-resume';
        return { status: 'needs_approval', requestId: 'req-retire-resume', expiresAt: future() };
      });
      expect((await readProjectsForRemoteCaller('peer', 'reader', () => {}, {
        ...ctxBase, followUp: { operationId: hRetire.operationId, requestId: hRetire.requestId },
      })).result.isError).toBe(true);
      expect(peekProjectsChecked).toHaveBeenCalledTimes(1);
      mocks.grantRevision = 'fixture-revision';

      // Refused followUp and approvalCurrent failing before branch probe both refuse cleanly.
      mocks.authorizeRemoteGrant.mockResolvedValueOnce({ status: 'needs_approval', requestId: 'req-refuse', expiresAt: future() });
      const startRefuse = await readProjectsForRemoteCaller('peer', 'reader', () => {}, ctxBase);
      const hRefuse = JSON.parse((startRefuse.result.content[0] as { text: string }).text).access.approvals[0];
      mocks.authorizeRemoteGrant.mockResolvedValueOnce({ status: 'refused', code: 'grant_denied', reason: 'denied' });
      const refusedRes = await readProjectsForRemoteCaller('peer', 'reader', () => {}, {
        ...ctxBase, followUp: { operationId: hRefuse.operationId, requestId: hRefuse.requestId },
      });
      expect(refusedRes.result.isError).toBe(true);

      // Operation retiring right after resume allow fails approvalCurrent() before probing git metadata.
      mocks.branch.mockClear();
      let allowReturned = false;
      let postAllowChecks = 0;
      const midRetireCtx = {
        epoch,
        assertOperationCurrent: () => {
          if (allowReturned && ++postAllowChecks >= 3) throw new Error('retired-before-branch');
        },
      };
      mocks.authorizeRemoteGrant.mockReset();
      mocks.authorizeRemoteGrant.mockResolvedValueOnce({ status: 'needs_approval', requestId: 'req-mid2', expiresAt: future() });
      const s2 = await readProjectsForRemoteCaller('peer', 'reader', () => {}, midRetireCtx);
      const h2 = JSON.parse((s2.result.content[0] as { text: string }).text).access.approvals[0];
      mocks.authorizeRemoteGrant.mockImplementationOnce(async () => {
        allowReturned = true;
        return { status: 'allow' };
      });
      const r2 = await readProjectsForRemoteCaller('peer', 'reader', () => {}, {
        ...midRetireCtx, followUp: { operationId: h2.operationId, requestId: h2.requestId },
      });
      expect(r2.result.isError).toBe(true);
      expect(mocks.branch).not.toHaveBeenCalled();
    });
  });
});

describe('recipient catalog with actual strict primary reader and temporary registry state', () => {
  const privateRow = { id: 'REMOVED-PRIVATE-ID', name: 'REMOVED-PRIVATE-NAME', path: '/visible' };
  const read = async () => (await readProjectsForRemoteCaller('peer', 'reader', () => {})).result;
  it.each(['torn-primary', 'directory-primary', 'backup-only', 'both-torn'])('rejects initial %s without metadata probes or backup content', async mode => {
    const dir = fsSync.realpathSync.native(await fs.mkdtemp(path.join(os.tmpdir(), 'recipient-catalog-primary-')));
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
    const dir = fsSync.realpathSync.native(await fs.mkdtemp(path.join(os.tmpdir(), 'recipient-catalog-final-')));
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
