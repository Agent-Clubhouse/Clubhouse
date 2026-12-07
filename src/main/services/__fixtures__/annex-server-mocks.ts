/**
 * Module mocks that the Annex server sibling suites (controller terminals, group
 * project, snapshot frames) declare identically, so that importing annex-server
 * never starts Bonjour/mDNS, touches live stores, or broadcasts IPC (#4519).
 *
 * Import this first, straight after vitest: anything imported before it loads
 * without these mocks. Mock each module in one place only. A suite's own vi.mock() of a
 * module listed here loses to this one, so change behavior in a suite with
 * vi.mocked(...) or the exported handles. Defaults set with .mockReturnValue()
 * are cleared by mockReset; each suite's beforeEach sets the ones it needs.
 */
import { vi } from 'vitest';

// Hoisted factories shared by vi.mock blocks below (no TDZ risk during module load).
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

vi.mock('../mobile-group-create', () => ({ runMobileGroupCreate: vi.fn() }));
vi.mock('../annex-other-app-preferences-host', () => ({ createAnnexOtherAppPreferencesRead: () => vi.fn() }));
vi.mock('../human-group-roles', async (original) => ({
  ...await original<typeof import('../human-group-roles')>(),
  humanGroupRoles: { read: vi.fn(), submit: vi.fn(), outcome: vi.fn() },
}));
vi.mock('../annex-notification-settings-host', () => ({ createAnnexNotificationSettingsRead: () => vi.fn() }));
vi.mock('../annex-managed-library-host', () => ({ createAnnexManagedLibraryRead: () => vi.fn() }));
vi.mock('../annex-agent-app-defaults-host', () => ({ createAnnexAgentAppDefaultsRead: () => vi.fn() }));
vi.mock('../mobile-handoffs', () => ({ runMobileHandoff: vi.fn() }));
vi.mock('../mobile-handoff-reads', () => ({ listMobileHandoffs: vi.fn(), mobileHandoffTargets: vi.fn() }));
vi.mock('../annex-agent-launch-catalog-host', () => ({ createAnnexAgentLaunchCatalog: () => ({ read: vi.fn() }) }));
vi.mock('../annex-marketplace-host', () => ({ annexMarketplace: { catalog: vi.fn(), submit: vi.fn(), status: vi.fn() } }));
vi.mock('../annex-actions-host', () => ({ annexActions: { catalog: vi.fn(), admission: vi.fn(), history: vi.fn(), submit: vi.fn(), status: vi.fn() } }));
vi.mock('../annex-helper-settings-host', () => ({ annexHelperSettings: { read: vi.fn(), admission: vi.fn(), submit: vi.fn(), status: vi.fn() } }));
vi.mock('../delete-patch-artifact-host', () => ({ hostDeletePatchArtifacts: () => ({ read: vi.fn(), assertAvailable: vi.fn() }) }));
vi.mock('../delete-patch-command-host', () => ({ hostDeletePatchCommands: vi.fn(() => ({ prepare: vi.fn(), status: vi.fn(), submit: vi.fn(), enabled: false })) }));
vi.mock('../delete-patch-receipt', async (original) => ({
  ...await original<typeof import('../delete-patch-receipt')>(),
  deletePatchExecutorEnabled: () => false,
}));
vi.mock('../annex-terminal-file-drops', () => ({
  createTerminalDropHost: () => ({
    operations: { begin: vi.fn(), chunk: vi.fn(), commit: vi.fn(), status: vi.fn(), abandon: vi.fn(async () => {}) },
    startExisting: vi.fn(async () => {}),
    dispose: vi.fn(),
  }),
}));
vi.mock('../handoff-artifact-host', () => {
  const owner = vi.fn();
  return {
    artifactHost: () => ({ network: vi.fn(), transfer: vi.fn(), owner, readPreview: vi.fn(), listPreviews: vi.fn(), previewPublicationCurrent: vi.fn(), inboxPublicationCurrent: vi.fn() }),
    artifactPeerOwner: owner,
  };
});
vi.mock('../remote-agent-changes', () => ({ readRemoteAgentChanges: vi.fn() }));
vi.mock('../remote-agent-details', () => ({ readRemoteAgentDetails: vi.fn() }));
vi.mock('../remote-agent-settings', () => ({ readRemoteAgentSettings: vi.fn() }));
vi.mock('../project-links-store', () => ({ hydrateProjectLinks: vi.fn(async () => ({})), projectLinksStore: () => ({ groups: vi.fn(() => []), onChange: () => () => {} }) }));
vi.mock('../project-links-network', () => ({ projectLinksCapabilities: () => ({ version: 1, maxRecords: 200 }), receiveProjectLinks: vi.fn(async () => ({ version: 1, records: [] })) }));
vi.mock('../agent-runtime/chat-sent-files', async (original) => ({
  ...await original<typeof import('../agent-runtime/chat-sent-files')>(),
  readSentFile: vi.fn(),
}));
vi.mock('../group-project-network', () => ({
  receiveGroupProjectSync: vi.fn(async () => ({ v: 1, projects: [], unchanged: [], tombstones: [] })),
  receiveGroupProjectWrites: vi.fn(async () => ({ v: 1, results: [] })),
  receiveGroupProjectChanged: vi.fn(),
  groupWriteIncarnation: vi.fn(() => 'test-group-write'),
}));
vi.mock('../handoff-capacity-host', () => ({ receiveCapacityProbe: vi.fn() }));
vi.mock('../handoff-host', () => ({ receiveNetworkHandoff: vi.fn(), receiveHandoffTransfer: vi.fn() }));
vi.mock('../group-project-host', async () =>
  (await import('../__tests__/group-project-host-passthrough')).passthroughHostModule());
vi.mock('../clubhouse-mcp/tools/annex-network-tools', () => ({ setAnnexNetworkToolHost: vi.fn() }));
vi.mock('../annex-client', () => ({ getSatellites: vi.fn(() => []), scan: vi.fn(), startClient: vi.fn(), stopClient: vi.fn(), connect: vi.fn(), forgetSatellite: vi.fn(), retry: vi.fn() }));
vi.mock('../annex-devices', () => ({ listDevices: (): ReturnType<typeof import('../annex-devices').listDevices> => [], removeDevice: () => false }));
vi.mock('../annex-chat-content', () => ({ readMobileChatContent: vi.fn() }));
vi.mock('../agent-runtime/chat-files', async (importOriginal) => ({
  ...await importOriginal<typeof import('../agent-runtime/chat-files')>(),
  agentFolders: vi.fn(async () => ['/test/project/.clubhouse/agents/a', '/test/project']),
}));
vi.mock('../mobile-helper-requests', () => ({
  buildMobileHelperRequests: vi.fn(() => []),
  runHelperCommand: vi.fn(async () => ({ requestId: 'hstart_1', kind: 'start', declined: true })),
}));
vi.mock('../annex-network-profile', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../annex-network-profile')>();
  return { ...actual, annexNetworkProfile: vi.fn(() => ({ host: '127.0.0.1', advertise: true })) };
});
vi.mock('bonjour-service', () => ({
  default: vi.fn().mockImplementation(() => mockBonjour),
}));
vi.mock('../log-service', () => ({
  appLog: vi.fn(),
}));
vi.mock('../agent-delete', () => ({
  deleteAgent: vi.fn(),
  isAgentDeleteMode: (v: unknown) => ['commit-push', 'cleanup-branch', 'save-patch', 'force', 'unregister'].includes(v as string),
}));
vi.mock('../pty-manager', () => ({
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
vi.mock('../file-service', () => ({
  readTree: vi.fn().mockResolvedValue([]),
  readFile: vi.fn().mockResolvedValue(''),
}));
vi.mock('../annex-identity', () => ({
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
vi.mock('../annex-tls', () => ({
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
vi.mock('../annex-peers', async (importOriginal) => ({
  withSavedRoutes: (await importOriginal<typeof import('../annex-peers')>()).withSavedRoutes,
  trustOf: (await importOriginal<typeof import('../annex-peers')>()).trustOf,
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
vi.mock('../annex-event-bus', () => ({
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
vi.mock('../group-project-registry', () => ({
  groupProjectRegistry: {
    list: vi.fn().mockResolvedValue([]),
    get: vi.fn().mockResolvedValue(null),
    update: vi.fn().mockResolvedValue(null),
    onChange: vi.fn().mockReturnValue(() => {}),
  },
}));
vi.mock('../group-project-bulletin', () => ({
  getBulletinBoard: vi.fn().mockReturnValue({
    getDigest: vi.fn().mockResolvedValue([]),
    getTopicMessages: vi.fn().mockResolvedValue([]),
    getAllMessages: vi.fn().mockResolvedValue([]),
    postMessage: vi.fn().mockResolvedValue({ id: 'msg_1', sender: 'test', topic: 'test', body: 'test', timestamp: new Date().toISOString() }),
  }),
}));
vi.mock('../group-project-roles', async (original) => ({
  ...await original<typeof import('../group-project-roles')>(),
  describeGroupProjectRoles: vi.fn(async () => ({ groupProjectId: 'gp_1', own: { deliver: 'allow', wake: 'off', actions: 'allow' }, holders: [{ agentId: 'a1', lead: 'allow', admin: 'off' }] })),
  grantGroupProjectRole: vi.fn(async () => undefined),
}));
vi.mock('../clubhouse-mcp/binding-manager', () => ({
  bindingManager: {
    getAllBindings: vi.fn().mockReturnValue([]),
    getBindingsForAgent: vi.fn(() => []),
    getVersion: vi.fn(() => 0),
  },
}));
vi.mock('../annex-settings', async (original) => ({
  settingsFromPrimary: (await original<typeof import('../annex-settings')>()).settingsFromPrimary,
  peekStatusSettings: (): ReturnType<typeof import('../annex-settings').peekStatusSettings> => null,
  networkEnabled: (s?: { networkEnabled?: boolean }) => s?.networkEnabled !== false,
  getSettings: vi.fn().mockReturnValue({ enableServer: false, enableClient: false, deviceName: 'Test Machine', alias: 'Test Machine', icon: 'computer', color: 'indigo', autoReconnect: false }),
  saveSettings: vi.fn(),
  updateSettings: vi.fn(),
  getLastPorts: vi.fn().mockReturnValue({ mainPort: 0, pairingPort: 0 }),
  saveLastPorts: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../plugin-manifest-registry', () => ({
  listAllManifests: vi.fn().mockReturnValue([]),
}));
vi.mock('../plugin-storage', () => ({
  readKey: vi.fn().mockResolvedValue(null),
  writeKey: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../agent-system', () => ({
  getAvailableOrchestrators: vi.fn().mockReturnValue([]),
  resolveOrchestrator: vi.fn(),
  spawnAgent: vi.fn().mockResolvedValue(undefined),
  killAgent: vi.fn().mockResolvedValue(undefined),
  waitForAgentStopped: vi.fn().mockResolvedValue(true),
  isHeadlessAgent: vi.fn().mockReturnValue(false),
}));
vi.mock('../../../shared/name-generator', async (original) => ({
  ...await original<typeof import('../../../shared/name-generator')>(),
  generateQuickName: vi.fn().mockReturnValue('swift-fox'),
}));
vi.mock('../../../shared/agent-id', () => ({
  generateQuickAgentId: vi.fn().mockImplementation(() => `quick_${Date.now()}_test`),
}));
vi.mock('../annex-project-files', async (original) => ({
  ...await original<typeof import('../annex-project-files')>(),
  projectFileOperation: vi.fn(),
}));
vi.mock('../sound-pack-import-host', () => {
  const ops = { capabilities: vi.fn(), catalog: vi.fn(), review: vi.fn(), commit: vi.fn(), status: vi.fn(), requireSupported: vi.fn(), receive: vi.fn() };
  return { soundPackImportHost: () => ({ ...ops, operations: ops }) };
});
vi.mock('../annex-agent-helper-template-host', () => ({
  annexAgentHelperTemplates: { read: vi.fn(), admit: vi.fn(), submit: vi.fn(), status: vi.fn() },
}));
vi.mock('../annex-agent-icon-host', () => ({ createAnnexAgentIcons: () => hostOpMock() }));
vi.mock('../annex-folder-setting-host', () => ({ createAnnexFolderSettings: () => hostOpMock() }));
vi.mock('../annex-checkpoint-host', () => ({ createAnnexCheckpoints: () => hostOpMock() }));
vi.mock('../annex-agent-instructions-host', () => ({ createAnnexAgentInstructions: () => hostOpMock() }));
vi.mock('../annex-managed-templates-host', () => ({ createAnnexManagedTemplates: () => hostOpMock() }));
vi.mock('../annex-managed-skills-host', () => ({ createAnnexManagedSkills: () => stagedHostOpMock() }));
vi.mock('../annex-managed-mcps-host', () => ({ createAnnexManagedMcps: () => stagedHostOpMock() }));
vi.mock('../annex-managed-parts-host', () => ({ createAnnexManagedParts: () => hostOpMock() }));
vi.mock('../annex-managed-setup-host', () => ({ createAnnexManagedSetup: () => hostOpMock() }));
vi.mock('../annex-agent-provider-skills-host', () => ({ createAnnexAgentProviderSkills: () => ({ inventory: vi.fn(), ...hostOpMock() }) }));
vi.mock('../annex-agent-provider-mcp-host', () => ({ createAnnexAgentProviderMcp: () => hostOpMock() }));
vi.mock('../annex-agent-permissions-host', () => ({ createAnnexAgentPermissions: () => hostOpMock() }));
vi.mock('../annex-group-board-host', () => ({ createAnnexGroupBoard: () => hostOpMock() }));
vi.mock('../annex-group-scope-host', () => ({ createAnnexGroupScope: () => ({ read: vi.fn() }) }));
vi.mock('../annex-group-delete-host', () => ({ createAnnexGroupDelete: () => hostOpMock() }));
vi.mock('../annex-group-scope-apply-host', () => ({ createAnnexGroupScopeApply: () => hostOpMock() }));
vi.mock('../host-availability-host', () => ({ hostAvailability: { read: vi.fn() }, changeHostAvailability: vi.fn() }));

export { mockBonjour, mockBonjourService };
