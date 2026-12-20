/**
 * Identical mocks and per-test defaults for the controller-terminal and snapshot-frame
 * suites. Import after annex-server-mocks and before importing the server.
 * Keep suite-specific factories (including agent-config and IPC) in each suite.
 * Defaults are reapplied in beforeEach after Vitest's mockReset/restoreMocks.
 */
import { vi } from 'vitest';
// Keep first: registers the shared mocks before any other import loads.
import { mockBonjour, mockBonjourService } from './annex-server-mocks';

vi.mock('../experimental-settings', () => {
  const getSettings = vi.fn((): Record<string, boolean> => ({}));
  const savedSettingsUnreadable = vi.fn(() => false);
  return {
    getSettings,
    savedSettingsUnreadable,
    isGraduatedFeatureOn: (key: string) => !savedSettingsUnreadable() && getSettings()[key] !== false,
    saveSettings: vi.fn(),
  };
});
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
vi.mock('../annex-network-membership', () => ({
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
vi.mock('../project-store', async (original) => ({
  peekProjectsChecked: (await original<typeof import('../project-store')>()).peekProjectsChecked,
  projectRegistryMutationState: vi.fn(() => ({ generation: 0, pending: false })),
  list: vi.fn().mockReturnValue([]),
  readIconData: vi.fn().mockReturnValue(null),
  iconFilePath: vi.fn(),
  onProjectsChanged: vi.fn(() => () => {}),
}));
vi.mock('../theme-service', () => ({
  getActiveThemeId: vi.fn().mockReturnValue('catppuccin-mocha'),
  getSettings: vi.fn().mockReturnValue({ themeId: 'catppuccin-mocha' }),
}));

import Bonjour from 'bonjour-service';
import * as annexSettings from '../annex-settings';
import * as annexIdentity from '../annex-identity';
import * as annexTls from '../annex-tls';
import { TEST_CONTROLLER } from './annex-server-harness';
import { annexNetworkProfile } from '../annex-network-profile';
import * as annexPeers from '../annex-peers';
import * as annexEventBus from '../annex-event-bus';
import * as projectStore from '../project-store';
import * as agentConfigModule from '../agent-config';
import * as ptyManagerModule from '../pty-manager';
import * as agentSystem from '../agent-system';
import * as pluginStorage from '../plugin-storage';
import * as fileServiceModule from '../file-service';

export function setupControllerSnapshotState() {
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
}

// Separate from state setup to preserve the controller suite's quick-name reset order.
export function setupControllerSnapshotTransport(suiteCredentials: () => { cert: string; key: string }) {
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
}
