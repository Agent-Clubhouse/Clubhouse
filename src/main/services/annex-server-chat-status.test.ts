import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Retain the established Annex server import boundary from the controller-terminal
// suite. These cases use real status, chat-runtime registry and replay behavior;
// they never start a server, create TLS credentials or use the socket harness.
// Hoisted factories shared by vi.mock blocks below (no TDZ risk during module load).
const {
  mockBonjour,
  hostOpMock,
  stagedHostOpMock,
  mockBroadcastToAllWindows,
} = vi.hoisted(() => {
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
  return {
    mockBonjourService: service,
    mockBonjour: bonjour,
    hostOpMock: hostOp,
    stagedHostOpMock: stagedHostOp,
    mockBroadcastToAllWindows: vi.fn(),
  };
});

// Mock the same main-process dependencies as annex-server.test.ts so importing
// annex-server never starts Bonjour/mDNS, touches live stores, or broadcasts IPC.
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
    setForTests: (next: import('../../shared/project-state').ProjectState) => { state = next; },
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
    setForTests: (next: import('../../shared/finished-quick-agents').FinishedQuickAgents) => { state = next; },
  };
});
vi.mock('./mobile-agents', () => ({
  buildCreateOptions: vi.fn(async (project: { id: string }) => ({ projectId: project.id, orchestrators: [], suggestedName: 'brave-otter' })),
  buildAgentSettings: vi.fn(async (project: { id: string }, config: { id: string }, live?: string) => ({ agentId: config.id, projectId: project.id, state: live ?? 'sleeping', settings: {} })),
  buildAgentSettingsOptions: vi.fn(async () => ({ orchestrators: [], idleSleep: { minutes: [15, 30, 60, 240], appMinutes: 30 } })),
  buildAgentDetails: vi.fn(async () => ({ branch: 'agent/standby', worktreePath: null, worktree: null, mcpIds: [], changes: null })),
  createMobileAgent: vi.fn(async () => ({ agentId: 'durable_new', state: 'creating' })),
  updateMobileAgent: vi.fn(async () => ({ agentId: 'a', settings: { name: { value: 'calm-otter' }, color: { value: 'rose' }, emoji: { value: null },
    model: { value: 'default' }, orchestrator: { value: 'codex-cli' }, freeAgentMode: { value: true }, access: { value: 'auto' } } })),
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
  onMembershipChanged: vi.fn(() => () => {}),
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
  onProjectsChanged: vi.fn(() => () => {}),
}));
vi.mock('./agent-config', () => {
  const listDurable = vi.fn().mockReturnValue([]);
  return {
    listDurable,
    reorderDurable: vi.fn(async () => []),
    updateDurableConfig: vi.fn(),
    peekDurableConfigsChecked: vi.fn(),
    onAgentConfigChanged: vi.fn(() => () => {}),
    agentConfigGeneration: vi.fn(() => 0),
    getDurableConfig: vi.fn(),
    peekDurableConfigs: async (projectPath: string) => listDurable(projectPath),
    peekCachedDurableConfig: (_projectPath: string, id: string) => listDurable(_projectPath).find((config: { id: string }) => config.id === id) ?? null,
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
  onWindowBroadcast: vi.fn(() => vi.fn()),
  broadcastToAllWindows: (...args: unknown[]) => mockBroadcastToAllWindows(...args),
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
import * as _eventReplay from './annex-event-replay';
import { registerChatRuntime, clearChatRuntimes } from './agent-runtime';

// #2208: a chat agent's hook status goes stale mid-turn; the snapshot follows its chat session.
describe('annex-server getDetailedStatus for chat agents', () => {
  const { detailedStatusCache, getDetailedStatus } = annexServer._testing;
  const NOW = 1_800_000_000_000;

  function chatRuntime(agentId: string, state: string, turnStartedAt: number | null = null) {
    registerChatRuntime({ agentId, kind: 'chat', isRunning: () => true, getState: () => state, getTurnStartedAt: () => turnStartedAt } as unknown as Parameters<typeof registerChatRuntime>[0]);
  }

  beforeEach(() => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    detailedStatusCache.clear();
    clearChatRuntimes();
  });

  afterEach(() => {
    vi.mocked(Date.now).mockRestore();
    detailedStatusCache.clear();
    clearChatRuntimes();
  });

  it('reads Working 31s after the last tool event while the chat turn runs', () => {
    detailedStatusCache.set('chat_a', { state: 'idle', message: 'Thinking', timestamp: NOW - 31_000 });
    chatRuntime('chat_a', 'running');
    expect(getDetailedStatus('chat_a')).toMatchObject({ state: 'working' });
  });

  it('reads Working for a turn that has had no tool event yet, timed from the turn start', () => {
    chatRuntime('chat_a', 'running', NOW - 60_000);
    expect(getDetailedStatus('chat_a')).toEqual({ state: 'working', message: 'Working', timestamp: NOW - 60_000 });
  });

  it('keeps a fresh tool verb while the turn runs', () => {
    const fresh = { state: 'working' as const, message: 'Editing App.tsx', toolName: 'Edit', timestamp: NOW - 2_000 };
    detailedStatusCache.set('chat_a', fresh);
    chatRuntime('chat_a', 'running');
    expect(getDetailedStatus('chat_a')).toEqual(fresh);
  });

  it('reads Needs you while the chat session waits for input', () => {
    chatRuntime('chat_a', 'waiting_input');
    expect(getDetailedStatus('chat_a')).toMatchObject({ state: 'needs_permission' });
  });

  it('reads Done once the chat turn has ended', () => {
    detailedStatusCache.set('chat_a', { state: 'working', message: 'Bash', timestamp: NOW - 1_000 });
    chatRuntime('chat_a', 'idle');
    expect(getDetailedStatus('chat_a')).toMatchObject({ state: 'idle' });
  });

  it('still drops a terminal agent status older than 30s', () => {
    detailedStatusCache.set('pty_a', { state: 'working', message: 'Bash', timestamp: NOW - 31_000 });
    expect(getDetailedStatus('pty_a')).toBeNull();
    expect(detailedStatusCache.has('pty_a')).toBe(false);
  });

  it('keeps a fresh terminal agent status', () => {
    const fresh = { state: 'working' as const, message: 'Bash', timestamp: NOW - 5_000 };
    detailedStatusCache.set('pty_a', fresh);
    expect(getDetailedStatus('pty_a')).toEqual(fresh);
  });
});

// #2211: between snapshots, satellites and iOS get a chat agent's status on each chat state change.
describe('annex-server chat status push', () => {
  const { detailedStatusCache, pushChatStatus, lastChatStatusPush } = annexServer._testing;
  const NOW = 1_800_000_000_000;
  let state = 'idle';
  let turnStartedAt: number | null = null;
  let seq = 0;
  let sinceSeq = 0;

  function chatEvent(type: string, data: unknown = {}, ts = NOW): any {
    return { v: 1, agentId: 'chat_a', sessionId: 's1', seq: ++seq, ts, type, data };
  }

  function statusPushes(): Array<{ id: string; kind: string; status: string; detailedStatus: { state: string; message: string; timestamp: number } }> {
    return (_eventReplay.getEventsSince(sinceSeq) ?? [])
      .filter((e) => e.type === 'agent:status')
      .map((e) => e.payload as any);
  }

  beforeEach(() => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    detailedStatusCache.clear();
    lastChatStatusPush.clear();
    clearChatRuntimes();
    state = 'idle';
    turnStartedAt = null;
    registerChatRuntime({ agentId: 'chat_a', kind: 'chat', isRunning: () => true, getState: () => state, getTurnStartedAt: () => turnStartedAt } as unknown as Parameters<typeof registerChatRuntime>[0]);
    // The previous turn ended with a stop hook event: Done.
    detailedStatusCache.set('chat_a', { state: 'idle', message: 'Idle', timestamp: NOW - 120_000 });
    sinceSeq = _eventReplay.pushEvent('test:marker', null);
  });

  afterEach(() => {
    vi.mocked(Date.now).mockRestore();
    detailedStatusCache.clear();
    lastChatStatusPush.clear();
    clearChatRuntimes();
  });

  it('pushes Working when a turn starts, with no tool event, and not again for its session_state', () => {
    // As the runtime publishes them: turn_started before it sets 'running'.
    turnStartedAt = NOW - 1_000;
    pushChatStatus(chatEvent('turn_started', {}, NOW - 1_000));
    state = 'running';
    pushChatStatus(chatEvent('session_state', { state: 'running' }));

    const pushes = statusPushes();
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toMatchObject({ id: 'chat_a', kind: 'durable', status: 'running' });
    expect(pushes[0].detailedStatus).toEqual({ state: 'working', message: 'Working', timestamp: NOW - 1_000 });
    // The turn_started event that produced this push is its activity time.
    expect((pushes[0] as { lastActivityAt?: number }).lastActivityAt).toBe(NOW - 1_000);
    // The same status a snapshot reports.
    expect(pushes[0].detailedStatus).toEqual(annexServer._testing.getDetailedStatus('chat_a'));
  });

  it('pushes nothing for streamed chunks, messages or thoughts during a long think', () => {
    turnStartedAt = NOW - 1_000;
    pushChatStatus(chatEvent('turn_started'));
    state = 'running';
    pushChatStatus(chatEvent('session_state', { state: 'running' }));
    const afterStart = statusPushes().length;

    for (let i = 0; i < 20; i++) {
      pushChatStatus(chatEvent('agent_thought_chunk', { text: 'hmm' }));
      pushChatStatus(chatEvent('agent_message_chunk', { text: 'x' }));
    }
    pushChatStatus(chatEvent('agent_message', { text: 'done thinking' }));
    pushChatStatus(chatEvent('usage', {}));

    expect(statusPushes()).toHaveLength(afterStart);
  });

  it('pushes Done when the turn ends', () => {
    turnStartedAt = NOW - 60_000;
    pushChatStatus(chatEvent('turn_started'));
    state = 'running';
    pushChatStatus(chatEvent('session_state', { state: 'running' }));

    // turn_ended is published first; its stop hook event may land before or after.
    pushChatStatus(chatEvent('turn_ended', { stopReason: 'end_turn' }));
    detailedStatusCache.set('chat_a', { state: 'idle', message: 'Idle', timestamp: NOW });
    turnStartedAt = null;
    state = 'idle';
    pushChatStatus(chatEvent('session_state', { state: 'idle' }));

    const pushes = statusPushes();
    expect(pushes.map((p) => p.detailedStatus.state)).toEqual(['working', 'idle']);
    expect(pushes[1].detailedStatus).toMatchObject({ state: 'idle', message: 'Idle' });
  });

  it('pushes Done even when no hook status is left', () => {
    detailedStatusCache.clear();
    pushChatStatus(chatEvent('turn_started'));
    pushChatStatus(chatEvent('turn_ended'));
    expect(statusPushes().map((p) => p.detailedStatus)).toEqual([
      { state: 'working', message: 'Working', timestamp: NOW },
      { state: 'idle', message: 'Idle', timestamp: NOW },
    ]);
  });

  it('pushes Needs you when the session waits for an answer, then Working again', () => {
    state = 'running';
    pushChatStatus(chatEvent('session_state', { state: 'running' }));
    state = 'waiting_input';
    pushChatStatus(chatEvent('session_state', { state: 'waiting_input' }));
    state = 'running';
    pushChatStatus(chatEvent('session_state', { state: 'running' }));

    expect(statusPushes().map((p) => p.detailedStatus.message)).toEqual(['Working', 'Has a question', 'Working']);
  });

  it('pushes nothing for an agent no chat runtime runs', () => {
    clearChatRuntimes();
    pushChatStatus(chatEvent('turn_started'));
    pushChatStatus(chatEvent('session_state', { state: 'running' }));
    expect(statusPushes()).toHaveLength(0);
  });

  it('marks a quick agent with its project so older iOS builds keep it running', () => {
    annexServer._testing.trackedQuickAgents.set('chat_a', {
      id: 'chat_a', name: 'q', kind: 'quick', status: 'running', prompt: '', model: null,
      orchestrator: null, freeAgentMode: false, parentAgentId: 'durable_1', projectId: 'proj_1',
    } as any);
    try {
      pushChatStatus(chatEvent('turn_started'));
      expect(statusPushes()[0]).toMatchObject({ id: 'chat_a', kind: 'quick', status: 'running', projectId: 'proj_1', parentAgentId: 'durable_1' });
    } finally {
      annexServer._testing.trackedQuickAgents.delete('chat_a');
    }
  });
});
