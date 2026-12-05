import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import http from 'http';
import https from 'https';
import forgeLib from 'node-forge';
import fs from 'fs';
import { readFileSync } from 'node:fs';
import os from 'os';
import path from 'path';
import { createHash } from 'crypto';
import { nativeImage } from 'electron';
import Bonjour from 'bonjour-service';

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
import { annexNetworkProfile } from './annex-network-profile';
import * as annexPeers from './annex-peers';
import * as annexEventBus from './annex-event-bus';
import * as projectStore from './project-store';
import { _resetRepoKeysForTesting, repoKeysFor } from './project-repo-keys';
import * as agentConfigModule from './agent-config';
import * as ptyManagerModule from './pty-manager';
import * as agentSystem from './agent-system';
import * as _eventReplay from './annex-event-replay';
import * as permissionQueue from './annex-permission-queue';
import * as pluginManifestRegistry from './plugin-manifest-registry';
import * as pluginStorage from './plugin-storage';
import * as fileServiceModule from './file-service';
import { appLog } from './log-service';
import { MOBILE_WS_FRAME_MAX_BYTES, SNAPSHOT_FRAME_MAX_BYTES, SNAPSHOT_ICONS_MAX_BYTES } from '../../shared/icon-limits';
import { registerChatRuntime, clearChatRuntimes, publishChatEvent } from './agent-runtime';

/** Throwaway TLS credentials for the suite's server and clients (loopback only). */
let testCredentials: { cert: string; key: string } | null = null;
function suiteCredentials(): { cert: string; key: string } {
  if (testCredentials) return testCredentials;
  const keys = forgeLib.pki.rsa.generateKeyPair(2048);
  const cert = forgeLib.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date(Date.now() - 60_000);
  cert.validity.notAfter = new Date(Date.now() + 86_400_000);
  cert.setSubject([{ name: 'commonName', value: 'annex-server-test' }]);
  cert.setIssuer(cert.subject.attributes);
  cert.sign(keys.privateKey, forgeLib.md.sha256.create());
  testCredentials = { cert: forgeLib.pki.certificateToPem(cert), key: forgeLib.pki.privateKeyToPem(keys.privateKey) };
  return testCredentials;
}

/** The paired controller every suite connection presents unless a test says otherwise. */
const TEST_CONTROLLER = {
  fingerprint: 'c0:c0:c0:c0',
  publicKey: 'controller-public-key',
  alias: 'Test Controller',
  icon: 'computer',
  color: 'indigo',
  pairedAt: '2026-01-01T00:00:00.000Z',
  lastSeen: '2026-01-01T00:00:00.000Z',
  role: 'controller' as const,
  tlsCertificateFingerprint: 'AB:CD:EF:01',
};

function request(port: number, method: string, routePath: string, body?: unknown, headers?: Record<string, string>): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const plain = port === (annexServer.getStatus() as { pairingPort?: number }).pairingPort;
    const transport = plain ? http : https;
    const req = transport.request({
      hostname: '127.0.0.1',
      port,
      path: routePath,
      method,
      ...(plain ? {} : { ...suiteCredentials(), rejectUnauthorized: false, agent: false }),
      headers: {
        'Content-Type': 'application/json',
        ...headers,
      },
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode || 0, body: data }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
}

/** Starts the server; every request then comes from TEST_CONTROLLER, already paired and pinned. */
async function startAndPair(): Promise<{ port: number; token: string; pin: string }> {
  annexServer.start();
  await vi.waitFor(() => expect(annexServer.getStatus().port).toBeGreaterThan(0));
  const status = annexServer.getStatus();
  const previousPorts = annexSettings.getLastPorts();
  if (previousPorts.mainPort) expect(status.port).toBe(previousPorts.mainPort);
  if (previousPorts.pairingPort) expect(status.pairingPort).toBe(previousPorts.pairingPort);
  return { port: status.port, token: 'ignored-bearer', pin: status.pin };
}

/** The next connection presents no paired identity. */
function asUnpaired(): void {
  vi.mocked(annexTls.extractPeerFingerprint).mockReturnValueOnce(null);
}

function authHeaders(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

describe('annex-server', () => {
  beforeEach(() => {
    vi.mocked(annexNetworkProfile).mockImplementation((_env, loopbackOnly) => ({ host: '127.0.0.1', advertise: !loopbackOnly }));
    vi.mocked(agentSystem.waitForAgentStopped).mockResolvedValue(true);
    // Re-apply mock return values after mockReset clears them
    vi.mocked(annexSettings.getSettings).mockReturnValue({
      enableServer: false, enableClient: false, deviceName: 'Test Machine', alias: 'Test Machine', icon: 'computer', color: 'indigo', autoReconnect: false,
    });
    vi.mocked(annexSettings.getLastPorts).mockReturnValue({ mainPort: 0, pairingPort: 0 });
    vi.mocked(annexSettings.saveLastPorts).mockResolvedValue(undefined);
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
    vi.mocked(agentConfigModule.listDurable).mockReturnValue([] as never);
    vi.mocked(ptyManagerModule.getBuffer).mockReturnValue('');
    vi.mocked(ptyManagerModule.isRunning).mockReturnValue(false);
    vi.mocked(fileServiceModule.readTree).mockResolvedValue([]);
    vi.mocked(fileServiceModule.readFile).mockResolvedValue('');
    vi.mocked(agentSystem.isHeadlessAgent).mockReturnValue(false);
    vi.mocked(agentSystem.spawnAgent).mockResolvedValue(undefined);
    vi.mocked(agentSystem.getAvailableOrchestrators).mockReturnValue([]);
    vi.mocked(pluginStorage.readKey).mockResolvedValue(null);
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
  });

  afterEach(() => {
    annexServer.stop();
    permissionQueue.reset(); // Test isolation; transport shutdown deliberately preserves live requests.
    annexServer._testing.setPinReusable(false);
  });

  // ---------------------------------------------------------------------------
  // Snapshot frame size: icons can't push a frame past the phone's limit
  // ---------------------------------------------------------------------------

  describe('snapshot frame size', () => {
    const MIB = 1024 * 1024;
    /** A PNG header giving the side, padded to `size`. */
    function pngBytes(size: number, side: number): Buffer {
      const header = Buffer.from('89504e470d0a1a0a0000000d4948445200000000000000000806000000', 'hex');
      header.writeUInt32BE(side, 16);
      header.writeUInt32BE(side, 20);
      return Buffer.concat([header, Buffer.alloc(Math.max(0, size - header.length), 0xa7)]);
    }
    const THUMBNAIL = pngBytes(64, 128);
    let dir: string;

    const pngFile = (size: number, side = 2000) => pngBytes(size, side);

    function writeIcon(name: string, bytes: Buffer | string): string {
      fs.writeFileSync(path.join(dir, name), bytes);
      return name;
    }

    function fakeDecoder() {
      return vi.spyOn(nativeImage, 'createFromBuffer').mockReturnValue({
        isEmpty: () => false,
        getSize: () => ({ width: 2000, height: 2000 }),
        resize: () => ({ toPNG: () => THUMBNAIL }),
      } as never);
    }

    async function connect() {
      const ws = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: () => {}, close: () => {} });
      annexServer._testing.wsAuthTypes.set(ws as never, 'bearer');
      annexServer._testing.wss!.clients.add(ws as never);
      annexServer._testing.wss!.emit('connection', ws);
      await vi.waitFor(() => expect(ws.send.mock.calls.some(([data]) => (data as string).startsWith('{"type":"snapshot"'))).toBe(true), { timeout: 20_000 });
      const frame = ws.send.mock.calls.map(([data]) => data as string).find((data) => data.startsWith('{"type":"snapshot"'))!;
      annexServer._testing.wss!.clients.delete(ws as never);
      return { bytes: Buffer.byteLength(frame), payload: JSON.parse(frame).payload };
    }

    function serveAgentsWithIcons(icons: string[]) {
      vi.mocked(projectStore.list).mockReturnValue([{ id: 'proj_1', name: 'P', path: '/p' }] as never);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue(
        icons.map((icon, i) => ({ id: `a${i}`, name: `a${i}`, color: 'indigo', icon, createdAt: '2025-01-01' })) as never,
      );
    }

    beforeEach(async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'annex-icons-'));
      vi.mocked(pluginManifestRegistry.listAllManifests).mockReturnValue([]);
      const { groupProjectRegistry } = await import('./group-project-registry');
      vi.mocked(groupProjectRegistry.list).mockResolvedValue([]);
      const themeService = await import('./theme-service');
      vi.mocked(themeService.getSettings).mockReturnValue({ themeId: 'catppuccin-mocha' } as never);
      // The stores as they are: a whole file as a data URL, or its path.
      const readAsDataUrl = async (name: string) => `data:image/png;base64,${readFileSync(path.join(dir, name)).toString('base64')}`;
      vi.mocked(agentConfigModule.readAgentIconData).mockImplementation(readAsDataUrl);
      vi.mocked(projectStore.readIconData).mockImplementation(readAsDataUrl);
      const filePath = async (name: string) => path.join(dir, name);
      vi.mocked(agentConfigModule.agentIconFilePath).mockImplementation(filePath);
      vi.mocked(projectStore.iconFilePath).mockImplementation(filePath);
      annexServer.start();
      await new Promise((r) => setTimeout(r, 100));
    });

    afterEach(() => {
      vi.restoreAllMocks();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    it('a helper\'s routing stays small: codes only, on every row, under the frame limit (#2671)', async () => {
      const row = (i: number, routing?: unknown) => ({ id: `a${i}`, name: `a${i}`, color: 'indigo', parentAgentId: 'orch', createdAt: '2025-01-01', ...(routing ? { routing } : {}) });
      const routing = {
        mode: 'preset', balanced: false, decidedAt: '2026-11-01T00:00:00.000Z', policyVersion: 1, fallback: 'builtin_preset', context: { status: 'not_applied' },
        requested: { provider: null, model: null, effort: null, difficulty: 'hard' },
        resolved: { provider: 'codex-cli', model: 'gpt-6.1-sol', effort: 'high', difficulty: 'hard' },
        source: { provider: 'orchestrator', model: 'builtin_mapping', effort: 'builtin_mapping' },
        reason: 'preset_on_cli',
      };
      const HELPERS = 100;
      vi.mocked(projectStore.list).mockReturnValue([{ id: 'proj_1', name: 'P', path: '/p' }] as never);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue(Array.from({ length: HELPERS }, (_, i) => row(i)) as never);
      const without = await connect();
      vi.mocked(agentConfigModule.listDurable).mockReturnValue(Array.from({ length: HELPERS }, (_, i) => row(i, routing)) as never);
      const withRouting = await connect();

      expect(withRouting.payload.agents.proj_1[0].routing).toEqual({ mode: 'preset', difficulty: 'hard', provider: 'codex-cli', model: 'gpt-6.1-sol', effort: 'high', reason: 'preset_on_cli' });
      expect(typeof withRouting.payload.helperRoutingRevision).toBe('string');
      expect(withRouting.bytes).toBeLessThan(SNAPSHOT_FRAME_MAX_BYTES);
      // The full record stays in the helper's settings.
      expect((withRouting.bytes - without.bytes) / HELPERS).toBeLessThan(150);
    }, 30_000);

    it('keeps a frame under the limit when twelve icons are 3.7 MB each', async () => {
      fakeDecoder();
      serveAgentsWithIcons(Array.from({ length: 12 }, (_, i) => writeIcon(`a${i}.png`, pngFile(Math.floor(3.7 * MIB)))));

      const { bytes, payload } = await connect();

      expect(bytes).toBeLessThan(SNAPSHOT_FRAME_MAX_BYTES);
      expect(SNAPSHOT_FRAME_MAX_BYTES).toBeLessThan(MOBILE_WS_FRAME_MAX_BYTES);
      expect(Object.keys(payload.agentIcons)).toHaveLength(12);
      expect(payload.agentIcons.a0).toBe(`data:image/png;base64,${THUMBNAIL.toString('base64')}`);
    }, 30_000);

    it('leaves icons out past the budget, in a set order, and warns with sizes only', async () => {
      // 60 KB files go in as they are, so 200 of them are about 16 MB of data URLs.
      serveAgentsWithIcons(Array.from({ length: 200 }, (_, i) => writeIcon(`a${i}.png`, pngFile(60 * 1024, 256))));

      const { bytes, payload } = await connect();

      const included = Object.keys(payload.agentIcons);
      expect(bytes).toBeLessThan(SNAPSHOT_FRAME_MAX_BYTES);
      expect(included.length).toBeGreaterThan(0);
      expect(included.length).toBeLessThan(200);
      expect(payload.agentIcons.a0).toBeDefined();
      expect(payload.agentIcons.a199).toBeUndefined();
      expect(JSON.stringify(payload.agentIcons).length).toBeLessThan(SNAPSHOT_ICONS_MAX_BYTES + 200 * 32);
      // Every agent row stays, so a phone knows to use the route or initials.
      expect(payload.agents.proj_1).toHaveLength(200);
      const warning = vi.mocked(appLog).mock.calls.find(([, , message]) => message === 'Snapshot left out icons to stay within its budget');
      expect(warning?.[3]?.meta).toMatchObject({ leftOutCount: 200 - included.length, budgetBytes: SNAPSHOT_ICONS_MAX_BYTES });
      expect(JSON.stringify(warning)).not.toContain('base64');
    }, 30_000);

    it('reports each snapshot sent with sizes and counts, and no image data', async () => {
      serveAgentsWithIcons([writeIcon('a0.png', pngFile(1024, 64))]);

      const { bytes } = await connect();

      const line = vi.mocked(appLog).mock.calls.find(([, , message]) => message === 'Sending a snapshot');
      expect(line?.[1]).toBe('info');
      expect(line?.[3]?.meta).toMatchObject({ result: 'ok', trigger: 'connect', iconCount: 1, iconsLeftOut: 0, items: 2 });
      expect((line?.[3]?.meta as { bytes: number }).bytes).toBe(bytes);
      expect(JSON.stringify(line)).not.toContain('base64');
    }, 30_000);

    it('never sends an SVG: phones can\'t draw one, so it is a raster copy or left out', async () => {
      serveAgentsWithIcons([writeIcon('small.svg', '<svg xmlns="http://www.w3.org/2000/svg"></svg>')]);

      expect((await connect()).payload.agentIcons).toEqual({});
      expect(vi.mocked(appLog).mock.calls.some(([, , message]) => message === 'An icon has no thumbnail, so snapshots leave it out')).toBe(true);

      const thumbnailer = vi.fn(async () => ({
        isEmpty: () => false, getSize: () => ({ width: 128, height: 128 }), toPNG: () => THUMBNAIL,
      }));
      (nativeImage as unknown as { createThumbnailFromPath?: unknown }).createThumbnailFromPath = thumbnailer;
      try {
        serveAgentsWithIcons([writeIcon('other.svg', '<svg xmlns="http://www.w3.org/2000/svg"><g/></svg>')]);
        expect((await connect()).payload.agentIcons.a0).toBe(`data:image/png;base64,${THUMBNAIL.toString('base64')}`);
      } finally {
        delete (nativeImage as unknown as { createThumbnailFromPath?: unknown }).createThumbnailFromPath;
      }
    }, 30_000);

    it('does not decode an icon again for later snapshots, until its file changes', async () => {
      const decoder = fakeDecoder();
      const name = writeIcon('a0.png', pngFile(MIB));
      serveAgentsWithIcons([name]);

      await connect();
      await connect();
      expect(decoder).toHaveBeenCalledTimes(1);

      writeIcon(name, pngFile(MIB + 1));
      await connect();
      expect(decoder).toHaveBeenCalledTimes(2);
    }, 30_000);

    describe('project changes', () => {
      const projectsChanged = () => vi.mocked(projectStore.onProjectsChanged).mock.lastCall![0] as () => void;
      const refreshes = (ws: { send: ReturnType<typeof vi.fn> }) => ws.send.mock.calls.filter(([data]) => (data as string).startsWith('{"type":"snapshot"')).length;
      const connected = async () => {
        const ws = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: () => {}, close: () => {} });
        annexServer._testing.wsAuthTypes.set(ws as never, 'bearer');
        annexServer._testing.wss!.clients.add(ws as never);
        annexServer._testing.wss!.emit('connection', ws);
        await vi.waitFor(() => expect(ws.send).toHaveBeenCalled());
        ws.send.mockClear();
        return ws;
      };

      it('sends one snapshot for a burst, carrying the new image within the budget', async () => {
        const ws = await connected();
        const name = writeIcon('p.png', pngFile(1024, 64));
        vi.mocked(projectStore.list).mockReturnValue([{ id: 'proj_1', name: 'P', path: '/p', icon: name }] as never);
        vi.mocked(agentConfigModule.listDurable).mockReturnValue([] as never);
        const builds = vi.mocked(projectStore.list).mock.calls.length;

        for (let i = 0; i < 20; i++) projectsChanged()();
        await vi.waitFor(() => expect(refreshes(ws)).toBe(1));
        await new Promise((r) => setTimeout(r, annexServer._testing.PROJECTS_CHANGED_DEBOUNCE_MS * 2));

        expect(refreshes(ws)).toBe(1);
        expect(vi.mocked(projectStore.list).mock.calls.length).toBe(builds + 1);
        const { payload, type } = JSON.parse(ws.send.mock.calls[0][0] as string);
        expect(type).toBe('snapshot');
        expect(payload.projectIcons.proj_1).toMatch(/^data:image\/png;base64,/);
      }, 30_000);

      it('sends another for a change after the burst', async () => {
        const ws = await connected();
        projectsChanged()();
        await vi.waitFor(() => expect(refreshes(ws)).toBe(1));
        projectsChanged()();
        await vi.waitFor(() => expect(refreshes(ws)).toBe(2));
      }, 30_000);

      it('keeps a project image within the budget like any other, leaving out what is past it', async () => {
        const ws = await connected();
        const icons = Array.from({ length: 200 }, (_, i) => writeIcon(`p${i}.png`, pngFile(60 * 1024, 256)));
        vi.mocked(projectStore.list).mockReturnValue(icons.map((icon, i) => ({ id: `proj_${i}`, name: `p${i}`, path: `/p${i}`, icon })) as never);
        vi.mocked(agentConfigModule.listDurable).mockReturnValue([] as never);

        projectsChanged()();
        await vi.waitFor(() => expect(refreshes(ws)).toBe(1), { timeout: 20_000 });

        const frame = ws.send.mock.calls[0][0] as string;
        expect(Buffer.byteLength(frame)).toBeLessThan(SNAPSHOT_FRAME_MAX_BYTES);
        const { projectIcons } = JSON.parse(frame).payload;
        expect(Object.keys(projectIcons).length).toBeGreaterThan(0);
        expect(Object.keys(projectIcons).length).toBeLessThan(200);
      }, 30_000);

      it('goes through the one build: changes during a running read get one more, not one each', async () => {
        const ws = await connected();
        const finishes: Array<(value: unknown[]) => void> = [];
        vi.mocked(projectStore.list).mockReset();
        vi.mocked(projectStore.list).mockImplementation(() => new Promise((resolve) => { finishes.push(resolve as never); }) as never);

        // A refresh is reading, then a burst lands during it.
        annexServer.broadcastSnapshotRefresh();
        expect(finishes).toHaveLength(1);
        for (let i = 0; i < 20; i++) projectsChanged()();
        await new Promise((r) => setTimeout(r, annexServer._testing.PROJECTS_CHANGED_DEBOUNCE_MS * 2));
        expect(finishes).toHaveLength(1);

        finishes[0]([]);
        await vi.waitFor(() => expect(finishes).toHaveLength(2));
        finishes[1]([]);
        await vi.waitFor(() => expect(refreshes(ws)).toBe(2));
        await new Promise((r) => setTimeout(r, annexServer._testing.PROJECTS_CHANGED_DEBOUNCE_MS * 2));
        expect(finishes).toHaveLength(2);
      }, 30_000);

      it('during a failure backoff builds nothing, and the retry at the end of the window covers it', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        try {
          vi.mocked(projectStore.list).mockReset();
          vi.mocked(projectStore.list).mockRejectedValue(new Error('disk gone') as never);
          const failing = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: () => {}, close: vi.fn() });
          annexServer._testing.wsAuthTypes.set(failing as never, 'bearer');
          annexServer._testing.wss!.clients.add(failing as never);
          annexServer._testing.wss!.emit('connection', failing);
          await vi.waitFor(() => expect(failing.send).toHaveBeenCalled());
          const builds = () => vi.mocked(projectStore.list).mock.calls.length;
          const before = builds();

          for (let i = 0; i < 20; i++) projectsChanged()();
          await vi.advanceTimersByTimeAsync(annexServer._testing.PROJECTS_CHANGED_DEBOUNCE_MS + 10);
          expect(builds()).toBe(before);

          vi.mocked(projectStore.list).mockReset();
          vi.mocked(projectStore.list).mockReturnValue([] as never);
          await vi.advanceTimersByTimeAsync(annexServer._testing.SNAPSHOT_RETRY_DELAYS_MS[0]);
          expect(vi.mocked(projectStore.list).mock.calls.length).toBe(1);
          expect(failing.send.mock.calls.some(([d]) => (d as string).startsWith('{"type":"snapshot"'))).toBe(true);
        } finally {
          vi.useRealTimers();
        }
      }, 30_000);

      it('builds nothing after the last phone disconnects during the debounce', async () => {
        const ws = await connected();
        const before = vi.mocked(projectStore.list).mock.calls.length;
        projectsChanged()();
        ws.readyState = 3;
        ws.emit('close', 1006, Buffer.from(''));
        annexServer._testing.wss!.clients.delete(ws as never);
        await new Promise((r) => setTimeout(r, annexServer._testing.PROJECTS_CHANGED_DEBOUNCE_MS * 2));
        expect(vi.mocked(projectStore.list).mock.calls.length).toBe(before);
      }, 30_000);

      it('builds nothing after the server stops during the debounce, and listens again after a restart', async () => {
        await connected();
        const listener = projectsChanged();
        const before = vi.mocked(projectStore.list).mock.calls.length;
        listener();
        annexServer.stop();
        await new Promise((r) => setTimeout(r, annexServer._testing.PROJECTS_CHANGED_DEBOUNCE_MS * 2));
        expect(vi.mocked(projectStore.list).mock.calls.length).toBe(before);

        annexServer.start();
        await new Promise((r) => setTimeout(r, 50));
        const ws = await connected();
        projectsChanged()();
        await vi.waitFor(() => expect(refreshes(ws)).toBe(1));
      }, 30_000);

      it('builds nothing with no phone connected, and stops listening when the server does', async () => {
        const builds = vi.mocked(projectStore.list).mock.calls.length;
        const listener = projectsChanged();
        listener();
        await new Promise((r) => setTimeout(r, annexServer._testing.PROJECTS_CHANGED_DEBOUNCE_MS * 2));
        expect(vi.mocked(projectStore.list).mock.calls.length).toBe(builds);
      }, 30_000);
    });

    const hugeCanvases = () => vi.mocked(pluginStorage.readKey).mockImplementation(async ({ key, scope }: { key: string; scope: string }) => (
      scope === 'global' && key === 'canvas-instances' ? [{ id: 'c', secret: 'x'.repeat(SNAPSHOT_FRAME_MAX_BYTES) }] : null
    ) as never);

    it('leaves canvases out first, keeps icons, and says what it left out', async () => {
      serveAgentsWithIcons([writeIcon('a0.png', pngFile(1024, 64))]);
      hugeCanvases();

      const { bytes, payload } = await connect();

      expect(bytes).toBeLessThan(SNAPSHOT_FRAME_MAX_BYTES);
      expect(payload).not.toHaveProperty('appCanvasState');
      expect(payload).not.toHaveProperty('canvasState');
      expect(payload.agentIcons.a0).toBeDefined();
      expect(payload.agentRunStateVersion).toBe(1);
      expect(payload.snapshotTruncated).toEqual({
        version: 1, reason: 'frame_limit', omitted: ['canvasState', 'appCanvasState'], bytes: expect.any(Number),
      });
      expect(payload.snapshotTruncated.bytes).toBeGreaterThan(SNAPSHOT_FRAME_MAX_BYTES);
      const line = vi.mocked(appLog).mock.calls.find(([, , message]) => message === 'Sending a snapshot');
      expect(line?.[3]?.meta).toMatchObject({ result: 'canvas_omitted', iconCount: 1 });
      const large = vi.mocked(appLog).mock.calls.find(([, , message]) => message === 'Sending a large WebSocket frame');
      expect(JSON.stringify(line) + JSON.stringify(large)).not.toContain('xxxx');
    }, 30_000);

    it('never leaves out what a phone would read as removed', async () => {
      serveAgentsWithIcons([writeIcon('a0.png', pngFile(1024, 64))]);
      hugeCanvases();

      const { payload } = await connect();

      for (const field of ['projects', 'agents', 'quickAgents', 'helperRequests', 'pendingPermissions', 'dispatcher', 'lastSeq']) {
        expect(payload).toHaveProperty(field);
      }
      expect(payload.agents.proj_1).toHaveLength(1);
    }, 30_000);

    it('empties both icon maps next, when canvases were not enough', async () => {
      const icons = Array.from({ length: 70 }, (_, i) => writeIcon(`a${i}.png`, pngFile(60 * 1024, 256)));
      serveAgentsWithIcons(icons);
      vi.mocked(projectStore.list).mockReturnValue([{ id: 'proj_1', name: 'P', path: '/p', displayName: 'n'.repeat(5 * MIB) }] as never);

      const { bytes, payload } = await connect();

      expect(bytes).toBeLessThan(SNAPSHOT_FRAME_MAX_BYTES);
      expect(payload.agentIcons).toEqual({});
      expect(payload.projectIcons).toEqual({});
      expect(payload.snapshotTruncated.omitted).toEqual(['canvasState', 'appCanvasState', 'agentIcons', 'projectIcons']);
      const line = vi.mocked(appLog).mock.calls.find(([, , message]) => message === 'Sending a snapshot');
      expect(line?.[3]?.meta).toMatchObject({ result: 'icons_dropped', iconCount: 0 });
    }, 30_000);

    describe('with the oversize path', () => {
      const socket = () => {
        const ws = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: () => {}, close: vi.fn() });
        annexServer._testing.wsAuthTypes.set(ws as never, 'bearer');
        annexServer._testing.wss!.clients.add(ws as never);
        annexServer._testing.wss!.emit('connection', ws);
        return ws;
      };
      const frames = (ws: { send: ReturnType<typeof vi.fn> }) => ws.send.mock.calls.map(([d]) => JSON.parse(d as string));
      const hugeCanvas = () => vi.mocked(pluginStorage.readKey).mockImplementation(async ({ key, scope }: { key: string; scope: string }) => (
        scope === 'global' && key === 'canvas-instances' ? [{ id: 'c', text: 'x'.repeat(17 * MIB) }] : null
      ) as never);

      it('canvases over 16 MiB: left out, so it goes out, with no snapshot_failed and no window', async () => {
        serveAgentsWithIcons([writeIcon('a0.png', pngFile(1024, 64))]);
        hugeCanvas();
        const ws = socket();
        await vi.waitFor(() => expect(ws.send).toHaveBeenCalled());

        const [first] = frames(ws);
        expect(first.type).toBe('snapshot');
        expect(first.payload.snapshotTruncated.omitted).toEqual(['canvasState', 'appCanvasState']);
        expect(first.payload.agentIcons.a0).toBeDefined();
        expect(Buffer.byteLength(ws.send.mock.calls[0][0] as string)).toBeLessThan(SNAPSHOT_FRAME_MAX_BYTES);

        // A refresh goes the same way, so nothing is blocked for anyone else.
        ws.send.mockClear();
        annexServer.broadcastSnapshotRefresh();
        await vi.waitFor(() => expect(ws.send).toHaveBeenCalled());
        expect(frames(ws)[0].payload.snapshotTruncated.omitted).toEqual(['canvasState', 'appCanvasState']);
        const late = socket();
        await vi.waitFor(() => expect(late.send).toHaveBeenCalled());
        expect(frames(late)[0].type).toBe('snapshot');
      }, 30_000);

      it('required fields between 8 and 16 MiB: everything optional goes, and it is still sent', async () => {
        serveAgentsWithIcons([writeIcon('a0.png', pngFile(1024, 64))]);
        vi.mocked(projectStore.list).mockReturnValue([{ id: 'proj_1', name: 'P', path: '/p', displayName: 'n'.repeat(9 * MIB) }] as never);
        const ws = socket();
        await vi.waitFor(() => expect(ws.send).toHaveBeenCalled());

        const [first] = frames(ws);
        expect(first.type).toBe('snapshot');
        expect(first.payload.agentIcons).toEqual({});
        expect(first.payload.snapshotTruncated.omitted).toEqual(['canvasState', 'appCanvasState', 'agentIcons', 'projectIcons']);
        const line = vi.mocked(appLog).mock.calls.find(([, , message]) => message === 'Sending a snapshot');
        expect(line?.[3]?.meta).toMatchObject({ result: 'icons_dropped' });
      }, 30_000);

      it('required fields over 16 MiB: never sent, with snapshot_failed, however much was given up', async () => {
        serveAgentsWithIcons([]);
        vi.mocked(projectStore.list).mockReturnValue([{ id: 'proj_1', name: 'P', path: '/p', displayName: 'n'.repeat(17 * MIB) }] as never);
        const ws = socket();
        await vi.waitFor(() => expect(ws.send).toHaveBeenCalled());

        expect(frames(ws)).toEqual([{ type: 'error', payload: { message: 'snapshot_failed' } }]);
        const line = vi.mocked(appLog).mock.calls.find(([, , message]) => message === 'Sending a snapshot');
        expect(line?.[1]).toBe('warn');
        expect(line?.[3]?.meta).toMatchObject({ result: 'over_mobile_limit' });
        expect(ws.close).not.toHaveBeenCalled();
      }, 30_000);

      it('a socket waiting after a failure gets the truncated form, with its own cursor', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        try {
          vi.mocked(projectStore.list).mockRejectedValue(new Error('disk gone') as never);
          const ws = socket();
          await vi.waitFor(() => expect(ws.send).toHaveBeenCalled());
          const cursor = _eventReplay.getLastSeq();

          vi.mocked(projectStore.list).mockReset();
          vi.mocked(projectStore.list).mockReturnValue([] as never);
          hugeCanvas();
          await vi.advanceTimersByTimeAsync(annexServer._testing.SNAPSHOT_RETRY_DELAYS_MS[0]);

          const snapshot = frames(ws).find((f) => f.type === 'snapshot');
          expect(snapshot.payload.lastSeq).toBe(cursor);
          expect(snapshot.payload.snapshotTruncated.omitted).toContain('canvasState');
        } finally {
          vi.useRealTimers();
        }
      }, 30_000);
    });

    it('adds nothing to a snapshot that fits', async () => {
      serveAgentsWithIcons([writeIcon('a0.png', pngFile(1024, 64))]);
      const { payload } = await connect();
      expect(payload).not.toHaveProperty('snapshotTruncated');
      expect(payload).toHaveProperty('canvasState');
    }, 30_000);

    it('serves canvases a snapshot left out, one project at a time', async () => {
      annexServer.stop();
      vi.mocked(projectStore.list).mockReturnValue([{ id: 'proj_1', name: 'P', path: '/p' }] as never);
      vi.mocked(pluginStorage.readKey).mockImplementation(async ({ key, scope, projectPath }: { key: string; scope: string; projectPath?: string }) => {
        if (key !== 'canvas-instances') return null;
        return [{ id: scope === 'global' ? 'app-canvas' : `canvas-of-${projectPath}` }];
      });
      const { port, token } = await startAndPair();

      const project = await request(port, 'GET', '/api/v1/mobile/canvas/proj_1', undefined, authHeaders(token));
      const app = await request(port, 'GET', '/api/v1/mobile/canvas', undefined, authHeaders(token));
      const missing = await request(port, 'GET', '/api/v1/mobile/canvas/nope', undefined, authHeaders(token));

      expect(JSON.parse(project.body)).toEqual({ projectId: 'proj_1', state: { canvases: [{ id: 'canvas-of-/p' }], activeCanvasId: 'canvas-of-/p' } });
      expect(JSON.parse(app.body)).toEqual({ state: { canvases: [{ id: 'app-canvas' }], activeCanvasId: 'app-canvas' } });
      expect(missing.status).toBe(404);
      asUnpaired();
      expect((await request(port, 'GET', '/api/v1/mobile/canvas/proj_1')).status).toBe(403);
    }, 30_000);

    it('serves the thumbnail from the icon route, and a 404 when there is none', async () => {
      fakeDecoder();
      annexServer.stop();
      const big = writeIcon('a0.png', pngFile(MIB));
      const svg = writeIcon('a1.svg', `<svg xmlns="http://www.w3.org/2000/svg"><!--${'x'.repeat(200 * 1024)}--></svg>`);
      serveAgentsWithIcons([big, svg]);
      const { port, token } = await startAndPair();

      const thumbnail = await request(port, 'GET', '/api/v1/icons/agent/a0', undefined, authHeaders(token));
      const none = await request(port, 'GET', '/api/v1/icons/agent/a1', undefined, authHeaders(token));

      expect(Buffer.from(thumbnail.body, 'latin1').length).toBeGreaterThan(0);
      expect(thumbnail.status).toBe(200);
      expect(none.status).toBe(404);
      expect(JSON.parse(none.body)).toEqual({ error: 'icon_not_found' });
    }, 30_000);

    describe('icon refs', () => {
      async function connectWithRefs(optIn: boolean) {
        const ws = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: () => {}, close: () => {} });
        annexServer._testing.registerPeerSocket(ws as never, TEST_CONTROLLER.fingerprint, TEST_CONTROLLER.tlsCertificateFingerprint);
        if (optIn) annexServer._testing.wsIconRefs.add(ws as never);
        annexServer._testing.wss!.clients.add(ws as never);
        annexServer._testing.wss!.emit('connection', ws);
        await vi.waitFor(() => expect(ws.send).toHaveBeenCalled());
        return ws;
      }
      const snapshots = (ws: { send: ReturnType<typeof vi.fn> }) => ws.send.mock.calls
        .map(([data]) => JSON.parse(data as string)).filter((f) => f.type === 'snapshot').map((f) => f.payload);

      it('sends a phone that opted in refs and no image bytes, and leaves every other phone alone', async () => {
        fakeDecoder();
        serveAgentsWithIcons([writeIcon('a0.png', pngFile(MIB))]);
        const refs = await connectWithRefs(true);
        const inline = await connectWithRefs(false);

        const [withRefs] = snapshots(refs);
        expect(withRefs.agentRunStateVersion).toBe(1);
        expect(withRefs.agentIcons).toEqual({});
        expect(withRefs.projectIcons).toEqual({});
        expect(withRefs.iconRefs.agents.a0).toEqual({
          version: createHash('sha256').update(THUMBNAIL).digest('hex'), type: 'image/png', bytes: THUMBNAIL.length, width: 128, height: 128,
        });
        expect(JSON.stringify(withRefs)).not.toContain('base64');

        const [withInline] = snapshots(inline);
        expect(withInline.agentRunStateVersion).toBe(1);
        expect(withInline.iconRefs).toBeUndefined();
        expect(withInline.agentIcons.a0).toMatch(/^data:image\/png;base64,/);
      }, 30_000);

      it('leaves refs out, and answers 503, while an icon can\'t be read for a reason that can pass', async () => {
        fakeDecoder();
        // A directory passes the stat and fails the read, with an error that isn't a missing file.
        fs.mkdirSync(path.join(dir, 'a0.png'));
        annexServer.stop();
        serveAgentsWithIcons(['a0.png']);
        const { port, token } = await startAndPair();
        const refs = await connectWithRefs(true);

        const [snapshot] = snapshots(refs);
        expect(snapshot).not.toHaveProperty('iconRefs');
        expect(snapshot).not.toHaveProperty('snapshotTruncated');
        expect(snapshot.agentIcons).toEqual({});

        const res = await request(port, 'GET', '/api/v1/icons/agent/a0', undefined, authHeaders(token));
        expect(res.status).toBe(503);
        expect(JSON.parse(res.body)).toEqual({ error: 'icon_unavailable' });
      }, 30_000);

      describe('after a temporary icon failure (#2723)', () => {
        const { ICON_RETRY_REFRESH_DELAY_MS, ICON_RETRY_REFRESH_MAX } = annexServer._testing;
        /** The retry refresh's real delay is over 30 s; it's checked that it's asked for, then run in `ms`. */
        const shortenRetryRefresh = (ms: number) => {
          const realSetTimeout = globalThis.setTimeout;
          return vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, delay?: number) => (
            realSetTimeout(fn, delay === ICON_RETRY_REFRESH_DELAY_MS ? ms : delay))) as unknown as typeof setTimeout);
        };
        const retryRefreshes = (timers: ReturnType<typeof shortenRetryRefresh>) => timers.mock.calls.filter(([, delay]) => delay === ICON_RETRY_REFRESH_DELAY_MS).length;

        it('waits until the icon can be tried again', () => {
          expect(ICON_RETRY_REFRESH_DELAY_MS).toBeGreaterThan(30_000);
        });

        it('sends complete refs once the failure clears, with nothing else changing', async () => {
          fakeDecoder();
          // A directory passes the stat and fails the read, with an error that isn't a missing file.
          fs.mkdirSync(path.join(dir, 'a0.png'));
          serveAgentsWithIcons(['a0.png']);
          const timers = shortenRetryRefresh(50);
          try {
            const refs = await connectWithRefs(true);
            expect(snapshots(refs)[0]).not.toHaveProperty('iconRefs');
            expect(retryRefreshes(timers)).toBe(1);

            fs.rmdirSync(path.join(dir, 'a0.png'));
            writeIcon('a0.png', pngFile(MIB));
            await vi.waitFor(() => expect(snapshots(refs)).toHaveLength(2), { timeout: 10_000 });
            expect(snapshots(refs)[1].iconRefs.agents.a0).toMatchObject({ type: 'image/png', width: 128 });
            // Complete now, so nothing more is asked for.
            expect(retryRefreshes(timers)).toBe(1);
          } finally {
            timers.mockRestore();
          }
        }, 30_000);

        it('stops after a few refreshes in a row while it keeps failing', async () => {
          fakeDecoder();
          fs.mkdirSync(path.join(dir, 'a0.png'));
          serveAgentsWithIcons(['a0.png']);
          const timers = shortenRetryRefresh(20);
          try {
            const refs = await connectWithRefs(true);
            await vi.waitFor(() => expect(snapshots(refs)).toHaveLength(1 + ICON_RETRY_REFRESH_MAX), { timeout: 10_000 });
            await new Promise((r) => setTimeout(r, 300));
            expect(snapshots(refs)).toHaveLength(1 + ICON_RETRY_REFRESH_MAX);
            expect(retryRefreshes(timers)).toBe(ICON_RETRY_REFRESH_MAX);
            for (const snapshot of snapshots(refs)) expect(snapshot).not.toHaveProperty('iconRefs');
          } finally {
            timers.mockRestore();
          }
        }, 30_000);

        it('asks for nothing when every icon was read', async () => {
          fakeDecoder();
          serveAgentsWithIcons([writeIcon('a0.png', pngFile(MIB))]);
          const timers = shortenRetryRefresh(20);
          try {
            const refs = await connectWithRefs(true);
            expect(snapshots(refs)[0].iconRefs.agents.a0).toBeDefined();
            expect(retryRefreshes(timers)).toBe(0);
          } finally {
            timers.mockRestore();
          }
        }, 30_000);
      });

      it('does not build or report a form no socket gets', async () => {
        fakeDecoder();
        serveAgentsWithIcons([writeIcon('a0.png', pngFile(MIB))]);
        const refs = await connectWithRefs(true);
        refs.send.mockClear();
        const telemetry = await import('../telemetry/annex-telemetry');
        const reports = vi.spyOn(telemetry, 'recordSnapshot');

        annexServer.broadcastSnapshotRefresh();
        await vi.waitFor(() => expect(snapshots(refs)).toHaveLength(1));

        expect(reports).toHaveBeenCalledTimes(1);
        expect(reports.mock.calls[0][2]).toMatchObject({ iconBytes: 0 });
      }, 30_000);

      it('gives each socket its own form on a refresh', async () => {
        fakeDecoder();
        serveAgentsWithIcons([writeIcon('a0.png', pngFile(MIB))]);
        const refs = await connectWithRefs(true);
        const inline = await connectWithRefs(false);
        refs.send.mockClear();
        inline.send.mockClear();

        annexServer.broadcastSnapshotRefresh();
        await vi.waitFor(() => expect(refs.send).toHaveBeenCalled());
        await vi.waitFor(() => expect(inline.send).toHaveBeenCalled());

        expect(snapshots(refs)).toHaveLength(1);
        expect(snapshots(refs)[0].iconRefs.agents.a0).toBeDefined();
        expect(snapshots(inline)).toHaveLength(1);
        expect(snapshots(inline)[0].iconRefs).toBeUndefined();
      }, 30_000);

      it('has no entry for an agent whose image is gone, and a new version for a changed one', async () => {
        const name = writeIcon('a0.png', pngFile(1024, 64));
        serveAgentsWithIcons([name]);
        const first = snapshots(await connectWithRefs(true))[0].iconRefs.agents.a0;

        writeIcon(name, pngFile(2048, 64));
        const second = snapshots(await connectWithRefs(true))[0].iconRefs.agents.a0;
        expect(second.version).not.toBe(first.version);

        serveAgentsWithIcons([]);
        expect(snapshots(await connectWithRefs(true))[0].iconRefs.agents).toEqual({});
      }, 30_000);

      it('answers with an ETag, a 304 for a match, and the current image for a stale version', async () => {
        fakeDecoder();
        annexServer.stop();
        serveAgentsWithIcons([writeIcon('a0.png', pngFile(MIB))]);
        const { port, token } = await startAndPair();
        const version = createHash('sha256').update(THUMBNAIL).digest('hex');
        const get = (query: string, headers: Record<string, string> = {}) => new Promise<http.IncomingMessage & { text: string }>((resolve, reject) => {
          https.get({ hostname: '127.0.0.1', port, ...suiteCredentials(), rejectUnauthorized: false, agent: false, path: `/api/v1/icons/agent/a0${query}`, headers: { ...authHeaders(token), ...headers } }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => resolve(Object.assign(res, { text })));
          }).on('error', reject);
        });

        const current = await get(`?v=${version}`);
        expect(current.statusCode).toBe(200);
        expect(current.headers.etag).toBe(`"${version}"`);
        expect(current.headers['content-type']).toBe('image/png');
        expect(current.headers['cache-control']).toBe('private, max-age=31536000, immutable');

        const unchanged = await get(`?v=${version}`, { 'If-None-Match': `"${version}"` });
        expect(unchanged.statusCode).toBe(304);
        expect(unchanged.headers.etag).toBe(`"${version}"`);
        expect(unchanged.text).toBe('');

        const stale = await get('?v=old', { 'If-None-Match': '"old"' });
        expect(stale.statusCode).toBe(200);
        expect(stale.headers.etag).toBe(`"${version}"`);
        expect(stale.headers['cache-control']).toBe('private, no-cache');

        const plain = await get('');
        expect(plain.statusCode).toBe(200);
        expect(plain.headers['cache-control']).toBe('private, max-age=3600');
      }, 30_000);

      it('keeps a large setup within the metadata target, with no image bytes', async () => {
        fakeDecoder();
        const projectCount = 40;
        const perProject = 10;
        const icon = writeIcon('shared.png', pngFile(MIB));
        vi.mocked(projectStore.list).mockReturnValue(Array.from({ length: projectCount }, (_, p) => ({
          id: `proj_${String(p).padStart(12, '0')}`, name: `project-${p}`, displayName: `Project number ${p}`, path: `/Users/someone/source/project-${p}`, color: 'indigo', icon,
        })) as never);
        vi.mocked(agentConfigModule.listDurable).mockImplementation((projectPath: string) => Array.from({ length: perProject }, (_, a) => ({
          id: `durable_${projectPath.length}_${projectPath.slice(-3)}_${String(a).padStart(10, '0')}`, name: `clever-agent-${a}`, color: 'indigo', icon, branch: `agent/clever-agent-${a}/standby`, model: 'claude-opus-5-5', orchestrator: 'claude-code', createdAt: '2026-01-01T00:00:00.000Z', lastSessionId: 'x',
        })) as never);

        const refs = Buffer.byteLength((await connectWithRefs(true)).send.mock.calls[0][0] as string);
        const inline = Buffer.byteLength((await connectWithRefs(false)).send.mock.calls[0][0] as string);

        expect(refs).toBeLessThan(2 * MIB);
        expect(inline).toBeLessThan(SNAPSHOT_FRAME_MAX_BYTES);
        console.info(`large setup, ${projectCount} projects and ${projectCount * perProject} agents, all with icons: refs ${refs} bytes, inline ${inline} bytes`);
      }, 30_000);

      describe('client counts', () => {
        const counted = async () => {
          const telemetry = await import('../telemetry/annex-telemetry');
          return vi.spyOn(telemetry, 'recordClients');
        };

        it('counts an mTLS socket that says nothing as unknown, not as a desktop', async () => {
          const counts = await counted();
          await connectWithRefs(false);
          expect(counts).toHaveBeenLastCalledWith(0, 0, 1);
        }, 30_000);

        it('counts by hello when that is all there is', async () => {
          const counts = await counted();
          const ws = await connectWithRefs(false);
          ws.emit('message', JSON.stringify({ type: 'telemetry:hello', payload: {
            version: 1, serviceName: 'clubhouse-go', traceContext: 'w3c-v00', serviceInstanceId: '11111111-1111-4111-8111-111111111111', connectionAttemptId: '22222222-2222-4222-8222-222222222222',
          } }));
          await vi.waitFor(() => expect(counts).toHaveBeenLastCalledWith(0, 1, 0));
        }, 30_000);
      });
    });
  });

  // ---------------------------------------------------------------------------
  // A socket's first frame is its snapshot; what happens during the build follows
  // ---------------------------------------------------------------------------

  describe('frames during the first snapshot', () => {
    let finishList: (projects: unknown[]) => void;
    let failList: (err: Error) => void;

    function openDuringBuild() {
      vi.mocked(projectStore.list).mockImplementationOnce(() => new Promise((resolve, reject) => {
        finishList = resolve as never;
        failList = reject;
      }) as never);
      const ws = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: () => {}, close: vi.fn() });
      annexServer._testing.wsAuthTypes.set(ws as never, 'bearer');
      annexServer._testing.wss!.clients.add(ws as never);
      annexServer._testing.wss!.emit('connection', ws);
      return ws;
    }

    const sent = (ws: { send: ReturnType<typeof vi.fn> }) => ws.send.mock.calls.map(([data]) => JSON.parse(data as string));
    const sequenced = (seq: number) => expect.objectContaining({ type: 'chat:event', seq });
    const liveEvent = () => _eventReplay.getLastSeq() + 1;

    beforeEach(async () => {
      vi.mocked(pluginManifestRegistry.listAllManifests).mockReturnValue([]);
      const { groupProjectRegistry } = await import('./group-project-registry');
      vi.mocked(groupProjectRegistry.list).mockResolvedValue([]);
      const themeService = await import('./theme-service');
      vi.mocked(themeService.getSettings).mockReturnValue({ themeId: 'catppuccin-mocha' } as never);
      vi.mocked(projectStore.list).mockReturnValue([] as never);
      annexServer.start();
      await new Promise((r) => setTimeout(r, 50));
      registerChatRuntime({ agentId: 'a', getState: () => 'idle' } as never);
    });

    afterEach(() => clearChatRuntimes());

    function publish() {
      publishChatEvent({ agentId: 'a', type: 'turn_ended' } as never);
    }

    it('sends nothing before the snapshot, then every event after its lastSeq, in order', async () => {
      const ws = openDuringBuild();
      const before = _eventReplay.getLastSeq();
      const first = liveEvent();
      publish();
      publish();
      expect(ws.send).not.toHaveBeenCalled();

      finishList([]);
      await vi.waitFor(() => expect(ws.send).toHaveBeenCalled());

      const frames = sent(ws);
      expect(frames[0].type).toBe('snapshot');
      // The build read state after these two began, so they come after it, not inside its cursor.
      expect(frames[0].payload.lastSeq).toBe(before);
      expect(frames.slice(1)).toEqual([sequenced(first), sequenced(first + 1)]);
    });

    it('goes live once the snapshot is out', async () => {
      const ws = openDuringBuild();
      finishList([]);
      await vi.waitFor(() => expect(ws.send).toHaveBeenCalled());
      const next = liveEvent();
      publish();
      expect(sent(ws).at(-1)).toEqual(sequenced(next));
    });

    it('holds broadcasts and replay in order, and lets other replies through at once', async () => {
      const ws = openDuringBuild();
      annexServer.broadcastThemeChanged();
      ws.emit('message', JSON.stringify({ type: 'replay', since: _eventReplay.getLastSeq() }));
      expect(ws.send).not.toHaveBeenCalled();

      // Bearer sockets are refused control, which is a plain reply.
      ws.emit('message', JSON.stringify({ type: 'pty:input', payload: {} }));
      expect(sent(ws).map((f) => f.type)).toEqual(['error']);
      ws.send.mockClear();

      finishList([]);
      await vi.waitFor(() => expect(ws.send).toHaveBeenCalled());

      expect(sent(ws).map((f) => f.type)).toEqual(['snapshot', 'theme:changed', 'replay:start', 'replay:end']);
    });

    it('keeps only the newest refresh, with its own cursor, and no rewind', async () => {
      const ws = openDuringBuild();
      annexServer.broadcastSnapshotRefresh();
      await new Promise((r) => setTimeout(r, 20));
      publish();
      annexServer.broadcastSnapshotRefresh();
      await new Promise((r) => setTimeout(r, 20));

      finishList([]);
      await vi.waitFor(() => expect(ws.send).toHaveBeenCalled());

      const frames = sent(ws);
      const snapshots = frames.filter((f) => f.type === 'snapshot');
      expect(snapshots).toHaveLength(2);
      expect(frames[0].type).toBe('snapshot');
      expect(frames.at(-1).type).toBe('snapshot');
      expect(snapshots[1].payload.lastSeq).toBe(_eventReplay.getLastSeq());
    });

    it('keeps events back after a failed snapshot, retries, then sends snapshot and events in order', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const ws = openDuringBuild();
        const before = _eventReplay.getLastSeq();
        const first = liveEvent();
        publish();

        failList(new Error('disk gone'));
        await vi.waitFor(() => expect(ws.send).toHaveBeenCalled());
        expect(sent(ws)).toEqual([{ type: 'error', payload: { message: 'snapshot_failed' } }]);

        // Still no baseline, so live events stay back.
        publish();
        expect(sent(ws)).toHaveLength(1);

        await vi.advanceTimersByTimeAsync(annexServer._testing.SNAPSHOT_RETRY_DELAYS_MS[0]);
        await vi.waitFor(() => expect(sent(ws).length).toBeGreaterThan(1));
        const frames = sent(ws);
        expect(frames[1].type).toBe('snapshot');
        expect(frames[1].payload.lastSeq).toBe(before);
        expect(frames.slice(2)).toEqual([sequenced(first), sequenced(first + 1)]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('answers commands during the retry, without letting events through', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const ws = openDuringBuild();
        failList(new Error('disk gone'));
        await vi.waitFor(() => expect(ws.send).toHaveBeenCalled());
        ws.send.mockClear();

        publish();
        ws.emit('message', JSON.stringify({ type: 'pty:input', payload: {} }));

        expect(sent(ws)).toEqual([expect.objectContaining({ type: 'error' })]);
      } finally {
        vi.useRealTimers();
      }
    });

    describe('host-wide backoff after a failed build', () => {
      const builds = () => vi.mocked(projectStore.list).mock.calls.length;
      const connectAgain = async () => {
        const ws = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: () => {}, close: vi.fn() });
        annexServer._testing.wsAuthTypes.set(ws as never, 'bearer');
        annexServer._testing.wss!.clients.add(ws as never);
        annexServer._testing.wss!.emit('connection', ws);
        await vi.waitFor(() => expect(ws.send).toHaveBeenCalled());
        return ws;
      };
      const failing = () => vi.mocked(projectStore.list).mockRejectedValue(new Error('disk gone') as never);

      beforeEach(() => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      });
      afterEach(() => {
        vi.useRealTimers();
      });

      it('grows to at most a minute, with one build per retry however many phones wait', async () => {
        failing();
        const first = openDuringBuild();
        failList(new Error('disk gone'));
        await vi.waitFor(() => expect(first.send).toHaveBeenCalled());
        await connectAgain();
        await connectAgain();
        const before = builds();

        const delays = annexServer._testing.SNAPSHOT_RETRY_DELAYS_MS;
        let expected = before;
        for (const delay of [...delays, delays[delays.length - 1], delays[delays.length - 1]]) {
          await vi.advanceTimersByTimeAsync(delay - 1000);
          expect(builds()).toBe(expected);
          await vi.advanceTimersByTimeAsync(1000);
          expected += 1;
          expect(builds()).toBe(expected);
        }
        expect(delays[delays.length - 1]).toBe(60_000);
      });

      it('answers a new connection inside the window with snapshot_failed and no build', async () => {
        failing();
        const first = openDuringBuild();
        failList(new Error('disk gone'));
        await vi.waitFor(() => expect(first.send).toHaveBeenCalled());
        const before = builds();

        const late = await connectAgain();

        expect(sent(late)).toEqual([{ type: 'error', payload: { message: 'snapshot_failed' } }]);
        expect(builds()).toBe(before);
      });

      it('does not build for a change inside the window, and the retry covers it', async () => {
        failing();
        const first = openDuringBuild();
        failList(new Error('disk gone'));
        await vi.waitFor(() => expect(first.send).toHaveBeenCalled());
        const before = builds();

        for (let i = 0; i < 10; i++) annexServer.broadcastSnapshotRefresh();
        expect(builds()).toBe(before);

        await vi.advanceTimersByTimeAsync(annexServer._testing.SNAPSHOT_RETRY_DELAYS_MS[0]);
        expect(builds()).toBe(before + 1);
      });

      it('fans one successful retry out to everyone waiting, each with their own cursor', async () => {
        failing();
        const first = openDuringBuild();
        const firstCursor = _eventReplay.getLastSeq();
        failList(new Error('disk gone'));
        await vi.waitFor(() => expect(first.send).toHaveBeenCalled());
        publish();
        const lateCursor = _eventReplay.getLastSeq();
        const late = await connectAgain();
        const before = builds();

        vi.mocked(projectStore.list).mockReset();
        vi.mocked(projectStore.list).mockReturnValue([] as never);
        await vi.advanceTimersByTimeAsync(annexServer._testing.SNAPSHOT_RETRY_DELAYS_MS[0]);

        expect(vi.mocked(projectStore.list).mock.calls.length).toBe(1);
        expect(before).toBeGreaterThan(0);
        expect(sent(first)[1].payload.lastSeq).toBe(firstCursor);
        expect(sent(first).at(-1)).toEqual(expect.objectContaining({ type: 'chat:event' }));
        expect(sent(late)[1].payload.lastSeq).toBe(lateCursor);
        expect(first.close).not.toHaveBeenCalled();
      });

      it('resets once a build works, so the next failure starts short again', async () => {
        failing();
        const first = openDuringBuild();
        failList(new Error('disk gone'));
        await vi.waitFor(() => expect(first.send).toHaveBeenCalled());
        const delays = annexServer._testing.SNAPSHOT_RETRY_DELAYS_MS;
        await vi.advanceTimersByTimeAsync(delays[0]);
        await vi.advanceTimersByTimeAsync(delays[1]);

        vi.mocked(projectStore.list).mockReset();
        vi.mocked(projectStore.list).mockReturnValue([] as never);
        await vi.advanceTimersByTimeAsync(delays[2]);
        expect(sent(first)[1].type).toBe('snapshot');

        failing();
        const next = await connectAgain();
        expect(sent(next)[0].type).toBe('error');
        const before = builds();
        await vi.advanceTimersByTimeAsync(delays[0]);
        expect(builds()).toBe(before + 1);
      });

      it('builds nothing while no one is connected, and stops when the sockets do', async () => {
        failing();
        const first = openDuringBuild();
        failList(new Error('disk gone'));
        await vi.waitFor(() => expect(first.send).toHaveBeenCalled());
        first.readyState = 3;
        first.emit('close', 1006, Buffer.from(''));
        annexServer._testing.wss!.clients.delete(first as never);
        const before = builds();

        await vi.advanceTimersByTimeAsync(annexServer._testing.SNAPSHOT_RETRY_DELAYS_MS[3] * 2);

        expect(builds()).toBe(before);
      });

      describe('connections while the retry is building', () => {
        const openSocket = () => {
          const ws = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: () => {}, close: vi.fn() });
          annexServer._testing.wsAuthTypes.set(ws as never, 'bearer');
          annexServer._testing.wss!.clients.add(ws as never);
          annexServer._testing.wss!.emit('connection', ws);
          return ws;
        };

        /** A failed first snapshot, then the retry paused inside its build. */
        async function retryPaused() {
          failing();
          const first = openDuringBuild();
          failList(new Error('disk gone'));
          await vi.waitFor(() => expect(first.send).toHaveBeenCalled());
          let finish: (value: never[]) => void = () => {};
          let fail: (err: Error) => void = () => {};
          vi.mocked(projectStore.list).mockImplementationOnce(() => new Promise((resolve, reject) => { finish = resolve; fail = reject; }) as never);
          const before = builds();
          await vi.advanceTimersByTimeAsync(annexServer._testing.SNAPSHOT_RETRY_DELAYS_MS[0]);
          expect(builds()).toBe(before + 1);
          return { first, buildsSoFar: builds(), finish: (v: never[]) => finish(v), fail: (e: Error) => fail(e) };
        }

        describe('after a frame over the limit, a connection starts past it', () => {
          const overLimit = (bytes: number) => {
            publishChatEvent({ v: 2, type: 'question', agentId: 'a', sessionId: 's', seq: 1, ts: 0, data: { requestId: 'q', questions: [{ id: 'a', prompt: 'x'.repeat(bytes), header: 'H', options: [] }] } } as never);
            return _eventReplay.getLastSeq();
          };
          const NINE_MIB = 9 * 1024 * 1024;
          const SEVENTEEN_MIB = 17 * 1024 * 1024;
          const carriesQuestion = (ws: { send: ReturnType<typeof vi.fn> }) => sent(ws).some((f) => f.type === 'chat:event' && f.payload.event.type === 'question');

          it.each([['one a phone can take', NINE_MIB], ['one no phone can take', SEVENTEEN_MIB]])('on a plain connect, after %s', async (_name, bytes) => {
            vi.mocked(projectStore.list).mockReset();
            vi.mocked(projectStore.list).mockReturnValue([] as never);
            const seq = overLimit(bytes);
            const next = openSocket();
            await vi.advanceTimersByTimeAsync(0);
            const [snapshot] = sent(next);
            expect(snapshot.type).toBe('snapshot');
            expect(snapshot.payload.lastSeq).toBeGreaterThanOrEqual(seq);
            expect(carriesQuestion(next)).toBe(false);
          });

          it('when it joins a build already running, while one from before keeps its own and gets the frame', async () => {
            let finish: (value: never[]) => void = () => {};
            vi.mocked(projectStore.list).mockReset();
            vi.mocked(projectStore.list).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }) as never);
            vi.mocked(projectStore.list).mockReturnValue([] as never);
            const before = openSocket();
            const beforeCursor = _eventReplay.getLastSeq();
            const seq = overLimit(SEVENTEEN_MIB);
            const next = openSocket();
            await vi.advanceTimersByTimeAsync(0);

            finish([]);
            await vi.advanceTimersByTimeAsync(0);

            expect(sent(next)[0].payload.lastSeq).toBe(seq);
            expect(carriesQuestion(next)).toBe(false);
            expect(sent(before)[0].payload.lastSeq).toBe(beforeCursor);
            expect(carriesQuestion(before)).toBe(true);
          });

          it('when it joins a retry already building', async () => {
            const paused = await retryPaused();
            const seq = overLimit(SEVENTEEN_MIB);
            const next = openSocket();
            await vi.advanceTimersByTimeAsync(0);

            vi.mocked(projectStore.list).mockReset();
            vi.mocked(projectStore.list).mockReturnValue([] as never);
            paused.finish([]);
            await vi.advanceTimersByTimeAsync(0);

            expect(sent(next)[0].payload.lastSeq).toBe(seq);
            expect(carriesQuestion(next)).toBe(false);
          });

          it('when it connects during a failure and is served by the retry', async () => {
            failing();
            const first = openDuringBuild();
            failList(new Error('disk gone'));
            await vi.waitFor(() => expect(first.send).toHaveBeenCalled());
            const seq = overLimit(SEVENTEEN_MIB);
            const next = openSocket();
            await vi.advanceTimersByTimeAsync(0);
            expect(sent(next)).toEqual([{ type: 'error', payload: { message: 'snapshot_failed' } }]);

            vi.mocked(projectStore.list).mockReset();
            vi.mocked(projectStore.list).mockReturnValue([] as never);
            await vi.advanceTimersByTimeAsync(annexServer._testing.SNAPSHOT_RETRY_DELAYS_MS[0]);

            expect(sent(next)[1].payload.lastSeq).toBe(seq);
            expect(carriesQuestion(next)).toBe(false);
          });
        });

        it('join it rather than starting another, each with its own cursor and held events', async () => {
          const paused = await retryPaused();
          const firstCursor = _eventReplay.getLastSeq();
          const a = openSocket();
          const aCursor = _eventReplay.getLastSeq();
          const aEvent = liveEvent();
          publish();
          const b = openSocket();
          const bCursor = _eventReplay.getLastSeq();
          const bEvent = liveEvent();
          publish();
          await vi.advanceTimersByTimeAsync(0);
          expect(builds()).toBe(paused.buildsSoFar);
          expect(a.send).not.toHaveBeenCalled();
          expect(b.send).not.toHaveBeenCalled();

          vi.mocked(projectStore.list).mockReset();
          vi.mocked(projectStore.list).mockReturnValue([] as never);
          paused.finish([]);
          await vi.advanceTimersByTimeAsync(0);

          expect(vi.mocked(projectStore.list).mock.calls.length).toBe(0);
          expect(sent(a)[0].type).toBe('snapshot');
          expect(sent(a)[0].payload.lastSeq).toBe(aCursor);
          expect(sent(a).slice(1).map((f) => f.seq)).toEqual([aEvent, bEvent]);
          expect(sent(b)[0].payload.lastSeq).toBe(bCursor);
          expect(sent(b).slice(1).map((f) => f.seq)).toEqual([bEvent]);
          expect(sent(paused.first)[1].payload.lastSeq).toBeLessThanOrEqual(firstCursor);
          expect(sent(a).filter((f) => f.type === 'snapshot')).toHaveLength(1);
        });

        it('all hear snapshot_failed once if it fails, with one build between them', async () => {
          const paused = await retryPaused();
          const a = openSocket();
          const b = openSocket();

          paused.fail(new Error('still gone'));
          await vi.advanceTimersByTimeAsync(0);

          expect(builds()).toBe(paused.buildsSoFar);
          for (const ws of [a, b]) expect(sent(ws)).toEqual([{ type: 'error', payload: { message: 'snapshot_failed' } }]);
        });

        it('start one shared build when the window has ended and nothing is running', async () => {
          failing();
          const first = openDuringBuild();
          failList(new Error('disk gone'));
          await vi.waitFor(() => expect(first.send).toHaveBeenCalled());
          first.readyState = 3;
          first.emit('close', 1006, Buffer.from(''));
          annexServer._testing.wss!.clients.delete(first as never);
          await vi.advanceTimersByTimeAsync(annexServer._testing.SNAPSHOT_RETRY_DELAYS_MS[0] + 1000);

          vi.mocked(projectStore.list).mockReset();
          vi.mocked(projectStore.list).mockReturnValue([] as never);
          const a = openSocket();
          const b = openSocket();
          await vi.advanceTimersByTimeAsync(0);

          expect(vi.mocked(projectStore.list).mock.calls.length).toBe(1);
          expect(sent(a)[0].type).toBe('snapshot');
          expect(sent(b)[0].type).toBe('snapshot');
        });
      });

      describe('a build that hangs', () => {
        const hangingRead = () => {
          let finish: (value: never[]) => void = () => {};
          vi.mocked(projectStore.list).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }) as never);
          return (value: never[]) => finish(value);
        };

        it('counts as a failure: the phone hears snapshot_failed, and commands get replies', async () => {
          hangingRead();
          const ws = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: () => {}, close: vi.fn() });
          annexServer._testing.wsAuthTypes.set(ws as never, 'bearer');
          annexServer._testing.wss!.clients.add(ws as never);
          annexServer._testing.wss!.emit('connection', ws);
          await vi.advanceTimersByTimeAsync(annexServer._testing.SNAPSHOT_BUILD_TIMEOUT_MS - 1000);
          expect(ws.send).not.toHaveBeenCalled();

          await vi.advanceTimersByTimeAsync(1000);
          expect(sent(ws)).toEqual([{ type: 'error', payload: { message: 'snapshot_failed' } }]);

          ws.emit('message', JSON.stringify({ type: 'pty:input', payload: {} }));
          expect(sent(ws)).toHaveLength(2);
        });

        it('discards a result that arrives late, so nothing old reaches a phone', async () => {
          const finish = hangingRead();
          const ws = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: () => {}, close: vi.fn() });
          annexServer._testing.wsAuthTypes.set(ws as never, 'bearer');
          annexServer._testing.wss!.clients.add(ws as never);
          annexServer._testing.wss!.emit('connection', ws);
          await vi.advanceTimersByTimeAsync(annexServer._testing.SNAPSHOT_BUILD_TIMEOUT_MS);
          vi.mocked(projectStore.list).mockRejectedValue(new Error('still bad') as never);

          finish([]);
          await vi.advanceTimersByTimeAsync(0);

          expect(sent(ws).map((f) => f.type)).toEqual(['error']);
        });

        it('does not let a read from before a stop mark the next server as stuck', async () => {
          hangingRead();
          const ws = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: () => {}, close: vi.fn() });
          annexServer._testing.wsAuthTypes.set(ws as never, 'bearer');
          annexServer._testing.wss!.clients.add(ws as never);
          annexServer._testing.wss!.emit('connection', ws);
          await vi.advanceTimersByTimeAsync(1000);

          annexServer.stop();
          annexServer.start();
          await vi.advanceTimersByTimeAsync(annexServer._testing.SNAPSHOT_BUILD_TIMEOUT_MS);

          vi.mocked(appLog).mockClear();
          vi.mocked(projectStore.list).mockReturnValue([] as never);
          const before = builds();
          annexServer.broadcastSnapshotRefresh();
          await vi.advanceTimersByTimeAsync(0);
          expect(builds()).toBe(before + 1);
          expect(vi.mocked(appLog).mock.calls.some(([, , message]) => message === 'broadcastSnapshotRefresh failed')).toBe(false);
        });

        it('does not start another while one is still stuck, then builds again once it ends', async () => {
          const finish = hangingRead();
          const ws = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: () => {}, close: vi.fn() });
          annexServer._testing.wsAuthTypes.set(ws as never, 'bearer');
          annexServer._testing.wss!.clients.add(ws as never);
          annexServer._testing.wss!.emit('connection', ws);
          await vi.advanceTimersByTimeAsync(annexServer._testing.SNAPSHOT_BUILD_TIMEOUT_MS);
          const stuck = builds();

          // Retries come and go while it's stuck: none starts more disk work.
          for (const delay of annexServer._testing.SNAPSHOT_RETRY_DELAYS_MS) await vi.advanceTimersByTimeAsync(delay);
          expect(builds()).toBe(stuck);
          expect(sent(ws).map((f) => f.type)).toEqual(['error']);

          vi.mocked(projectStore.list).mockReturnValue([] as never);
          finish([]);
          await vi.advanceTimersByTimeAsync(0);
          const delays = annexServer._testing.SNAPSHOT_RETRY_DELAYS_MS;
          await vi.advanceTimersByTimeAsync(delays[delays.length - 1]);

          expect(builds()).toBe(stuck + 1);
          expect(sent(ws)[1].type).toBe('snapshot');
        });
      });

      describe('reads on the host', () => {
        const openSocket = () => {
          const ws = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: () => {}, close: vi.fn() });
          annexServer._testing.wsAuthTypes.set(ws as never, 'bearer');
          annexServer._testing.wss!.clients.add(ws as never);
          annexServer._testing.wss!.emit('connection', ws);
          return ws;
        };

        it('stays at one, however many connect before the first timeout', async () => {
          vi.mocked(projectStore.list).mockReset();
          vi.mocked(projectStore.list).mockImplementation(() => new Promise(() => {}) as never);

          const sockets: ReturnType<typeof openSocket>[] = [];
          for (let i = 0; i < 40; i++) {
            sockets.push(openSocket());
            await vi.advanceTimersByTimeAsync(300);
          }
          expect(builds()).toBe(1);

          await vi.advanceTimersByTimeAsync(annexServer._testing.SNAPSHOT_BUILD_TIMEOUT_MS);
          expect(builds()).toBe(1);
          for (const ws of sockets) expect(sent(ws)).toEqual([{ type: 'error', payload: { message: 'snapshot_failed' } }]);

          // Retries find the read still running and don't add another.
          for (const delay of annexServer._testing.SNAPSHOT_RETRY_DELAYS_MS) await vi.advanceTimersByTimeAsync(delay);
          expect(builds()).toBe(1);
        });

        it('serves everyone who joined a first build from it, each with their own cursor', async () => {
          let finish: (value: never[]) => void = () => {};
          vi.mocked(projectStore.list).mockReset();
          vi.mocked(projectStore.list).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }) as never);
          vi.mocked(projectStore.list).mockReturnValue([] as never);
          const a = openSocket();
          const aCursor = _eventReplay.getLastSeq();
          const event = liveEvent();
          publish();
          const b = openSocket();
          const bCursor = _eventReplay.getLastSeq();
          await vi.advanceTimersByTimeAsync(0);
          expect(builds()).toBe(1);

          finish([]);
          await vi.advanceTimersByTimeAsync(0);

          expect(sent(a)[0].payload.lastSeq).toBe(aCursor);
          expect(sent(a).slice(1).map((f) => f.seq)).toEqual([event]);
          expect(sent(b)[0].payload.lastSeq).toBe(bCursor);
          expect(sent(b)).toHaveLength(1);
        });

        it('follows up when a state change landed during the read a socket joined', async () => {
          let finish: (value: never[]) => void = () => {};
          vi.mocked(projectStore.list).mockReset();
          vi.mocked(projectStore.list).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }) as never);
          vi.mocked(projectStore.list).mockReturnValue([] as never);
          const a = openSocket();
          // The read began before this. A socket joining after it can't see it as an event, so it needs a snapshot that has it.
          const spawned = _eventReplay.pushEvent('agent:spawned', { id: 'q5' });
          const late = openSocket();

          finish([]);
          await vi.advanceTimersByTimeAsync(0);
          await vi.advanceTimersByTimeAsync(1000);

          expect(sent(a)[0].type).toBe('snapshot');
          expect(sent(late)[0].type).toBe('snapshot');
          expect(sent(late)[0].payload.lastSeq).toBe(spawned);
          const fresh = sent(late).filter((f) => f.type === 'snapshot');
          expect(fresh).toHaveLength(2);
          expect(fresh[1].payload.lastSeq).toBe(spawned);
        });

        it('does not send connected phones a snapshot because someone else connected', async () => {
          vi.mocked(projectStore.list).mockReset();
          vi.mocked(projectStore.list).mockReturnValue([] as never);
          const here = openSocket();
          await vi.advanceTimersByTimeAsync(0);
          here.send.mockClear();

          openSocket();
          await vi.advanceTimersByTimeAsync(1000);

          expect(here.send).not.toHaveBeenCalled();
        });

        it('starts a new read after a running one for a change it may have missed, one at a time', async () => {
          const finishes: Array<(value: never[]) => void> = [];
          vi.mocked(projectStore.list).mockReset();
          vi.mocked(projectStore.list).mockImplementation(() => new Promise((resolve) => { finishes.push(resolve); }) as never);
          openSocket();
          await vi.advanceTimersByTimeAsync(0);

          annexServer.broadcastSnapshotRefresh();
          await vi.advanceTimersByTimeAsync(0);
          expect(builds()).toBe(1);

          finishes[0]([]);
          await vi.advanceTimersByTimeAsync(0);
          expect(builds()).toBe(2);
        });
      });

      it('never closes a socket for failing', async () => {
        failing();
        const first = openDuringBuild();
        failList(new Error('disk gone'));
        await vi.waitFor(() => expect(first.send).toHaveBeenCalled());
        for (const delay of annexServer._testing.SNAPSHOT_RETRY_DELAYS_MS) await vi.advanceTimersByTimeAsync(delay);
        expect(first.close).not.toHaveBeenCalled();
        expect(sent(first).map((f) => f.type)).toEqual(['error']);
      });
    });

    it('sends a later snapshot with the repo key when a newly opened project finishes reading its remote (#3703)', async () => {
      let finishOrigin!: (url: string) => void;
      const readOrigin = vi.fn(() => new Promise<string>((resolve) => { finishOrigin = resolve; }));
      _resetRepoKeysForTesting(readOrigin);
      const project = { id: 'new-project', name: 'Site', path: '/new-project' };
      vi.mocked(projectStore.list).mockReturnValue([project] as never);
      const live = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: () => {}, close: vi.fn() });
      annexServer._testing.wsAuthTypes.set(live as never, 'bearer');
      annexServer._testing.wss!.clients.add(live as never);
      try {
        annexServer._testing.wss!.emit('connection', live);
        await vi.waitFor(() => expect(sent(live).some((f) => f.type === 'snapshot')).toBe(true));
        expect(sent(live).find((f) => f.type === 'snapshot').payload.projects).toEqual([
          expect.objectContaining({ id: project.id, name: 'Site' }),
        ]);
        expect(sent(live).find((f) => f.type === 'snapshot').payload.projects[0].repoKey).toBeUndefined();

        finishOrigin('git@github.com:Org/Site.git');

        await vi.waitFor(() => expect(sent(live).filter((f) => f.type === 'snapshot')).toHaveLength(2));
        expect(sent(live).filter((f) => f.type === 'snapshot')[1].payload.projects[0].repoKey).toBe('github.com/org/site');
        expect(readOrigin).toHaveBeenCalledTimes(1);
      } finally {
        _resetRepoKeysForTesting(async () => null);
      }
    });

    it('coalesces changed repo keys with a snapshot refresh already pending (#3703)', async () => {
      const readOrigin = vi.fn(async () => {
        annexServer.broadcastSnapshotRefresh();
        return 'git@github.com:org/site.git';
      });
      _resetRepoKeysForTesting(readOrigin);
      vi.mocked(projectStore.list).mockReturnValue([{ id: 'coalesced', name: 'Site', path: '/coalesced' }] as never);
      const live = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: () => {}, close: vi.fn() });
      annexServer._testing.wsAuthTypes.set(live as never, 'bearer');
      annexServer._testing.wss!.clients.add(live as never);
      try {
        annexServer._testing.wss!.emit('connection', live);
        await vi.waitFor(() => expect(sent(live).filter((f) => f.type === 'snapshot')).toHaveLength(2));
        expect(sent(live).filter((f) => f.type === 'snapshot')[1].payload.projects[0].repoKey).toBe('github.com/org/site');
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(sent(live).filter((f) => f.type === 'snapshot')).toHaveLength(2);
        expect(readOrigin).toHaveBeenCalledTimes(1);
      } finally {
        _resetRepoKeysForTesting(async () => null);
      }
    });

    it('does not send an extra snapshot when a stale repo key refresh is unchanged (#3703)', async () => {
      const readOrigin = vi.fn(async () => 'https://github.com/org/site.git');
      _resetRepoKeysForTesting(readOrigin);
      const project = { id: 'unchanged-project', name: 'Site', path: '/unchanged-project' };
      await repoKeysFor([project], Date.now() - 61_000);
      vi.mocked(projectStore.list).mockReturnValue([project] as never);
      const live = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: () => {}, close: vi.fn() });
      annexServer._testing.wsAuthTypes.set(live as never, 'bearer');
      annexServer._testing.wss!.clients.add(live as never);
      try {
        annexServer._testing.wss!.emit('connection', live);
        await vi.waitFor(() => expect(sent(live).filter((f) => f.type === 'snapshot')).toHaveLength(1));
        expect(sent(live).find((f) => f.type === 'snapshot').payload.projects[0].repoKey).toBe('github.com/org/site');
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(readOrigin).toHaveBeenCalledTimes(2);
        expect(sent(live).filter((f) => f.type === 'snapshot')).toHaveLength(1);
      } finally {
        _resetRepoKeysForTesting(async () => null);
      }
    });

    it('stamps a refresh with the seq its live state was read at, so nothing newer is overwritten', async () => {
      vi.mocked(projectStore.list).mockReturnValue([{ id: 'p', name: 'P', path: '/p' }] as never);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue([{ id: 'a', name: 'a', color: 'indigo', createdAt: '2025-01-01' }] as never);
      const live = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: () => {}, close: vi.fn() });
      annexServer._testing.wsAuthTypes.set(live as never, 'bearer');
      annexServer._testing.wss!.clients.add(live as never);
      annexServer._testing.wss!.emit('connection', live);
      await vi.waitFor(() => expect(live.send).toHaveBeenCalled());
      live.send.mockClear();

      // The agent starts while the refresh is reading disk, after the catalog would have been read.
      let finishRead: (value: unknown) => void = () => {};
      vi.mocked(pluginStorage.readKey).mockImplementationOnce(() => new Promise((resolve) => { finishRead = resolve; }) as never);
      annexServer.broadcastSnapshotRefresh();
      await new Promise((r) => setTimeout(r, 20));
      vi.mocked(ptyManagerModule.isRunning).mockReturnValue(true);
      publish();
      const seqOfEvent = _eventReplay.getLastSeq();
      finishRead(null);

      await vi.waitFor(() => expect(sent(live).some((f) => f.type === 'snapshot')).toBe(true));
      const refresh = sent(live).find((f) => f.type === 'snapshot');
      expect(refresh.payload.agentRunStateVersion).toBe(1);
      expect(refresh.payload.lastSeq).toBe(seqOfEvent);
      expect(refresh.payload.agents.p[0].status).toBe('running');
    });

    it('stamps a refresh that raced a state change with the seq from before, then follows with a fresh one', async () => {
      const live = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: () => {}, close: vi.fn() });
      annexServer._testing.wsAuthTypes.set(live as never, 'bearer');
      annexServer._testing.wss!.clients.add(live as never);
      annexServer._testing.wss!.emit('connection', live);
      await vi.waitFor(() => expect(live.send).toHaveBeenCalled());
      live.send.mockClear();
      const before = _eventReplay.getLastSeq();

      // A quick agent spawns during the reads. A phone applies it at this seq, and replay won't repeat it.
      let finishRead: (value: unknown) => void = () => {};
      vi.mocked(pluginStorage.readKey).mockImplementationOnce(() => new Promise((resolve) => { finishRead = resolve; }) as never);
      annexServer.broadcastSnapshotRefresh();
      await new Promise((r) => setTimeout(r, 20));
      const spawned = _eventReplay.pushEvent('agent:spawned', { id: 'q5' });
      finishRead(null);

      await vi.waitFor(() => expect(sent(live).filter((f) => f.type === 'snapshot').length).toBe(2), { timeout: 3000 });
      const [raced, fresh] = sent(live).filter((f) => f.type === 'snapshot');
      expect(raced.payload.lastSeq).toBe(before);
      expect(fresh.payload.lastSeq).toBe(spawned);
    });

    it('lets a requested refresh replace a delayed raced follow-up without another build', async () => {
      const live = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: () => {}, close: vi.fn() });
      annexServer._testing.wsAuthTypes.set(live as never, 'bearer');
      annexServer._testing.wss!.clients.add(live as never);
      annexServer._testing.wss!.emit('connection', live);
      await vi.waitFor(() => expect(live.send).toHaveBeenCalled());
      live.send.mockClear();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        let finishRead: (value: unknown) => void = () => {};
        vi.mocked(pluginStorage.readKey).mockImplementationOnce(() => new Promise((resolve) => { finishRead = resolve; }) as never);
        annexServer.broadcastSnapshotRefresh();
        await vi.advanceTimersByTimeAsync(0);
        _eventReplay.pushEvent('agent:spawned', { id: 'raced' });
        finishRead(null);
        await vi.advanceTimersByTimeAsync(0);
        expect(sent(live).filter((f) => f.type === 'snapshot')).toHaveLength(1);

        // A fresh requested read covers the race, even if it outlasts the old timer.
        vi.mocked(pluginStorage.readKey).mockImplementationOnce(() => new Promise((resolve) => { finishRead = resolve; }) as never);
        annexServer.broadcastSnapshotRefresh();
        await vi.advanceTimersByTimeAsync(300);
        finishRead(null);
        await vi.advanceTimersByTimeAsync(0);
        expect(sent(live).filter((f) => f.type === 'snapshot')).toHaveLength(2);
        await vi.advanceTimersByTimeAsync(300);
        expect(sent(live).filter((f) => f.type === 'snapshot')).toHaveLength(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('counts an event type it does not know as a state change', async () => {
      vi.mocked(projectStore.list).mockClear();
      const before = _eventReplay.getLastSeq();
      const live = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: () => {}, close: vi.fn() });
      annexServer._testing.wsAuthTypes.set(live as never, 'bearer');
      annexServer._testing.wss!.clients.add(live as never);
      annexServer._testing.wss!.emit('connection', live);
      await vi.waitFor(() => expect(live.send).toHaveBeenCalled());
      live.send.mockClear();

      let finishRead: (value: unknown) => void = () => {};
      vi.mocked(pluginStorage.readKey).mockImplementationOnce(() => new Promise((resolve) => { finishRead = resolve; }) as never);
      annexServer.broadcastSnapshotRefresh();
      await new Promise((r) => setTimeout(r, 20));
      _eventReplay.pushEvent('some:future-event', {});
      finishRead(null);

      await vi.waitFor(() => expect(sent(live).some((f) => f.type === 'snapshot')).toBe(true));
      expect(sent(live).find((f) => f.type === 'snapshot').payload.lastSeq).toBe(before);
    });

    it('keeps refreshes moving while an agent streams, with every event delivered and none out of order', async () => {
      const live = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: () => {}, close: vi.fn() });
      annexServer._testing.wsAuthTypes.set(live as never, 'bearer');
      annexServer._testing.wss!.clients.add(live as never);
      annexServer._testing.wss!.emit('connection', live);
      await vi.waitFor(() => expect(live.send).toHaveBeenCalled());
      live.send.mockClear();

      // Every build overlaps output, and each refresh must still reach a phone already past its start.
      for (let round = 0; round < 3; round++) {
        let finishRead: (value: unknown) => void = () => {};
        vi.mocked(pluginStorage.readKey).mockImplementationOnce(() => new Promise((resolve) => { finishRead = resolve; }) as never);
        annexServer.broadcastSnapshotRefresh();
        await new Promise((r) => setTimeout(r, 10));
        publish();
        publish();
        const newest = _eventReplay.getLastSeq();
        finishRead(null);
        await vi.waitFor(() => expect(sent(live).filter((f) => f.type === 'snapshot').length).toBe(round + 1));
        // A phone drops a snapshot behind its cursor, and its cursor is here by now.
        expect(sent(live).filter((f) => f.type === 'snapshot')[round].payload.lastSeq).toBe(newest);
      }

      const seqs = sent(live).filter((f) => f.type === 'chat:event').map((f) => f.seq);
      expect(seqs).toHaveLength(6);
      expect(seqs).toEqual(Array.from({ length: 6 }, (_, i) => seqs[0] + i));
    });

    it('does not count output as a race, or every refresh would be dropped while an agent streams', async () => {
      vi.mocked(projectStore.list).mockClear();
      let finishRead: (value: unknown) => void = () => {};
      vi.mocked(pluginStorage.readKey).mockImplementationOnce(() => new Promise((resolve) => { finishRead = resolve; }) as never);
      annexServer.broadcastSnapshotRefresh();
      await new Promise((r) => setTimeout(r, 20));
      publish();
      _eventReplay.pushEvent('pty:data', { agentId: 'a', data: 'x' });
      finishRead(null);
      await new Promise((r) => setTimeout(r, 400));
      expect(projectStore.list).toHaveBeenCalledTimes(1);
    });

    it('runs one refresh at a time, so an older build can\'t arrive after a newer one', async () => {
      vi.mocked(projectStore.list).mockClear();
      for (let i = 0; i < 5; i++) annexServer.broadcastSnapshotRefresh();
      expect(projectStore.list).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => expect(projectStore.list).toHaveBeenCalledTimes(2));
      await new Promise((r) => setTimeout(r, 50));
      expect(projectStore.list).toHaveBeenCalledTimes(2);
    });

    it('sends nothing to a socket that closed during the build', async () => {
      const ws = openDuringBuild();
      publish();
      ws.readyState = 3;
      ws.emit('close', 1006, Buffer.from(''));

      finishList([]);
      await new Promise((r) => setTimeout(r, 20));

      expect(ws.send).not.toHaveBeenCalled();
    });

    it('never closes a socket for holding too much, and keeps its cursor so replay can fill the jump', async () => {
      const ws = openDuringBuild();
      const cursor = _eventReplay.getLastSeq();
      for (let i = 0; i < annexServer._testing.HELD_FRAMES_MAX + 1; i++) publish();
      expect(ws.close).not.toHaveBeenCalled();
      const next = liveEvent();
      publish();

      finishList([]);
      await vi.waitFor(() => expect(ws.send).toHaveBeenCalled());

      const frames = sent(ws);
      expect(frames[0].payload.lastSeq).toBe(cursor);
      expect(frames.slice(1)).toEqual([sequenced(next)]);
    });

    it('always gives a first snapshot the seq from connect, even with only chat during the build', async () => {
      const ws = openDuringBuild();
      const cursor = _eventReplay.getLastSeq();
      for (let i = 0; i < 5; i++) publish();
      finishList([]);
      await vi.waitFor(() => expect(ws.send).toHaveBeenCalled());
      const frames = sent(ws);
      expect(frames[0].payload.lastSeq).toBe(cursor);
      expect(frames.slice(1).map((f) => f.seq)).toEqual([1, 2, 3, 4, 5].map((n) => cursor + n));
    });

    describe('a snapshot too large to send', () => {
      // A required field: canvases are left out first, so they can't make it too large.
      const HUGE = [{ id: 'big', name: 'B', path: '/b', displayName: 'x'.repeat(17 * 1024 * 1024) }] as never[];
      const oversized = () => vi.mocked(projectStore.list).mockReturnValue(HUGE as never);
      const fits = () => vi.mocked(projectStore.list).mockReturnValue([] as never);
      const builds = () => vi.mocked(projectStore.list).mock.calls.length;

      it('is never sent: the phone hears snapshot_failed once and the socket stays open', async () => {
        oversized();
        const ws = openDuringBuild();
        finishList(HUGE);
        await vi.waitFor(() => expect(ws.send).toHaveBeenCalled());

        expect(sent(ws)).toEqual([{ type: 'error', payload: { message: 'snapshot_failed' } }]);
        expect(ws.close).not.toHaveBeenCalled();
      });

      it('does not rebuild on the transient retry timer, only on the slow backstop', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        try {
          oversized();
          const ws = openDuringBuild();
          finishList(HUGE);
          await vi.waitFor(() => expect(ws.send).toHaveBeenCalled());
          const before = builds();

          await vi.advanceTimersByTimeAsync(annexServer._testing.SNAPSHOT_OVERSIZE_RETRY_MS - 1000);
          expect(builds()).toBe(before);
          await vi.advanceTimersByTimeAsync(1000);
          expect(builds()).toBe(before + 1);
          expect(sent(ws)).toHaveLength(1);
        } finally {
          vi.useRealTimers();
        }
      });

      const connectAgain = async () => {
        const ws = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: () => {}, close: vi.fn() });
        annexServer._testing.wsAuthTypes.set(ws as never, 'bearer');
        annexServer._testing.wss!.clients.add(ws as never);
        annexServer._testing.wss!.emit('connection', ws);
        await vi.waitFor(() => expect(ws.send).toHaveBeenCalled());
        return ws;
      };

      it('does not rebuild for phones reconnecting into it, across several clients and the whole window', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        try {
          oversized();
          const first = openDuringBuild();
          finishList(HUGE);
          await vi.waitFor(() => expect(first.send).toHaveBeenCalled());
          const before = builds();

          // Build 147 reconnects about every 32 seconds, whatever the socket before it did.
          for (let reconnect = 0; reconnect < 8; reconnect++) {
            await vi.advanceTimersByTimeAsync(32_000);
            for (const ws of [await connectAgain(), await connectAgain()]) {
              expect(sent(ws)).toEqual([{ type: 'error', payload: { message: 'snapshot_failed' } }]);
            }
          }

          expect(builds()).toBe(before);
        } finally {
          vi.useRealTimers();
        }
      });

      it('rechecks once when the window ends, however many sockets are waiting', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        try {
          oversized();
          const first = openDuringBuild();
          finishList(HUGE);
          await vi.waitFor(() => expect(first.send).toHaveBeenCalled());
          const others = [await connectAgain(), await connectAgain(), await connectAgain()];
          const before = builds();

          await vi.advanceTimersByTimeAsync(annexServer._testing.SNAPSHOT_OVERSIZE_RETRY_MS + 1000);

          expect(builds()).toBe(before + 1);
          for (const ws of others) expect(sent(ws)).toHaveLength(1);
        } finally {
          vi.useRealTimers();
        }
      });

      it('rechecks on a real change, but no more than once in the recheck interval', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        try {
          oversized();
          const first = openDuringBuild();
          finishList(HUGE);
          await vi.waitFor(() => expect(first.send).toHaveBeenCalled());
          const before = builds();

          for (let change = 0; change < 20; change++) annexServer.broadcastSnapshotRefresh();
          await vi.advanceTimersByTimeAsync(annexServer._testing.SNAPSHOT_OVERSIZE_RECHECK_MS - 1000);
          expect(builds()).toBe(before);

          await vi.advanceTimersByTimeAsync(1000);
          expect(builds()).toBe(before + 1);
          await vi.advanceTimersByTimeAsync(annexServer._testing.SNAPSHOT_OVERSIZE_RECHECK_MS - 1000);
          expect(builds()).toBe(before + 1);
        } finally {
          vi.useRealTimers();
        }
      });

      it('serves every waiting socket from one build once a recheck fits, and new sockets build again', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        try {
          oversized();
          const first = openDuringBuild();
          finishList(HUGE);
          await vi.waitFor(() => expect(first.send).toHaveBeenCalled());
          const other = await connectAgain();

          fits();
          const before = builds();
          annexServer.broadcastSnapshotRefresh();
          await vi.advanceTimersByTimeAsync(annexServer._testing.SNAPSHOT_OVERSIZE_RECHECK_MS + 1000);

          expect(builds()).toBe(before + 1);
          for (const ws of [first, other]) expect(sent(ws)[1].type).toBe('snapshot');

          const fresh = await connectAgain();
          expect(sent(fresh)[0].type).toBe('snapshot');
          expect(builds()).toBe(before + 2);
        } finally {
          vi.useRealTimers();
        }
      });

      it('recovers on a real change: the next refresh that fits is its first snapshot, with what was held', async () => {
        oversized();
        const ws = openDuringBuild();
        const before = _eventReplay.getLastSeq();
        const next = liveEvent();
        finishList(HUGE);
        await vi.waitFor(() => expect(ws.send).toHaveBeenCalled());
        publish();
        expect(sent(ws)).toHaveLength(1);

        fits();
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        try {
          annexServer.broadcastSnapshotRefresh();
          await vi.advanceTimersByTimeAsync(annexServer._testing.SNAPSHOT_OVERSIZE_RECHECK_MS + 1000);
        } finally {
          vi.useRealTimers();
        }
        await vi.waitFor(() => expect(sent(ws).length).toBeGreaterThan(1));

        const frames = sent(ws);
        expect(frames[1].type).toBe('snapshot');
        expect(frames[1].payload.lastSeq).toBe(before);
        expect(frames.slice(2)).toEqual([sequenced(next)]);
        expect(frames.filter((f) => f.type === 'snapshot')).toHaveLength(1);
      });

      it('leaves a phone already connected with what it has, rather than sending it', async () => {
        const live = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: () => {}, close: vi.fn() });
        annexServer._testing.wsAuthTypes.set(live as never, 'bearer');
        annexServer._testing.wss!.clients.add(live as never);
        annexServer._testing.wss!.emit('connection', live);
        await vi.waitFor(() => expect(live.send).toHaveBeenCalled());
        live.send.mockClear();

        oversized();
        annexServer.broadcastSnapshotRefresh();
        await new Promise((r) => setTimeout(r, 200));

        expect(sent(live).filter((f) => f.type === 'snapshot')).toEqual([]);
        expect(live.close).not.toHaveBeenCalled();
      });
    });

    it('stays within the held limit while a socket has no snapshot', async () => {
      const ws = openDuringBuild();
      const frame = `{"type":"x","payload":"${'€'.repeat(1024 * 1024)}"}`;
      for (let i = 0; i < 40; i++) {
        annexServer._testing.holdForTest(ws as never, frame);
        expect(annexServer._testing.heldBytes(ws as never)).toBeLessThanOrEqual(32 * 1024 * 1024);
      }
      expect(ws.close).not.toHaveBeenCalled();
    });
  });
});
