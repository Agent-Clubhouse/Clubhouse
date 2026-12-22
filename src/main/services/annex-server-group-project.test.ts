/**
 * Behavioral main-process tests for Annex server Group Project PATCH route
 * (mTLS/reauthorization and field handling), snapshot richness (groupProjects,
 * bulletinDigests, groupProjectMembers), and real-time WebSocket broadcasts
 * (group-project:changed, bulletin:message, group-project:list).
 *
 * Replaces the server-side source-reading assertions previously held in
 * GroupProjectCanvasWidget.test.ts (#4530).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
// Keep first: registers the shared mocks before any other import loads.
import { mockBonjour, mockBonjourService } from './__fixtures__/annex-server-mocks';
import { EventEmitter } from 'events';
import Bonjour from 'bonjour-service';

// Mocks that differ between the Annex sibling suites; the rest are in annex-server-mocks.
vi.mock('./experimental-settings', () => {
  const getSettings = vi.fn((): Record<string, boolean> => ({}));
  const savedSettingsUnreadable = vi.fn(() => false);
  return {
    getSettings,
    getSettingsForRenderer: getSettings,
    savedSettingsUnreadable,
    isGraduatedFeatureOn: (key: string) => !savedSettingsUnreadable() && getSettings()[key] !== false,
    saveSettings: vi.fn(),
  };
});
vi.mock('./project-state-store', async () => {
  const shared = await import('../../shared/project-state');
  let state = shared.DEFAULT_PROJECT_STATE;
  const listeners = new Set<(change: unknown) => void>();
  return {
    isProjectStateReady: vi.fn(() => false),
    getProjectState: () => state,
    onProjectStateChange: (listener: (change: unknown) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    applyProjectStateChange: vi.fn((op: import('../../shared/project-state').ProjectStateOp) => {
      const next = shared.applyProjectStateOp(state, op);
      if (next === state) return false;
      state = next;
      for (const listener of listeners) listener({ state, acked: {} });
      return true;
    }),
  };
});
vi.mock('./finished-quick-agents-store', async () => {
  const shared = await import('../../shared/finished-quick-agents');
  let state: import('../../shared/finished-quick-agents').FinishedQuickAgents = {};
  const listeners = new Set<(change: unknown) => void>();
  return {
    isFinishedQuickAgentsReady: vi.fn(() => false),
    getFinishedQuickAgents: () => state,
    onFinishedQuickAgentsChange: (listener: (change: unknown) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    applyFinishedQuickAgentChange: vi.fn((op: import('../../shared/finished-quick-agents').FinishedQuickAgentOp) => {
      const next = shared.applyFinishedQuickAgentOp(state, op);
      if (next === state) return false;
      state = next;
      for (const listener of listeners) listener({ state, acked: {} });
      return true;
    }),
  };
});
vi.mock('./mobile-agents', () => ({
  buildCreateOptions: vi.fn(async (project: { id: string }) => ({ projectId: project.id, orchestrators: [], suggestedName: 'brave-otter' })),
  buildAgentSettings: vi.fn(async (project: { id: string }, config: { id: string }, live?: string) => ({ agentId: config.id, projectId: project.id, state: live ?? 'sleeping', settings: {} })),
  buildAgentSettingsOptions: vi.fn(async () => ({ orchestrators: [], idleSleep: { minutes: [15, 30, 60, 240], appMinutes: 30 } })),
  buildAgentDetails: vi.fn(async () => ({ branch: 'agent/standby', worktreePath: null, worktree: null, mcpIds: [], changes: null })),
  createMobileAgent: vi.fn(async () => ({ agentId: 'durable_new', state: 'creating' })),
  updateMobileAgent: vi.fn(async () => ({ agentId: 'a', settings: {} })),
  mobileOrchestration: vi.fn(({ orchestrate, access, control, maxHelpers }: Record<string, unknown>) => ({ orchestrate, access, control, maxHelpers })),
}));
vi.mock('./annex-network-membership', () => ({
  unknownPeerReason: vi.fn(() => 'unknown'),
  initNetworkMembership: vi.fn(),
  noteLocalJoin: vi.fn(),
  ownPairing: vi.fn(() => undefined),
  readPairing: (v: { id?: unknown; joinedAt?: unknown } | null | undefined) => (v && typeof v.id === 'string' && typeof v.joinedAt === 'string' ? { id: v.id, joinedAt: v.joinedAt } : undefined),
  pairingForJoiner: vi.fn((_fp: string, offered?: { id: string; joinedAt: string }) => offered ?? { id: '6f1c2a3e-0000-4000-8000-00000000a001', joinedAt: '2026-11-08T10:00:00.000Z' }),
  ensureOwnPairing: vi.fn(() => ({ id: '6f1c2a3e-0000-4000-8000-00000000aaaa', joinedAt: '2026-11-01T09:00:00.000Z' })),
  adoptOwnPairing: vi.fn(),
  noteLocalRemoval: vi.fn(),
  currentView: vi.fn(() => ({ members: [], removals: [] })),
  vouchFromPhone: vi.fn(() => ({ added: [], skipped: [] })),
  onMembershipChanged: () => () => {},
}));
vi.mock('./project-store', async (original) => ({
  peekProjectsChecked: (await original<typeof import('./project-store')>()).peekProjectsChecked,
  projectRegistryMutationState: vi.fn(() => ({ generation: 0, pending: false })),
  list: vi.fn().mockReturnValue([]),
  readIconData: vi.fn().mockReturnValue(null),
  iconFilePath: vi.fn(),
  onProjectsChanged: () => () => {},
}));
vi.mock('./agent-config', () => {
  const listDurable = vi.fn().mockReturnValue([]);
  return {
    listDurable,
    reorderDurable: vi.fn(async () => []),
    updateDurableConfig: vi.fn(),
    peekDurableConfigsChecked: vi.fn(),
    onAgentConfigChanged: () => () => {},
    agentConfigGeneration: vi.fn(() => 0),
    getDurableConfig: vi.fn(),
    peekDurableConfigs: async (projectPath: string) => listDurable(projectPath),
    peekCachedDurableConfig: (projectPath: string, id: string) => listDurable(projectPath).find((config: { id: string }) => config.id === id) ?? null,
    readDurableRegistrationLease: async (projectPath: string, id: string, createdAt: string) => ({
      isCurrent: () => listDurable(projectPath).some((config: { id: string; createdAt: string; disposedAt?: string }) =>
        config.id === id && config.createdAt === createdAt && !config.disposedAt),
      close: async () => {},
    }),
    readAgentIconData: vi.fn().mockReturnValue(null),
    agentIconFilePath: vi.fn(),
    createDurable: vi.fn().mockResolvedValue({ id: 'durable_new', name: 'test-agent', color: 'indigo', createdAt: '2025-01-01' }),
    deleteForce: vi.fn().mockResolvedValue({ ok: true, message: 'Deleted the agent and its worktree' }),
    deleteUnregister: vi.fn().mockResolvedValue({ ok: true, message: 'Removed from agents list' }),
    deleteCommitAndPush: vi.fn().mockResolvedValue({ ok: true, message: 'Committed and pushed' }),
    deleteWithCleanupBranch: vi.fn().mockResolvedValue({ ok: true, message: 'Cleanup branch created' }),
    getWorktreeStatus: vi.fn().mockResolvedValue({ isValid: true, branch: 'main', uncommittedFiles: [], unpushedCommits: [], hasRemote: true }),
  };
});
vi.mock('./theme-service', () => ({
  getSettings: vi.fn().mockReturnValue({ themeId: 'catppuccin-mocha' }),
}));
vi.mock('../util/ipc-broadcast', () => ({
  onWindowBroadcast: () => () => {},
  broadcastToAllWindows: vi.fn(),
}));

import * as annexServer from './annex-server';
import * as annexSettings from './annex-settings';
import * as annexIdentity from './annex-identity';
import * as annexTls from './annex-tls';
import { TEST_CONTROLLER, createAnnexServerTestHarness } from './__fixtures__/annex-server-harness';
import { annexNetworkProfile } from './annex-network-profile';
import * as annexPeers from './annex-peers';
import * as annexEventBus from './annex-event-bus';
import * as projectStore from './project-store';
import * as agentConfigModule from './agent-config';
import * as ptyManagerModule from './pty-manager';
import * as agentSystem from './agent-system';
import * as permissionQueue from './annex-permission-queue';
import * as pluginManifestRegistry from './plugin-manifest-registry';
import * as pluginStorage from './plugin-storage';
import * as fileServiceModule from './file-service';
import * as themeService from './theme-service';
import { groupProjectRegistry } from './group-project-registry';
import { groupProjectHost } from './group-project-host';
import { getBulletinBoard } from './group-project-bulletin';
import { bindingManager } from './clubhouse-mcp/binding-manager';
import * as annexControl from './annex-control';
import { markBoardChanged, markRosterChanged, resetGroupChangeSignalForTests } from './group-change-signal';
import { groupProjectRoster } from './group-project-roster';
import { onAnnexStatusChanged, resetAnnexStatusSignalForTests } from './annex-status-signal';
import { markImportsChanged, resetImportsChangeSignalForTests } from './project-import/change-signal';
import type { BulletinMessage, GroupProject } from '../../shared/group-project-types';

const { suiteCredentials, request, startAndPair, asUnpaired } = createAnnexServerTestHarness({
  annexServer,
  annexSettings,
  annexTls,
});

function makeGroupProject(overrides: Partial<GroupProject> = {}): GroupProject {
  return {
    id: 'gp_1',
    name: 'Design Team',
    description: 'Initial description',
    instructions: 'Initial instructions',
    createdAt: '2026-01-01T00:00:00.000Z',
    metadata: { maxPerTopic: 100 },
    ...overrides,
  };
}

describe('annex-server group project routes, snapshot richness, and broadcasts', () => {
  let onGroupProjectChangedCb: ((action: 'created' | 'updated' | 'deleted', project: GroupProject) => void) | null;
  let onBulletinMessageCb: ((projectId: string, message: BulletinMessage) => void) | null;
  let onRegistryChangeCb: (() => void) | null;
  let unsubChanged: ReturnType<typeof vi.fn<() => void>>;
  let unsubBulletin: ReturnType<typeof vi.fn<() => void>>;
  let unsubRegistry: ReturnType<typeof vi.fn<() => void>>;

  beforeEach(() => {
    onGroupProjectChangedCb = null;
    onBulletinMessageCb = null;
    onRegistryChangeCb = null;
    unsubChanged = vi.fn<() => void>();
    unsubBulletin = vi.fn<() => void>();
    unsubRegistry = vi.fn<() => void>();

    vi.mocked(annexNetworkProfile).mockImplementation((_env, loopbackOnly) => ({ host: '127.0.0.1', advertise: !loopbackOnly }));
    vi.mocked(agentSystem.waitForAgentStopped).mockResolvedValue(true);
    vi.mocked(annexSettings.getSettings).mockReturnValue({
      enableServer: false, enableClient: false, deviceName: 'Test Machine', alias: 'Test Machine', icon: 'computer', color: 'indigo', autoReconnect: false,
    });
    vi.mocked(annexSettings.getLastPorts).mockReturnValue({ mainPort: 0, pairingPort: 0 });
    vi.mocked(annexSettings.saveLastPorts).mockResolvedValue(undefined);
    vi.mocked(annexIdentity.getIdentity).mockReturnValue(null);
    vi.mocked(annexIdentity.getOrCreateIdentity).mockReturnValue({
      publicKey: 'fake-public-key',
      privateKey: 'fake-private-key',
      fingerprint: 'AA:BB:CC:DD',
      createdAt: '2025-01-01T00:00:00.000Z',
    });
    vi.mocked(annexIdentity.getPublicIdentity).mockReturnValue({
      publicKey: 'fake-public-key',
      fingerprint: 'AA:BB:CC:DD',
    });
    vi.mocked(annexIdentity.computeFingerprint).mockReturnValue('dd:ee:ff');
    vi.mocked(annexPeers.recordFailedAttempt).mockReturnValue(undefined);
    vi.mocked(annexPeers.recordSuccessfulAttempt).mockReturnValue(undefined);
    vi.mocked(projectStore.list).mockReturnValue([] as never);
    vi.mocked(projectStore.readIconData).mockReturnValue(null);
    vi.mocked(agentConfigModule.listDurable).mockReturnValue([] as never);
    vi.mocked(agentConfigModule.readAgentIconData).mockReturnValue(null);
    vi.mocked(ptyManagerModule.getBuffer).mockReturnValue('');
    vi.mocked(ptyManagerModule.isRunning).mockReturnValue(false);
    vi.mocked(fileServiceModule.readTree).mockResolvedValue([]);
    vi.mocked(fileServiceModule.readFile).mockResolvedValue('');
    vi.mocked(agentSystem.isHeadlessAgent).mockReturnValue(false);
    vi.mocked(agentSystem.spawnAgent).mockResolvedValue(undefined);
    vi.mocked(agentSystem.getAvailableOrchestrators).mockReturnValue([]);
    vi.mocked(pluginManifestRegistry.listAllManifests).mockReturnValue([]);
    vi.mocked(pluginStorage.readKey).mockResolvedValue(null);
    vi.mocked(themeService.getSettings).mockReturnValue({ themeId: 'catppuccin-mocha' } as never);
    vi.mocked(bindingManager.getAllBindings).mockReturnValue([]);
    vi.mocked(bindingManager.getBindingsForAgent).mockReturnValue([]);
    vi.mocked(bindingManager.getVersion).mockReturnValue(0);
    vi.mocked(groupProjectRegistry.list).mockResolvedValue([]);
    vi.mocked(groupProjectRegistry.get).mockResolvedValue(null);
    vi.mocked(groupProjectRegistry.update).mockResolvedValue(null);
    vi.mocked(groupProjectRegistry.onChange).mockImplementation((cb) => {
      onRegistryChangeCb = cb;
      return unsubRegistry;
    });
    vi.mocked(getBulletinBoard).mockReturnValue({
      getDigest: vi.fn().mockResolvedValue([]),
      getTopicMessages: vi.fn().mockResolvedValue([]),
      getAllMessages: vi.fn().mockResolvedValue([]),
      postMessage: vi.fn().mockResolvedValue({ id: 'msg_1', sender: 'test', topic: 'general', body: 'hi', timestamp: '2026-01-01T00:00:00.000Z' }),
    } as never);
    vi.mocked(groupProjectHost.isThisMachine).mockReturnValue(true);
    vi.mocked(groupProjectHost.update).mockImplementation(async (id, fields) => {
      const updated = await groupProjectRegistry.update(id, fields);
      return updated ? { ...updated, writeOutcome: { status: 'applied' as const } } : null;
    });
    vi.mocked(groupProjectHost.readDigest).mockImplementation(async (id, since, channels) =>
      getBulletinBoard(id).getDigest(since, channels));
    mockBonjour.publish.mockReturnValue(mockBonjourService);
    vi.mocked(Bonjour).mockImplementation(function () { return mockBonjour as never; });
    vi.mocked(annexTls.createTlsServerOptions).mockImplementation(() => ({ ...suiteCredentials(), requestCert: true, rejectUnauthorized: false }));
    vi.mocked(annexTls.extractPeerFingerprint).mockReturnValue(TEST_CONTROLLER.fingerprint);
    vi.mocked(annexTls.extractPeerCertificateFingerprint).mockReturnValue(TEST_CONTROLLER.tlsCertificateFingerprint);
    vi.mocked(annexPeers.getPeer).mockImplementation((fp: string) => (fp === TEST_CONTROLLER.fingerprint ? { ...TEST_CONTROLLER } : undefined) as never);
    vi.mocked(annexPeers.checkBruteForce).mockReturnValue({ allowed: true, delayMs: 0, locked: false, attemptsRemaining: 3 } as never);
    vi.mocked(annexPeers.listPeers).mockReturnValue([]);
    vi.mocked(annexEventBus.setActive).mockReturnValue(undefined);
    vi.mocked(annexEventBus.onPtyData).mockReturnValue(() => {});
    vi.mocked(annexEventBus.onHookEvent).mockReturnValue(() => {});
    vi.mocked(annexEventBus.onPtyExit).mockReturnValue(() => {});
    vi.mocked(annexEventBus.onAgentSpawned).mockReturnValue(() => {});
    vi.mocked(annexEventBus.onGroupProjectChanged).mockImplementation((cb) => {
      onGroupProjectChangedCb = cb;
      return unsubChanged;
    });
    vi.mocked(annexEventBus.onBulletinMessage).mockImplementation((cb) => {
      onBulletinMessageCb = cb;
      return unsubBulletin;
    });
  });

  afterEach(() => {
    annexServer.stop();
    permissionQueue.reset();
    annexServer._testing.setPinReusable(false);
  });

  // ── Annex PATCH route (mTLS/reauthorization + fields + negative proof) ──

  describe('PATCH /api/v1/group-projects/:id', () => {
    it('rejects an unpaired caller without client certificate identity (401) and does not mutate state', async () => {
      vi.mocked(groupProjectRegistry.get).mockResolvedValue(makeGroupProject());
      const { port } = await startAndPair();

      asUnpaired();
      const res = await request(port, 'PATCH', '/api/v1/group-projects/gp_1', { name: 'Hijacked' });

      expect(res.status).toBe(401);
      expect(JSON.parse(res.body)).toMatchObject({ error: 'unauthorized' });
      expect(groupProjectRegistry.get).not.toHaveBeenCalled();
      expect(groupProjectHost.update).not.toHaveBeenCalled();
      expect(annexEventBus.emitGroupProjectChanged).not.toHaveBeenCalled();
    });

    it('rejects a satellite-only peer (403 peer_role_not_allowed) without mutating state', async () => {
      vi.mocked(groupProjectRegistry.get).mockResolvedValue(makeGroupProject());
      const { port } = await startAndPair();

      vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: 'satellite' } as never);
      const res = await request(port, 'PATCH', '/api/v1/group-projects/gp_1', { name: 'Forbidden' });

      expect(res.status).toBe(403);
      expect(JSON.parse(res.body)).toMatchObject({ error: 'peer_role_not_allowed' });
      expect(groupProjectRegistry.get).not.toHaveBeenCalled();
      expect(groupProjectHost.update).not.toHaveBeenCalled();
      expect(annexEventBus.emitGroupProjectChanged).not.toHaveBeenCalled();
    });

    it('enforces route-level ctx.requireMtls() reauthorization when a peer is revoked mid-request (401 peer_not_paired)', async () => {
      vi.mocked(groupProjectRegistry.get).mockResolvedValue(makeGroupProject());
      const { port } = await startAndPair();

      // 1st lookup passes outer authenticatePeer(); 2nd lookup fails inside handleGroupProjectPatchRoute's ctx.requireMtls().
      vi.mocked(annexPeers.getPeer)
        .mockReturnValueOnce({ ...TEST_CONTROLLER } as never)
        .mockReturnValueOnce(undefined as never);

      const res = await request(port, 'PATCH', '/api/v1/group-projects/gp_1', { name: 'Revoked' });

      expect(res.status).toBe(401);
      expect(JSON.parse(res.body)).toMatchObject({ error: 'peer_not_paired' });
      expect(groupProjectRegistry.get).not.toHaveBeenCalled();
      expect(groupProjectHost.update).not.toHaveBeenCalled();
      expect(annexEventBus.emitGroupProjectChanged).not.toHaveBeenCalled();
    });

    it('updates name, description, instructions, and metadata fields, strips unknown keys, and emits group-project:changed', async () => {
      const existing = makeGroupProject();
      const expectedFields = {
        name: 'Updated Name',
        description: 'Updated description',
        instructions: 'Follow review checklist',
        metadata: { maxPerTopic: 250, maxTotal: 1000 },
      };
      const updated = makeGroupProject(expectedFields);
      vi.mocked(groupProjectRegistry.get).mockResolvedValue(existing);
      vi.mocked(groupProjectRegistry.update).mockResolvedValue(updated);

      const { port } = await startAndPair();
      const res = await request(port, 'PATCH', '/api/v1/group-projects/gp_1', {
        ...expectedFields,
        unrecognizedField: 'must-not-pass',
      });

      expect(res.status).toBe(200);
      const body = JSON.parse(res.body);
      expect(body).toMatchObject(updated);
      expect(groupProjectHost.update).toHaveBeenCalledWith('gp_1', expectedFields, { author: { label: 'user' } });
      expect(groupProjectRegistry.update).toHaveBeenCalledWith('gp_1', expectedFields);
      expect(annexEventBus.emitGroupProjectChanged).toHaveBeenCalledWith('updated', body);
    });

    it('returns 400 no_fields_to_update when body contains no allowed update fields', async () => {
      vi.mocked(groupProjectRegistry.get).mockResolvedValue(makeGroupProject());

      const { port } = await startAndPair();
      const res = await request(port, 'PATCH', '/api/v1/group-projects/gp_1', { unknownOnly: true });

      expect(res.status).toBe(400);
      expect(JSON.parse(res.body)).toEqual({ error: 'no_fields_to_update' });
      expect(groupProjectHost.update).not.toHaveBeenCalled();
      expect(annexEventBus.emitGroupProjectChanged).not.toHaveBeenCalled();
    });

    it('answers a save the group project refuses with its reason, as a failure', async () => {
      const reason = 'This would turn default tools back on that are off on this group project. Change those switches from an up to date Clubhouse.';
      vi.mocked(groupProjectRegistry.get).mockResolvedValue(makeGroupProject());
      const { GroupProjectHostError } = await import('./group-project-host');
      const refused = Object.assign(new (GroupProjectHostError as unknown as new (message: string) => Error)(reason), { code: 'refused' });
      vi.mocked(groupProjectHost.update).mockRejectedValueOnce(refused);

      const { port } = await startAndPair();
      const res = await request(port, 'PATCH', '/api/v1/group-projects/gp_1', { name: 'Renamed', metadata: { defaultDisabledTools: [], defaultToolsOn: ['wake_agent'] } });

      expect(res.status).toBe(500);
      expect(JSON.parse(res.body)).toEqual({ error: reason });
      // The names a device elsewhere turns on reach the group project with the list.
      expect(groupProjectHost.update).toHaveBeenCalledWith('gp_1', { name: 'Renamed', metadata: { defaultDisabledTools: [], defaultToolsOn: ['wake_agent'] } }, { author: { label: 'user' } });
      expect(groupProjectRegistry.update).not.toHaveBeenCalled();
      expect(annexEventBus.emitGroupProjectChanged).not.toHaveBeenCalled();
    });

    it('returns 404 group_project_not_found when the group project does not exist', async () => {
      vi.mocked(groupProjectRegistry.get).mockResolvedValue(null);

      const { port } = await startAndPair();
      const res = await request(port, 'PATCH', '/api/v1/group-projects/gp_missing', { description: 'Nope' });

      expect(res.status).toBe(404);
      expect(JSON.parse(res.body)).toEqual({ error: 'group_project_not_found' });
      expect(groupProjectHost.update).not.toHaveBeenCalled();
      expect(annexEventBus.emitGroupProjectChanged).not.toHaveBeenCalled();
    });
  });

  // ── Snapshot richness (groupProjects, bulletinDigests, groupProjectMembers) ──

  describe('snapshot group project data richness', () => {
    it('includes groupProjects, per-project bulletinDigests, and per-project groupProjectMembers with live status', async () => {
      const gp1 = makeGroupProject({ id: 'gp_1', name: 'Alpha Squad' });
      const gp2 = makeGroupProject({ id: 'gp_2', name: 'Quiet Squad' });
      const gp1Digest = [{ topic: 'general', messageCount: 3, newMessageCount: 1, latestTimestamp: '2026-01-02T00:00:00.000Z' }];
      const gp2Digest = [{ topic: 'alerts', messageCount: 1, newMessageCount: 0, latestTimestamp: '2026-01-01T12:00:00.000Z' }];

      vi.mocked(groupProjectRegistry.list).mockResolvedValue([gp1, gp2]);
      vi.mocked(getBulletinBoard).mockImplementation((gpId: string) => ({
        getDigest: vi.fn().mockResolvedValue(gpId === 'gp_1' ? gp1Digest : gp2Digest),
      }) as never);
      vi.mocked(bindingManager.getAllBindings).mockReturnValue([
        { agentId: 'agent-live', agentName: 'Live Agent', targetKind: 'group-project', targetId: 'gp_1' },
        { agentId: 'agent-asleep', agentName: '', targetKind: 'group-project', targetId: 'gp_1' },
        { agentId: 'agent-other', agentName: 'Browser Binding', targetKind: 'browser', targetId: 'gp_1' },
      ] as never);
      vi.mocked(ptyManagerModule.isRunning).mockImplementation((id: string) => id === 'agent-live');

      const snapshot = await annexServer._testing.buildSnapshot();

      expect(snapshot.groupProjects).toEqual([gp1, gp2]);
      expect(snapshot.bulletinDigests).toEqual({
        gp_1: gp1Digest,
        gp_2: gp2Digest,
      });
      expect(snapshot.groupProjectMembers).toEqual({
        gp_1: [
          expect.objectContaining({
            agentId: 'agent-live',
            agentName: 'Live Agent',
            status: 'connected',
            runtimeStatus: 'awake',
            lastSeen: expect.any(String),
          }),
          expect.objectContaining({
            agentId: 'agent-asleep',
            agentName: 'agent-asleep',
            status: 'sleeping',
            runtimeStatus: 'asleep',
            lastSeen: expect.any(String),
          }),
        ],
      });
      // Projects with no group-project bindings are omitted rather than populated with empty arrays.
      expect(snapshot.groupProjectMembers).not.toHaveProperty('gp_2');
    });

    it('omits a failing bulletin digest without breaking the rest of the snapshot', async () => {
      const gp1 = makeGroupProject({ id: 'gp_1', name: 'Broken Board' });
      const gp2 = makeGroupProject({ id: 'gp_2', name: 'Healthy Board' });
      const gp2Digest = [{ topic: 'general', messageCount: 2, newMessageCount: 2, latestTimestamp: '2026-01-03T00:00:00.000Z' }];

      vi.mocked(groupProjectRegistry.list).mockResolvedValue([gp1, gp2]);
      vi.mocked(getBulletinBoard).mockImplementation((gpId: string) => ({
        getDigest: gpId === 'gp_1'
          ? vi.fn().mockRejectedValue(new Error('corrupt board'))
          : vi.fn().mockResolvedValue(gp2Digest),
      }) as never);

      const snapshot = await annexServer._testing.buildSnapshot();

      expect(snapshot.groupProjects).toEqual([gp1, gp2]);
      expect(snapshot.bulletinDigests).toEqual({ gp_2: gp2Digest });
      expect(snapshot.bulletinDigests).not.toHaveProperty('gp_1');
    });
  });

  // ── Real-time WebSocket broadcasts ──

  describe('change events (#5470)', () => {
    afterEach(() => {
      resetGroupChangeSignalForTests();
      resetImportsChangeSignalForTests();
      resetAnnexStatusSignalForTests();
      vi.useRealTimers();
    });

    /** The signal's own clock, once the server is up on real timers. Leaves intervals and sockets real. */
    const holdSignalClock = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const socket = (fingerprint?: string) => {
      const ws = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: vi.fn(), close: vi.fn() });
      if (fingerprint) annexServer._testing.wsPeerFingerprints.set(ws as never, fingerprint);
      annexServer._testing.wss!.clients.add(ws as never);
      return ws;
    };

    it('go only to a desktop that agreed to them; an older one and a phone get no new frame', async () => {
      const agreed = 'aa:aa', older = 'bb:bb';
      vi.spyOn(annexControl, 'peerAgreedFeature').mockImplementation((fp, feature) => fp === agreed && feature === 'group-change-events-v1');
      const compare = vi.spyOn(groupProjectRoster, 'changedForReaders').mockResolvedValueOnce([]).mockResolvedValue(['gp_live']);
      resetGroupChangeSignalForTests();
      await startAndPair();
      holdSignalClock();
      const newer = socket(agreed), old = socket(older), phone = socket();
      const frames = (ws: ReturnType<typeof socket>) => ws.send.mock.calls.map(([raw]) => JSON.parse(raw as string) as { type: string; payload: unknown });
      const changes = (ws: ReturnType<typeof socket>) => frames(ws).filter(({ type }) => type === 'bulletin:changed' || type === 'group-project:roster-changed');
      const board = { type: 'bulletin:changed', payload: { projectIds: ['gp_live'] } };

      markBoardChanged(['gp_live']);
      await vi.advanceTimersByTimeAsync(100);
      expect(changes(newer)).toEqual([board]);

      // The first roster comparison finds nothing readers don't have, so nothing is sent.
      markRosterChanged(null);
      await vi.advanceTimersByTimeAsync(100);
      await vi.waitFor(() => expect(compare).toHaveBeenCalledExactlyOnceWith(null));
      expect(changes(newer)).toEqual([board]);
      markRosterChanged(['gp_live']);
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.waitFor(() => expect(changes(newer)).toEqual([board, { type: 'group-project:roster-changed', payload: { projectIds: ['gp_live'] } }]));
      expect(changes(old)).toEqual([]);
      expect(changes(phone)).toEqual([]);

      // The post event everyone already gets is unchanged.
      const message: BulletinMessage = { id: 'msg_1', sender: 'a', topic: 'general', body: 'hi', timestamp: '2026-01-02T00:00:00.000Z' };
      onBulletinMessageCb!('gp_live', message);
      for (const ws of [newer, old, phone]) expect(frames(ws)).toContainEqual({ type: 'bulletin:message', payload: { projectId: 'gp_live', message } });
    });

    it('of imports go only to a desktop that agreed to them, once per burst', async () => {
      const agreed = 'aa:aa', groupsOnly = 'bb:bb';
      vi.spyOn(annexControl, 'peerAgreedFeature').mockImplementation((fp, feature) =>
        (fp === agreed && feature === 'import-change-events-v1') || (fp === groupsOnly && feature === 'group-change-events-v1'));
      resetImportsChangeSignalForTests();
      await startAndPair();
      holdSignalClock();
      const newer = socket(agreed), older = socket(groupsOnly), phone = socket('cc:cc'), unknown = socket();
      const changes = (ws: ReturnType<typeof socket>) => ws.send.mock.calls
        .map(([raw]) => JSON.parse(raw as string) as { type: string; payload: unknown }).filter(({ type }) => type === 'project-imports:changed');
      const event = { type: 'project-imports:changed', payload: {} };

      markImportsChanged(); markImportsChanged();
      await vi.advanceTimersByTimeAsync(99);
      expect(changes(newer)).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(changes(newer)).toEqual([event]);
      markImportsChanged();
      await vi.advanceTimersByTimeAsync(999);
      expect(changes(newer)).toEqual([event]);
      await vi.advanceTimersByTimeAsync(1);
      expect(changes(newer)).toEqual([event, event]);
      for (const ws of [older, phone, unknown]) expect(changes(ws)).toEqual([]);

      annexServer.stop();
      markImportsChanged();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(changes(newer)).toHaveLength(2);
    });

    it('of Annex status are told when the server cannot advertise', async () => {
      const heard = vi.fn();
      resetAnnexStatusSignalForTests();
      onAnnexStatusChanged(heard);
      mockBonjour.publish.mockImplementationOnce(() => { throw new Error('no multicast'); });
      await startAndPair();
      await vi.waitFor(() => expect(heard).toHaveBeenCalled());
      expect(annexServer.getStatus().advertising).toBe(false);
    });

    it('compares no roster while no agreed desktop is connected', async () => {
      const compare = vi.spyOn(groupProjectRoster, 'changedForReaders').mockResolvedValue([]);
      resetGroupChangeSignalForTests();
      await startAndPair();
      holdSignalClock();
      socket('bb:bb');
      markRosterChanged(['before']);
      await vi.advanceTimersByTimeAsync(5_000);

      // Once one connects, only the change after it is compared.
      vi.spyOn(annexControl, 'peerAgreedFeature').mockImplementation((fp) => fp === 'aa:aa');
      socket('aa:aa');
      markRosterChanged(['after']);
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.waitFor(() => expect(compare).toHaveBeenCalledExactlyOnceWith(['after']));
    });
  });

  describe('real-time group project WebSocket broadcasts', () => {
    it('broadcasts group-project:changed, bulletin:message, and group-project:list only to OPEN WS clients and unsubscribes on stop', async () => {
      const project = makeGroupProject({ id: 'gp_live', name: 'Live Squad' });
      const message: BulletinMessage = {
        id: 'msg_42',
        sender: 'agent-1',
        topic: 'general',
        body: 'Status update',
        timestamp: '2026-01-02T00:00:00.000Z',
      };
      vi.mocked(groupProjectRegistry.list).mockResolvedValue([project]);

      await startAndPair();

      const openClient = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: vi.fn(), close: vi.fn() });
      const closedClient = Object.assign(new EventEmitter(), { readyState: 3, send: vi.fn(), ping: vi.fn(), close: vi.fn() });
      annexServer._testing.wss!.clients.add(openClient as never);
      annexServer._testing.wss!.clients.add(closedClient as never);

      expect(onGroupProjectChangedCb).toBeTypeOf('function');
      expect(onBulletinMessageCb).toBeTypeOf('function');
      expect(onRegistryChangeCb).toBeTypeOf('function');

      onGroupProjectChangedCb!('updated', project);
      onBulletinMessageCb!('gp_live', message);
      onRegistryChangeCb!();

      await vi.waitFor(() => {
        expect(openClient.send).toHaveBeenCalledTimes(3);
      });

      const frames = openClient.send.mock.calls.map(([raw]) => JSON.parse(raw as string));
      expect(frames).toContainEqual({ type: 'group-project:changed', payload: { action: 'updated', project } });
      expect(frames).toContainEqual({ type: 'bulletin:message', payload: { projectId: 'gp_live', message } });
      expect(frames).toContainEqual({ type: 'group-project:list', payload: { projects: [project] } });
      expect(closedClient.send).not.toHaveBeenCalled();

      annexServer.stop();
      expect(unsubChanged).toHaveBeenCalledTimes(1);
      expect(unsubBulletin).toHaveBeenCalledTimes(1);
      expect(unsubRegistry).toHaveBeenCalledTimes(1);
    });
  });
});
