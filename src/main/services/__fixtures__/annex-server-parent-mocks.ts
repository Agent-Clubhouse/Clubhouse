/**
 * Module mocks for annex-server.test.ts and the suites split from it (#4519).
 * annex-server-mocks serves the other sibling suites, whose factories differ;
 * a suite imports one or the other.
 *
 * Import this first, straight after vitest: anything imported before it loads
 * without these mocks. Mock each module in one place only: a suite's own
 * vi.mock() of a module listed here loses to this one. Each suite assigns
 * suiteTls.credentials from its harness before it starts a server.
 */
import { vi } from 'vitest';
import './annex-server-common-mocks';
import { TEST_CONTROLLER } from './annex-server-harness';

const suiteTls = vi.hoisted(() => ({
  credentials: (): { cert: string; key: string } => { throw new Error('suiteTls.credentials is not assigned'); },
}));

const phoneGroupCreateFixture = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock('../mobile-group-create', () => ({ runMobileGroupCreate: phoneGroupCreateFixture.run }));
const otherPreferencesReadFixture = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('../annex-other-app-preferences-host', () => ({ createAnnexOtherAppPreferencesRead: () => otherPreferencesReadFixture.read }));
const humanRolesFixture = vi.hoisted(() => ({ read: vi.fn(), submit: vi.fn(), outcome: vi.fn() }));
vi.mock('../human-group-roles', async original => ({ ...await original<typeof import('../human-group-roles')>(), humanGroupRoles: humanRolesFixture }));
const notificationReadFixture = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('../annex-notification-settings-host', () => ({ createAnnexNotificationSettingsRead: () => notificationReadFixture.read }));
const libraryReadFixture = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('../annex-managed-library-host', () => ({ createAnnexManagedLibraryRead: () => libraryReadFixture.read }));
const appDefaultsReadFixture = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('../annex-agent-app-defaults-host', () => ({ createAnnexAgentAppDefaultsRead: () => appDefaultsReadFixture.read }));
const mobileHandoffReadFixture = vi.hoisted(() => ({ list: vi.fn(), targets: vi.fn() }));
vi.mock('../mobile-handoff-reads', () => ({ listMobileHandoffs: mobileHandoffReadFixture.list, mobileHandoffTargets: mobileHandoffReadFixture.targets }));
const launchCatalogFixture = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('../annex-agent-launch-catalog-host', () => ({ createAnnexAgentLaunchCatalog: () => launchCatalogFixture }));
const actionsHostFixture = vi.hoisted(() => ({ catalog: vi.fn(), admission: vi.fn(), history: vi.fn(), submit: vi.fn(), status: vi.fn() }));
vi.mock('../annex-actions-host', () => ({ annexActions: actionsHostFixture }));
const helperSettingsHostFixture = vi.hoisted(() => ({ read: vi.fn(), admission: vi.fn(), submit: vi.fn(), status: vi.fn() }));
vi.mock('../annex-helper-settings-host', () => ({ annexHelperSettings: helperSettingsHostFixture }));
const deletePatchHostFixture = vi.hoisted(() => ({ read: vi.fn(), assertAvailable: vi.fn() }));
vi.mock('../delete-patch-artifact-host', () => ({ hostDeletePatchArtifacts: () => deletePatchHostFixture }));
const deletePatchCommandFixture = vi.hoisted(() => ({ prepare: vi.fn(), status: vi.fn(), submit: vi.fn(), enabled: false }));
vi.mock('../delete-patch-command-host', () => ({ hostDeletePatchCommands: vi.fn(() => deletePatchCommandFixture) }));
vi.mock('../delete-patch-receipt', async original => ({ ...await original<typeof import('../delete-patch-receipt')>(), deletePatchExecutorEnabled: () => deletePatchCommandFixture.enabled }));
const terminalDropHostFixture = vi.hoisted(() => ({
  operations: { begin: vi.fn(), chunk: vi.fn(), commit: vi.fn(), status: vi.fn(), abandon: vi.fn(async () => {}) }, startExisting: vi.fn(async () => {}), dispose: vi.fn(),
}));
vi.mock('../annex-terminal-file-drops', () => ({ createTerminalDropHost: () => terminalDropHostFixture }));
const humanArtifactFixture = vi.hoisted(() => ({ network: vi.fn(), transfer: vi.fn(), owner: vi.fn(), readPreview: vi.fn(), listPreviews: vi.fn(), previewPublicationCurrent: vi.fn(), inboxPublicationCurrent: vi.fn() }));
vi.mock('../handoff-artifact-host', () => ({ artifactHost: () => humanArtifactFixture, artifactPeerOwner: humanArtifactFixture.owner }));
const snapshotLinks = vi.hoisted(() => ({ groups: vi.fn(() => []), onChange: () => () => {} }));
vi.mock('../project-links-store', () => ({ hydrateProjectLinks: vi.fn(async () => ({})), projectLinksStore: () => snapshotLinks, changeProjectLinksFromController: vi.fn() }));
const networkToolHost = vi.hoisted(() => ({ host: undefined as import('../clubhouse-mcp/tools/annex-network-tools').AnnexNetworkToolHost | undefined }));
vi.mock('../clubhouse-mcp/tools/annex-network-tools', () => ({
  setAnnexNetworkToolHost: (host: import('../clubhouse-mcp/tools/annex-network-tools').AnnexNetworkToolHost) => { networkToolHost.host = host; },
}));
vi.mock('../annex-devices', () => ({ listDevices: (): ReturnType<typeof import('../annex-devices').listDevices> => [], removeDevice: () => false }));
vi.mock('../agent-runtime/handshake-retry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../agent-runtime/handshake-retry')>();
  return { ...actual, retryAgentHandshake: vi.fn(actual.retryAgentHandshake) };
});
vi.mock('../cli-config-scopes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../cli-config-scopes')>();
  return { ...actual, readCliConfigScopes: vi.fn(actual.readCliConfigScopes) };
});
vi.mock('../experimental-settings', () => {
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

// An in-memory main store running the real shared rules (#2458).
vi.mock('../project-state-store', async () => {
  const shared = await import('../../../shared/project-state');
  let state = shared.DEFAULT_PROJECT_STATE;
  const listeners = new Set<(change: unknown) => void>();
  return {
    isProjectStateReady: vi.fn(() => false),
    getProjectState: () => state,
    onProjectStateChange: (listener: (change: unknown) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    applyProjectStateChange: vi.fn((op: import('../../../shared/project-state').ProjectStateOp) => {
      const next = shared.applyProjectStateOp(state, op);
      if (next === state) return false;
      state = next;
      for (const listener of listeners) listener({ state, acked: {} });
      return true;
    }),
    setForTests: (next: import('../../../shared/project-state').ProjectState) => { state = next; },
  };
});

// An in-memory main store running the real shared rules (#2467).
vi.mock('../finished-quick-agents-store', async () => {
  const shared = await import('../../../shared/finished-quick-agents');
  let state: import('../../../shared/finished-quick-agents').FinishedQuickAgents = {};
  const listeners = new Set<(change: unknown) => void>();
  return {
    isFinishedQuickAgentsReady: vi.fn(() => false),
    getFinishedQuickAgents: () => state,
    onFinishedQuickAgentsChange: (listener: (change: unknown) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    applyFinishedQuickAgentChange: vi.fn((op: import('../../../shared/finished-quick-agents').FinishedQuickAgentOp) => {
      const next = shared.applyFinishedQuickAgentOp(state, op);
      if (next === state) return false;
      state = next;
      for (const listener of listeners) listener({ state, acked: {} });
      return true;
    }),
    setForTests: (next: import('../../../shared/finished-quick-agents').FinishedQuickAgents) => { state = next; },
  };
});
vi.mock('../mobile-agents', () => ({
  buildCreateOptions: vi.fn(async (project: { id: string }) => ({ projectId: project.id, orchestrators: [], suggestedName: 'brave-otter' })),
  buildAgentSettings: vi.fn(async (project: { id: string }, config: { id: string }, live?: string) => ({ agentId: config.id, projectId: project.id, state: live ?? 'sleeping', settings: {} })),
  buildAgentSettingsOptions: vi.fn(async () => ({ orchestrators: [], idleSleep: { minutes: [15, 30, 60, 240], appMinutes: 30 } })),
  buildAgentDetails: vi.fn(async () => ({ branch: 'agent/standby', worktreePath: null, worktree: null, mcpIds: [], changes: null })),
  createMobileAgent: vi.fn(async () => ({ agentId: 'durable_new', state: 'creating' })),
  updateMobileAgent: vi.fn(async () => ({ agentId: 'a', settings: { name: { value: 'calm-otter' }, color: { value: 'rose' }, emoji: { value: null },
    model: { value: 'default' }, orchestrator: { value: 'codex-cli' }, freeAgentMode: { value: true }, access: { value: 'auto' } } })),
  mobileOrchestration: vi.fn(({ orchestrate, access, control, maxHelpers }: Record<string, unknown>) => ({ orchestrate, access, control, maxHelpers })),
}));

// Real HTTP sockets in this suite must never expose test fixtures to the LAN.
// Bonjour itself is mocked here; retain its branch coverage independently.
// Membership has its own tests (annex-network-membership.test.ts).
const membershipMock = vi.hoisted(() => ({ onChange: null as null | (() => void) }));
vi.mock('../annex-network-membership', () => ({
  unknownPeerReason: vi.fn(() => 'unknown'),
  initNetworkMembership: vi.fn(),
  noteLocalJoin: vi.fn(),
  // Pairing ids (#3107): fixed, so answers and fixtures don't change from run to run.
  ownPairing: vi.fn(() => undefined),
  readPairing: (v: { id?: unknown; joinedAt?: unknown } | null | undefined) => (v && typeof v.id === 'string' && typeof v.joinedAt === 'string' ? { id: v.id, joinedAt: v.joinedAt } : undefined),
  pairingForJoiner: vi.fn((_fp: string, offered?: { id: string; joinedAt: string }) => offered ?? { id: '6f1c2a3e-0000-4000-8000-00000000a001', joinedAt: '2026-11-08T10:00:00.000Z' }),
  ensureOwnPairing: vi.fn(() => ({ id: '6f1c2a3e-0000-4000-8000-00000000aaaa', joinedAt: '2026-11-01T09:00:00.000Z' })),
  adoptOwnPairing: vi.fn(),
  noteLocalRemoval: vi.fn(),
  renameMember: vi.fn(() => true),
  currentView: vi.fn(() => ({ members: [], removals: [] })),
  vouchFromPhone: vi.fn(() => ({ added: [], skipped: [] })),
  onMembershipChanged: vi.fn((l: () => void) => { membershipMock.onChange = l; return () => { membershipMock.onChange = null; }; }),
}));
vi.mock('../annex-network-profile', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../annex-network-profile')>();
  return { ...actual, annexNetworkProfile: vi.fn((_env: NodeJS.ProcessEnv | undefined, loopbackOnly?: boolean) => ({ host: '127.0.0.1', advertise: !loopbackOnly })) };
});
const mockBonjourService = { stop: vi.fn(), on: vi.fn() };
const mockBonjour = {
  publish: vi.fn(() => mockBonjourService),
  destroy: vi.fn(),
};

// Mock bonjour-service before importing annex-server
vi.mock('bonjour-service', () => ({
  default: vi.fn(function () { return mockBonjour; }),
}));

// Mock project-store
vi.mock('../project-store', async (original) => ({
  peekProjectsChecked: (await original<typeof import('../project-store')>()).peekProjectsChecked,
  projectRegistryMutationState: vi.fn(() => ({ generation: 0, pending: false })),
  list: vi.fn(() => []),
  reorder: vi.fn(async () => []),
  readIconData: vi.fn().mockReturnValue(null),
  iconFilePath: vi.fn(),
  onProjectsChanged: vi.fn(() => () => {}),
}));

// Mock agent-config
vi.mock('../agent-config', async (importOriginal) => {
  const { AgentNotFoundError, ManagedAgentClubhouseFeaturesError } = await importOriginal<typeof import('../agent-config')>();
  const listDurable = vi.fn((_projectPath: string): { id: string; createdAt: string; disposedAt?: string }[] => []);
  return {
  AgentNotFoundError,
  ManagedAgentClubhouseFeaturesError,
  listDurable,
  reorderDurable: vi.fn(async () => []),
  updateDurableConfig: vi.fn(),
  setClubhouseFeatures: vi.fn(),
  peekDurableConfigsChecked: vi.fn(),
  // Only the Dispatcher helper store reads, as complete and empty: no helpers.
  peekDurableConfigsComplete: vi.fn(async (projectPath: string) => (projectPath.endsWith('dispatcher-helpers') ? { agents: [], complete: true } : undefined)),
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
  createDurable: vi.fn(async () => ({ id: 'durable_new', name: 'test-agent', color: 'indigo', createdAt: '2025-01-01' })),
  deleteForce: vi.fn(async () => ({ ok: true, message: 'Deleted the agent and its worktree' })),
  deleteUnregister: vi.fn(async () => ({ ok: true, message: 'Removed' })),
  deleteCommitAndPush: vi.fn(async () => ({ ok: true, message: 'Committed' })),
  deleteWithCleanupBranch: vi.fn(async () => ({ ok: true, message: 'Cleaned' })),
  getWorktreeStatus: vi.fn(async () => ({ isValid: true, branch: 'main', uncommittedFiles: [], unpushedCommits: [], hasRemote: true })),
  getDisposeChecks: vi.fn().mockResolvedValue({ dirty: 0, unpushed: 0, unmerged: 0 }),
  resolveHelpersForDelete: vi.fn().mockResolvedValue({ ok: true, message: 'No helpers', helperIds: [] }),
  getBackupInfo: vi.fn().mockResolvedValue(null),
  restoreFromBackup: vi.fn().mockResolvedValue({ restoredCount: 0, agents: [] }),
  updateSessionName: vi.fn().mockResolvedValue(undefined),
};
});
vi.mock('../disposed-helper-cleanup', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../disposed-helper-cleanup')>();
  return { ...actual, removeDisposedHelpersOf: vi.fn(async () => 0) };
});
vi.mock('../helper-index', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../helper-index')>();
  return { ...actual, listHelpersEverywhere: vi.fn(async () => []) };
});
vi.mock('../orchestration-policy', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../orchestration-policy')>();
  return {
    ...actual,
    resolveHelperLaunchSettings: vi.fn(async () => ({
      freeAgentMode: false,
      permissionMode: 'auto' as const,
      access: 'ask' as const,
      level: 'standard' as const,
      ceiling: 'standard' as const,
      ceilingAccess: 'ask' as const,
      clamped: false,
    })),
    turnOffOrchestration: vi.fn(async () => ({ ok: true, message: 'Orchestration turned off', helperIds: [] })),
  };
});
vi.mock('../agent-grants-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../agent-grants-service')>();
  return {
    ...actual,
    readAgentGrants: vi.fn(async () => ({ rows: [], carried: [], helper: false, dispatcher: false, orchestrates: false })),
    setAgentGrant: vi.fn(),
    resetAgentGrants: vi.fn(),
    undoAgentGrantChange: vi.fn(),
  };
});
vi.mock('../clubhouse-mcp/tool-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../clubhouse-mcp/tool-registry')>();
  return { ...actual, grantToolMap: vi.fn(() => ({ 'agent.read': ['read_output'] })) };
});

// The delete service (#3199): its own tests cover settling helpers and stopping the agent.
vi.mock('../agent-delete', () => ({
  deleteAgent: vi.fn(async () => ({ ok: true, message: 'Deleted the agent and its worktree', deleted: true })),
  isAgentDeleteMode: (v: unknown) => ['commit-push', 'cleanup-branch', 'save-patch', 'force', 'unregister'].includes(v as string),
}));

// Shell id vs agent inventory: tested in controller-shell-identity.test.ts; here no id names an agent unless a test says so.
vi.mock('../controller-shell-identity', () => ({
  shellIdNamesKnownAgent: vi.fn(() => false),
  shellIdMayNameAgent: vi.fn(async () => false),
}));
// Mock pty-manager
vi.mock('../pty-manager', () => ({
  getBuffer: vi.fn(() => ''),
  getSerializedBufferSnapshot: vi.fn().mockResolvedValue({ data: '', seq: 0 }),
  isRunning: vi.fn(() => false),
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

// Mock file-service
vi.mock('../file-service', () => ({
  readTree: vi.fn(async () => []),
  readFile: vi.fn(async () => ''),
}));

// Mock annex-tls: the suite runs a real TLS server with throwaway credentials, and
// these say which paired peer each connection is (see TEST_CONTROLLER in annex-server-harness).
vi.mock('../annex-tls', () => ({
  // Credentials are still generated on first use, when a server is first created.
  createTlsServerOptions: vi.fn(() => ({ ...suiteTls.credentials(), requestCert: true, rejectUnauthorized: false })),
  extractPeerFingerprint: vi.fn(() => TEST_CONTROLLER.fingerprint),
  extractPeerCertificateFingerprint: vi.fn(() => TEST_CONTROLLER.tlsCertificateFingerprint),
  extractPeerCertificateDer: vi.fn().mockReturnValue(undefined),
  verifyCertBinding: vi.fn().mockReturnValue(false),
  getCertificateFingerprint: vi.fn().mockReturnValue(undefined),
  certificatePemFromDer: (der: Buffer) => `-----BEGIN CERTIFICATE-----\n${der.toString('base64')}\n-----END CERTIFICATE-----\n`,
  sameCertificateFingerprint: (a?: string, b?: string) => {
    const norm = (v?: string) => v?.replace(/[:\s]/g, '').toLowerCase() ?? '';
    return /^[0-9a-f]{64}$/.test(norm(a)) && norm(a) === norm(b);
  },
}));

// Mock annex-peers
vi.mock('../annex-peers', async (importOriginal) => ({
  // The real rule for keeping saved routes when a device pairs again (#3608).
  withSavedRoutes: (await importOriginal<typeof import('../annex-peers')>()).withSavedRoutes,
  trustOf: (await importOriginal<typeof import('../annex-peers')>()).trustOf,
  controlsThisMachine: (p?: { role?: string; networkPending?: boolean } | null) => !p?.networkPending && (p?.role === 'controller' || p?.role === 'member'),
  controlledFromHere: (p?: { role?: string; kind?: string } | null) => p?.role === 'satellite' || (p?.role === 'member' && p.kind !== 'phone'),
  checkBruteForce: vi.fn(() => ({ allowed: true, delayMs: 0, locked: false, attemptsRemaining: 3 })),
  recordFailedAttempt: vi.fn(),
  recordSuccessfulAttempt: vi.fn(),
  forgiveFailedAttempt: vi.fn(),
  addPeer: vi.fn(),
  getPeer: vi.fn((fp: string) => (fp === TEST_CONTROLLER.fingerprint ? { ...TEST_CONTROLLER } : undefined)),
  updateLastSeen: vi.fn(),
  recordClientInfo: vi.fn(),
  readClientInfo: vi.fn(() => null),
  recordLastSeen: vi.fn(),
  // The snapshot lists other computers' Dispatchers (#3349): none unless a test pairs one.
  listPeers: vi.fn(() => []),
  listPeersForDisplay: vi.fn().mockReturnValue([]),
  removePeer: vi.fn(),
  removeAllPeers: vi.fn(),
  assertPairingStoreWritable: vi.fn(),
  assertSavedPairingCurrent: vi.fn(),
  removePeerIfCurrent: vi.fn().mockReturnValue('not-removed'),
  unlockPairing: vi.fn(),
  // The real rule: older entries (no role, or no pin) need pairing again.
  peerNeedsPairing: (peer: { role?: string; tlsCertificateFingerprint?: string; tlsCertificatePem?: string }) =>
    !peer.role || !peer.tlsCertificateFingerprint || (peer.role === 'satellite' && !peer.tlsCertificatePem),
}));

// Mock annex-event-bus
vi.mock('../annex-event-bus', () => ({
  setActive: vi.fn(),
  onPtyData: vi.fn(() => () => {}),
  onHookEvent: vi.fn(() => () => {}),
  onPtyExit: vi.fn(() => () => {}),
  onAgentSpawned: vi.fn(() => () => {}),
  onGroupProjectChanged: vi.fn().mockReturnValue(() => {}),
  onBulletinMessage: vi.fn().mockReturnValue(() => {}),
  emitGroupProjectChanged: vi.fn(),
  emitBulletinMessage: vi.fn(),
}));

// Mock group-project modules
vi.mock('../group-project-registry', () => ({
  groupProjectRegistry: {
    list: vi.fn().mockResolvedValue([]),
    peek: vi.fn().mockResolvedValue([]),
    get: vi.fn().mockResolvedValue(null),
    update: vi.fn().mockResolvedValue(null),
    touch: vi.fn(),
    onChange: vi.fn().mockReturnValue(() => {}),
  },
}));
const rolesView = { groupProjectId: 'gp_1', own: { deliver: 'allow', wake: 'off', actions: 'allow' }, holders: [{ agentId: 'a1', lead: 'allow', admin: 'off' }] };
vi.mock('../group-project-roles', async (original) => ({
  ...await original<typeof import('../group-project-roles')>(),
  describeGroupProjectRoles: vi.fn(async () => rolesView),
  grantGroupProjectRole: vi.fn(async () => undefined),
}));
vi.mock('../clubhouse-mcp/binding-manager', () => ({
  bindingManager: {
    getAllBindings: vi.fn().mockReturnValue([]),
    getBindingsForAgent: vi.fn(() => []),
    getVersion: vi.fn(() => 0),
    restoreInstructions: vi.fn(),
    setInstructions: vi.fn(),
    bind: vi.fn(() => true),
    unbind: vi.fn(),
    setDisabledTools: vi.fn(),
  },
}));

// Mock theme-service
vi.mock('../theme-service', () => ({
  getActiveThemeId: vi.fn().mockReturnValue('catppuccin-mocha'),
  getSettings: vi.fn().mockReturnValue({ themeId: 'catppuccin-mocha' }),
}));

// Mock annex-settings
vi.mock('../annex-settings', async original => ({
  settingsFromPrimary: (await original<typeof import('../annex-settings')>()).settingsFromPrimary,
  peekStatusSettings: (): ReturnType<typeof import('../annex-settings').peekStatusSettings> => null,
  networkEnabled: (s?: { networkEnabled?: boolean }) => s?.networkEnabled !== false,
  getSettings: vi.fn(() => ({ enabled: false, deviceName: 'Test Machine', alias: 'Test Machine', icon: 'computer', color: 'indigo', autoReconnect: false })),
  saveSettings: vi.fn(),
  updateSettings: vi.fn(),
  getLastPorts: vi.fn(() => ({ mainPort: 0, pairingPort: 0 })),
  saveLastPorts: vi.fn(async () => undefined),
}));

// Mock plugin-manifest-registry
vi.mock('../plugin-manifest-registry', () => ({
  listAllManifests: vi.fn().mockReturnValue([]),
  initializeTrustedManifests: vi.fn().mockResolvedValue(undefined),
  getManifest: vi.fn().mockReturnValue(undefined),
}));

// Mock plugin-storage
vi.mock('../plugin-storage', async (original) => ({
  ...await original<typeof import('../plugin-storage')>(),
  readKey: vi.fn(async () => null),
  writeKey: vi.fn().mockResolvedValue(undefined),
}));

// Mock annex-identity
vi.mock('../annex-identity', () => ({
  // No identity yet as far as the Annex Network hello goes: it then sends none.
  getIdentity: vi.fn().mockReturnValue(null),
  getOrCreateIdentity: vi.fn(() => ({
    publicKey: 'fake-public-key',
    privateKey: 'fake-private-key',
    fingerprint: 'AA:BB:CC:DD',
  })),
  getPublicIdentity: vi.fn(() => ({
    publicKey: 'fake-public-key',
    fingerprint: 'AA:BB:CC:DD',
  })),
  computeFingerprint: vi.fn(() => 'dd:ee:ff'),
}));

// Mock agent-system
vi.mock('../agent-system', () => ({
  getAvailableOrchestrators: vi.fn(() => []),
  resolveOrchestrator: vi.fn(),
  spawnAgent: vi.fn(async () => undefined),
  killAgent: vi.fn().mockResolvedValue(undefined),
  waitForAgentStopped: vi.fn(async () => true),
  isHeadlessAgent: vi.fn(() => false),
}));

// Mock name-generator
vi.mock('../../../shared/name-generator', async original => ({
  ...await original<typeof import('../../../shared/name-generator')>(),
  generateQuickName: vi.fn(() => 'swift-fox'),
}));

// Mock agent-id (generateQuickAgentId) — default returns a stable unique value per call
vi.mock('../../../shared/agent-id', () => ({
  generateQuickAgentId: vi.fn().mockImplementation(() => `quick_${Date.now()}_test`),
}));

// Mock ipc-broadcast (used for notifying renderer of annex-spawned agents)
const mockBroadcastToAllWindows = vi.fn();
vi.mock('../../util/ipc-broadcast', () => ({
  onWindowBroadcast: vi.fn(() => vi.fn()),
  broadcastToAllWindows: (...args: unknown[]) => mockBroadcastToAllWindows(...args),
}));
vi.mock('../annex-project-files', async original => ({ ...(await original<typeof import('../annex-project-files')>()), projectFileOperation: vi.fn() }));
const soundImportFixture = vi.hoisted(() => ({ capabilities: vi.fn(), catalog: vi.fn(), review: vi.fn(), commit: vi.fn(), status: vi.fn(), requireSupported: vi.fn(), receive: vi.fn() }));
vi.mock('../sound-pack-import-host', () => ({ soundPackImportHost: () => ({ ...soundImportFixture, operations: soundImportFixture }) }));
const agentHelperTemplateFixture = vi.hoisted(() => ({ read: vi.fn(), admit: vi.fn(), submit: vi.fn(), status: vi.fn() }));
vi.mock('../annex-agent-helper-template-host', () => ({ annexAgentHelperTemplates: agentHelperTemplateFixture }));
const hostPickFixture = vi.hoisted(() => ({
  checkpoint: { read: vi.fn(), operations: { admit: vi.fn(), submit: vi.fn(), status: vi.fn() } },
  icon: { read: vi.fn(), operations: { admit: vi.fn(), submit: vi.fn(), status: vi.fn() } },
  folder: { read: vi.fn(), operations: { admit: vi.fn(), submit: vi.fn(), status: vi.fn() } },
  instructions: { read: vi.fn(), operations: { admit: vi.fn(), submit: vi.fn(), status: vi.fn() } },
  providerMcp: { read: vi.fn(), operations: { admit: vi.fn(), submit: vi.fn(), status: vi.fn() } },
  permissions: { read: vi.fn(), operations: { admit: vi.fn(), submit: vi.fn(), status: vi.fn() } },
  managedTemplates: { read: vi.fn(), operations: { admit: vi.fn(), submit: vi.fn(), status: vi.fn() } },
  managedParts: { read: vi.fn(), operations: { admit: vi.fn(), submit: vi.fn(), status: vi.fn() } },
  managedSkills: { read: vi.fn(), begin: vi.fn(), chunk: vi.fn(), append: vi.fn(), seal: vi.fn(), status: vi.fn(), discard: vi.fn(), assertStageCurrent: vi.fn(), operations: { admit: vi.fn(), submit: vi.fn(), status: vi.fn() } },
  managedMcps: { read: vi.fn(), begin: vi.fn(), chunk: vi.fn(), append: vi.fn(), seal: vi.fn(), status: vi.fn(), discard: vi.fn(), assertStageCurrent: vi.fn(), operations: { admit: vi.fn(), submit: vi.fn(), status: vi.fn() } },
  managedSetup: { read: vi.fn(), operations: { admit: vi.fn(), submit: vi.fn(), status: vi.fn() } },
  providerSkills: { inventory: vi.fn(), read: vi.fn(), operations: { admit: vi.fn(), submit: vi.fn(), status: vi.fn() } },
  board: { read: vi.fn(), operations: { admit: vi.fn(), submit: vi.fn(), status: vi.fn() } },
  scope: { read: vi.fn() },
  groupDelete: { read: vi.fn(), operations: { admit: vi.fn(), submit: vi.fn(), status: vi.fn() } },
  scopeApply: { read: vi.fn(), operations: { admit: vi.fn(), submit: vi.fn(), status: vi.fn() } },
}));
vi.mock('../annex-agent-icon-host', () => ({ createAnnexAgentIcons: () => hostPickFixture.icon }));
vi.mock('../annex-folder-setting-host', () => ({ createAnnexFolderSettings: () => hostPickFixture.folder }));
vi.mock('../annex-checkpoint-host', () => ({ createAnnexCheckpoints: () => hostPickFixture.checkpoint }));
vi.mock('../annex-agent-instructions-host', () => ({ createAnnexAgentInstructions: () => hostPickFixture.instructions }));
vi.mock('../annex-managed-templates-host', () => ({ createAnnexManagedTemplates: () => hostPickFixture.managedTemplates }));
vi.mock('../annex-managed-skills-host', () => ({ createAnnexManagedSkills: () => hostPickFixture.managedSkills }));
vi.mock('../annex-managed-mcps-host', () => ({ createAnnexManagedMcps: () => hostPickFixture.managedMcps }));
vi.mock('../annex-managed-parts-host', () => ({ createAnnexManagedParts: () => hostPickFixture.managedParts }));
vi.mock('../annex-managed-setup-host', () => ({ createAnnexManagedSetup: () => hostPickFixture.managedSetup }));
vi.mock('../annex-agent-provider-skills-host', () => ({ createAnnexAgentProviderSkills: () => hostPickFixture.providerSkills }));
vi.mock('../annex-agent-provider-mcp-host', () => ({ createAnnexAgentProviderMcp: () => hostPickFixture.providerMcp }));
vi.mock('../annex-agent-permissions-host', () => ({ createAnnexAgentPermissions: () => hostPickFixture.permissions }));
vi.mock('../annex-group-board-host', () => ({ createAnnexGroupBoard: () => hostPickFixture.board }));
vi.mock('../annex-group-scope-host', () => ({ createAnnexGroupScope: () => hostPickFixture.scope }));
vi.mock('../annex-group-delete-host', () => ({ createAnnexGroupDelete: () => hostPickFixture.groupDelete }));
vi.mock('../annex-group-scope-apply-host', () => ({ createAnnexGroupScopeApply: () => hostPickFixture.scopeApply }));
const availabilityRoute = vi.hoisted(() => ({ read: vi.fn(), change: vi.fn() }));
vi.mock('../host-availability-host', () => ({ hostAvailability: { read: availabilityRoute.read }, changeHostAvailability: availabilityRoute.change }));

export {
  phoneGroupCreateFixture,
  otherPreferencesReadFixture,
  humanRolesFixture,
  notificationReadFixture,
  libraryReadFixture,
  appDefaultsReadFixture,
  mobileHandoffReadFixture,
  launchCatalogFixture,
  actionsHostFixture,
  helperSettingsHostFixture,
  deletePatchHostFixture,
  deletePatchCommandFixture,
  terminalDropHostFixture,
  humanArtifactFixture,
  snapshotLinks,
  networkToolHost,
  mockBonjour,
  rolesView,
  mockBroadcastToAllWindows,
  soundImportFixture,
  agentHelperTemplateFixture,
  hostPickFixture,
  availabilityRoute,
  suiteTls,
};
