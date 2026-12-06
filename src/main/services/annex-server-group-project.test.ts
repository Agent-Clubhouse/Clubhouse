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
import { EventEmitter } from 'events';
import Bonjour from 'bonjour-service';

const { mockBonjourService, mockBonjour, hostOpMock, stagedHostOpMock } = vi.hoisted(() => {
  const service = { stop: vi.fn(), on: vi.fn() };
  const bonjour = {
    publish: vi.fn().mockReturnValue(service),
    destroy: vi.fn(),
  };
  const hostOp = () => ({ read: vi.fn(), operations: { admit: vi.fn(), submit: vi.fn(), status: vi.fn() } });
  const stagedHostOp = () => ({
    read: vi.fn(), begin: vi.fn(), chunk: vi.fn(), append: vi.fn(), seal: vi.fn(), status: vi.fn(), discard: vi.fn(), assertStageCurrent: vi.fn(),
    operations: { admit: vi.fn(), submit: vi.fn(), status: vi.fn() },
  });
  return { mockBonjourService: service, mockBonjour: bonjour, hostOpMock: hostOp, stagedHostOpMock: stagedHostOp };
});

vi.mock('./mobile-group-create', () => ({ runMobileGroupCreate: vi.fn() }));
vi.mock('./annex-other-app-preferences-host', () => ({ createAnnexOtherAppPreferencesRead: () => vi.fn() }));
vi.mock('./human-group-roles', async (original) => ({
  ...await original<typeof import('./human-group-roles')>(),
  humanGroupRoles: { read: vi.fn(), submit: vi.fn(), outcome: vi.fn() },
}));
vi.mock('./annex-notification-settings-host', () => ({ createAnnexNotificationSettingsRead: () => vi.fn() }));
vi.mock('./annex-managed-library-host', () => ({ createAnnexManagedLibraryRead: () => vi.fn() }));
vi.mock('./annex-agent-app-defaults-host', () => ({ createAnnexAgentAppDefaultsRead: () => vi.fn() }));
vi.mock('./mobile-handoffs', () => ({ runMobileHandoff: vi.fn() }));
vi.mock('./mobile-handoff-reads', () => ({ listMobileHandoffs: vi.fn(), mobileHandoffTargets: vi.fn() }));
vi.mock('./annex-agent-launch-catalog-host', () => ({ createAnnexAgentLaunchCatalog: () => ({ read: vi.fn() }) }));
vi.mock('./annex-marketplace-host', () => ({ annexMarketplace: { catalog: vi.fn(), submit: vi.fn(), status: vi.fn() } }));
vi.mock('./annex-actions-host', () => ({ annexActions: { catalog: vi.fn(), admission: vi.fn(), history: vi.fn(), submit: vi.fn(), status: vi.fn() } }));
vi.mock('./annex-helper-settings-host', () => ({ annexHelperSettings: { read: vi.fn(), admission: vi.fn(), submit: vi.fn(), status: vi.fn() } }));
vi.mock('./delete-patch-artifact-host', () => ({ hostDeletePatchArtifacts: () => ({ read: vi.fn(), assertAvailable: vi.fn() }) }));
vi.mock('./delete-patch-command-host', () => ({ hostDeletePatchCommands: vi.fn(() => ({ prepare: vi.fn(), status: vi.fn(), submit: vi.fn(), enabled: false })) }));
vi.mock('./delete-patch-receipt', async (original) => ({
  ...await original<typeof import('./delete-patch-receipt')>(),
  deletePatchExecutorEnabled: () => false,
}));
vi.mock('./annex-terminal-file-drops', () => ({
  createTerminalDropHost: () => ({
    operations: { begin: vi.fn(), chunk: vi.fn(), commit: vi.fn(), status: vi.fn(), abandon: vi.fn(async () => {}) },
    startExisting: vi.fn(async () => {}),
    dispose: vi.fn(),
  }),
}));
vi.mock('./handoff-artifact-host', () => {
  const owner = vi.fn();
  return {
    artifactHost: () => ({ network: vi.fn(), transfer: vi.fn(), owner, readPreview: vi.fn(), listPreviews: vi.fn(), previewPublicationCurrent: vi.fn(), inboxPublicationCurrent: vi.fn() }),
    artifactPeerOwner: owner,
  };
});
vi.mock('./remote-agent-changes', () => ({ readRemoteAgentChanges: vi.fn() }));
vi.mock('./remote-agent-details', () => ({ readRemoteAgentDetails: vi.fn() }));
vi.mock('./remote-agent-settings', () => ({ readRemoteAgentSettings: vi.fn() }));
vi.mock('./project-links-store', () => ({ hydrateProjectLinks: vi.fn(async () => ({})), projectLinksStore: () => ({ groups: vi.fn(() => []), onChange: () => () => {} }) }));
vi.mock('./project-links-network', () => ({ projectLinksCapabilities: () => ({ version: 1, maxRecords: 200 }), receiveProjectLinks: vi.fn(async () => ({ version: 1, records: [] })) }));
vi.mock('./agent-runtime/chat-sent-files', async (original) => ({
  ...await original<typeof import('./agent-runtime/chat-sent-files')>(),
  readSentFile: vi.fn(),
}));
vi.mock('./group-project-network', () => ({
  receiveGroupProjectSync: vi.fn(async () => ({ v: 1, projects: [], unchanged: [], tombstones: [] })),
  receiveGroupProjectWrites: vi.fn(async () => ({ v: 1, results: [] })),
  receiveGroupProjectChanged: vi.fn(),
  groupWriteIncarnation: vi.fn(() => 'test-group-write'),
}));
vi.mock('./handoff-capacity-host', () => ({ receiveCapacityProbe: vi.fn() }));
vi.mock('./handoff-host', () => ({ receiveNetworkHandoff: vi.fn(), receiveHandoffTransfer: vi.fn() }));
vi.mock('./group-project-host', async () =>
  (await import('./__tests__/group-project-host-passthrough')).passthroughHostModule());
vi.mock('./clubhouse-mcp/tools/annex-network-tools', () => ({ setAnnexNetworkToolHost: vi.fn() }));
vi.mock('./annex-client', () => ({ getSatellites: vi.fn(() => []), scan: vi.fn(), startClient: vi.fn(), stopClient: vi.fn(), connect: vi.fn(), forgetSatellite: vi.fn(), retry: vi.fn() }));
vi.mock('./annex-devices', () => ({ listDevices: () => [], removeDevice: () => false }));
vi.mock('./annex-chat-content', () => ({ readMobileChatContent: vi.fn() }));
vi.mock('./agent-runtime/chat-files', async (importOriginal) => ({
  ...await importOriginal<typeof import('./agent-runtime/chat-files')>(),
  agentFolders: vi.fn(async () => ['/test/project/.clubhouse/agents/a', '/test/project']),
}));
vi.mock('./mobile-helper-requests', () => ({
  buildMobileHelperRequests: vi.fn(() => []),
  runHelperCommand: vi.fn(async () => ({ requestId: 'hstart_1', kind: 'start', declined: true })),
}));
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
vi.mock('./annex-network-profile', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./annex-network-profile')>();
  return { ...actual, annexNetworkProfile: vi.fn(() => ({ host: '127.0.0.1', advertise: true })) };
});
vi.mock('bonjour-service', () => ({
  default: vi.fn().mockImplementation(() => mockBonjour),
}));
vi.mock('./log-service', () => ({
  appLog: vi.fn(),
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
vi.mock('./agent-delete', () => ({
  deleteAgent: vi.fn(),
  isAgentDeleteMode: (v: unknown) => ['commit-push', 'cleanup-branch', 'save-patch', 'force', 'unregister'].includes(v as string),
}));
vi.mock('./pty-manager', () => ({
  getBuffer: vi.fn().mockReturnValue(''),
  getSerializedBufferSnapshot: vi.fn().mockResolvedValue({ data: '', seq: 0 }),
  isRunning: vi.fn().mockReturnValue(false),
  isStopping: vi.fn().mockReturnValue(false),
  processIdentity: vi.fn(),
  getShellCwd: vi.fn(),
  write: vi.fn(),
  writeBinary: vi.fn(),
  isShellBusy: vi.fn().mockReturnValue(false),
  resize: vi.fn(),
  spawnShell: vi.fn().mockResolvedValue(undefined),
  killShell: vi.fn().mockReturnValue(true),
  unknownBufferSnapshot: vi.fn().mockReturnValue({ data: '', seq: 0 }),
}));
vi.mock('./file-service', () => ({
  readTree: vi.fn().mockResolvedValue([]),
  readFile: vi.fn().mockResolvedValue(''),
}));
vi.mock('./annex-identity', () => ({
  getIdentity: vi.fn().mockReturnValue(null),
  getOrCreateIdentity: vi.fn().mockReturnValue({
    publicKey: 'fake-public-key',
    privateKey: 'fake-private-key',
    fingerprint: 'AA:BB:CC:DD',
    createdAt: '2025-01-01T00:00:00.000Z',
  }),
  getPublicIdentity: vi.fn().mockReturnValue({
    publicKey: 'fake-public-key',
    fingerprint: 'AA:BB:CC:DD',
  }),
  computeFingerprint: vi.fn().mockReturnValue('dd:ee:ff'),
}));
vi.mock('./annex-tls', () => ({
  createTlsServerOptions: vi.fn(),
  extractPeerFingerprint: vi.fn().mockReturnValue(null),
  extractPeerCertificateFingerprint: vi.fn().mockReturnValue(undefined),
  extractPeerCertificateDer: vi.fn().mockReturnValue(undefined),
  verifyCertBinding: vi.fn().mockReturnValue(false),
  getCertificateFingerprint: vi.fn().mockReturnValue(undefined),
  certificatePemFromDer: (der: Buffer) => `-----BEGIN CERTIFICATE-----\n${der.toString('base64')}\n-----END CERTIFICATE-----\n`,
  sameCertificateFingerprint: (a?: string, b?: string) => {
    const norm = (v?: string) => v?.replace(/[:\s]/g, '').toLowerCase() ?? '';
    return /^[0-9a-f]{64}$/.test(norm(a)) && norm(a) === norm(b);
  },
}));
vi.mock('./annex-peers', async (importOriginal) => ({
  withSavedRoutes: (await importOriginal<typeof import('./annex-peers')>()).withSavedRoutes,
  trustOf: (await importOriginal<typeof import('./annex-peers')>()).trustOf,
  controlsThisMachine: (p?: { role?: string; networkPending?: boolean } | null) => !p?.networkPending && (p?.role === 'controller' || p?.role === 'member'),
  controlledFromHere: (p?: { role?: string; kind?: string } | null) => p?.role === 'satellite' || (p?.role === 'member' && p.kind !== 'phone'),
  checkBruteForce: vi.fn().mockReturnValue({ allowed: true, delayMs: 0, locked: false, attemptsRemaining: 3 }),
  recordFailedAttempt: vi.fn(),
  recordSuccessfulAttempt: vi.fn(),
  forgiveFailedAttempt: vi.fn(),
  addPeer: vi.fn(),
  getPeer: vi.fn().mockReturnValue(null),
  updateLastSeen: vi.fn(),
  recordClientInfo: vi.fn(),
  readClientInfo: vi.fn(() => null),
  recordLastSeen: vi.fn(),
  listPeers: vi.fn().mockReturnValue([]),
  listPeersForDisplay: vi.fn().mockReturnValue([]),
  removePeer: vi.fn(),
  removeAllPeers: vi.fn(),
  assertPairingStoreWritable: vi.fn(),
  assertSavedPairingCurrent: vi.fn(),
  removePeerIfCurrent: vi.fn().mockReturnValue('not-removed'),
  unlockPairing: vi.fn(),
  peerNeedsPairing: (peer: { role?: string; tlsCertificateFingerprint?: string; tlsCertificatePem?: string }) =>
    !peer.role || !peer.tlsCertificateFingerprint || (peer.role === 'satellite' && !peer.tlsCertificatePem),
}));
vi.mock('./annex-event-bus', () => ({
  setActive: vi.fn(),
  onPtyData: vi.fn().mockReturnValue(() => {}),
  onHookEvent: vi.fn().mockReturnValue(() => {}),
  onPtyExit: vi.fn().mockReturnValue(() => {}),
  onAgentSpawned: vi.fn().mockReturnValue(() => {}),
  onGroupProjectChanged: vi.fn().mockReturnValue(() => {}),
  onBulletinMessage: vi.fn().mockReturnValue(() => {}),
  emitGroupProjectChanged: vi.fn(),
  emitBulletinMessage: vi.fn(),
}));
vi.mock('./group-project-registry', () => ({
  groupProjectRegistry: {
    list: vi.fn().mockResolvedValue([]),
    get: vi.fn().mockResolvedValue(null),
    update: vi.fn().mockResolvedValue(null),
    onChange: vi.fn().mockReturnValue(() => {}),
  },
}));
vi.mock('./group-project-bulletin', () => ({
  getBulletinBoard: vi.fn().mockReturnValue({
    getDigest: vi.fn().mockResolvedValue([]),
    getTopicMessages: vi.fn().mockResolvedValue([]),
    getAllMessages: vi.fn().mockResolvedValue([]),
    postMessage: vi.fn().mockResolvedValue({ id: 'msg_1', sender: 'test', topic: 'test', body: 'test', timestamp: new Date().toISOString() }),
  }),
}));
vi.mock('./group-project-roles', async (original) => ({
  ...await original<typeof import('./group-project-roles')>(),
  describeGroupProjectRoles: vi.fn(async () => ({ groupProjectId: 'gp_1', own: { deliver: 'allow', wake: 'off', actions: 'allow' }, holders: [{ agentId: 'a1', lead: 'allow', admin: 'off' }] })),
  grantGroupProjectRole: vi.fn(async () => undefined),
}));
vi.mock('./clubhouse-mcp/binding-manager', () => ({
  bindingManager: {
    getAllBindings: vi.fn().mockReturnValue([]),
    getBindingsForAgent: vi.fn(() => []),
    getVersion: vi.fn(() => 0),
  },
}));
vi.mock('./theme-service', () => ({
  getActiveThemeId: vi.fn().mockReturnValue('catppuccin-mocha'),
  getSettings: vi.fn().mockReturnValue({ themeId: 'catppuccin-mocha' }),
}));
vi.mock('./annex-settings', async (original) => ({
  settingsFromPrimary: (await original<typeof import('./annex-settings')>()).settingsFromPrimary,
  peekStatusSettings: () => null,
  networkEnabled: (s?: { networkEnabled?: boolean }) => s?.networkEnabled !== false,
  getSettings: vi.fn().mockReturnValue({ enableServer: false, enableClient: false, deviceName: 'Test Machine', alias: 'Test Machine', icon: 'computer', color: 'indigo', autoReconnect: false }),
  saveSettings: vi.fn(),
  updateSettings: vi.fn(),
  getLastPorts: vi.fn().mockReturnValue({ mainPort: 0, pairingPort: 0 }),
  saveLastPorts: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('./plugin-manifest-registry', () => ({
  listAllManifests: vi.fn().mockReturnValue([]),
}));
vi.mock('./plugin-storage', () => ({
  readKey: vi.fn().mockResolvedValue(null),
  writeKey: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('./agent-system', () => ({
  getAvailableOrchestrators: vi.fn().mockReturnValue([]),
  resolveOrchestrator: vi.fn(),
  spawnAgent: vi.fn().mockResolvedValue(undefined),
  killAgent: vi.fn().mockResolvedValue(undefined),
  waitForAgentStopped: vi.fn().mockResolvedValue(true),
  isHeadlessAgent: vi.fn().mockReturnValue(false),
}));
vi.mock('../../shared/name-generator', async (original) => ({
  ...await original<typeof import('../../shared/name-generator')>(),
  generateQuickName: vi.fn().mockReturnValue('swift-fox'),
}));
vi.mock('../../shared/agent-id', () => ({
  generateQuickAgentId: vi.fn().mockImplementation(() => `quick_${Date.now()}_test`),
}));
vi.mock('../util/ipc-broadcast', () => ({
  onWindowBroadcast: () => () => {},
  broadcastToAllWindows: vi.fn(),
}));
vi.mock('./annex-project-files', async (original) => ({
  ...await original<typeof import('./annex-project-files')>(),
  projectFileOperation: vi.fn(),
}));
vi.mock('./sound-pack-import-host', () => {
  const ops = { capabilities: vi.fn(), catalog: vi.fn(), review: vi.fn(), commit: vi.fn(), status: vi.fn(), requireSupported: vi.fn(), receive: vi.fn() };
  return { soundPackImportHost: () => ({ ...ops, operations: ops }) };
});
vi.mock('./annex-agent-helper-template-host', () => ({
  annexAgentHelperTemplates: { read: vi.fn(), admit: vi.fn(), submit: vi.fn(), status: vi.fn() },
}));
vi.mock('./annex-agent-icon-host', () => ({ createAnnexAgentIcons: () => hostOpMock() }));
vi.mock('./annex-folder-setting-host', () => ({ createAnnexFolderSettings: () => hostOpMock() }));
vi.mock('./annex-checkpoint-host', () => ({ createAnnexCheckpoints: () => hostOpMock() }));
vi.mock('./annex-agent-instructions-host', () => ({ createAnnexAgentInstructions: () => hostOpMock() }));
vi.mock('./annex-managed-templates-host', () => ({ createAnnexManagedTemplates: () => hostOpMock() }));
vi.mock('./annex-managed-skills-host', () => ({ createAnnexManagedSkills: () => stagedHostOpMock() }));
vi.mock('./annex-managed-mcps-host', () => ({ createAnnexManagedMcps: () => stagedHostOpMock() }));
vi.mock('./annex-managed-parts-host', () => ({ createAnnexManagedParts: () => hostOpMock() }));
vi.mock('./annex-managed-setup-host', () => ({ createAnnexManagedSetup: () => hostOpMock() }));
vi.mock('./annex-agent-provider-skills-host', () => ({ createAnnexAgentProviderSkills: () => ({ inventory: vi.fn(), ...hostOpMock() }) }));
vi.mock('./annex-agent-provider-mcp-host', () => ({ createAnnexAgentProviderMcp: () => hostOpMock() }));
vi.mock('./annex-agent-permissions-host', () => ({ createAnnexAgentPermissions: () => hostOpMock() }));
vi.mock('./annex-group-board-host', () => ({ createAnnexGroupBoard: () => hostOpMock() }));
vi.mock('./annex-group-scope-host', () => ({ createAnnexGroupScope: () => ({ read: vi.fn() }) }));
vi.mock('./annex-group-delete-host', () => ({ createAnnexGroupDelete: () => hostOpMock() }));
vi.mock('./annex-group-scope-apply-host', () => ({ createAnnexGroupScopeApply: () => hostOpMock() }));
vi.mock('./host-availability-host', () => ({ hostAvailability: { read: vi.fn() }, changeHostAvailability: vi.fn() }));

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
    vi.mocked(themeService.getActiveThemeId).mockReturnValue('catppuccin-mocha');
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
