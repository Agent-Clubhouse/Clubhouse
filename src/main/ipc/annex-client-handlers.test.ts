import { requestRemoteReorder } from '../services/remote-reorder-commands';
vi.mock('../services/remote-reorder-commands', () => ({ requestRemoteReorder: vi.fn(async () => undefined) }));
import { requestRemoteShell } from '../services/remote-shell-commands';
/**
 * Tests for annex-client IPC handlers — verifies all channels are registered
 * and delegate to the correct annex-client service methods.
 */
import { EventEmitter } from 'events';
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: vi.fn(() => []), fromWebContents: vi.fn(() => ({})) },
}));

vi.mock('../services/remote-shell-commands', () => ({ requestRemoteShell: vi.fn(async () => ({})) }));

vi.mock('../services/annex-server', () => ({ closeSocketsUnlessController: vi.fn(), liveListenerPorts: vi.fn(() => ({})) }));
vi.mock('../services/annex-peers', () => ({
  listPeersForDisplay: vi.fn(() => []),
  listPeers: vi.fn(() => [{ fingerprint: 'fp:member', role: 'member' }, { fingerprint: 'fp:phone', role: 'controller' }]),
}));
vi.mock('../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: vi.fn() }));

vi.mock('../services/annex-client', () => ({
  requestAgentLaunchCatalog: vi.fn(async () => ({})),
  requestAgentProviderMcp: vi.fn(async () => ({})), reviewAgentProviderMcp: vi.fn(async () => ({})), submitAgentProviderMcp: vi.fn(async () => ({})), requestAgentProviderMcpOutcome: vi.fn(async () => ({})),
  requestAgentPermissions: vi.fn(async () => ({})), reviewAgentPermissions: vi.fn(async () => ({})), submitAgentPermissions: vi.fn(async () => ({})), requestAgentPermissionsOutcome: vi.fn(async () => ({})),
  requestAgentHelpers: vi.fn(async () => []),
  requestAgentDisposeChecks: vi.fn(async () => ({ dirty: 0, unpushed: 0, unmerged: 0 })),
  requestAgentDeleteHelpersPreview: vi.fn(async () => ({ ok: true, message: 'No helpers', helperIds: [] })),
  requestAgentHelperAccess: vi.fn(async () => ({ freeAgentMode: false, permissionMode: 'auto', access: 'ask', level: 'standard', ceiling: 'standard', ceilingAccess: 'ask', clamped: false })),
  requestAgentGrants: vi.fn(async () => ({ rows: [], carried: [], helper: false, dispatcher: false, orchestrates: false })),
  requestAgentGrantTools: vi.fn(async () => ({})),
  requestAgentBackupInfo: vi.fn(async () => null),
  requestRemoveDisposed: vi.fn(async () => ({ ok: true, message: 'Removed' })),
  requestRemoveDisposedMany: vi.fn(async () => ({ removed: 1, failed: [] })),
  requestTurnOffOrchestration: vi.fn(async () => ({ ok: true, message: 'Off' })),
  requestUpdateSessionName: vi.fn(async () => undefined),
  requestSetAgentGrant: vi.fn(async () => ({ rows: [], carried: [], helper: false, dispatcher: false, orchestrates: false })),
  requestResetAgentGrants: vi.fn(async () => ({ rows: [], carried: [], helper: false, dispatcher: false, orchestrates: false })),
  requestUndoAgentGrantChange: vi.fn(async () => ({ rows: [], carried: [], helper: false, dispatcher: false, orchestrates: false })),
  requestRestoreFromBackup: vi.fn(async () => ({ restoredCount: 1, agents: [] })),
  requestAppLoggingSettings: vi.fn(async () => ({ settings: { enabled: true, namespaces: {}, retention: 'medium', minLogLevel: 'info' }, revision: 'a'.repeat(64) })),
  requestSaveAppLoggingSettings: vi.fn(async () => ({ settings: { enabled: false, namespaces: {}, retention: 'medium', minLogLevel: 'info' }, revision: 'b'.repeat(64) })),
  requestAppLoggingNamespaces: vi.fn(async () => ({ namespaces: ['core:ipc'] })),
  requestAppTheme: vi.fn(async () => ({ settings: { themeId: 'catppuccin-mocha' }, availableThemes: [], revision: 'a'.repeat(64) })),
  requestAppOrchestratorSettings: vi.fn(async () => ({ settings: { enabled: ['claude-code'] }, revision: 'a'.repeat(64) })),
  requestAppHeadlessSettings: vi.fn(async () => ({ defaultMode: 'headless', projectOverridesById: {}, revision: 'a'.repeat(64) })),
  requestAppOrchestrationSettings: vi.fn(async () => ({ settings: { globalHelperCap: 4 }, revision: 'a'.repeat(64) })),
  requestAppSessionSettings: vi.fn(async () => ({ promptForName: false, projectOverridesById: {}, revision: 'a'.repeat(64) })),
  requestAppExperimentalSettings: vi.fn(async () => ({ settings: {}, unreadable: false, previewEligible: false, revision: 'a'.repeat(64) })),
  requestAppUsageSummary: vi.fn(async () => ({ days: 1, since: '2026-12-05', providers: [], roles: [], otherProviders: [], noLines: true, linesRecorded: true })),
  requestAppUpdateStatus: vi.fn(async () => ({ state: 'idle', currentVersion: '1.0.0', availableVersion: null, releaseNotes: null, releaseMessage: null, downloadProgress: 0, error: null, artifactUrl: null, applyAttempted: false, lastCheck: null, unsupportedReason: null })),
  requestSaveAppTheme: vi.fn(async () => ({ settings: { themeId: 'dracula' }, availableThemes: [], revision: 'b'.repeat(64) })),
  requestSaveAppOrchestratorSettings: vi.fn(async () => ({ settings: { enabled: ['claude-code'] }, revision: 'b'.repeat(64) })),
  requestSetAppOrchestratorHookServer: vi.fn(async () => ({ settings: { enabled: ['claude-code'] }, revision: 'b'.repeat(64) })),
  requestSaveAppHeadlessSettings: vi.fn(async () => ({ defaultMode: 'interactive', projectOverridesById: {}, revision: 'b'.repeat(64) })),
  requestAppDefaultAccess: vi.fn(async () => ({ level: 'ask', revision: 'a'.repeat(64) })),
  requestSetAppDefaultAccess: vi.fn(async () => ({ level: 'auto', revision: 'b'.repeat(64) })),
  requestSaveAppOrchestrationSettings: vi.fn(async () => ({ settings: { globalHelperCap: 6 }, revision: 'b'.repeat(64) })),
  requestSaveAppSessionSettings: vi.fn(async () => ({ promptForName: true, projectOverridesById: {}, revision: 'b'.repeat(64) })),
  requestAppFeedbackStatus: vi.fn(async () => ({ started: true, state: 'disconnected', connected: false, enrolled: false, canCapture: false, notice: null, expiresAt: null, storage: { available: true }, outbox: { state: 'idle', pending: 0, blocked: 0, heldForEnrollment: 0, heldBytes: 0, heldUnreadable: 0, heldUnreadableBytes: 0, releaseToken: null, clearToken: null, bytes: 0, maxItems: 10, maxBytes: 32 * 1024 * 1024 }, received: [] })),
  requestConnectAppFeedback: vi.fn(async () => ({ connected: true, status: { started: true } })),
  requestDisconnectAppFeedback: vi.fn(async () => ({ forgotten: true, revoked: true, status: { started: true } })),
  requestReleaseHeldAppFeedback: vi.fn(async () => ({ released: 1, remaining: 0, failed: 0, status: { started: true } })),
  requestClearHeldAppFeedback: vi.fn(async () => ({ cleared: 1, remaining: 0, failed: 0, status: { started: true } })),
  requestAppTelemetryStatus: vi.fn(async () => ({
    exportPaused: false,
    enabled: false,
    running: false,
    destinations: [],
    sampleRate: 1,
    azure: { configured: false },
    otlp: { configured: false, temporality: 'cumulative' as const },
    consentAccepted: false,
    secureStorage: 'available' as const,
    weakStorageAccepted: false,
    offlineItems: 0,
  })),
  requestAppTelemetrySaveAzure: vi.fn(async () => ({ ok: true, status: { azure: { configured: true } } })),
  requestAppTelemetryClearAzure: vi.fn(async () => ({ ok: true, status: { azure: { configured: false } } })),
  requestAppTelemetrySaveOtlp: vi.fn(async () => ({ ok: true, status: { otlp: { configured: true, temporality: 'cumulative' } } })),
  requestAppTelemetryClearOtlp: vi.fn(async () => ({ ok: true, status: { otlp: { configured: false, temporality: 'cumulative' } } })),
  requestAppTelemetryBackfillOffer: vi.fn(async () => null),
  requestAppTelemetryBackfillStatus: vi.fn(async () => null),
  requestAppTelemetryBackfillStart: vi.fn(async () => ({ ok: true })),
  requestAppTelemetryBackfillCancel: vi.fn(async () => undefined),
  requestAppTelemetryBackfillDismiss: vi.fn(async () => undefined),
  requestAnnexSettings: vi.fn(async () => ({ enableServer: true, enableClient: true, deviceName: 'Mac', alias: 'Mac', icon: 'computer', color: 'indigo', autoReconnect: true })),
  requestAnnexNetworkMembers: vi.fn(async () => ({ members: [], truncated: false })),
  requestRenameAnnexDevice: vi.fn(async () => true),
  requestCreateManagedPart: vi.fn(async () => ({ id: 'part-1', kind: 'block', name: 'Block', revision: 1 })),
  requestUpdateManagedPart: vi.fn(async () => ({ id: 'part-1', kind: 'block', name: 'Block', revision: 2 })),
  requestForkManagedPart: vi.fn(async () => ({ id: 'part-2', kind: 'block', name: 'Fork', revision: 1 })),
  requestDeleteManagedPart: vi.fn(async () => undefined),
  requestRestoreManagedPartRevision: vi.fn(async () => ({ id: 'part-1', kind: 'block', name: 'Block', revision: 3 })),
  requestDeleteManagedTemplate: vi.fn(async () => undefined),
  requestCreateTemplateFromAgent: vi.fn(async () => ({ id: 'tmpl-1', name: 'Template', builtin: false })),
  requestCreateManagedAgent: vi.fn(async () => ({ id: 'agent-1', name: 'Nova', color: 'cyan', createdAt: '2026-01-01T00:00:00.000Z' })),
  requestConvertAgentToManaged: vi.fn(async () => ({ version: 1, blocks: [], skills: [], mcps: [] })),
  requestUnmanageAgent: vi.fn(async () => undefined),
  requestApplyManagedSettings: vi.fn(async () => undefined),
  requestSetClubhouseFeatures: vi.fn(async () => true),
  requestRemovePersonaCopies: vi.fn(async () => ({ blockId: 'b1', fromRevision: 1, revision: 2, removed: 1, bytesSaved: 64 })),
  requestReviewProjectPart: vi.fn(async () => ({ item: { key: 'block:guide', hash: 'h1' } })),
  requestAddProjectPart: vi.fn(async () => ({ id: 'part-1', kind: 'block', name: 'Guide', revision: 1 })),
  requestUpdateProjectPart: vi.fn(async () => ({ id: 'part-1', kind: 'block', name: 'Guide', revision: 2 })),
  requestKeepProjectPart: vi.fn(async () => undefined),
  requestReviewProjectTemplate: vi.fn(async () => ({ item: { key: 'starter', hash: 'h2' } })),
  requestAddProjectTemplate: vi.fn(async () => ({ id: 'tmpl-1', name: 'Starter', builtin: false })),
  requestUpdateProjectTemplate: vi.fn(async () => ({ failed: [] })),
  requestKeepProjectTemplate: vi.fn(async () => undefined),
  requestProjectClubhouseFiles: vi.fn(async () => ['agents.json']),
  requestProjectWriteLaunchWrapper: vi.fn(async () => ({ configured: false })),
  requestProjectWriteMcpCatalog: vi.fn(async () => ({ count: 0 })),
  requestProjectWriteDefaultMcps: vi.fn(async () => []),
  requestProjectLinksApply: vi.fn(async () => ({ revision: 1, links: [], keptSeparate: [] })),
  requestProjectReset: vi.fn(async () => true),
  requestProjectImportRetireReview: vi.fn(async () => ({ ok: true, value: { id: 'rev-1' } })),
  requestProjectImportRetire: vi.fn(async () => ({ ok: true, value: { id: 'imp-1' } })),
  requestGroupParityAddMember: vi.fn(async () => ({ membership: { groupProjectId: 'gp_1', managed: true, autoJoin: false, members: [], excluded: [] } })),
  requestGroupParityExcludeMember: vi.fn(async () => ({ membership: { groupProjectId: 'gp_1', managed: true, autoJoin: false, members: [], excluded: [] } })),
  requestGroupParityConfirmUnlinkedMembers: vi.fn(async () => ({ membership: { groupProjectId: 'gp_1', managed: true, autoJoin: false, members: [], excluded: [] } })),
  requestGroupParitySetAutomaticMembership: vi.fn(async () => ({ membership: { groupProjectId: 'gp_1', managed: true, autoJoin: false, members: [], excluded: [] } })),
  requestGroupParityCreateHosts: vi.fn(async () => ({ hosts: [] })),
  requestGroupParityCreateOnHost: vi.fn(async () => ({ outcome: { requestId: 'rc_1', host: 'aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99', hostName: 'Studio', status: 'created', groupProjectId: 'gp_1', project: null } })),
  requestManagedSkills: vi.fn(async () => ({})), reviewManagedSkills: vi.fn(async () => ({})), submitManagedSkills: vi.fn(async () => ({})), requestManagedSkillsOutcome: vi.fn(async () => ({})),
  requestManagedMcps: vi.fn(async () => ({})), reviewManagedMcps: vi.fn(async () => ({})), submitManagedMcps: vi.fn(async () => ({})), requestManagedMcpsOutcome: vi.fn(async () => ({})),
  requestManagedParts: vi.fn(async () => ({})), reviewManagedParts: vi.fn(async () => ({})), submitManagedParts: vi.fn(async () => ({})), requestManagedPartsOutcome: vi.fn(async () => ({})),
  requestManagedTemplates: vi.fn(async () => ({})), reviewManagedTemplates: vi.fn(async () => ({})), submitManagedTemplates: vi.fn(async () => ({})), requestManagedTemplatesOutcome: vi.fn(async () => ({})),
  requestManagedSetup: vi.fn(async () => ({})), reviewManagedSetup: vi.fn(async () => ({})), submitManagedSetup: vi.fn(async () => ({})), requestManagedSetupOutcome: vi.fn(async () => ({})),
  requestAgentProviderSkillsInventory: vi.fn(async () => ({})), requestAgentProviderSkills: vi.fn(async () => ({})), reviewAgentProviderSkills: vi.fn(async () => ({})), submitAgentProviderSkills: vi.fn(async () => ({})), requestAgentProviderSkillsOutcome: vi.fn(async () => ({})),
  requestCheckpoint: vi.fn(async () => ({})), reviewCheckpoint: vi.fn(async () => ({})), submitCheckpoint: vi.fn(async () => ({})), requestCheckpointOutcome: vi.fn(async () => ({})),
  requestAgentIcon: vi.fn(async () => ({})), reviewAgentIcon: vi.fn(async () => ({})), submitAgentIcon: vi.fn(async () => ({})), requestAgentIconOutcome: vi.fn(async () => ({})),
  requestFolderSettings: vi.fn(async () => ({})), reviewFolderSetting: vi.fn(async () => ({})), submitFolderSetting: vi.fn(async () => ({})), requestFolderSettingOutcome: vi.fn(async () => ({})),
  startRemoteFileWatch: vi.fn(async () => {}), stopRemoteFileWatch: vi.fn(), retireRemoteFileWatchWindow: vi.fn(),
  captureTerminalDrop: vi.fn(() => ({ version: 1, intent: 'opaque-local' })), beginTerminalDrop: vi.fn(), appendTerminalDrop: vi.fn(),
  commitTerminalDrop: vi.fn(), terminalDropStatus: vi.fn(), retireTerminalDropWindow: vi.fn(),
  requestAgentHelperTemplate: vi.fn(async () => ({})), admitAgentHelperTemplate: vi.fn(async () => ({})), submitAgentHelperTemplate: vi.fn(async () => ({})), requestAgentHelperTemplateOutcome: vi.fn(async () => ({})),
  requestHelperSettings: vi.fn(async () => ({})), requestHelperSettingsAdmission: vi.fn(async () => ({ operation: 'fixture', admission: 'inert' })),
  submitHelperSettingsIntent: vi.fn(async () => ({ state: 'completed' })), requestHelperSettingsOutcome: vi.fn(async () => ({ state: 'completed' })),
  requestPairingRecovery: vi.fn(),
  requestActionsCatalog: vi.fn(async () => ({ actions: [] })), requestActionsHistory: vi.fn(async () => []),
  requestActionsAdmission: vi.fn(async () => ({ operation: 'fixture', admission: 'inert-host-admission' })),
  submitActionsIntent: vi.fn(async () => ({ state: 'completed' })), requestActionsOutcome: vi.fn(async () => ({ state: 'completed' })),
  requestRelationshipView: vi.fn(async () => ({})),
  requestRelationshipAdmit: vi.fn(async () => ({})),
  requestRelationshipSubmit: vi.fn(async () => ({ state: 'unknown' })),
  requestRelationshipStatus: vi.fn(async () => ({ state: 'unknown' })),
  requestMarketplaceCatalog: vi.fn(async () => ({ protocol: 1, entries: [] })),
  requestMarketplaceSubmit: vi.fn(async () => ({ state: 'running' })),
  requestMarketplaceStatus: vi.fn(async () => ({ state: 'installed' })),
  requestAppSettings: vi.fn(async () => ({})),
  requestAgentSettings: vi.fn(async () => ({ status: 'offline' })),
  requestRuntimeInfo: vi.fn(async () => ({ agentId: 'runtime-agent', runtime: 'terminal' })),
  requestRuntimeSwitch: vi.fn(async () => ({ agentId: 'runtime-agent', runtime: 'chat' })),
  requestMobileRead: vi.fn(async () => ({ settings: {} })),
  answerRemoteChatInteraction: vi.fn(async () => ({ status: 'completed' })),
  answerRemoteHelperRequest: vi.fn(async () => ({ status: 'completed' })),
  requestDispatcherDetails: vi.fn(async () => ({ status: 'offline' })),
  requestControllerChatPage: vi.fn(async () => ({ status: 'offline' })),
  requestControllerChatSessions: vi.fn(async () => ({ status: 'offline' })),
  setOwnListenerPortsProvider: vi.fn(),
  requestChatPage: vi.fn(async () => ({ events: [] })),
  sendChatCommand: vi.fn(async () => ({ status: 'completed' })),
  respondPermission: vi.fn(async () => ({ status: 'resolved' })),
  getSatellites: vi.fn(() => []),
  getDiscoveredServices: vi.fn(() => []),
  pairWithService: vi.fn(async () => ({ success: true })),
  pairWithLink: vi.fn(async () => ({ success: true })),
  pairWithEndpoint: vi.fn(async () => ({ success: true, fingerprint: 'paired' })),
  connect: vi.fn(),
  disconnect: vi.fn(),
  retry: vi.fn(),
  scan: vi.fn(),
  sendToSatellite: vi.fn(() => ({ sent: true })),
  sendLifecycleCommand: vi.fn(async () => ({ agentId: 'a1' })),
  forgetSatellite: vi.fn(),
  forgetAllSatellites: vi.fn(),
  requestUpdateRecovery: vi.fn(async () => ({})),
  requestFileTree: vi.fn(async () => []),
  requestFileRead: vi.fn(async () => ''),
  requestPtyBuffer: vi.fn(async () => ''),
  requestPtyBufferSnapshot: vi.fn().mockResolvedValue({ data: '', seq: 0 }),
  requestShellBusy: vi.fn().mockResolvedValue(true),
  resizeRemoteBuffer: vi.fn(),
  requestOperationReceipt: vi.fn(async () => ({ ok: true })),
  requestGitOperation: vi.fn(async () => ({})),
  requestSessionList: vi.fn(async () => []),
  requestSessionResume: vi.fn(async () => ({ version: 1, agentId: 'agent', sessionId: 'native', resumed: true, started: true })),
  requestSessionTranscript: vi.fn(async () => ({})),
  requestSessionSummary: vi.fn(async () => ({})),
  requestCreateDurable: vi.fn(async () => ({})),
  requestDeleteDurable: vi.fn(async () => ({})),
  requestWorktreeStatus: vi.fn(async () => ({})),
  requestBulletinDigest: vi.fn(async () => []),
  requestHostAvailability: vi.fn(async () => ({})),
  patchHostAvailability: vi.fn(async () => ({})),
  requestNotificationSettings: vi.fn(),
  requestManagedLibrary: vi.fn(),
  requestAgentAppDefaults: vi.fn(),
  requestOtherAppPreferences: vi.fn(),
  requestAgentInstructions: vi.fn(async () => ({})), reviewAgentInstructions: vi.fn(async () => ({})),
  submitAgentInstructions: vi.fn(async () => ({})), requestAgentInstructionsOutcome: vi.fn(async () => ({})),
  // Named when the handlers are registered, and not called by these tests.
  probeService: vi.fn(), requestAgentChanges: vi.fn(), requestAgentDetails: vi.fn(), requestBulletinAllMessages: vi.fn(), requestBulletinPostMessage: vi.fn(), requestDeleteMessage: vi.fn(), requestDeleteTopic: vi.fn(), requestFileOperation: vi.fn(), requestGroupProjectGet: vi.fn(), requestGroupProjectSetPolling: vi.fn(), requestGroupProjectUpdate: vi.fn(), requestInjectMessage: vi.fn(), requestSetTopicProtection: vi.fn(), setSatelliteHost: vi.fn(), requestBulletinTopicMessages: vi.fn(), requestShoulderTap: vi.fn(),
}));

import { ipcMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { BrowserWindow } from 'electron';
import { registerAnnexClientHandlers } from './annex-client-handlers';
import { HOST_SENDER_REFUSED_ERROR } from './validation';
import { installTestHostEntryUrl, wrapTestHostHandler } from './__test-utils__/mock-host-event';
import * as annexClient from '../services/annex-client';
import * as annexServer from '../services/annex-server';

describe('annex-client-handlers', () => {
  let handlers: Map<string, (...args: any[]) => any>;

  beforeEach(() => {
    vi.clearAllMocks();
    installTestHostEntryUrl();
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue({ isDestroyed: () => false } as never);
    handlers = new Map();
    vi.mocked(ipcMain.handle).mockImplementation((channel: string, handler: any) => {
      handlers.set(channel, wrapTestHostHandler(handler));
    });
    registerAnnexClientHandlers();
  });

  it('allows only fixed recovery actions from an app main frame', async () => {
    const handler = handlers.get(IPC.ANNEX_CLIENT.UPDATE_RECOVERY)!;
    await expect(async () => handler({ sender: {}, senderFrame: {} }, 'host', { kind: 'request' })).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue({} as never);
    const frame = {};
    const sender = Object.assign(new EventEmitter(), { mainFrame: frame });
    await expect(handler({ sender, senderFrame: frame }, 'host', { kind: 'agent.start' })).rejects.toThrow('Invalid update');
    // The sender check looks for the window first; it is gone when the handler asks.
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValueOnce({} as never).mockReturnValueOnce(null);
    await expect(handler({ sender, senderFrame: frame }, 'host', { kind: 'request' })).rejects.toThrow('Update recovery requires a local Clubhouse window.');
    expect(annexClient.requestUpdateRecovery).not.toHaveBeenCalled();
    await handler({ sender, senderFrame: frame }, 'host', { kind: 'answer', requestId: 'update', choice: 'decline' });
    expect(annexClient.requestUpdateRecovery).toHaveBeenCalledWith('host', { kind: 'answer', requestId: 'update', choice: 'decline' }, expect.any(AbortSignal));
  });

  it("points the client's own-port check at the server's live listener ports (#3608)", async () => {
    const annexClient = await import('../services/annex-client');
    const annexServer = await import('../services/annex-server');
    expect(annexClient.setOwnListenerPortsProvider).toHaveBeenCalledWith(annexServer.liveListenerPorts);
  });

  describe('selected-host relationship human boundary', () => {
    const selection = { projectId: 'p', agentId: 'a' };
    const admission = { version: 1, epoch: 'host-epoch', id: 'original-intent', expiresAt: 1234, token: 'host-ticket' };
    const action = { kind: 'remove-source', fromId: 'a', toId: 'b', source: 'card_link' };
    const frame = {}; const event = { senderFrame: frame, sender: { mainFrame: frame } };
    it('carries the selected host, signed read and admission without changing their identity', async () => {
      await handlers.get(IPC.ANNEX_CLIENT.RELATIONSHIP_VIEW)!(event, 'selected-host', selection);
      await handlers.get(IPC.ANNEX_CLIENT.RELATIONSHIP_ADMIT)!(event, 'selected-host', selection, 'original-read', action);
      await handlers.get(IPC.ANNEX_CLIENT.RELATIONSHIP_SUBMIT)!(event, 'selected-host', admission);
      await handlers.get(IPC.ANNEX_CLIENT.RELATIONSHIP_STATUS)!(event, 'selected-host', admission);
      expect(annexClient.requestRelationshipView).toHaveBeenCalledWith('selected-host', selection);
      expect(annexClient.requestRelationshipAdmit).toHaveBeenCalledWith('selected-host', selection, 'original-read', action);
      expect(annexClient.requestRelationshipSubmit).toHaveBeenCalledExactlyOnceWith('selected-host', admission);
      expect(annexClient.requestRelationshipStatus).toHaveBeenCalledExactlyOnceWith('selected-host', admission);
    });
    it.each([
      [IPC.ANNEX_CLIENT.RELATIONSHIP_VIEW, [selection]],
      [IPC.ANNEX_CLIENT.RELATIONSHIP_ADMIT, [selection, 'original-read', action]],
      [IPC.ANNEX_CLIENT.RELATIONSHIP_SUBMIT, [admission]],
      [IPC.ANNEX_CLIENT.RELATIONSHIP_STATUS, [admission]],
    ])('refuses subframes before delegating %s', (channel, args) => {
      expect(() => handlers.get(channel)!({ ...event, senderFrame: {} }, 'selected-host', ...args)).toThrow(HOST_SENDER_REFUSED_ERROR);
      expect(annexClient.requestRelationshipView).not.toHaveBeenCalled();
      expect(annexClient.requestRelationshipAdmit).not.toHaveBeenCalled();
      expect(annexClient.requestRelationshipSubmit).not.toHaveBeenCalled();
      expect(annexClient.requestRelationshipStatus).not.toHaveBeenCalled();
    });
    it('rejects missing app windows and strict unsupported wire shapes without a request', () => {
      vi.mocked(BrowserWindow.fromWebContents).mockReturnValueOnce(null);
      expect(() => handlers.get(IPC.ANNEX_CLIENT.RELATIONSHIP_VIEW)!(event, 'selected-host', selection)).toThrow(HOST_SENDER_REFUSED_ERROR);
      expect(() => handlers.get(IPC.ANNEX_CLIENT.RELATIONSHIP_ADMIT)!(event, 'selected-host', selection, 'original-read', { ...action, source: 'helper' })).toThrow('invalid_relationship_action');
      expect(() => handlers.get(IPC.ANNEX_CLIENT.RELATIONSHIP_SUBMIT)!(event, 'selected-host', { ...admission, replay: true })).toThrow('invalid_relationship_admission');
      expect(annexClient.requestRelationshipView).not.toHaveBeenCalled(); expect(annexClient.requestRelationshipSubmit).not.toHaveBeenCalled();
    });
  });

  it('keeps the dedicated marketplace IPC scoped to a local top-level human surface and selected host', async () => {
    const frame = {}; const event = { senderFrame: frame, sender: { mainFrame: frame } };
    const handler = handlers.get(IPC.ANNEX_CLIENT.MARKETPLACE)!;
    await handler(event, 'host-fingerprint', 'submit', { operation: 'operation', review: 'host-review' });
    expect(annexClient.requestMarketplaceSubmit).toHaveBeenCalledWith('host-fingerprint', { operation: 'operation', review: 'host-review' });
    await expect(async () => handler({ ...event, senderFrame: {} }, 'host-fingerprint', 'submit', {})).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
    expect(annexClient.requestMarketplaceSubmit).toHaveBeenCalledOnce();
  });

  it('rejects a settings write outside an existing main-frame app window', async () => {
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.PATCH_APP_SETTINGS)!({ sender: {}, senderFrame: {} }, 'host', {
      version: 1, expectedRevision: 'a'.repeat(64), richChatContent: false,
    })).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
    expect(annexClient.requestAppSettings).not.toHaveBeenCalled();
  });

  it.each(['update.autoUpdate', 'update.previewChannel'])('keeps %s behind the existing main-frame human window gate', async key => {
    const patch = { version: 1, expectedRevision: 'b'.repeat(64), key, value: true };
    const handler = handlers.get(IPC.ANNEX_CLIENT.PATCH_APP_SETTINGS)!;
    await expect(async () => handler({ sender: {}, senderFrame: {} }, 'chosen-host', patch)).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
    expect(annexClient.requestAppSettings).not.toHaveBeenCalled();
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue({} as never);
    const frame = {}; const sender = Object.assign(new EventEmitter(), { mainFrame: frame });
    await handler({ sender, senderFrame: frame }, 'chosen-host', patch);
    expect(annexClient.requestAppSettings).toHaveBeenCalledWith('chosen-host', patch, expect.any(AbortSignal));
  });

  it('captures the chosen host and retires its request when the human window closes', async () => {
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue({} as never);
    const frame = {};
    const sender = Object.assign(new EventEmitter(), { mainFrame: frame });
    let finish!: () => void;
    vi.mocked(annexClient.requestAppSettings).mockImplementationOnce(async (_host, _patch, signal) => {
      expect(signal?.aborted).toBe(false);
      await new Promise<void>((resolve) => { finish = resolve; });
      expect(signal?.aborted).toBe(true);
      return {} as never;
    });
    const patch = { version: 1, expectedRevision: 'a'.repeat(64), richChatContent: false };
    const pending = handlers.get(IPC.ANNEX_CLIENT.PATCH_APP_SETTINGS)!({ sender, senderFrame: frame }, 'chosen-host', patch);
    expect(annexClient.requestAppSettings).toHaveBeenCalledWith('chosen-host', patch, expect.any(AbortSignal));
    sender.emit('destroyed'); finish(); await pending;
    expect(sender.listenerCount('destroyed')).toBe(0);
  });

  it('registers all expected IPC handlers', () => {
    expect(handlers.has(IPC.ANNEX_CLIENT.GET_SATELLITES)).toBe(true);
    expect(handlers.has(IPC.ANNEX_CLIENT.CONNECT)).toBe(true);
    expect(handlers.has(IPC.ANNEX_CLIENT.DISCONNECT)).toBe(true);
    expect(handlers.has(IPC.ANNEX_CLIENT.RETRY)).toBe(true);
    expect(handlers.has(IPC.ANNEX_CLIENT.SCAN)).toBe(true);
    expect(handlers.has(IPC.ANNEX_CLIENT.GET_DISCOVERED)).toBe(true);
    expect(handlers.has(IPC.ANNEX_CLIENT.PAIR_WITH)).toBe(true);
    expect(handlers.has(IPC.ANNEX_CLIENT.PTY_INPUT)).toBe(true);
    expect(handlers.has(IPC.ANNEX_CLIENT.PTY_RESIZE)).toBe(true);
    expect(handlers.has(IPC.ANNEX_CLIENT.AGENT_SPAWN)).toBe(true);
    expect(handlers.has(IPC.ANNEX_CLIENT.AGENT_KILL)).toBe(true);
    expect(handlers.has(IPC.ANNEX_CLIENT.FORGET_SATELLITE)).toBe(true);
    expect(handlers.has(IPC.ANNEX_CLIENT.FORGET_ALL_SATELLITES)).toBe(true);
    expect(handlers.has(IPC.ANNEX_CLIENT.AGENT_REORDER)).toBe(true);
  });

  it('binds Actions management to a local main-frame human window and selected host', async () => {
    const frame = {}, event = { sender: { mainFrame: frame }, senderFrame: frame };
    const handler = handlers.get(IPC.ANNEX_CLIENT.HUMAN_ACTIONS)!;
    await handler(event, 'selected-host', 'catalog');
    expect(annexClient.requestActionsCatalog).toHaveBeenCalledWith('selected-host');
    await handler(event, 'selected-host', 'admission'); expect(annexClient.requestActionsAdmission).toHaveBeenCalledWith('selected-host');
    const intent = { operation: 'fixture', admission: 'inert-host-admission', change: { type: 'run', id: 'action', expected: 'a'.repeat(64) } };
    await handler(event, 'selected-host', 'submit', intent);
    expect(annexClient.submitActionsIntent).toHaveBeenCalledWith('selected-host', intent);
    await expect(async () => handler({ ...event, senderFrame: {} }, 'selected-host', 'submit', intent)).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
    expect(annexClient.submitActionsIntent).toHaveBeenCalledTimes(1);
    await handler(event, 'selected-host', 'status', 'fixture');
    expect(annexClient.requestActionsOutcome).toHaveBeenCalledWith('selected-host', 'fixture');
  });
  it('keeps helper settings calls on the selected host behind the same local main-frame human boundary', async () => {
    const frame = {}, event = { sender: { mainFrame: frame }, senderFrame: frame };
    const handler = handlers.get(IPC.ANNEX_CLIENT.HUMAN_HELPER_SETTINGS)!;
    await handler(event, 'selected-host', 'read'); expect(annexClient.requestHelperSettings).toHaveBeenCalledWith('selected-host');
    await handler(event, 'selected-host', 'admission'); expect(annexClient.requestHelperSettingsAdmission).toHaveBeenCalledWith('selected-host');
    const intent = { operation: 'fixture', admission: 'inert', change: { key: 'templateChoice', expected: false, value: true } };
    await handler(event, 'selected-host', 'submit', intent); expect(annexClient.submitHelperSettingsIntent).toHaveBeenCalledWith('selected-host', intent);
    await expect(async () => handler({ ...event, senderFrame: {} }, 'selected-host', 'submit', intent)).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
    expect(annexClient.submitHelperSettingsIntent).toHaveBeenCalledTimes(1);
    await handler(event, 'selected-host', 'status', 'fixture'); expect(annexClient.requestHelperSettingsOutcome).toHaveBeenCalledWith('selected-host', 'fixture');
  });

  it('per-agent helper template option1 H requires main-frame human authority and single-field typed input', async () => {
    const frame = {}, event = { sender: { mainFrame: frame }, senderFrame: frame }, target = { projectId: 'project', agentId: 'agent' };
    const handler = handlers.get(IPC.ANNEX_CLIENT.AGENT_HELPER_TEMPLATE)!;
    await handler(event, 'host', 'read', target); expect(annexClient.requestAgentHelperTemplate).toHaveBeenCalledWith('host', target);
    const change = { target, revision: 'a'.repeat(64), expected: null, value: 'chosen' };
    await handler(event, 'host', 'admit', change); expect(annexClient.admitAgentHelperTemplate).toHaveBeenCalledWith('host', change);
    await expect(async () => handler({ ...event, senderFrame: {} }, 'host', 'admit', change)).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
    await expect(handler(event, 'host', 'admit', { ...change, settings: { access: 'full_access' } })).rejects.toThrow('agent_helper_template_invalid');
    const admission = { operation: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', admission: 'a'.repeat(64) };
    await handler(event, 'host', 'submit', { target, ...admission });
    await handler(event, 'host', 'status', { target, operation: admission.operation });
    expect(annexClient.submitAgentHelperTemplate).toHaveBeenCalledTimes(1); expect(annexClient.requestAgentHelperTemplateOutcome).toHaveBeenCalledWith('host', target, admission.operation);
  });

  it('checkpoint IPC binds all four operations to a human main frame and validated input', async () => {
    const frame = {}, event = { sender: { mainFrame: frame }, senderFrame: frame }, target = { projectId: 'project', agentId: 'agent' };
    const handler = handlers.get(IPC.ANNEX_CLIENT.CHECKPOINT_OPERATION)!;
    const change = { target, revision: 'a'.repeat(64), action: 'revert', force: true };
    const admission = { operation: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', admission: 'a'.repeat(64) };
    await handler(event, 'host', 'read', target);
    await handler(event, 'host', 'review', change);
    await handler(event, 'host', 'submit', { target, ...admission });
    await handler(event, 'host', 'status', { target, operation: admission.operation });
    expect(annexClient.requestCheckpoint).toHaveBeenCalledWith('host', target);
    expect(annexClient.reviewCheckpoint).toHaveBeenCalledWith('host', change);
    expect(annexClient.submitCheckpoint).toHaveBeenCalledWith('host', target, admission);
    expect(annexClient.requestCheckpointOutcome).toHaveBeenCalledWith('host', target, admission.operation);
    for (const action of ['read', 'review', 'submit', 'status']) {
      await expect(async () => handler({ ...event, senderFrame: {} }, 'host', action, target)).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
    }
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValueOnce(null as never);
    await expect(async () => handler(event, 'host', 'submit', { target, ...admission })).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
    for (const raw of [{ ...change, path: '/host/path' }, { ...change, revision: 'bad' }, { ...change, action: 'undo' }, { ...change, target: { ...target, actor: 'agent' } }]) {
      await expect(handler(event, 'host', 'review', raw)).rejects.toThrow();
    }
    await expect(handler(event, 'host', 'status', { target, ...admission })).rejects.toThrow('checkpoint_invalid');
    await expect(handler(event, 'host', 'submit', { target, ...admission, admission: 'bad' })).rejects.toThrow('checkpoint_invalid');
    expect(annexClient.reviewCheckpoint).toHaveBeenCalledTimes(1);
    expect(annexClient.submitCheckpoint).toHaveBeenCalledTimes(1);
    vi.mocked(annexClient.submitCheckpoint).mockRejectedValueOnce(new Error('checkpoint_stale'));
    await expect(handler(event, 'host', 'submit', { target, ...admission })).rejects.toThrow('checkpoint_stale');
  });

  it('HOST-15 agent icon IPC needs a main-frame human window and accepts only a cropped PNG or a bare remove', async () => {
    const frame = {}, event = { sender: { mainFrame: frame }, senderFrame: frame }, target = { projectId: 'project', agentId: 'agent' };
    const handler = handlers.get(IPC.ANNEX_CLIENT.AGENT_ICON)!, revision = 'a'.repeat(64);
    await handler(event, 'host', 'read', target); expect(annexClient.requestAgentIcon).toHaveBeenCalledWith('host', target);
    const set = { target, revision, action: 'set', image: 'data:image/png;base64,AAAA' };
    await handler(event, 'host', 'review', set); expect(annexClient.reviewAgentIcon).toHaveBeenCalledWith('host', set);
    await handler(event, 'host', 'review', { target, revision, action: 'remove' });
    await expect(async () => handler({ ...event, senderFrame: {} }, 'host', 'review', set)).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
    await expect(handler(event, 'host', 'review', { ...set, image: '/Users/me/icon.png' })).rejects.toThrow('agent_icon_invalid');
    await expect(handler(event, 'host', 'review', { ...set, path: '/x' })).rejects.toThrow('invalid_request');
    await expect(handler(event, 'host', 'review', { target, revision, action: 'remove', image: set.image })).rejects.toThrow('agent_icon_invalid');
    const admission = { operation: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', admission: 'a'.repeat(64) };
    await handler(event, 'host', 'submit', { target, ...admission });
    await handler(event, 'host', 'status', { target, operation: admission.operation });
    expect(annexClient.submitAgentIcon).toHaveBeenCalledTimes(1); expect(annexClient.requestAgentIconOutcome).toHaveBeenCalledWith('host', target, admission.operation);
    await expect(handler(event, 'host', 'status', { target, ...admission })).rejects.toThrow('agent_icon_invalid');
  });

  it('HOST-15 folder setting IPC needs a main-frame human window and typed fields only', async () => {
    const frame = {}, event = { sender: { mainFrame: frame }, senderFrame: frame }, target = { kind: 'plugin.directory', pluginId: 'dirs', scope: 'app', key: 'dir' };
    const handler = handlers.get(IPC.ANNEX_CLIENT.FOLDER_SETTINGS)!, change = { target, revision: 'a'.repeat(64), expected: '', value: '/host/path' };
    await handler(event, 'host', 'read'); expect(annexClient.requestFolderSettings).toHaveBeenCalledWith('host');
    await handler(event, 'host', 'review', change); expect(annexClient.reviewFolderSetting).toHaveBeenCalledWith('host', change);
    await expect(async () => handler({ ...event, senderFrame: {} }, 'host', 'review', change)).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
    await expect(handler(event, 'host', 'review', { ...change, value: 'a\u0000b' })).rejects.toThrow('folder_setting_invalid');
    await expect(handler(event, 'host', 'review', { ...change, cwd: '/x' })).rejects.toThrow('invalid_request');
    const admission = { operation: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', admission: 'a'.repeat(64) };
    await handler(event, 'host', 'submit', { target, ...admission });
    await handler(event, 'host', 'status', { target, operation: admission.operation });
    expect(annexClient.submitFolderSetting).toHaveBeenCalledTimes(1); expect(annexClient.requestFolderSettingOutcome).toHaveBeenCalledWith('host', target, admission.operation);
  });

  it('watch IPC binds delivery and cancellation to the original physical main frame without broadcasting capabilities', async () => {
    const frame = {}, sender = Object.assign(new EventEmitter(), { id: 93, mainFrame: frame, isDestroyed: () => false, send: vi.fn() });
    const event = { sender, senderFrame: frame }, window = { isDestroyed: () => false }, intent = { version: 1, target: { projectId: 'project' }, glob: '**/*' };
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(window as never);
    const start = handlers.get(IPC.ANNEX_CLIENT.FILE_WATCH_START)!, stop = handlers.get(IPC.ANNEX_CLIENT.FILE_WATCH_STOP)!;
    await start(event, 'host', 'local-watch', intent);
    const args = vi.mocked(annexClient.startRemoteFileWatch).mock.calls[0];
    expect(args.slice(0, 4)).toEqual([93, 'host', 'local-watch', intent]); expect(args[5]()).toBe(true);
    args[4]({ watch: 'local-watch', state: 'active', events: [{ type: 'modified', path: 'relative.txt' }] });
    expect(sender.send).toHaveBeenCalledExactlyOnceWith(IPC.ANNEX_CLIENT.FILE_WATCH_EVENT, { watch: 'local-watch', state: 'active', events: [{ type: 'modified', path: 'relative.txt' }] });
    sender.mainFrame = {}; expect(args[5]()).toBe(false); args[4]({ watch: 'local-watch', state: 'closed', events: [] }); expect(sender.send).toHaveBeenCalledTimes(1);
    expect(() => start({ ...event, senderFrame: {} }, 'host', 'another', intent)).toThrow(HOST_SENDER_REFUSED_ERROR);
    sender.mainFrame = frame; stop(event, 'local-watch'); expect(annexClient.stopRemoteFileWatch).toHaveBeenCalledExactlyOnceWith(93, 'local-watch');
    sender.emit('did-start-navigation', {}, 'https://host/', false, true); sender.emit('destroyed'); expect(annexClient.retireRemoteFileWatchWindow).toHaveBeenCalledTimes(2);
  });

  it('K captures only physical main-frame windows and retires their original intents on navigation/destruction', () => {
    const frame = {}, sender = Object.assign(new EventEmitter(), { id: 91, mainFrame: frame });
    const event = { sender, senderFrame: frame }, window = { isDestroyed: () => false };
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(window as never);
    const capture = handlers.get(IPC.ANNEX_CLIENT.TERMINAL_DROP_CAPTURE)!;
    expect(capture(event, 'host', 'shell')).toEqual({ version: 1, intent: 'opaque-local' });
    expect(annexClient.captureTerminalDrop).toHaveBeenCalledExactlyOnceWith(91, 'host', 'shell');
    expect(() => capture({ ...event, senderFrame: {} }, 'host', 'shell')).toThrow(HOST_SENDER_REFUSED_ERROR);
    sender.emit('did-start-navigation', {}, 'https://host/#hash', true, true);
    sender.emit('did-start-navigation', {}, 'https://host/frame', false, false);
    expect(annexClient.retireTerminalDropWindow).not.toHaveBeenCalled();
    sender.emit('did-start-navigation', {}, 'https://host/', false, true); expect(annexClient.retireTerminalDropWindow).toHaveBeenLastCalledWith(91);
    sender.emit('destroyed'); expect(annexClient.retireTerminalDropWindow).toHaveBeenCalledTimes(2);
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(null);
    expect(() => capture(event, 'host', 'shell')).toThrow(HOST_SENDER_REFUSED_ERROR);
    expect(annexClient.captureTerminalDrop).toHaveBeenCalledTimes(1);
  });
  it('K forwards only operation handles with the original window and keeps status GET separate', async () => {
    const frame = {}, sender = Object.assign(new EventEmitter(), { id: 92, mainFrame: frame });
    const event = { sender, senderFrame: frame };
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue({ isDestroyed: () => false } as never);
    const intent = { version: 1, intent: 'opaque-local' }, manifest = { version: 1, files: [] }, admission = { operation: 'operation' };
    vi.mocked(annexClient.beginTerminalDrop).mockResolvedValueOnce(admission);
    expect(await handlers.get(IPC.ANNEX_CLIENT.TERMINAL_DROP_BEGIN)!(event, 'host', 'shell', intent, manifest)).toEqual({ operation: 'operation' });
    handlers.get(IPC.ANNEX_CLIENT.TERMINAL_DROP_CHUNK)!(event, 'host', admission, 0, 4, 'eA==');
    handlers.get(IPC.ANNEX_CLIENT.TERMINAL_DROP_COMMIT)!(event, 'host', admission);
    handlers.get(IPC.ANNEX_CLIENT.TERMINAL_DROP_STATUS)!(event, 'host', 'operation');
    expect(annexClient.beginTerminalDrop).toHaveBeenCalledExactlyOnceWith(92, 'host', 'shell', intent, manifest);
    expect(annexClient.appendTerminalDrop).toHaveBeenCalledExactlyOnceWith(92, 'host', admission, 0, 4, 'eA==');
    expect(annexClient.commitTerminalDrop).toHaveBeenCalledExactlyOnceWith(92, 'host', admission);
    expect(annexClient.terminalDropStatus).toHaveBeenCalledExactlyOnceWith(92, 'host', 'operation');
  });

  it('GET_SATELLITES delegates to annexClient.getSatellites', () => {
    const handler = handlers.get(IPC.ANNEX_CLIENT.GET_SATELLITES)!;
    handler({});
    expect(annexClient.getSatellites).toHaveBeenCalled();
  });

  it('GET_DISCOVERED delegates to annexClient.getDiscoveredServices', () => {
    const handler = handlers.get(IPC.ANNEX_CLIENT.GET_DISCOVERED)!;
    handler({});
    expect(annexClient.getDiscoveredServices).toHaveBeenCalled();
  });

  it('OPERATION_RECEIPT forwards only the original host and allocated handle', async () => {
    const handler = handlers.get(IPC.ANNEX_CLIENT.OPERATION_RECEIPT)!;
    expect(await handler({}, 'original-host', 'intent')).toEqual({ ok: true });
    expect(annexClient.requestOperationReceipt).toHaveBeenCalledExactlyOnceWith('original-host', 'intent');
  });

  it('AGENT_DELETE_DURABLE passes the helper choice to the satellite (#3199)', async () => {
    const handler = handlers.get(IPC.ANNEX_CLIENT.AGENT_DELETE_DURABLE)!;
    await handler({}, 'sat-1', 'proj', 'lead', 'force', 'dispose');
    expect(annexClient.requestDeleteDurable).toHaveBeenCalledWith('sat-1', 'proj', 'lead', 'force', 'dispose');
    await handler({}, 'sat-1', 'proj', 'lead', 'unregister');
    expect(annexClient.requestDeleteDurable).toHaveBeenLastCalledWith('sat-1', 'proj', 'lead', 'unregister', undefined);
  });

  it('PAIR_WITH delegates to annexClient.pairWithService', async () => {
    const handler = handlers.get(IPC.ANNEX_CLIENT.PAIR_WITH)!;
    await handler({}, 'fp:aa:bb', '123456');
    expect(annexClient.pairWithService).toHaveBeenCalledWith('fp:aa:bb', '123456');
  });

  it('PAIR_WITH_LINK accepts old callers and forwards an optional endpoint', async () => {
    const handler = handlers.get(IPC.ANNEX_CLIENT.PAIR_WITH_LINK)!;
    await handler({}, 'clubhousego://pair?v=1');
    expect(annexClient.pairWithLink).toHaveBeenLastCalledWith('clubhousego://pair?v=1', undefined);
    await handler({}, 'clubhousego://pair?v=1', '127.0.0.1:7443');
    expect(annexClient.pairWithLink).toHaveBeenLastCalledWith('clubhousego://pair?v=1', '127.0.0.1:7443');
    expect(() => handler({}, 'clubhousego://pair?v=1', 7443)).toThrow();
  });

  it('SCAN delegates to annexClient.scan', () => {
    const handler = handlers.get(IPC.ANNEX_CLIENT.SCAN)!;
    handler({});
    expect(annexClient.scan).toHaveBeenCalled();
  });

  it('PAIR_WITH_ENDPOINT validates arguments and applies the same pairing cleanup', async () => {
    const handler = handlers.get(IPC.ANNEX_CLIENT.PAIR_WITH_ENDPOINT)!;
    await handler({}, 'localhost:7443', '123456', 'ab'.repeat(32));
    expect(annexClient.pairWithEndpoint).toHaveBeenCalledWith('localhost:7443', '123456', 'ab'.repeat(32));
    expect(annexServer.closeSocketsUnlessController).toHaveBeenCalledWith('paired');
    expect(() => handler({}, 'localhost:7443', 123456, 'ab'.repeat(32))).toThrow();
  });

  it('CONNECT delegates to annexClient.connect, ignoring a token from older callers', () => {
    const handler = handlers.get(IPC.ANNEX_CLIENT.CONNECT)!;
    handler({}, 'fp:aa:bb', 'token-123');
    expect(annexClient.connect).toHaveBeenCalledWith('fp:aa:bb');
  });

  it('DISCONNECT delegates to annexClient.disconnect', () => {
    const handler = handlers.get(IPC.ANNEX_CLIENT.DISCONNECT)!;
    handler({}, 'fp:aa:bb');
    expect(annexClient.disconnect).toHaveBeenCalledWith('fp:aa:bb');
  });

  it('RETRY delegates to annexClient.retry', () => {
    const handler = handlers.get(IPC.ANNEX_CLIENT.RETRY)!;
    handler({}, 'fp:aa:bb');
    expect(annexClient.retry).toHaveBeenCalledWith('fp:aa:bb');
  });

  // --- Input validation ---

  it('FORGET_SATELLITE delegates to annexClient.forgetSatellite', () => {
    const handler = handlers.get(IPC.ANNEX_CLIENT.FORGET_SATELLITE)!;
    handler({}, 'fp:aa:bb');
    expect(annexClient.forgetSatellite).toHaveBeenCalledWith('fp:aa:bb');
  });

  it('delegates only the fixed selected-host Dispatcher read, without caller role/id/query arguments', async () => {
    await handlers.get(IPC.ANNEX_CLIENT.DISPATCHER_DETAILS)!({}, 'FP:HOST');
    expect(annexClient.requestDispatcherDetails).toHaveBeenCalledExactlyOnceWith('FP:HOST');
    const query = { card: 'connections', source: 'incoming', offset: 25, projectOffset: 0 };
    await handlers.get(IPC.ANNEX_CLIENT.DISPATCHER_DETAILS)!({}, 'FP:HOST', query, 'role1');
    expect(annexClient.requestDispatcherDetails).toHaveBeenLastCalledWith('FP:HOST', query, 'role1');
    expect(() => handlers.get(IPC.ANNEX_CLIENT.DISPATCHER_DETAILS)!({}, 'FP:HOST', 'not-an-object', 'role1')).toThrow();
    expect(() => handlers.get(IPC.ANNEX_CLIENT.DISPATCHER_DETAILS)!({}, 'FP:HOST', query, 7)).toThrow();
    expect(() => handlers.get(IPC.ANNEX_CLIENT.DISPATCHER_DETAILS)!({}, '')).toThrow();
    expect(() => handlers.get(IPC.ANNEX_CLIENT.DISPATCHER_DETAILS)!({}, 'x'.repeat(241))).toThrow();
  });

  it('uses dedicated human answer handlers with host receipts and failures', async () => {
    const chat = handlers.get(IPC.ANNEX_CLIENT.CHAT_ANSWER)!;
    const command = { type: 'chat.permission', agentId: 'a', sessionId: 's', requestId: 'r', optionId: 'allow', reviewedDigest: 'reviewed' };
    await expect(chat({}, 'host', command)).resolves.toEqual({ status: 'completed' });
    expect(annexClient.answerRemoteChatInteraction).toHaveBeenCalledWith('host', command);
    vi.mocked(annexClient.answerRemoteChatInteraction).mockRejectedValueOnce(new Error('Host refused'));
    await expect(chat({}, 'host', command)).rejects.toThrow('Host refused');
    const helper = handlers.get(IPC.ANNEX_CLIENT.HELPER_ANSWER)!;
    await expect(helper({}, 'host', 'r', 'approve', true)).resolves.toEqual({ status: 'completed' });
    expect(annexClient.answerRemoteHelperRequest).toHaveBeenCalledWith('host', 'r', 'approve', true);
    vi.mocked(annexClient.answerRemoteHelperRequest).mockRejectedValueOnce(new Error('Host refused'));
    await expect(helper({}, 'host', 'r', 'decline')).rejects.toThrow('Host refused');
    expect(() => helper({}, 'host', 'r', 'allow_lasting')).toThrow('Unsupported helper answer');
  });

  it('checks a chat answer and a helper answer id before sending them to the host', () => {
    const chat = handlers.get(IPC.ANNEX_CLIENT.CHAT_ANSWER)!;
    const permission = { type: 'chat.permission', agentId: 'a', sessionId: 's', requestId: 'r', optionId: 'allow' };
    for (const command of [
      { ...permission, requestId: 'r'.repeat(257) },
      { ...permission, epoch: 'e' },
      { ...permission, extras: { updatedInput: { plan: 'plan', extra: true } } },
      { type: 'chat.question', agentId: 'a', sessionId: 's', requestId: 'r', answers: { q: 'x'.repeat(65537) } },
    ]) expect(() => chat({}, 'host', command)).toThrow('Invalid chat answer');
    expect(annexClient.answerRemoteChatInteraction).not.toHaveBeenCalled();
    const helper = handlers.get(IPC.ANNEX_CLIENT.HELPER_ANSWER)!;
    expect(() => helper({}, 'host', 'r'.repeat(257), 'approve')).toThrow();
    expect(annexClient.answerRemoteHelperRequest).not.toHaveBeenCalled();
    helper({}, 'host', 'r'.repeat(256), 'decline');
    expect(annexClient.answerRemoteHelperRequest).toHaveBeenCalledWith('host', 'r'.repeat(256), 'decline', undefined);
  });

  it('bridges fixed mobile settings reads and propagates host failure', async () => {
    const handler = handlers.get(IPC.ANNEX_CLIENT.MOBILE_READ)!;
    await expect(handler({}, 'host', 'agent-settings', 'a')).resolves.toEqual({ settings: {} });
    expect(annexClient.requestMobileRead).toHaveBeenCalledWith('host', 'agent-settings', 'a');
    vi.mocked(annexClient.requestMobileRead).mockRejectedValueOnce(new Error('Host refused'));
    await expect(handler({}, 'host', 'agent-settings', 'a')).rejects.toThrow('Host refused');
    vi.mocked(annexClient.requestMobileRead).mockClear();
    expect(() => handler({}, 'host', 'other-settings', 'a')).toThrow('Unsupported remote read');
    expect(() => handler({}, 'host', 'toString')).toThrow('Unsupported remote read');
    expect(annexClient.requestMobileRead).not.toHaveBeenCalled();
  });

  it('delegates only a fixed remote Settings read, with bounded ids', async () => {
    await handlers.get(IPC.ANNEX_CLIENT.AGENT_SETTINGS)!({}, 'sat', 'agent');
    expect(annexClient.requestAgentSettings).toHaveBeenCalledWith('sat', 'agent');
    expect(() => handlers.get(IPC.ANNEX_CLIENT.AGENT_SETTINGS)!({}, 'sat', 'a'.repeat(241))).toThrow();
  });

  it('delegates desktop controller reads without a command or arbitrary URL channel', async () => {
    await handlers.get(IPC.ANNEX_CLIENT.CONTROLLER_CHAT_PAGE)!({}, 'peer', { sessionId: 's', beforeSeq: 20 });
    expect(annexClient.requestControllerChatPage).toHaveBeenCalledWith('peer', { sessionId: 's', beforeSeq: 20 });
    await handlers.get(IPC.ANNEX_CLIENT.CONTROLLER_CHAT_SESSIONS)!({}, 'peer');
    expect(annexClient.requestControllerChatSessions).toHaveBeenCalledWith('peer');
    expect(annexClient.sendChatCommand).not.toHaveBeenCalled();
  });

  it('resumes only the selected host agent/session and preserves its optional task and host receipt', async () => {
    const handler = handlers.get(IPC.ANNEX_CLIENT.SESSION_RESUME)!;
    await expect(handler({}, 'host', 'agent', 'native', 'Continue')).resolves.toEqual({ version: 1, agentId: 'agent', sessionId: 'native', resumed: true, started: true });
    expect(annexClient.requestSessionResume).toHaveBeenLastCalledWith('host', 'agent', 'native', 'Continue');
    await handler({}, 'host', 'agent', 'native');
    expect(annexClient.requestSessionResume).toHaveBeenLastCalledWith('host', 'agent', 'native', undefined);
    vi.mocked(annexClient.requestSessionResume).mockRejectedValueOnce(new Error('Host refused this session'));
    await expect(handler({}, 'host', 'agent', 'native', 'Keep draft')).rejects.toThrow('Host refused this session');
    expect(annexClient.sendLifecycleCommand).not.toHaveBeenCalled();
    expect(annexClient.sendChatCommand).not.toHaveBeenCalled();
  });

  it.each([['', 'agent', 'native'], ['host', '', 'native'], ['host', 'agent', ''], ['host', 'agent', 'native', 7]])('rejects invalid session resume IPC arguments %j', (...args) => {
    const handler = handlers.get(IPC.ANNEX_CLIENT.SESSION_RESUME)!;
    expect(() => handler({}, ...args)).toThrow();
    expect(annexClient.requestSessionResume).not.toHaveBeenCalled();
  });

  it('passes through selected-host session lists and propagates a refused list', async () => {
    const handler = handlers.get(IPC.ANNEX_CLIENT.SESSION_LIST)!;
    vi.mocked(annexClient.requestSessionList).mockResolvedValueOnce([{ sessionId: 'native' }] as never);
    await expect(handler({}, 'host', 'agent', 'project', 'codex-cli')).resolves.toEqual([{ sessionId: 'native' }]);
    expect(annexClient.requestSessionList).toHaveBeenLastCalledWith('host', 'agent', 'project', 'codex-cli');
    vi.mocked(annexClient.requestSessionList).mockRejectedValueOnce(new Error('Host list unavailable'));
    await expect(handler({}, 'host', 'agent', 'project')).rejects.toThrow('Host list unavailable');
  });

  it('reads the selected host runtime and propagates refusal without a local runtime call', async () => {
    const handler = handlers.get(IPC.ANNEX_CLIENT.RUNTIME_INFO)!;
    await expect(handler({}, 'host', 'runtime-agent')).resolves.toEqual({ agentId: 'runtime-agent', runtime: 'terminal' });
    expect(annexClient.requestRuntimeInfo).toHaveBeenLastCalledWith('host', 'runtime-agent');
    vi.mocked(annexClient.requestRuntimeInfo).mockRejectedValueOnce(new Error('Host runtime unavailable'));
    await expect(handler({}, 'host', 'runtime-agent')).rejects.toThrow('Host runtime unavailable');
    expect(() => handler({}, '', 'runtime-agent')).toThrow();
  });

  it('switches only the selected remote runtime and forwards the stale-state precondition', async () => {
    const handler = handlers.get(IPC.ANNEX_CLIENT.RUNTIME_SWITCH)!;
    await expect(handler({}, 'host', 'runtime-agent', 'chat', 'terminal')).resolves.toEqual({ agentId: 'runtime-agent', runtime: 'chat' });
    expect(annexClient.requestRuntimeSwitch).toHaveBeenLastCalledWith('host', 'runtime-agent', 'chat', 'terminal');
    vi.mocked(annexClient.requestRuntimeSwitch).mockRejectedValueOnce(new Error('The host refused the switch'));
    await expect(handler({}, 'host', 'runtime-agent', 'chat', 'terminal')).rejects.toThrow('The host refused the switch');
    expect(() => handler({}, 'host', 'runtime-agent', 'headless', 'terminal')).toThrow('Invalid runtime');
    expect(() => handler({}, 'host', 'runtime-agent', 'chat', 'headless')).toThrow('Invalid runtime');
  });

  it('reads and drives a satellite\'s chat agents (#2390)', async () => {
    await handlers.get(IPC.ANNEX_CLIENT.CHAT_PAGE)!({}, 'sat', 'agent', { limit: 20, beforeSeq: 5, other: 1 });
    expect(annexClient.requestChatPage).toHaveBeenCalledWith('sat', 'agent', { limit: 20, beforeSeq: 5 });
    await handlers.get(IPC.ANNEX_CLIENT.CHAT_COMMAND)!({}, 'sat', { type: 'chat.send', agentId: 'agent' });
    expect(annexClient.sendChatCommand).toHaveBeenCalledWith('sat', { type: 'chat.send', agentId: 'agent' });
  });

  it('forwards only a human allow or deny to the remote terminal endpoint', async () => {
    const answer = handlers.get(IPC.ANNEX_CLIENT.RESPOND_PERMISSION)!;
    await answer({}, 'sat', 'agent', 'request', 'deny');
    expect(annexClient.respondPermission).toHaveBeenCalledWith('sat', 'agent', 'request', 'deny');
    expect(() => answer({}, 'sat', 'agent', 'request', 'allow_session')).toThrow('Invalid permission decision');
    await answer({}, 'sat', 'agent', 'request', 'allow', 'sha256:review');
    expect(annexClient.respondPermission).toHaveBeenLastCalledWith('sat', 'agent', 'request', 'allow', 'sha256:review');
    expect(annexClient.respondPermission).toHaveBeenCalledTimes(2);
    expect(annexClient.sendChatCommand).not.toHaveBeenCalled();
  });

  it('FORGET_ALL_SATELLITES delegates to annexClient.forgetAllSatellites', () => {
    const handler = handlers.get(IPC.ANNEX_CLIENT.FORGET_ALL_SATELLITES)!;
    handler({});
    expect(annexClient.forgetAllSatellites).toHaveBeenCalled();
    // A forgotten member's own connections to this machine are cut too; a phone that controls it is left.
    expect(annexServer.closeSocketsUnlessController).toHaveBeenCalledWith('fp:member');
    expect(annexServer.closeSocketsUnlessController).not.toHaveBeenCalledWith('fp:phone');
  });

  // --- Input validation ---

  it('cuts any controller connection from a peer once it is paired here as a satellite, or forgotten', async () => {
    vi.mocked(annexClient.pairWithService).mockResolvedValueOnce({ success: true, fingerprint: 'fp:sat' } as never);
    await handlers.get(IPC.ANNEX_CLIENT.PAIR_WITH)!({}, 'fp:sat', '123456');
    expect(annexServer.closeSocketsUnlessController).toHaveBeenCalledWith('fp:sat');
    vi.mocked(annexServer.closeSocketsUnlessController).mockClear();
    vi.mocked(annexClient.pairWithService).mockResolvedValueOnce({ success: false, error: 'no' } as never);
    await handlers.get(IPC.ANNEX_CLIENT.PAIR_WITH)!({}, 'fp:sat', '123456');
    expect(annexServer.closeSocketsUnlessController).not.toHaveBeenCalled();
    handlers.get(IPC.ANNEX_CLIENT.FORGET_SATELLITE)!({}, 'fp:gone');
    expect(annexServer.closeSocketsUnlessController).toHaveBeenCalledWith('fp:gone');
  });

  it('rejects non-string fingerprint for PAIR_WITH', () => {
    const handler = handlers.get(IPC.ANNEX_CLIENT.PAIR_WITH)!;
    expect(() => handler({}, 123, '456')).toThrow();
  });

  it('rejects non-string pin for PAIR_WITH', () => {
    const handler = handlers.get(IPC.ANNEX_CLIENT.PAIR_WITH)!;
    expect(() => handler({}, 'fp', 123)).toThrow();
  });

  it('rejects non-string fingerprint for FORGET_SATELLITE', () => {
    const handler = handlers.get(IPC.ANNEX_CLIENT.FORGET_SATELLITE)!;
    expect(() => handler({}, 123)).toThrow();
  });

  // --- File operation handlers ---

  it('registers FILE_TREE handler', () => {
    expect(handlers.has(IPC.ANNEX_CLIENT.FILE_TREE)).toBe(true);
  });

  it('registers FILE_READ handler', () => {
    expect(handlers.has(IPC.ANNEX_CLIENT.FILE_READ)).toBe(true);
  });

  it('FILE_TREE delegates to annexClient.requestFileTree', async () => {
    const handler = handlers.get(IPC.ANNEX_CLIENT.FILE_TREE)!;
    const options = { path: 'src', depth: 3, includeHidden: true };
    await handler({}, 'sat-123', 'proj-abc', options);
    expect(annexClient.requestFileTree).toHaveBeenCalledWith('sat-123', 'proj-abc', options);
  });

  it('FILE_TREE passes undefined options when not provided', async () => {
    const handler = handlers.get(IPC.ANNEX_CLIENT.FILE_TREE)!;
    await handler({}, 'sat-123', 'proj-abc');
    expect(annexClient.requestFileTree).toHaveBeenCalledWith('sat-123', 'proj-abc', undefined);
  });

  it('FILE_READ delegates to annexClient.requestFileRead', async () => {
    const handler = handlers.get(IPC.ANNEX_CLIENT.FILE_READ)!;
    await handler({}, 'sat-123', 'proj-abc', 'src/index.ts');
    expect(annexClient.requestFileRead).toHaveBeenCalledWith('sat-123', 'proj-abc', 'src/index.ts');
  });

  it('FILE_TREE rejects non-string satelliteId', () => {
    const handler = handlers.get(IPC.ANNEX_CLIENT.FILE_TREE)!;
    expect(() => handler({}, 123, 'proj-abc')).toThrow();
  });

  it('FILE_TREE rejects non-string projectId', () => {
    const handler = handlers.get(IPC.ANNEX_CLIENT.FILE_TREE)!;
    expect(() => handler({}, 'sat-123', 123)).toThrow();
  });

  it('FILE_READ rejects non-string path', () => {
    const handler = handlers.get(IPC.ANNEX_CLIENT.FILE_READ)!;
    expect(() => handler({}, 'sat-123', 'proj-abc', 123)).toThrow();
  });

  // --- PTY operation handlers ---

  it('registers PTY_SPAWN_SHELL handler', () => {
    expect(handlers.has(IPC.ANNEX_CLIENT.PTY_SPAWN_SHELL)).toBe(true);
  });

  it.each([
    [IPC.ANNEX_CLIENT.AGENT_WAKE, ['sat', 'a1', { resume: true, mission: 'Task' }], { type: 'agent.start', agentId: 'a1', resume: true, message: 'Task' }],
    [IPC.ANNEX_CLIENT.AGENT_KILL, ['sat', 'a1'], { type: 'agent.stop', agentId: 'a1', waitForStopped: true }],
    [IPC.ANNEX_CLIENT.AGENT_SPAWN, ['sat', { projectId: 'p1', prompt: 'Task' }], { type: 'agent.spawn', projectId: 'p1', prompt: 'Task' }],
  ])('uses host results for %s and propagates failure', async (channel, args, command) => {
    const handler = handlers.get(channel)!;
    await expect(handler({}, ...args)).resolves.toEqual(channel === IPC.ANNEX_CLIENT.AGENT_SPAWN ? 'a1' : { agentId: 'a1' });
    expect(annexClient.sendLifecycleCommand).toHaveBeenLastCalledWith('sat', command);
    vi.mocked(annexClient.sendLifecycleCommand).mockRejectedValueOnce(new Error('Host refused'));
    await expect(handler({}, ...args)).rejects.toThrow('Host refused');
  });

  it.each([
    [IPC.ANNEX_CLIENT.CANVAS_MUTATION, ['sat', 'project', 'canvas', 'project', {}]],
  ])('reports transmission failure for %s', (channel, args) => {
    vi.mocked(annexClient.sendToSatellite).mockReturnValueOnce({ sent: false, error: 'not_connected' });
    expect(() => handlers.get(channel)!({}, ...args)).toThrow('not_connected');
    expect(() => handlers.get(channel)!({}, ...args)).not.toThrow();
  });

  it('reattaches an existing shell and only spawns a missing session in its agent worktree', async () => {
    const handler = handlers.get(IPC.ANNEX_CLIENT.PTY_SPAWN_SHELL)!;
    await handler({}, 'sat', 'shell', 'project', 'agent');
    expect(requestRemoteShell).toHaveBeenLastCalledWith('sat', 'pty:reattach-shell', { sessionId: 'shell' }, annexClient.sendToSatellite);
    vi.mocked(requestRemoteShell).mockRejectedValueOnce(Object.assign(new Error('Missing'), { code: 'session_not_found' }));
    await handler({}, 'sat', 'shell', 'project', 'agent');
    expect(requestRemoteShell).toHaveBeenLastCalledWith('sat', 'pty:spawn-shell', { sessionId: 'shell', projectId: 'project', agentId: 'agent' }, annexClient.sendToSatellite);
    vi.mocked(requestRemoteShell).mockRejectedValueOnce(new Error('Host refused'));
    await expect(handler({}, 'sat', 'shell', 'project', 'agent')).rejects.toThrow('Host refused');
  });

  it('gates worktreeId shell spawns and git worktree operations by assertParityHumanWindow and validates worktreeId (#4669)', async () => {
    const validWtId = `wt_${'b'.repeat(24)}`;
    const mainFrame = {};
    const humanEvent = { sender: { mainFrame }, senderFrame: mainFrame };
    const subframeEvent = { sender: { mainFrame }, senderFrame: {} };
    const fromWebContents = vi.spyOn((await import('electron')).BrowserWindow, 'fromWebContents');
    const gitOpSpy = vi.spyOn(annexClient, 'requestGitOperation').mockResolvedValue({ entries: [], truncated: false });
    try {
      fromWebContents.mockReturnValue({} as never);
      const spawnHandler = handlers.get(IPC.ANNEX_CLIENT.PTY_SPAWN_SHELL)!;
      const gitHandler = handlers.get(IPC.ANNEX_CLIENT.GIT_OPERATION)!;

      // Subframe / non-human window is refused for worktreeId shell spawn and list-worktrees / worktreeId git ops.
      await expect(async () => spawnHandler(subframeEvent, 'sat', 'shell', 'project', undefined, validWtId))
        .rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
      await expect(async () => gitHandler(subframeEvent, 'sat', 'project', { operation: 'list-worktrees' }))
        .rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
      await expect(async () => gitHandler(subframeEvent, 'sat', 'project', { operation: 'info', worktreeId: validWtId }))
        .rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

      // Invalid or conflicting worktreeId is rejected before reaching host.
      await expect(spawnHandler(humanEvent, 'sat', 'shell', 'project', undefined, '/raw/path'))
        .rejects.toThrow('invalid_worktree_id');
      await expect(spawnHandler(humanEvent, 'sat', 'shell', 'project', 'agent', validWtId))
        .rejects.toThrow('git_target_conflict');
      await expect(gitHandler(humanEvent, 'sat', 'project', { operation: 'info', worktreeId: '/raw/path' }))
        .rejects.toThrow('invalid_worktree_id');
      await expect(gitHandler(humanEvent, 'sat', 'project', { operation: 'info', worktreeId: validWtId, agentId: 'a' }))
        .rejects.toThrow('git_target_conflict');

      // Valid human main-frame window forwards worktreeId to host shell spawn and git operations.
      vi.mocked(requestRemoteShell).mockRejectedValueOnce(Object.assign(new Error('Missing'), { code: 'session_not_found' }));
      await spawnHandler(humanEvent, 'sat', 'shell', 'project', undefined, validWtId);
      expect(requestRemoteShell).toHaveBeenLastCalledWith(
        'sat', 'pty:spawn-shell', { sessionId: 'shell', projectId: 'project', worktreeId: validWtId }, annexClient.sendToSatellite,
      );

      await gitHandler(humanEvent, 'sat', 'project', { operation: 'list-worktrees' });
      expect(gitOpSpy).toHaveBeenLastCalledWith('sat', 'project', { operation: 'list-worktrees' });
      await gitHandler(humanEvent, 'sat', 'project', { operation: 'stage', worktreeId: validWtId, path: 'a.txt' });
      expect(gitOpSpy).toHaveBeenLastCalledWith('sat', 'project', { operation: 'stage', worktreeId: validWtId, path: 'a.txt' });
    } finally {
      fromWebContents.mockRestore();
      gitOpSpy.mockRestore();
    }
  });

  it.each([IPC.ANNEX_CLIENT.PTY_CLOSE_SHELL])('propagates host failure and success for %s', async (channel) => {
    await handlers.get(channel)!({}, 'sat', 'shell');
    vi.mocked(requestRemoteShell).mockRejectedValueOnce(new Error('Host refused'));
    await expect(handlers.get(channel)!({}, 'sat', 'shell')).rejects.toThrow('Host refused');
  });

  it('PTY_INPUT delegates to annexClient.sendToSatellite', () => {
    const handler = handlers.get(IPC.ANNEX_CLIENT.PTY_INPUT)!;
    handler({}, 'sat-123', 'agent-1', 'hello\n');
    expect(annexClient.sendToSatellite).toHaveBeenCalledWith('sat-123', {
      type: 'pty:input',
      payload: { agentId: 'agent-1', data: 'hello\n' },
    });
  });

  it('PTY_INPUT_BINARY sends bytes above ASCII unconverted, and ASCII as the text every host takes', () => {
    const handler = handlers.get(IPC.ANNEX_CLIENT.PTY_INPUT_BINARY)!;
    const report = `\x1b[M ${String.fromCharCode(0xe8)}!`;
    handler({}, 'sat-123', 'agent-1', report);
    expect(annexClient.sendToSatellite).toHaveBeenLastCalledWith('sat-123', { type: 'pty:input', payload: { agentId: 'agent-1', binary: report } });
    handler({}, 'sat-123', 'agent-1', '\x1b[M !!');
    expect(annexClient.sendToSatellite).toHaveBeenLastCalledWith('sat-123', { type: 'pty:input', payload: { agentId: 'agent-1', data: '\x1b[M !!' } });
  });

  it('PTY_GET_BUFFER delegates to annexClient.requestPtyBuffer', async () => {
    const handler = handlers.get(IPC.ANNEX_CLIENT.PTY_GET_BUFFER)!;
    await handler({}, 'sat-123', 'agent-1');
    expect(annexClient.requestPtyBuffer).toHaveBeenCalledWith('sat-123', 'agent-1');
  });

  it('PTY_GET_BUFFER_SNAPSHOT delegates to annexClient.requestPtyBufferSnapshot', async () => {
    const handler = handlers.get(IPC.ANNEX_CLIENT.PTY_GET_BUFFER_SNAPSHOT)!;
    await handler({}, 'sat-123', 'agent-1');
    expect(annexClient.requestPtyBufferSnapshot).toHaveBeenCalledWith('sat-123', 'agent-1');
  });

  it('PTY_IS_SHELL_BUSY delegates to annexClient.requestShellBusy', async () => {
    const handler = handlers.get(IPC.ANNEX_CLIENT.PTY_IS_SHELL_BUSY)!;
    await handler({}, 'sat-123', 'plugin:terminal:a');
    expect(annexClient.requestShellBusy).toHaveBeenCalledWith('sat-123', 'plugin:terminal:a');
  });

  it('waits for remote reorder success and propagates failure', async () => {
    const handler = handlers.get(IPC.ANNEX_CLIENT.AGENT_REORDER)!;
    await expect(handler({}, 'sat', 'project', ['a'])).resolves.toBeUndefined();
    expect(requestRemoteReorder).toHaveBeenCalledWith('sat', 'project', ['a'], annexClient.sendToSatellite);
    vi.mocked(requestRemoteReorder).mockRejectedValueOnce(new Error('Host did not confirm'));
    await expect(handler({}, 'sat', 'project', ['a'])).rejects.toThrow('Host did not confirm');
  });

  // ── Bulletin digest `since` validation at the annex boundary (#1556) ──────
  describe('bulletin digest since', () => {
    const ISO = '2026-07-25T10:00:00.000Z';

    function digestHandler() {
      return handlers.get(IPC.ANNEX_CLIENT.GP_BULLETIN_DIGEST)!;
    }

    it('forwards a single ISO timestamp', async () => {
      await digestHandler()({} as any, 'sat-1', 'gp-1', ISO);
      expect(annexClient.requestBulletinDigest).toHaveBeenCalledWith('sat-1', 'gp-1', ISO);
    });

    it('forwards a per-channel map', async () => {
      const map = { general: ISO };
      await digestHandler()({} as any, 'sat-1', 'gp-1', map);
      expect(annexClient.requestBulletinDigest).toHaveBeenCalledWith('sat-1', 'gp-1', map);
    });

    it('forwards an absent cutoff', async () => {
      await digestHandler()({} as any, 'sat-1', 'gp-1', undefined);
      expect(annexClient.requestBulletinDigest).toHaveBeenCalledWith('sat-1', 'gp-1', undefined);
    });

    it('rejects a malformed cutoff before it reaches the satellite', () => {
      expect(() => digestHandler()({} as any, 'sat-1', 'gp-1', ['array'])).toThrow('must be a string or an object');
      expect(() => digestHandler()({} as any, 'sat-1', 'gp-1', { general: 42 })).toThrow('must be a string');
      expect(annexClient.requestBulletinDigest).not.toHaveBeenCalled();
    });

    it('rejects prototype-polluting keys — same rules as the local boundary', () => {
      const payload = JSON.parse(`{"__proto__": {"polluted": true}, "general": "${ISO}"}`);
      expect(() => digestHandler()({} as any, 'sat-1', 'gp-1', payload)).toThrow('may not contain the key');
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      expect(annexClient.requestBulletinDigest).not.toHaveBeenCalled();
    });

    it('rejects an over-large map', () => {
      const huge: Record<string, string> = {};
      for (let i = 0; i < 501; i++) huge[`t${i}`] = ISO;
      expect(() => digestHandler()({} as any, 'sat-1', 'gp-1', huge)).toThrow('at most 500 entries');
      expect(annexClient.requestBulletinDigest).not.toHaveBeenCalled();
    });
  });
  it('keeps explicit remote availability requests on their host and aborts when the original human window closes', async () => {
    const annexClient = await import('../services/annex-client');
    const sender = Object.assign(new EventEmitter(), { mainFrame: {} });
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue({} as never);
    let finish!: () => void;
    vi.mocked(annexClient.patchHostAvailability).mockImplementationOnce(async (_host, _change, signal) => {
      await new Promise<void>(resolve => { finish = resolve; }); expect(signal?.aborted).toBe(true); return {} as never;
    });
    const input = { version: 1, expectedRevision: 'a'.repeat(64), key: 'keepAwake', value: true };
    const pending = handlers.get(IPC.ANNEX_CLIENT.HOST_AVAILABILITY)!({ sender, senderFrame: sender.mainFrame }, { kind: 'remote', fingerprint: 'chosen-host' }, input);
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    sender.emit('destroyed'); finish(); await pending;
    expect(annexClient.patchHostAvailability).toHaveBeenCalledWith('chosen-host', input, expect.any(AbortSignal));
    expect(availabilityIpc.change).not.toHaveBeenCalled();
  });
  it('requires an existing main-frame human window and never falls back from an invalid target to this OS', async () => {
    const sender = Object.assign(new EventEmitter(), { mainFrame: {} });
    const handler = handlers.get(IPC.ANNEX_CLIENT.HOST_AVAILABILITY)!;
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(null);
    await expect(async () => handler({ sender, senderFrame: sender.mainFrame }, { kind: 'local' })).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue({} as never);
    await expect(async () => handler({ sender, senderFrame: {} }, { kind: 'local' })).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
    await expect(handler({ sender, senderFrame: sender.mainFrame }, { kind: 'remote', fingerprint: '' })).rejects.toThrow('invalid_availability_change');
    expect(availabilityIpc.read).not.toHaveBeenCalled(); expect(availabilityIpc.change).not.toHaveBeenCalled();
  });
  it('retires a local availability change when its original window closes during a queued writer', async () => {
    const sender = Object.assign(new EventEmitter(), { mainFrame: {} });
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue({} as never);
    let release!: () => void; const effect = vi.fn();
    availabilityIpc.change.mockImplementationOnce(async (_input, current) => { await new Promise<void>(resolve => { release = resolve; }); current(); effect(); return {}; });
    const input = { version: 1, expectedRevision: 'a'.repeat(64), key: 'startAtLogin', value: true };
    const pending = handlers.get(IPC.ANNEX_CLIENT.HOST_AVAILABILITY)!({ sender, senderFrame: sender.mainFrame }, { kind: 'local' }, input);
    const rejected = expect(pending).rejects.toThrow('availability_human_window_required');
    await vi.waitFor(() => expect(release).toBeTypeOf('function')); sender.emit('destroyed'); release(); await rejected;
    expect(effect).not.toHaveBeenCalled();
  });
  it('keeps startup probing under the original main-frame human window and selected fingerprint', async () => {
    const sender = Object.assign(new EventEmitter(), { mainFrame: {} });
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue({} as never);
    let release!: () => void;
    startupProbe.mockImplementationOnce(async (_host, current, signal) => {
      await new Promise<void>(resolve => { release = resolve; }); expect(signal.aborted).toBe(true); current(); return {};
    });
    const pending = handlers.get(IPC.ANNEX_CLIENT.STARTUP_STATUS)!({ sender, senderFrame: sender.mainFrame }, 'chosen-host');
    const rejected = expect(pending).rejects.toThrow('startup_human_window_required');
    await vi.waitFor(() => expect(release).toBeTypeOf('function')); sender.emit('destroyed'); release(); await rejected;
    expect(startupProbe).toHaveBeenCalledWith('chosen-host', expect.any(Function), expect.any(AbortSignal));
    expect(sender.listenerCount('destroyed')).toBe(0);
  });
  it('refuses startup probes from a subframe or an unowned window without transport', async () => {
    const handler = handlers.get(IPC.ANNEX_CLIENT.STARTUP_STATUS)!, sender = { mainFrame: {} };
    await expect(async () => handler({ sender, senderFrame: {} }, 'host')).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(null);
    await expect(async () => handler({ sender, senderFrame: sender.mainFrame }, 'host')).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
    expect(startupProbe).not.toHaveBeenCalled();
  });

  it('pairing recovery requires the original human frame and discards late secrets on window retirement', async () => {
    const sender = Object.assign(new EventEmitter(), { mainFrame: {} });
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue({ isDestroyed: () => false } as never);
    const handler = handlers.get(IPC.ANNEX_CLIENT.PAIRING_RECOVERY)!;
    await expect(async () => handler({ sender, senderFrame: {} }, 'host', { version: 1, action: 'show-code' })).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
    let release!: () => void; let signal!: AbortSignal;
    vi.mocked(annexClient.requestPairingRecovery).mockImplementationOnce(async (_host, _request, value) => {
      signal = value!; await new Promise<void>(resolve => { release = resolve; }); return { outcome: 'unconfirmed' };
    });
    const pending = handler({ sender, senderFrame: sender.mainFrame }, 'host', { version: 1, action: 'show-code' });
    const rejected = expect(pending).rejects.toThrow('pairing_recovery_human_window_required');
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    sender.emit('destroyed'); expect(signal.aborted).toBe(true); release(); await rejected;
    expect(sender.listenerCount('destroyed')).toBe(0); expect(sender.listenerCount('did-start-navigation')).toBe(0);
  });

  it.each(['did-start-navigation', 'destroyed'])('notification private read rejects a late reply after %s', async eventName => {
    const previous = vi.mocked(BrowserWindow.fromWebContents).getMockImplementation();
    const sender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false });
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue({ isDestroyed: () => false } as never);
    const handler = handlers.get(IPC.ANNEX_CLIENT.GET_NOTIFICATION_SETTINGS)!;
    let release!: () => void;
    vi.mocked(annexClient.requestNotificationSettings).mockImplementationOnce(async () => { await new Promise<void>(resolve => { release = resolve; }); return { version: 1, state: 'unavailable', reason: 'invalid' }; });
    try {
      await expect(async () => handler({ sender, senderFrame: {} }, 'host')).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
      const pending = handler({ sender, senderFrame: sender.mainFrame }, 'host');
      const rejected = expect(pending).rejects.toThrow('human_window_required');
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      sender.emit(eventName, {}, 'https://host/', false, true); release(); await rejected;
    } finally { sender.emit('destroyed'); vi.mocked(BrowserWindow.fromWebContents).mockImplementation(previous!); }
  });

  it.each(['did-start-navigation', 'destroyed'])('managed library read rejects late publication after %s', async eventName => {
    const previous = vi.mocked(BrowserWindow.fromWebContents).getMockImplementation();
    const sender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false });
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue({ isDestroyed: () => false } as never);
    const handler = handlers.get(IPC.ANNEX_CLIENT.GET_MANAGED_LIBRARY)!; let release!: () => void;
    vi.mocked(annexClient.requestManagedLibrary).mockImplementationOnce(async () => { await new Promise<void>(resolve => { release = resolve; }); return { version: 1, state: 'unavailable', reason: 'missing' }; });
    try {
      await expect(async () => handler({ sender, senderFrame: {} }, 'host', { kind: 'block' })).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
      await expect(handler({ sender, senderFrame: sender.mainFrame }, 'host', { kind: 'block', payload: true })).rejects.toThrow('managed_library_invalid');
      const pending = handler({ sender, senderFrame: sender.mainFrame }, 'host', { kind: 'block' }), rejected = expect(pending).rejects.toThrow('human_window_required');
      await vi.waitFor(() => expect(release).toBeTypeOf('function')); sender.emit(eventName, {}, 'https://host/', false, true); release(); await rejected;
    } finally { sender.emit('destroyed'); vi.mocked(BrowserWindow.fromWebContents).mockImplementation(previous!); }
  });

  it.each(['did-start-navigation', 'destroyed'])('agent app defaults rejects late publication after %s', async eventName => {
    const previous = vi.mocked(BrowserWindow.fromWebContents).getMockImplementation();
    const sender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false });
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue({ isDestroyed: () => false } as never);
    const handler = handlers.get(IPC.ANNEX_CLIENT.GET_AGENT_APP_DEFAULTS)!; let release!: () => void;
    vi.mocked(annexClient.requestAgentAppDefaults).mockImplementationOnce(async () => { await new Promise<void>(resolve => { release = resolve; }); return { version: 1, state: 'unavailable', reason: 'unreadable' }; });
    try {
      await expect(async () => handler({ sender, senderFrame: {} }, 'host')).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
      const pending = handler({ sender, senderFrame: sender.mainFrame }, 'host'), rejected = expect(pending).rejects.toThrow('human_window_required');
      await vi.waitFor(() => expect(release).toBeTypeOf('function')); sender.emit(eventName, {}, 'https://host/', false, true); release(); await rejected;
    } finally { sender.emit('destroyed'); vi.mocked(BrowserWindow.fromWebContents).mockImplementation(previous!); }
  });

  it.each(['did-start-navigation', 'destroyed'])('other app preferences rejects late publication after %s', async eventName => {
    const previous = vi.mocked(BrowserWindow.fromWebContents).getMockImplementation();
    const sender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false });
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue({ isDestroyed: () => false } as never);
    const handler = handlers.get(IPC.ANNEX_CLIENT.GET_OTHER_APP_PREFERENCES)!; let release!: () => void;
    vi.mocked(annexClient.requestOtherAppPreferences).mockImplementationOnce(async () => { await new Promise<void>(resolve => { release = resolve; }); return { version: 1, update: { version: 1, state: 'unavailable', reason: 'unreadable' }, clipboard: { version: 1, state: 'unavailable', reason: 'unreadable' }, editor: { version: 1, state: 'unavailable', reason: 'unreadable' } }; });
    try {
      await expect(async () => handler({ sender, senderFrame: {} }, 'host')).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
      const pending = handler({ sender, senderFrame: sender.mainFrame }, 'host'), rejected = expect(pending).rejects.toThrow('human_window_required');
      await vi.waitFor(() => expect(release).toBeTypeOf('function')); sender.emit(eventName, {}, 'https://host/', false, true); release(); await rejected;
    } finally { sender.emit('destroyed'); vi.mocked(BrowserWindow.fromWebContents).mockImplementation(previous!); }
  });

  it('instruction IPC captures a main-owned document witness across all four operations without accepting a caller nonce', async () => {
    const previous = vi.mocked(BrowserWindow.fromWebContents).getMockImplementation();
    const window = { isDestroyed: () => false }, sender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false });
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(window as never);
    const event = { sender, senderFrame: sender.mainFrame }, target = { projectId: 'p', agentId: 'a' };
    const change = { target, revision: 'a'.repeat(64), content: 'Human custom text', readProof: 'b'.repeat(64) };
    const admission = { operation: 'a'.repeat(36), admission: 'c'.repeat(64) };
    const handler = handlers.get(IPC.ANNEX_CLIENT.AGENT_INSTRUCTIONS)!;
    try {
      for (const [action, raw] of [['read', target], ['review', change], ['submit', { target, ...admission }], ['status', { target, operation: admission.operation }]] as const) await handler(event, 'host', action, raw);
      const scope = vi.mocked(annexClient.requestAgentInstructions).mock.calls[0][2];
      expect(scope.nonce).toMatch(/^[a-f0-9]{32}$/); expect(() => scope.current()).not.toThrow();
      expect(annexClient.reviewAgentInstructions).toHaveBeenCalledExactlyOnceWith('host', change, scope);
      expect(annexClient.submitAgentInstructions).toHaveBeenCalledExactlyOnceWith('host', target, admission, scope);
      expect(annexClient.requestAgentInstructionsOutcome).toHaveBeenCalledExactlyOnceWith('host', target, admission.operation, scope);
      await expect(async () => handler({ ...event, senderFrame: {} }, 'host', 'read', target)).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
      await expect(handler(event, 'host', 'review', { ...change, nonce: scope.nonce })).rejects.toThrow();
      await expect(handler(event, 'host', 'review', { ...change, content: 'x'.repeat(32769) })).rejects.toThrow();
      expect(annexClient.reviewAgentInstructions).toHaveBeenCalledTimes(1);
      const otherSender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false });
      await handler({ sender: otherSender, senderFrame: otherSender.mainFrame }, 'host', 'read', target);
      expect(vi.mocked(annexClient.requestAgentInstructions).mock.calls[1][2].nonce).not.toBe(scope.nonce);
      otherSender.emit('destroyed'); sender.emit('destroyed');
      expect(scope.signal.aborted).toBe(true); expect(() => scope.current()).toThrow('agent_instructions_human_window_required');
      expect(sender.listenerCount('destroyed')).toBe(0); expect(sender.listenerCount('did-start-navigation')).toBe(0);
    } finally {
      sender.emit('destroyed'); vi.mocked(BrowserWindow.fromWebContents).mockImplementation(previous!);
    }
  });
  it.each(['did-start-navigation', 'destroyed'])('instruction IPC refuses a late private read after %s and retires its document scope', async eventName => {
    const previous = vi.mocked(BrowserWindow.fromWebContents).getMockImplementation();
    let destroyed = false;
    const window = { isDestroyed: () => false }, sender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => destroyed });
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(window as never);
    const handler = handlers.get(IPC.ANNEX_CLIENT.AGENT_INSTRUCTIONS)!;
    let release!: () => void, original!: annexClient.InstructionDocumentScope;
    vi.mocked(annexClient.requestAgentInstructions).mockImplementationOnce(async (_host, _target, scope) => {
      original = scope; await new Promise<void>(resolve => { release = resolve; }); return { content: 'PRIVATE_LATE_INSTRUCTION_TEXT' } as never;
    });
    try {
      const pending = handler({ sender, senderFrame: sender.mainFrame }, 'host', 'read', { projectId: 'p', agentId: 'a' });
      const rejected = expect(pending).rejects.toThrow('agent_instructions_human_window_required');
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      sender.emit('did-start-navigation', {}, 'https://host/#hash', true, true);
      sender.emit('did-start-navigation', {}, 'https://host/frame', false, false);
      expect(original.signal.aborted).toBe(false);
      destroyed = eventName === 'destroyed'; sender.emit(eventName, {}, 'https://host/', false, true); expect(original.signal.aborted).toBe(true); release(); await rejected;
      expect(sender.listenerCount('destroyed')).toBe(0); expect(sender.listenerCount('did-start-navigation')).toBe(0);
      if (destroyed) await expect(async () => handler({ sender, senderFrame: sender.mainFrame }, 'host', 'read', { projectId: 'p', agentId: 'a' })).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
      else {
        await handler({ sender, senderFrame: sender.mainFrame }, 'host', 'read', { projectId: 'p', agentId: 'a' });
        expect(vi.mocked(annexClient.requestAgentInstructions).mock.calls[1][2].nonce).not.toBe(original.nonce);
      }
      expect(() => original.current()).toThrow();
    } finally {
      sender.emit('destroyed'); vi.mocked(BrowserWindow.fromWebContents).mockImplementation(previous!);
    }
  });
  it('provider skills IPC captures a main-owned document witness across all four operations without accepting a caller nonce', async () => {
    const previous = vi.mocked(BrowserWindow.fromWebContents).getMockImplementation();
    const window = { isDestroyed: () => false }, sender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false });
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(window as never);
    const event = { sender, senderFrame: sender.mainFrame }, target = { projectId: 'p', agentId: 'a', name: 'review' };
    const change = { target, revision: 'a'.repeat(64), content: 'Human custom text', readProof: 'b'.repeat(64) };
    const admission = { operation: 'a'.repeat(36), admission: 'c'.repeat(64) };
    const handler = handlers.get(IPC.ANNEX_CLIENT.AGENT_PROVIDER_SKILLS)!;
    try {
      for (const [action, raw] of [['read', target], ['review', change], ['submit', { target, ...admission }], ['status', { target, operation: admission.operation }]] as const) await handler(event, 'host', action, raw);
      const scope = vi.mocked(annexClient.requestAgentProviderSkills).mock.calls[0][2];
      expect(scope.nonce).toMatch(/^[a-f0-9]{32}$/); expect(() => scope.current()).not.toThrow();
      expect(annexClient.reviewAgentProviderSkills).toHaveBeenCalledExactlyOnceWith('host', change, scope);
      expect(annexClient.submitAgentProviderSkills).toHaveBeenCalledExactlyOnceWith('host', target, admission, scope);
      expect(annexClient.requestAgentProviderSkillsOutcome).toHaveBeenCalledExactlyOnceWith('host', target, admission.operation, scope);
      await expect(async () => handler({ ...event, senderFrame: {} }, 'host', 'read', target)).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
      await expect(handler(event, 'host', 'review', { ...change, nonce: scope.nonce })).rejects.toThrow();
      await expect(handler(event, 'host', 'review', { ...change, content: 'x'.repeat(32769) })).rejects.toThrow();
      expect(annexClient.reviewAgentProviderSkills).toHaveBeenCalledTimes(1);
      const otherSender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false });
      await handler({ sender: otherSender, senderFrame: otherSender.mainFrame }, 'host', 'read', target);
      expect(vi.mocked(annexClient.requestAgentProviderSkills).mock.calls[1][2].nonce).not.toBe(scope.nonce);
      otherSender.emit('destroyed'); sender.emit('destroyed');
      expect(scope.signal.aborted).toBe(true); expect(() => scope.current()).toThrow('agent_instructions_human_window_required');
      expect(sender.listenerCount('destroyed')).toBe(0); expect(sender.listenerCount('did-start-navigation')).toBe(0);
    } finally {
      sender.emit('destroyed'); vi.mocked(BrowserWindow.fromWebContents).mockImplementation(previous!);
    }
  });
  it('managed setup IPC captures a main-owned document witness across all four operations without accepting a caller nonce', async () => {
    const previous = vi.mocked(BrowserWindow.fromWebContents).getMockImplementation();
    const window = { isDestroyed: () => false }, sender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false });
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(window as never);
    const event = { sender, senderFrame: sender.mainFrame }, target = { projectId: 'p', agentId: 'a' };
    const change = { target, revision: 'a'.repeat(64), setup: { blocks: [], skills: [], mcps: [] }, readProof: 'b'.repeat(64) };
    const admission = { operation: 'a'.repeat(36), admission: 'c'.repeat(64) };
    const handler = handlers.get(IPC.ANNEX_CLIENT.MANAGED_SETUP)!;
    try {
      for (const [action, raw] of [['read', target], ['review', change], ['submit', { target, ...admission }], ['status', { target, operation: admission.operation }]] as const) await handler(event, 'host', action, raw);
      const scope = vi.mocked(annexClient.requestManagedSetup).mock.calls[0][2];
      expect(scope.nonce).toMatch(/^[a-f0-9]{32}$/); expect(() => scope.current()).not.toThrow();
      expect(annexClient.reviewManagedSetup).toHaveBeenCalledExactlyOnceWith('host', change, scope);
      expect(annexClient.submitManagedSetup).toHaveBeenCalledExactlyOnceWith('host', target, admission, scope);
      expect(annexClient.requestManagedSetupOutcome).toHaveBeenCalledExactlyOnceWith('host', target, admission.operation, scope);
      await expect(async () => handler({ ...event, senderFrame: {} }, 'host', 'read', target)).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
      await expect(handler(event, 'host', 'review', { ...change, nonce: scope.nonce })).rejects.toThrow();
      await expect(handler(event, 'host', 'review', { ...change, setup: { blocks: ['../invalid'], skills: [], mcps: [] } })).rejects.toThrow();
      expect(annexClient.reviewManagedSetup).toHaveBeenCalledTimes(1);
      const otherSender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false });
      await handler({ sender: otherSender, senderFrame: otherSender.mainFrame }, 'host', 'read', target);
      expect(vi.mocked(annexClient.requestManagedSetup).mock.calls[1][2].nonce).not.toBe(scope.nonce);
      otherSender.emit('destroyed'); sender.emit('destroyed');
      expect(scope.signal.aborted).toBe(true); expect(() => scope.current()).toThrow('agent_instructions_human_window_required');
      expect(sender.listenerCount('destroyed')).toBe(0); expect(sender.listenerCount('did-start-navigation')).toBe(0);
    } finally {
      sender.emit('destroyed'); vi.mocked(BrowserWindow.fromWebContents).mockImplementation(previous!);
    }
  });
  it('managed template IPC captures a main-owned document witness across all four operations without accepting a caller nonce', async () => {
    const previous = vi.mocked(BrowserWindow.fromWebContents).getMockImplementation();
    const window = { isDestroyed: () => false }, sender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false });
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(window as never);
    const event = { sender, senderFrame: sender.mainFrame }, target = { templateId: 'template' };
    const change = { target, revision: 'a'.repeat(64), action: 'save', draft: { name: 'T', description: '', setup: { blocks: [], skills: [], mcps: [] }, settings: {} }, readProof: 'b'.repeat(64) };
    const admission = { operation: 'a'.repeat(36), admission: 'c'.repeat(64) };
    const handler = handlers.get(IPC.ANNEX_CLIENT.MANAGED_TEMPLATES)!;
    try {
      for (const [action, raw] of [['read', target], ['review', change], ['submit', { target, ...admission }], ['status', { target, operation: admission.operation }]] as const) await handler(event, 'host', action, raw);
      const scope = vi.mocked(annexClient.requestManagedTemplates).mock.calls[0][2];
      expect(scope.nonce).toMatch(/^[a-f0-9]{32}$/); expect(() => scope.current()).not.toThrow();
      expect(annexClient.reviewManagedTemplates).toHaveBeenCalledExactlyOnceWith('host', change, scope);
      expect(annexClient.submitManagedTemplates).toHaveBeenCalledExactlyOnceWith('host', target, admission, scope);
      expect(annexClient.requestManagedTemplatesOutcome).toHaveBeenCalledExactlyOnceWith('host', target, admission.operation, scope);
      await expect(async () => handler({ ...event, senderFrame: {} }, 'host', 'read', target)).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
      await expect(handler(event, 'host', 'review', { ...change, nonce: scope.nonce })).rejects.toThrow();
      await expect(handler(event, 'host', 'review', { ...change, target: { templateId: '../invalid' } })).rejects.toThrow();
      expect(annexClient.reviewManagedTemplates).toHaveBeenCalledTimes(1);
      const otherSender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false });
      await handler({ sender: otherSender, senderFrame: otherSender.mainFrame }, 'host', 'read', target);
      expect(vi.mocked(annexClient.requestManagedTemplates).mock.calls[1][2].nonce).not.toBe(scope.nonce);
      otherSender.emit('destroyed'); sender.emit('destroyed');
      expect(scope.signal.aborted).toBe(true); expect(() => scope.current()).toThrow('agent_instructions_human_window_required');
      expect(sender.listenerCount('destroyed')).toBe(0); expect(sender.listenerCount('did-start-navigation')).toBe(0);
    } finally {
      sender.emit('destroyed'); vi.mocked(BrowserWindow.fromWebContents).mockImplementation(previous!);
    }
  });
  it('managed block IPC captures a main-owned document witness across all four operations without accepting a caller nonce', async () => {
    const previous = vi.mocked(BrowserWindow.fromWebContents).getMockImplementation();
    const window = { isDestroyed: () => false }, sender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false });
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(window as never);
    const event = { sender, senderFrame: sender.mainFrame }, target = { projectId: 'p', agentId: 'a', partId: 'block' };
    const change = { target, revision: 'a'.repeat(64), action: 'update', draft: { name: 'Block', description: '', content: 'Literal text' }, readProof: 'b'.repeat(64) };
    const admission = { operation: 'a'.repeat(36), admission: 'c'.repeat(64) };
    const handler = handlers.get(IPC.ANNEX_CLIENT.MANAGED_PARTS)!;
    try {
      for (const [action, raw] of [['read', target], ['review', change], ['submit', { target, ...admission }], ['status', { target, operation: admission.operation }]] as const) await handler(event, 'host', action, raw);
      const scope = vi.mocked(annexClient.requestManagedParts).mock.calls[0][2];
      expect(scope.nonce).toMatch(/^[a-f0-9]{32}$/); expect(() => scope.current()).not.toThrow();
      expect(annexClient.reviewManagedParts).toHaveBeenCalledExactlyOnceWith('host', change, scope);
      expect(annexClient.submitManagedParts).toHaveBeenCalledExactlyOnceWith('host', target, admission, scope);
      expect(annexClient.requestManagedPartsOutcome).toHaveBeenCalledExactlyOnceWith('host', target, admission.operation, scope);
      await expect(async () => handler({ ...event, senderFrame: {} }, 'host', 'read', target)).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
      await expect(handler(event, 'host', 'review', { ...change, nonce: scope.nonce })).rejects.toThrow();
      await expect(handler(event, 'host', 'review', { ...change, draft: { name: 'Block', description: '', content: 'x'.repeat(1024 * 1024 + 1) } })).rejects.toThrow();
      expect(annexClient.reviewManagedParts).toHaveBeenCalledTimes(1);
      const otherSender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false });
      await handler({ sender: otherSender, senderFrame: otherSender.mainFrame }, 'host', 'read', target);
      expect(vi.mocked(annexClient.requestManagedParts).mock.calls[1][2].nonce).not.toBe(scope.nonce);
      otherSender.emit('destroyed'); sender.emit('destroyed');
      expect(scope.signal.aborted).toBe(true); expect(() => scope.current()).toThrow('agent_instructions_human_window_required');
      expect(sender.listenerCount('destroyed')).toBe(0); expect(sender.listenerCount('did-start-navigation')).toBe(0);
    } finally {
      sender.emit('destroyed'); vi.mocked(BrowserWindow.fromWebContents).mockImplementation(previous!);
    }
  });
  it('managed skill IPC captures a main-owned document witness across all four operations without accepting a caller nonce', async () => {
    const previous = vi.mocked(BrowserWindow.fromWebContents).getMockImplementation();
    const window = { isDestroyed: () => false }, sender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false });
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(window as never);
    const event = { sender, senderFrame: sender.mainFrame }, target = { projectId: 'p', agentId: 'a', partId: 'skill' };
    const change = { target, revision: 'a'.repeat(64), action: 'update', draft: { name: 'Block', description: '', content: { skillName: 'skill', files: [{ path: 'SKILL.md', content: 'Literal text' }] } }, readProof: 'b'.repeat(64) };
    const admission = { operation: 'a'.repeat(36), admission: 'c'.repeat(64) };
    const handler = handlers.get(IPC.ANNEX_CLIENT.MANAGED_SKILLS)!;
    try {
      for (const [action, raw] of [['read', target], ['review', change], ['submit', { target, ...admission }], ['status', { target, operation: admission.operation }]] as const) await handler(event, 'host', action, raw);
      const scope = vi.mocked(annexClient.requestManagedSkills).mock.calls[0][2];
      expect(scope.nonce).toMatch(/^[a-f0-9]{32}$/); expect(() => scope.current()).not.toThrow();
      expect(annexClient.reviewManagedSkills).toHaveBeenCalledExactlyOnceWith('host', change, scope);
      expect(annexClient.submitManagedSkills).toHaveBeenCalledExactlyOnceWith('host', target, admission, scope);
      expect(annexClient.requestManagedSkillsOutcome).toHaveBeenCalledExactlyOnceWith('host', target, admission.operation, scope);
      await expect(async () => handler({ ...event, senderFrame: {} }, 'host', 'read', target)).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
      await expect(handler(event, 'host', 'review', { ...change, nonce: scope.nonce })).rejects.toThrow();
      await expect(handler(event, 'host', 'review', { ...change, draft: { name: 'Block', description: '', content: { skillName: 'skill', files: [{ path: 'SKILL.md', content: 'x'.repeat(5 * 1024 * 1024 + 1) }] } } })).rejects.toThrow();
      expect(annexClient.reviewManagedSkills).toHaveBeenCalledTimes(1);
      const otherSender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false });
      await handler({ sender: otherSender, senderFrame: otherSender.mainFrame }, 'host', 'read', target);
      expect(vi.mocked(annexClient.requestManagedSkills).mock.calls[1][2].nonce).not.toBe(scope.nonce);
      otherSender.emit('destroyed'); sender.emit('destroyed');
      expect(scope.signal.aborted).toBe(true); expect(() => scope.current()).toThrow('agent_instructions_human_window_required');
      expect(sender.listenerCount('destroyed')).toBe(0); expect(sender.listenerCount('did-start-navigation')).toBe(0);
    } finally {
      sender.emit('destroyed'); vi.mocked(BrowserWindow.fromWebContents).mockImplementation(previous!);
    }
  });
  it('managed MCP IPC captures a main-owned document witness across all four operations without accepting a caller nonce', async () => {
    const previous = vi.mocked(BrowserWindow.fromWebContents).getMockImplementation();
    const window = { isDestroyed: () => false }, sender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false });
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(window as never);
    const event = { sender, senderFrame: sender.mainFrame }, target = { projectId: 'p', agentId: 'a', partId: 'mcp' };
    const change = { target, revision: 'a'.repeat(64), action: 'update', draft: { name: 'Block', description: '', content: { serverKey: 'human-mcp', transport: 'stdio', command: 'node' } }, readProof: 'b'.repeat(64) };
    const admission = { operation: 'a'.repeat(36), admission: 'c'.repeat(64) };
    const handler = handlers.get(IPC.ANNEX_CLIENT.MANAGED_MCPS)!;
    try {
      for (const [action, raw] of [['read', target], ['review', change], ['submit', { target, ...admission }], ['status', { target, operation: admission.operation }]] as const) await handler(event, 'host', action, raw);
      const scope = vi.mocked(annexClient.requestManagedMcps).mock.calls[0][2];
      expect(scope.nonce).toMatch(/^[a-f0-9]{32}$/); expect(() => scope.current()).not.toThrow();
      expect(annexClient.reviewManagedMcps).toHaveBeenCalledExactlyOnceWith('host', change, scope);
      expect(annexClient.submitManagedMcps).toHaveBeenCalledExactlyOnceWith('host', target, admission, scope);
      expect(annexClient.requestManagedMcpsOutcome).toHaveBeenCalledExactlyOnceWith('host', target, admission.operation, scope);
      await expect(async () => handler({ ...event, senderFrame: {} }, 'host', 'read', target)).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
      await expect(handler(event, 'host', 'review', { ...change, nonce: scope.nonce })).rejects.toThrow();
      await expect(handler(event, 'host', 'review', { ...change, draft: { name: 'Block', description: '', content: { serverKey: 'human-mcp', transport: 'stdio', command: 'node', env: { TOKEN: 'host-only values forbidden' } } } })).rejects.toThrow();
      expect(annexClient.reviewManagedMcps).toHaveBeenCalledTimes(1);
      const otherSender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false });
      await handler({ sender: otherSender, senderFrame: otherSender.mainFrame }, 'host', 'read', target);
      expect(vi.mocked(annexClient.requestManagedMcps).mock.calls[1][2].nonce).not.toBe(scope.nonce);
      otherSender.emit('destroyed'); sender.emit('destroyed');
      expect(scope.signal.aborted).toBe(true); expect(() => scope.current()).toThrow('agent_instructions_human_window_required');
      expect(sender.listenerCount('destroyed')).toBe(0); expect(sender.listenerCount('did-start-navigation')).toBe(0);
    } finally {
      sender.emit('destroyed'); vi.mocked(BrowserWindow.fromWebContents).mockImplementation(previous!);
    }
  });
  it.each(['did-start-navigation', 'destroyed'])('provider skills IPC refuses a late private read after %s and retires its document scope', async eventName => {
    const previous = vi.mocked(BrowserWindow.fromWebContents).getMockImplementation();
    let destroyed = false;
    const window = { isDestroyed: () => false }, sender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => destroyed });
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(window as never);
    const handler = handlers.get(IPC.ANNEX_CLIENT.AGENT_PROVIDER_SKILLS)!;
    let release!: () => void, original!: annexClient.InstructionDocumentScope;
    vi.mocked(annexClient.requestAgentProviderSkills).mockImplementationOnce(async (_host, _target, scope) => {
      original = scope; await new Promise<void>(resolve => { release = resolve; }); return { content: 'PRIVATE_LATE_INSTRUCTION_TEXT' } as never;
    });
    try {
      const pending = handler({ sender, senderFrame: sender.mainFrame }, 'host', 'read', { projectId: 'p', agentId: 'a', name: 'review' });
      const rejected = expect(pending).rejects.toThrow('agent_instructions_human_window_required');
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      sender.emit('did-start-navigation', {}, 'https://host/#hash', true, true);
      sender.emit('did-start-navigation', {}, 'https://host/frame', false, false);
      expect(original.signal.aborted).toBe(false);
      destroyed = eventName === 'destroyed'; sender.emit(eventName, {}, 'https://host/', false, true); expect(original.signal.aborted).toBe(true); release(); await rejected;
      expect(sender.listenerCount('destroyed')).toBe(0); expect(sender.listenerCount('did-start-navigation')).toBe(0);
      if (destroyed) await expect(async () => handler({ sender, senderFrame: sender.mainFrame }, 'host', 'read', { projectId: 'p', agentId: 'a', name: 'review' })).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
      else {
        await handler({ sender, senderFrame: sender.mainFrame }, 'host', 'read', { projectId: 'p', agentId: 'a', name: 'review' });
        expect(vi.mocked(annexClient.requestAgentProviderSkills).mock.calls[1][2].nonce).not.toBe(original.nonce);
      }
      expect(() => original.current()).toThrow();
    } finally {
      sender.emit('destroyed'); vi.mocked(BrowserWindow.fromWebContents).mockImplementation(previous!);
    }
  });
  it('provider MCP IPC distinguishes complete wire-envelope oversize from malformed requests without dispatch or private error text', async () => {
    const previous = vi.mocked(BrowserWindow.fromWebContents).getMockImplementation();
    const sender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false });
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue({ isDestroyed: () => false } as never);
    const handler = handlers.get(IPC.ANNEX_CLIENT.AGENT_PROVIDER_MCP)!, event = { sender, senderFrame: sender.mainFrame };
    const base = { target: { projectId: 'p', agentId: 'a' }, revision: 'a'.repeat(64), readProof: 'b'.repeat(64) };
    const literal = JSON.stringify({ mcpServers: { fixture: { command: 'PRIVATE_MCP_PROPOSAL' } } });
    const free = 256 * 1024 - Buffer.byteLength(JSON.stringify({ revision: base.revision, content: literal }));
    const exact = JSON.stringify({ mcpServers: { fixture: { command: 'PRIVATE_MCP_PROPOSAL' + 'x'.repeat(free) } } });
    try {
      for (const content of [exact + ' ', 'PRIVATE_MCP_PROPOSAL' + 'x'.repeat(256 * 1024), JSON.stringify({ mcpServers: { fixture: { command: 'PRIVATE_MCP_PROPOSAL' + '"'.repeat(90 * 1024) } } })]) {
        const error = await handler(event, 'host', 'review', { ...base, content }).catch(value => value);
        expect(error).toMatchObject({ message: 'agent_provider_mcp_too_large' }); expect(String(error)).not.toContain('PRIVATE_MCP_PROPOSAL');
      }
      expect(annexClient.reviewAgentProviderMcp).not.toHaveBeenCalled();
      for (const raw of [{ ...base, content: exact + ' ', revision: 'PRIVATE_INVALID_REVISION' }, { ...base, content: 1 }, { ...base, content: '\ud800' }, { ...base, content: exact + ' ', readProof: 'PRIVATE_BAD_PROOF' }, { ...base, content: exact + ' ', target: { projectId: 'p', agentId: '../PRIVATE_TARGET' } }]) {
        const error = await handler(event, 'host', 'review', raw).catch(value => value); expect(error).toMatchObject({ message: 'agent_provider_mcp_invalid' }); expect(String(error)).not.toContain('PRIVATE_');
      }
      expect(annexClient.reviewAgentProviderMcp).not.toHaveBeenCalled();
      await handler(event, 'host', 'review', { ...base, content: exact }); expect(annexClient.reviewAgentProviderMcp).toHaveBeenCalledOnce();
      expect(vi.mocked(annexClient.reviewAgentProviderMcp).mock.calls[0][1].content).toBe(exact);
    } finally { sender.emit('destroyed'); vi.mocked(BrowserWindow.fromWebContents).mockImplementation(previous!); }
  });
  it('launch catalog IPC is read-only and bound to the originating physical document', async () => {
    const previous = vi.mocked(BrowserWindow.fromWebContents).getMockImplementation();
    const sender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false });
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue({ isDestroyed: () => false } as never);
    const event = { sender, senderFrame: sender.mainFrame }, target = { projectId: 'p', agentId: 'a' };
    const handler = handlers.get(IPC.ANNEX_CLIENT.AGENT_LAUNCH_CATALOG)!;
    try {
      await handler(event, 'host', target);
      expect(annexClient.requestAgentLaunchCatalog).toHaveBeenCalledWith('host', target, expect.objectContaining({ current: expect.any(Function), signal: expect.any(AbortSignal) }));
      await expect(handler(event, 'host', { ...target, path: '/private' })).rejects.toThrow('agent_launch_catalog_invalid');
      const scope = vi.mocked(annexClient.requestAgentLaunchCatalog).mock.calls[0][2];
      sender.emit('destroyed'); expect(scope.signal.aborted).toBe(true); expect(() => scope.current()).toThrow();
    } finally { sender.emit('destroyed'); vi.mocked(BrowserWindow.fromWebContents).mockImplementation(previous!); }
  });
  it('provider MCP IPC captures a main-owned document witness across all four operations without accepting a caller nonce', async () => {
    const previous = vi.mocked(BrowserWindow.fromWebContents).getMockImplementation();
    const window = { isDestroyed: () => false }, sender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false });
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(window as never);
    const event = { sender, senderFrame: sender.mainFrame }, target = { projectId: 'p', agentId: 'a' };
    const change = { target, revision: 'a'.repeat(64), content: 'Human custom text', readProof: 'b'.repeat(64) };
    const admission = { operation: 'a'.repeat(36), admission: 'c'.repeat(64) };
    const handler = handlers.get(IPC.ANNEX_CLIENT.AGENT_PROVIDER_MCP)!;
    try {
      for (const [action, raw] of [['read', target], ['review', change], ['submit', { target, ...admission }], ['status', { target, operation: admission.operation }]] as const) await handler(event, 'host', action, raw);
      const scope = vi.mocked(annexClient.requestAgentProviderMcp).mock.calls[0][2];
      expect(scope.nonce).toMatch(/^[a-f0-9]{32}$/); expect(() => scope.current()).not.toThrow();
      expect(annexClient.reviewAgentProviderMcp).toHaveBeenCalledExactlyOnceWith('host', change, scope);
      expect(annexClient.submitAgentProviderMcp).toHaveBeenCalledExactlyOnceWith('host', target, admission, scope);
      expect(annexClient.requestAgentProviderMcpOutcome).toHaveBeenCalledExactlyOnceWith('host', target, admission.operation, scope);
      await expect(async () => handler({ ...event, senderFrame: {} }, 'host', 'read', target)).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
      await expect(handler(event, 'host', 'review', { ...change, nonce: scope.nonce })).rejects.toThrow();
      await expect(handler(event, 'host', 'review', { ...change, content: 'x'.repeat(256 * 1024 + 1) })).rejects.toThrow('agent_provider_mcp_too_large');
      expect(annexClient.reviewAgentProviderMcp).toHaveBeenCalledTimes(1);
      const otherSender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false });
      await handler({ sender: otherSender, senderFrame: otherSender.mainFrame }, 'host', 'read', target);
      expect(vi.mocked(annexClient.requestAgentProviderMcp).mock.calls[1][2].nonce).not.toBe(scope.nonce);
      otherSender.emit('destroyed'); sender.emit('destroyed');
      expect(scope.signal.aborted).toBe(true); expect(() => scope.current()).toThrow('agent_instructions_human_window_required');
      expect(sender.listenerCount('destroyed')).toBe(0); expect(sender.listenerCount('did-start-navigation')).toBe(0);
    } finally {
      sender.emit('destroyed'); vi.mocked(BrowserWindow.fromWebContents).mockImplementation(previous!);
    }
  });
  it.each(['did-start-navigation', 'destroyed'])('provider MCP IPC refuses a late private read after %s and retires its document scope', async eventName => {
    const previous = vi.mocked(BrowserWindow.fromWebContents).getMockImplementation();
    let destroyed = false;
    const window = { isDestroyed: () => false }, sender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => destroyed });
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(window as never);
    const handler = handlers.get(IPC.ANNEX_CLIENT.AGENT_PROVIDER_MCP)!;
    let release!: () => void, original!: annexClient.InstructionDocumentScope;
    vi.mocked(annexClient.requestAgentProviderMcp).mockImplementationOnce(async (_host, _target, scope) => {
      original = scope; await new Promise<void>(resolve => { release = resolve; }); return { content: 'PRIVATE_LATE_INSTRUCTION_TEXT' } as never;
    });
    try {
      const pending = handler({ sender, senderFrame: sender.mainFrame }, 'host', 'read', { projectId: 'p', agentId: 'a' });
      const rejected = expect(pending).rejects.toThrow('agent_instructions_human_window_required');
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      sender.emit('did-start-navigation', {}, 'https://host/#hash', true, true);
      sender.emit('did-start-navigation', {}, 'https://host/frame', false, false);
      expect(original.signal.aborted).toBe(false);
      destroyed = eventName === 'destroyed'; sender.emit(eventName, {}, 'https://host/', false, true); expect(original.signal.aborted).toBe(true); release(); await rejected;
      expect(sender.listenerCount('destroyed')).toBe(0); expect(sender.listenerCount('did-start-navigation')).toBe(0);
      if (destroyed) await expect(async () => handler({ sender, senderFrame: sender.mainFrame }, 'host', 'read', { projectId: 'p', agentId: 'a' })).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
      else {
        await handler({ sender, senderFrame: sender.mainFrame }, 'host', 'read', { projectId: 'p', agentId: 'a' });
        expect(vi.mocked(annexClient.requestAgentProviderMcp).mock.calls[1][2].nonce).not.toBe(original.nonce);
      }
      expect(() => original.current()).toThrow();
    } finally {
      sender.emit('destroyed'); vi.mocked(BrowserWindow.fromWebContents).mockImplementation(previous!);
    }
  });
  it('permission rules IPC distinguishes complete wire-envelope oversize from malformed requests without dispatch or private error text', async () => {
    const previous = vi.mocked(BrowserWindow.fromWebContents).getMockImplementation();
    const sender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false });
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue({ isDestroyed: () => false } as never);
    const handler = handlers.get(IPC.ANNEX_CLIENT.AGENT_PERMISSIONS)!, event = { sender, senderFrame: sender.mainFrame };
    const base = { target: { projectId: 'p', agentId: 'a' }, revision: 'a'.repeat(64), readProof: 'b'.repeat(64) };
    const literal = JSON.stringify({ mcpServers: { fixture: { command: 'PRIVATE_PERMISSIONS_PROPOSAL' } } });
    const free = 256 * 1024 - Buffer.byteLength(JSON.stringify({ revision: base.revision, content: literal }));
    const exact = JSON.stringify({ mcpServers: { fixture: { command: 'PRIVATE_PERMISSIONS_PROPOSAL' + 'x'.repeat(free) } } });
    try {
      for (const content of [exact + ' ', 'PRIVATE_PERMISSIONS_PROPOSAL' + 'x'.repeat(256 * 1024), JSON.stringify({ mcpServers: { fixture: { command: 'PRIVATE_PERMISSIONS_PROPOSAL' + '"'.repeat(90 * 1024) } } })]) {
        const error = await handler(event, 'host', 'review', { ...base, content }).catch(value => value);
        expect(error).toMatchObject({ message: 'agent_permissions_too_large' }); expect(String(error)).not.toContain('PRIVATE_PERMISSIONS_PROPOSAL');
      }
      expect(annexClient.reviewAgentPermissions).not.toHaveBeenCalled();
      for (const raw of [{ ...base, content: exact + ' ', revision: 'PRIVATE_INVALID_REVISION' }, { ...base, content: 1 }, { ...base, content: '\ud800' }, { ...base, content: exact + ' ', readProof: 'PRIVATE_BAD_PROOF' }, { ...base, content: exact + ' ', target: { projectId: 'p', agentId: '../PRIVATE_TARGET' } }]) {
        const error = await handler(event, 'host', 'review', raw).catch(value => value); expect(error).toMatchObject({ message: 'agent_permissions_invalid' }); expect(String(error)).not.toContain('PRIVATE_');
      }
      expect(annexClient.reviewAgentPermissions).not.toHaveBeenCalled();
      await handler(event, 'host', 'review', { ...base, content: exact }); expect(annexClient.reviewAgentPermissions).toHaveBeenCalledOnce();
      expect(vi.mocked(annexClient.reviewAgentPermissions).mock.calls[0][1].content).toBe(exact);
    } finally { sender.emit('destroyed'); vi.mocked(BrowserWindow.fromWebContents).mockImplementation(previous!); }
  });
  it('permission rules IPC captures a main-owned document witness across all four operations without accepting a caller nonce', async () => {
    const previous = vi.mocked(BrowserWindow.fromWebContents).getMockImplementation();
    const window = { isDestroyed: () => false }, sender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false });
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(window as never);
    const event = { sender, senderFrame: sender.mainFrame }, target = { projectId: 'p', agentId: 'a' };
    const change = { target, revision: 'a'.repeat(64), content: 'Human custom text', readProof: 'b'.repeat(64) };
    const admission = { operation: 'a'.repeat(36), admission: 'c'.repeat(64) };
    const handler = handlers.get(IPC.ANNEX_CLIENT.AGENT_PERMISSIONS)!;
    try {
      for (const [action, raw] of [['read', target], ['review', change], ['submit', { target, ...admission }], ['status', { target, operation: admission.operation }]] as const) await handler(event, 'host', action, raw);
      const scope = vi.mocked(annexClient.requestAgentPermissions).mock.calls[0][2];
      expect(scope.nonce).toMatch(/^[a-f0-9]{32}$/); expect(() => scope.current()).not.toThrow();
      expect(annexClient.reviewAgentPermissions).toHaveBeenCalledExactlyOnceWith('host', change, scope);
      expect(annexClient.submitAgentPermissions).toHaveBeenCalledExactlyOnceWith('host', target, admission, scope);
      expect(annexClient.requestAgentPermissionsOutcome).toHaveBeenCalledExactlyOnceWith('host', target, admission.operation, scope);
      await expect(async () => handler({ ...event, senderFrame: {} }, 'host', 'read', target)).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
      await expect(handler(event, 'host', 'review', { ...change, nonce: scope.nonce })).rejects.toThrow();
      await expect(handler(event, 'host', 'review', { ...change, content: 'x'.repeat(256 * 1024 + 1) })).rejects.toThrow('agent_permissions_too_large');
      expect(annexClient.reviewAgentPermissions).toHaveBeenCalledTimes(1);
      const otherSender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false });
      await handler({ sender: otherSender, senderFrame: otherSender.mainFrame }, 'host', 'read', target);
      expect(vi.mocked(annexClient.requestAgentPermissions).mock.calls[1][2].nonce).not.toBe(scope.nonce);
      otherSender.emit('destroyed'); sender.emit('destroyed');
      expect(scope.signal.aborted).toBe(true); expect(() => scope.current()).toThrow('agent_instructions_human_window_required');
      expect(sender.listenerCount('destroyed')).toBe(0); expect(sender.listenerCount('did-start-navigation')).toBe(0);
    } finally {
      sender.emit('destroyed'); vi.mocked(BrowserWindow.fromWebContents).mockImplementation(previous!);
    }
  });
  it.each(['did-start-navigation', 'destroyed'])('permission rules IPC refuses a late private read after %s and retires its document scope', async eventName => {
    const previous = vi.mocked(BrowserWindow.fromWebContents).getMockImplementation();
    let destroyed = false;
    const window = { isDestroyed: () => false }, sender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => destroyed });
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(window as never);
    const handler = handlers.get(IPC.ANNEX_CLIENT.AGENT_PERMISSIONS)!;
    let release!: () => void, original!: annexClient.InstructionDocumentScope;
    vi.mocked(annexClient.requestAgentPermissions).mockImplementationOnce(async (_host, _target, scope) => {
      original = scope; await new Promise<void>(resolve => { release = resolve; }); return { content: 'PRIVATE_LATE_INSTRUCTION_TEXT' } as never;
    });
    try {
      const pending = handler({ sender, senderFrame: sender.mainFrame }, 'host', 'read', { projectId: 'p', agentId: 'a' });
      const rejected = expect(pending).rejects.toThrow('agent_instructions_human_window_required');
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      sender.emit('did-start-navigation', {}, 'https://host/#hash', true, true);
      sender.emit('did-start-navigation', {}, 'https://host/frame', false, false);
      expect(original.signal.aborted).toBe(false);
      destroyed = eventName === 'destroyed'; sender.emit(eventName, {}, 'https://host/', false, true); expect(original.signal.aborted).toBe(true); release(); await rejected;
      expect(sender.listenerCount('destroyed')).toBe(0); expect(sender.listenerCount('did-start-navigation')).toBe(0);
      if (destroyed) await expect(async () => handler({ sender, senderFrame: sender.mainFrame }, 'host', 'read', { projectId: 'p', agentId: 'a' })).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
      else {
        await handler({ sender, senderFrame: sender.mainFrame }, 'host', 'read', { projectId: 'p', agentId: 'a' });
        expect(vi.mocked(annexClient.requestAgentPermissions).mock.calls[1][2].nonce).not.toBe(original.nonce);
      }
      expect(() => original.current()).toThrow();
    } finally {
      sender.emit('destroyed'); vi.mocked(BrowserWindow.fromWebContents).mockImplementation(previous!);
    }
  });

  it('registers and forwards the #4666 agent parity read IPC handlers behind the local human window gate', async () => {
    const frame = {};
    const event = { sender: { mainFrame: frame }, senderFrame: frame };
    const badEvent = { sender: { mainFrame: frame }, senderFrame: {} };

    await handlers.get(IPC.ANNEX_CLIENT.AGENT_LIST_HELPERS)!(event, 'host', 'p1', 'a1', true, true);
    expect(annexClient.requestAgentHelpers).toHaveBeenCalledWith('host', 'p1', 'a1', { recursive: true, includeDisposed: true });

    await handlers.get(IPC.ANNEX_CLIENT.AGENT_DISPOSE_CHECKS)!(event, 'host', 'p1', 'h1');
    expect(annexClient.requestAgentDisposeChecks).toHaveBeenCalledWith('host', 'p1', 'h1');

    await handlers.get(IPC.ANNEX_CLIENT.AGENT_DELETE_HELPERS_PREVIEW)!(event, 'host', 'p1', 'a1', 'dispose');
    expect(annexClient.requestAgentDeleteHelpersPreview).toHaveBeenCalledWith('host', 'p1', 'a1', 'dispose');

    await handlers.get(IPC.ANNEX_CLIENT.AGENT_HELPER_ACCESS)!(event, 'host', 'p1', 'a1', 'claude-code');
    expect(annexClient.requestAgentHelperAccess).toHaveBeenCalledWith('host', 'p1', 'a1', 'claude-code');

    await handlers.get(IPC.ANNEX_CLIENT.AGENT_GET_GRANTS)!(event, 'host', 'p1', 'a1');
    expect(annexClient.requestAgentGrants).toHaveBeenCalledWith('host', 'p1', 'a1');
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.AGENT_GET_GRANTS)!(badEvent, 'host', 'p1', 'a1')).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    await handlers.get(IPC.ANNEX_CLIENT.AGENT_GET_GRANT_TOOLS)!(event, 'host');
    expect(annexClient.requestAgentGrantTools).toHaveBeenCalledWith('host');

    await handlers.get(IPC.ANNEX_CLIENT.AGENT_BACKUP_INFO)!(event, 'host', 'p1');
    expect(annexClient.requestAgentBackupInfo).toHaveBeenCalledWith('host', 'p1');
  });

  it('registers and forwards the #4666 agent parity write IPC handlers behind the local main-frame human window gate', async () => {
    const frame = {};
    const event = { sender: { mainFrame: frame }, senderFrame: frame };
    const badEvent = { sender: { mainFrame: frame }, senderFrame: {} };

    await handlers.get(IPC.ANNEX_CLIENT.AGENT_REMOVE_DISPOSED)!(event, 'host', 'p1', 'h1');
    expect(annexClient.requestRemoveDisposed).toHaveBeenCalledWith('host', 'p1', 'h1');
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.AGENT_REMOVE_DISPOSED)!(badEvent, 'host', 'p1', 'h1')).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    await handlers.get(IPC.ANNEX_CLIENT.AGENT_REMOVE_DISPOSED_MANY)!(event, 'host', [{ projectId: 'p1', agentId: 'h1' }]);
    expect(annexClient.requestRemoveDisposedMany).toHaveBeenCalledWith('host', [{ projectId: 'p1', agentId: 'h1' }]);
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.AGENT_REMOVE_DISPOSED_MANY)!(badEvent, 'host', [])).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    await handlers.get(IPC.ANNEX_CLIENT.AGENT_TURN_OFF_ORCHESTRATION)!(event, 'host', 'p1', 'a1', 'dispose', true);
    expect(annexClient.requestTurnOffOrchestration).toHaveBeenCalledWith('host', 'p1', 'a1', 'dispose', true);
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.AGENT_TURN_OFF_ORCHESTRATION)!(badEvent, 'host', 'p1', 'a1', 'keep')).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    await handlers.get(IPC.ANNEX_CLIENT.AGENT_UPDATE_SESSION_NAME)!(event, 'host', 'p1', 'a1', 'sess-1', 'Name');
    expect(annexClient.requestUpdateSessionName).toHaveBeenCalledWith('host', 'p1', 'a1', 'sess-1', 'Name');
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.AGENT_UPDATE_SESSION_NAME)!(badEvent, 'host', 'p1', 'a1', 'sess-1', 'Name')).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    const grantChange = { action: 'agent.read', target: { kind: 'any' }, mode: 'allow' };
    await handlers.get(IPC.ANNEX_CLIENT.AGENT_SET_GRANT)!(event, 'host', 'p1', 'a1', grantChange);
    expect(annexClient.requestSetAgentGrant).toHaveBeenCalledWith('host', 'p1', 'a1', grantChange);
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.AGENT_SET_GRANT)!(badEvent, 'host', 'p1', 'a1', grantChange)).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    await handlers.get(IPC.ANNEX_CLIENT.AGENT_RESET_GRANTS)!(event, 'host', 'p1', 'a1');
    expect(annexClient.requestResetAgentGrants).toHaveBeenCalledWith('host', 'p1', 'a1');
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.AGENT_RESET_GRANTS)!(badEvent, 'host', 'p1', 'a1')).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    await handlers.get(IPC.ANNEX_CLIENT.AGENT_UNDO_GRANT_CHANGE)!(event, 'host', 'p1', 'a1', 'gh_1');
    expect(annexClient.requestUndoAgentGrantChange).toHaveBeenCalledWith('host', 'p1', 'a1', 'gh_1');
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.AGENT_UNDO_GRANT_CHANGE)!(badEvent, 'host', 'p1', 'a1', 'gh_1')).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    await handlers.get(IPC.ANNEX_CLIENT.AGENT_RESTORE_FROM_BACKUP)!(event, 'host', 'p1');
    expect(annexClient.requestRestoreFromBackup).toHaveBeenCalledWith('host', 'p1');
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.AGENT_RESTORE_FROM_BACKUP)!(badEvent, 'host', 'p1')).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
  });

  it('registers and forwards the #4140/#4674 app and logging parity IPC handlers with validation and human-window gate on write', async () => {
    const frame = {};
    const event = { sender: { mainFrame: frame }, senderFrame: frame };
    const badEvent = { sender: { mainFrame: frame }, senderFrame: {} };

    await handlers.get(IPC.ANNEX_CLIENT.APP_GET_LOGGING_SETTINGS)!(event, 'host');
    expect(annexClient.requestAppLoggingSettings).toHaveBeenCalledWith('host');

    const patch = { expectedRevision: 'a'.repeat(64), enabled: false };
    await handlers.get(IPC.ANNEX_CLIENT.APP_SAVE_LOGGING_SETTINGS)!(event, 'host', patch);
    expect(annexClient.requestSaveAppLoggingSettings).toHaveBeenCalledWith('host', patch);
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.APP_SAVE_LOGGING_SETTINGS)!(badEvent, 'host', patch)).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    await handlers.get(IPC.ANNEX_CLIENT.APP_GET_LOGGING_NAMESPACES)!(event, 'host');
    expect(annexClient.requestAppLoggingNamespaces).toHaveBeenCalledWith('host');

    await handlers.get(IPC.ANNEX_CLIENT.APP_GET_THEME)!(event, 'host');
    expect(annexClient.requestAppTheme).toHaveBeenCalledWith('host');

    await handlers.get(IPC.ANNEX_CLIENT.APP_GET_ORCHESTRATOR_SETTINGS)!(event, 'host');
    expect(annexClient.requestAppOrchestratorSettings).toHaveBeenCalledWith('host');

    await handlers.get(IPC.ANNEX_CLIENT.APP_GET_HEADLESS_SETTINGS)!(event, 'host');
    expect(annexClient.requestAppHeadlessSettings).toHaveBeenCalledWith('host');

    await handlers.get(IPC.ANNEX_CLIENT.APP_GET_ORCHESTRATION_SETTINGS)!(event, 'host');
    expect(annexClient.requestAppOrchestrationSettings).toHaveBeenCalledWith('host');

    await handlers.get(IPC.ANNEX_CLIENT.APP_GET_SESSION_SETTINGS)!(event, 'host');
    expect(annexClient.requestAppSessionSettings).toHaveBeenCalledWith('host');

    await handlers.get(IPC.ANNEX_CLIENT.APP_GET_EXPERIMENTAL_SETTINGS)!(event, 'host');
    expect(annexClient.requestAppExperimentalSettings).toHaveBeenCalledWith('host');

    await handlers.get(IPC.ANNEX_CLIENT.APP_GET_USAGE_SUMMARY)!(event, 'host', 1);
    expect(annexClient.requestAppUsageSummary).toHaveBeenCalledWith('host', 1);
    await handlers.get(IPC.ANNEX_CLIENT.APP_GET_USAGE_SUMMARY)!(event, 'host', 7, { refreshQuota: true });
    expect(annexClient.requestAppUsageSummary).toHaveBeenCalledWith('host', 7, { refreshQuota: true });
    expect(() => handlers.get(IPC.ANNEX_CLIENT.APP_GET_USAGE_SUMMARY)!(event, 'host', 3)).toThrow('days must be 1 or 7');

    await handlers.get(IPC.ANNEX_CLIENT.APP_GET_UPDATE_STATUS)!(event, 'host');
    expect(annexClient.requestAppUpdateStatus).toHaveBeenCalledWith('host');

    await handlers.get(IPC.ANNEX_CLIENT.MOBILE_READ)!(event, 'host', 'helper-routing', undefined, { refresh: true });
    expect(annexClient.requestMobileRead).toHaveBeenCalledWith('host', 'helper-routing', undefined, { refresh: true });

    const rev = 'a'.repeat(64);
    await handlers.get(IPC.ANNEX_CLIENT.APP_SAVE_THEME)!(event, 'host', { expectedRevision: rev, themeId: 'dracula' });
    expect(annexClient.requestSaveAppTheme).toHaveBeenCalledWith('host', { expectedRevision: rev, themeId: 'dracula' });
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.APP_SAVE_THEME)!(badEvent, 'host', { expectedRevision: rev, themeId: 'dracula' })).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    await handlers.get(IPC.ANNEX_CLIENT.APP_SAVE_ORCHESTRATOR_SETTINGS)!(event, 'host', { expectedRevision: rev, enabled: ['claude-code'] });
    expect(annexClient.requestSaveAppOrchestratorSettings).toHaveBeenCalledWith('host', { expectedRevision: rev, enabled: ['claude-code'] });
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.APP_SAVE_ORCHESTRATOR_SETTINGS)!(badEvent, 'host', { expectedRevision: rev, enabled: ['claude-code'] })).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    await handlers.get(IPC.ANNEX_CLIENT.APP_SET_ORCHESTRATOR_HOOK_SERVER)!(event, 'host', { expectedRevision: rev, orchestratorId: 'claude-code', enabled: false });
    expect(annexClient.requestSetAppOrchestratorHookServer).toHaveBeenCalledWith('host', { expectedRevision: rev, orchestratorId: 'claude-code', enabled: false });
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.APP_SET_ORCHESTRATOR_HOOK_SERVER)!(badEvent, 'host', { expectedRevision: rev, orchestratorId: 'claude-code', enabled: false })).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    await handlers.get(IPC.ANNEX_CLIENT.APP_SAVE_HEADLESS_SETTINGS)!(event, 'host', { expectedRevision: rev, defaultMode: 'interactive' });
    expect(annexClient.requestSaveAppHeadlessSettings).toHaveBeenCalledWith('host', { expectedRevision: rev, defaultMode: 'interactive' });
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.APP_SAVE_HEADLESS_SETTINGS)!(badEvent, 'host', { expectedRevision: rev, defaultMode: 'interactive' })).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    await handlers.get(IPC.ANNEX_CLIENT.APP_GET_DEFAULT_ACCESS)!(event, 'host');
    expect(annexClient.requestAppDefaultAccess).toHaveBeenCalledWith('host');

    await handlers.get(IPC.ANNEX_CLIENT.APP_SET_DEFAULT_ACCESS)!(event, 'host', { expectedRevision: rev, level: 'auto' });
    expect(annexClient.requestSetAppDefaultAccess).toHaveBeenCalledWith('host', { expectedRevision: rev, level: 'auto' });
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.APP_SET_DEFAULT_ACCESS)!(badEvent, 'host', { expectedRevision: rev, level: 'auto' })).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    await handlers.get(IPC.ANNEX_CLIENT.APP_SAVE_ORCHESTRATION_SETTINGS)!(event, 'host', { expectedRevision: rev, globalHelperCap: 6 });
    expect(annexClient.requestSaveAppOrchestrationSettings).toHaveBeenCalledWith('host', { expectedRevision: rev, globalHelperCap: 6 });
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.APP_SAVE_ORCHESTRATION_SETTINGS)!(badEvent, 'host', { expectedRevision: rev, globalHelperCap: 6 })).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    await handlers.get(IPC.ANNEX_CLIENT.APP_SAVE_SESSION_SETTINGS)!(event, 'host', { expectedRevision: rev, promptForName: true });
    expect(annexClient.requestSaveAppSessionSettings).toHaveBeenCalledWith('host', { expectedRevision: rev, promptForName: true });
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.APP_SAVE_SESSION_SETTINGS)!(badEvent, 'host', { expectedRevision: rev, promptForName: true })).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    await handlers.get(IPC.ANNEX_CLIENT.APP_GET_FEEDBACK_STATUS)!(event, 'host');
    expect(annexClient.requestAppFeedbackStatus).toHaveBeenCalledWith('host');

    const placeholderInvite = 'A'.repeat(43);
    await handlers.get(IPC.ANNEX_CLIENT.APP_CONNECT_FEEDBACK)!(event, 'host', placeholderInvite);
    expect(annexClient.requestConnectAppFeedback).toHaveBeenCalledWith('host', placeholderInvite);
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.APP_CONNECT_FEEDBACK)!(badEvent, 'host', placeholderInvite)).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
    expect(() => handlers.get(IPC.ANNEX_CLIENT.APP_CONNECT_FEEDBACK)!(event, 'host', 'x'.repeat(257))).toThrow();

    await handlers.get(IPC.ANNEX_CLIENT.APP_DISCONNECT_FEEDBACK)!(event, 'host');
    expect(annexClient.requestDisconnectAppFeedback).toHaveBeenCalledWith('host');
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.APP_DISCONNECT_FEEDBACK)!(badEvent, 'host')).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    const tok = 'r'.repeat(64);
    await handlers.get(IPC.ANNEX_CLIENT.APP_RELEASE_HELD_FEEDBACK)!(event, 'host', tok);
    expect(annexClient.requestReleaseHeldAppFeedback).toHaveBeenCalledWith('host', tok);
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.APP_RELEASE_HELD_FEEDBACK)!(badEvent, 'host', tok)).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
    expect(() => handlers.get(IPC.ANNEX_CLIENT.APP_RELEASE_HELD_FEEDBACK)!(event, 'host', 'x'.repeat(129))).toThrow();

    await handlers.get(IPC.ANNEX_CLIENT.APP_CLEAR_HELD_FEEDBACK)!(event, 'host', tok);
    expect(annexClient.requestClearHeldAppFeedback).toHaveBeenCalledWith('host', tok);
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.APP_CLEAR_HELD_FEEDBACK)!(badEvent, 'host', tok)).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
    expect(() => handlers.get(IPC.ANNEX_CLIENT.APP_CLEAR_HELD_FEEDBACK)!(event, 'host', 'x'.repeat(129))).toThrow();

    // Remote telemetry settings & backfill parity handlers (#4665)
    const placeholderCs = 'InstrumentationKey=00000000-0000-4000-8000-000000000000;IngestionEndpoint=https://example.applicationinsights.azure.com/';
    const otlpInput = { endpoint: 'https://collector.example.test', headers: [{ name: 'x-placeholder', value: 'PLACEHOLDER' }] };

    await handlers.get(IPC.ANNEX_CLIENT.APP_GET_TELEMETRY_STATUS)!(event, 'host');
    expect(annexClient.requestAppTelemetryStatus).toHaveBeenCalledExactlyOnceWith('host');

    await handlers.get(IPC.ANNEX_CLIENT.APP_SAVE_TELEMETRY_AZURE)!(event, 'host', placeholderCs);
    expect(annexClient.requestAppTelemetrySaveAzure).toHaveBeenLastCalledWith('host', placeholderCs);
    await handlers.get(IPC.ANNEX_CLIENT.APP_SAVE_TELEMETRY_AZURE)!(event, 'host', placeholderCs, { host: 'example.applicationinsights.azure.com' });
    expect(annexClient.requestAppTelemetrySaveAzure).toHaveBeenLastCalledWith('host', placeholderCs, { host: 'example.applicationinsights.azure.com' });
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.APP_SAVE_TELEMETRY_AZURE)!(badEvent, 'host', placeholderCs)).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
    expect(() => handlers.get(IPC.ANNEX_CLIENT.APP_SAVE_TELEMETRY_AZURE)!(event, 'host', placeholderCs, { consent: true })).toThrow();

    await handlers.get(IPC.ANNEX_CLIENT.APP_CLEAR_TELEMETRY_AZURE)!(event, 'host');
    expect(annexClient.requestAppTelemetryClearAzure).toHaveBeenCalledExactlyOnceWith('host');
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.APP_CLEAR_TELEMETRY_AZURE)!(badEvent, 'host')).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    await handlers.get(IPC.ANNEX_CLIENT.APP_SAVE_TELEMETRY_OTLP)!(event, 'host', otlpInput);
    expect(annexClient.requestAppTelemetrySaveOtlp).toHaveBeenLastCalledWith('host', otlpInput);
    await handlers.get(IPC.ANNEX_CLIENT.APP_SAVE_TELEMETRY_OTLP)!(event, 'host', otlpInput, { weakStorage: true });
    expect(annexClient.requestAppTelemetrySaveOtlp).toHaveBeenLastCalledWith('host', otlpInput, { weakStorage: true });
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.APP_SAVE_TELEMETRY_OTLP)!(badEvent, 'host', otlpInput)).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
    expect(() => handlers.get(IPC.ANNEX_CLIENT.APP_SAVE_TELEMETRY_OTLP)!(event, 'host', { endpoint: 'https://collector.example.test', headers: [{ name: 'x-a' }] })).toThrow();

    await handlers.get(IPC.ANNEX_CLIENT.APP_CLEAR_TELEMETRY_OTLP)!(event, 'host');
    expect(annexClient.requestAppTelemetryClearOtlp).toHaveBeenCalledExactlyOnceWith('host');
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.APP_CLEAR_TELEMETRY_OTLP)!(badEvent, 'host')).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    await handlers.get(IPC.ANNEX_CLIENT.APP_GET_TELEMETRY_BACKFILL_OFFER)!(event, 'host', 'azure');
    expect(annexClient.requestAppTelemetryBackfillOffer).toHaveBeenCalledExactlyOnceWith('host', 'azure');

    await handlers.get(IPC.ANNEX_CLIENT.APP_GET_TELEMETRY_BACKFILL_STATUS)!(event, 'host', 'azure');
    expect(annexClient.requestAppTelemetryBackfillStatus).toHaveBeenCalledExactlyOnceWith('host', 'azure');

    await handlers.get(IPC.ANNEX_CLIENT.APP_START_TELEMETRY_BACKFILL)!(event, 'host', 'azure', 7);
    expect(annexClient.requestAppTelemetryBackfillStart).toHaveBeenCalledExactlyOnceWith('host', 'azure', 7);
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.APP_START_TELEMETRY_BACKFILL)!(badEvent, 'host', 'azure', 7)).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
    expect(() => handlers.get(IPC.ANNEX_CLIENT.APP_START_TELEMETRY_BACKFILL)!(event, 'host', 'azure', 99)).toThrow();
    expect(() => handlers.get(IPC.ANNEX_CLIENT.APP_START_TELEMETRY_BACKFILL)!(event, 'host', 'azure')).toThrow();

    await handlers.get(IPC.ANNEX_CLIENT.APP_CANCEL_TELEMETRY_BACKFILL)!(event, 'host', 'azure');
    expect(annexClient.requestAppTelemetryBackfillCancel).toHaveBeenCalledExactlyOnceWith('host', 'azure');
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.APP_CANCEL_TELEMETRY_BACKFILL)!(badEvent, 'host', 'azure')).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    await handlers.get(IPC.ANNEX_CLIENT.APP_DISMISS_TELEMETRY_BACKFILL)!(event, 'host', 'azure');
    expect(annexClient.requestAppTelemetryBackfillDismiss).toHaveBeenCalledExactlyOnceWith('host', 'azure');
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.APP_DISMISS_TELEMETRY_BACKFILL)!(badEvent, 'host', 'azure')).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
  });

  it('registers and forwards the #4676 Annex settings and network-member parity IPC handlers with human-window gate on rename', async () => {
    const frame = {};
    const event = { sender: { mainFrame: frame }, senderFrame: frame };
    const badEvent = { sender: { mainFrame: frame }, senderFrame: {} };

    await handlers.get(IPC.ANNEX_CLIENT.ANNEX_GET_SETTINGS)!(event, 'host');
    expect(annexClient.requestAnnexSettings).toHaveBeenCalledWith('host');

    await handlers.get(IPC.ANNEX_CLIENT.ANNEX_LIST_NETWORK_MEMBERS)!(event, 'host');
    expect(annexClient.requestAnnexNetworkMembers).toHaveBeenCalledWith('host');

    await handlers.get(IPC.ANNEX_CLIENT.ANNEX_RENAME_DEVICE)!(event, 'host', 'aa:bb:cc', 'Studio Pro');
    expect(annexClient.requestRenameAnnexDevice).toHaveBeenCalledWith('host', 'aa:bb:cc', 'Studio Pro');
    await expect(
      async () => handlers.get(IPC.ANNEX_CLIENT.ANNEX_RENAME_DEVICE)!(badEvent, 'host', 'aa:bb:cc', 'Studio Pro'),
    ).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
  });

  it('registers and forwards the #4662 PR 1 managed library & template write IPC handlers behind the human-window gate', async () => {
    const { BrowserWindow } = await import('electron');
    const frame = {};
    const event = { sender: { mainFrame: frame }, senderFrame: frame };
    const subFrameEvent = { sender: { mainFrame: frame }, senderFrame: {} };

    const createInput = { name: 'Guide', description: 'Desc', content: { kind: 'block' as const, content: 'hello' } };
    await handlers.get(IPC.ANNEX_CLIENT.MANAGED_CREATE_PART)!(event, 'host', createInput);
    expect(annexClient.requestCreateManagedPart).toHaveBeenCalledExactlyOnceWith('host', createInput);
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.MANAGED_CREATE_PART)!(subFrameEvent, 'host', createInput))
      .rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    const updateInput = { expectedRevision: 1, name: 'Guide 2' };
    await handlers.get(IPC.ANNEX_CLIENT.MANAGED_UPDATE_PART)!(event, 'host', 'part-1', updateInput);
    expect(annexClient.requestUpdateManagedPart).toHaveBeenCalledExactlyOnceWith('host', 'part-1', updateInput);
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.MANAGED_UPDATE_PART)!(subFrameEvent, 'host', 'part-1', updateInput))
      .rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    await handlers.get(IPC.ANNEX_CLIENT.MANAGED_FORK_PART)!(event, 'host', 'part-1');
    expect(annexClient.requestForkManagedPart).toHaveBeenLastCalledWith('host', 'part-1');
    const forkInput = { name: 'Forked', agent: { projectId: 'p1', agentId: 'a1' } };
    await handlers.get(IPC.ANNEX_CLIENT.MANAGED_FORK_PART)!(event, 'host', 'part-1', forkInput);
    expect(annexClient.requestForkManagedPart).toHaveBeenLastCalledWith('host', 'part-1', forkInput);
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.MANAGED_FORK_PART)!(subFrameEvent, 'host', 'part-1', forkInput))
      .rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    const deleteInput = { expectedRevision: 2, mode: 'remove' as const };
    await handlers.get(IPC.ANNEX_CLIENT.MANAGED_DELETE_PART)!(event, 'host', 'part-1', deleteInput);
    expect(annexClient.requestDeleteManagedPart).toHaveBeenCalledExactlyOnceWith('host', 'part-1', deleteInput);
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.MANAGED_DELETE_PART)!(subFrameEvent, 'host', 'part-1', deleteInput))
      .rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    const restoreInput = { revision: 1, expectedRevision: 2 };
    await handlers.get(IPC.ANNEX_CLIENT.MANAGED_RESTORE_PART_REVISION)!(event, 'host', 'part-1', restoreInput);
    expect(annexClient.requestRestoreManagedPartRevision).toHaveBeenCalledExactlyOnceWith('host', 'part-1', restoreInput);
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.MANAGED_RESTORE_PART_REVISION)!(subFrameEvent, 'host', 'part-1', restoreInput))
      .rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    await handlers.get(IPC.ANNEX_CLIENT.MANAGED_DELETE_TEMPLATE)!(event, 'host', 'tmpl-1');
    expect(annexClient.requestDeleteManagedTemplate).toHaveBeenCalledExactlyOnceWith('host', 'tmpl-1');
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.MANAGED_DELETE_TEMPLATE)!(subFrameEvent, 'host', 'tmpl-1'))
      .rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    const fromAgentInput = { name: 'Saved Template', description: 'From agent' };
    await handlers.get(IPC.ANNEX_CLIENT.MANAGED_TEMPLATE_FROM_AGENT)!(event, 'host', 'p1', 'a1', fromAgentInput);
    expect(annexClient.requestCreateTemplateFromAgent).toHaveBeenCalledExactlyOnceWith('host', 'p1', 'a1', fromAgentInput);
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.MANAGED_TEMPLATE_FROM_AGENT)!(subFrameEvent, 'host', 'p1', 'a1', fromAgentInput))
      .rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    // Also verify refusal when sender has no owning BrowserWindow
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValueOnce(null);
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.MANAGED_DELETE_PART)!(event, 'host', 'part-1', deleteInput))
      .rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
  });

  it('registers and forwards the #4662 PR 2 managed agent creation, switching, settings and cleanup IPC handlers behind the human-window gate', async () => {
    const { BrowserWindow } = await import('electron');
    const frame = {};
    const event = { sender: { mainFrame: frame }, senderFrame: frame };
    const subFrameEvent = { sender: { mainFrame: frame }, senderFrame: {} };

    const createAgentInput = {
      name: 'Nova',
      color: 'cyan',
      creationRequestId: 'req-123',
      settings: {
        access: 'auto' as const,
        grants: [{ action: 'agent.read' as const, target: { kind: 'project' as const, project: 'own' as const }, mode: 'allow' as const }],
      },
    };
    await handlers.get(IPC.ANNEX_CLIENT.MANAGED_CREATE_AGENT)!(event, 'host', 'p1', createAgentInput);
    expect(annexClient.requestCreateManagedAgent).toHaveBeenCalledExactlyOnceWith('host', 'p1', createAgentInput);
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.MANAGED_CREATE_AGENT)!(subFrameEvent, 'host', 'p1', createAgentInput))
      .rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    const convertInput = { keep: false, templateId: 'tmpl-1' };
    await handlers.get(IPC.ANNEX_CLIENT.MANAGED_CONVERT_AGENT)!(event, 'host', 'p1', 'a1', convertInput);
    expect(annexClient.requestConvertAgentToManaged).toHaveBeenCalledExactlyOnceWith('host', 'p1', 'a1', convertInput);
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.MANAGED_CONVERT_AGENT)!(subFrameEvent, 'host', 'p1', 'a1', convertInput))
      .rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    const unmanageInput = { token: 'tok-1', restoreInstructions: false, restoreMcp: false };
    await handlers.get(IPC.ANNEX_CLIENT.MANAGED_UNMANAGE_AGENT)!(event, 'host', 'p1', 'a1', unmanageInput);
    expect(annexClient.requestUnmanageAgent).toHaveBeenCalledExactlyOnceWith('host', 'p1', 'a1', unmanageInput);
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.MANAGED_UNMANAGE_AGENT)!(subFrameEvent, 'host', 'p1', 'a1', unmanageInput))
      .rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    const applyInput = { settings: { model: null, effort: null, access: 'ask' as const } };
    await handlers.get(IPC.ANNEX_CLIENT.MANAGED_APPLY_SETTINGS)!(event, 'host', 'p1', 'a1', applyInput);
    expect(annexClient.requestApplyManagedSettings).toHaveBeenCalledExactlyOnceWith('host', 'p1', 'a1', applyInput);
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.MANAGED_APPLY_SETTINGS)!(subFrameEvent, 'host', 'p1', 'a1', applyInput))
      .rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    const featuresInput = { on: false };
    await handlers.get(IPC.ANNEX_CLIENT.MANAGED_SET_CLUBHOUSE_FEATURES)!(event, 'host', 'p1', 'a1', featuresInput);
    expect(annexClient.requestSetClubhouseFeatures).toHaveBeenCalledExactlyOnceWith('host', 'p1', 'a1', featuresInput);
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.MANAGED_SET_CLUBHOUSE_FEATURES)!(subFrameEvent, 'host', 'p1', 'a1', featuresInput))
      .rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    const removeCopiesInput = { id: 'b1', expectedRevision: 2, expectedRemoved: 1 };
    await handlers.get(IPC.ANNEX_CLIENT.MANAGED_REMOVE_PERSONA_COPIES)!(event, 'host', 'p1', 'a1', removeCopiesInput);
    expect(annexClient.requestRemovePersonaCopies).toHaveBeenCalledExactlyOnceWith('host', 'p1', 'a1', removeCopiesInput);
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.MANAGED_REMOVE_PERSONA_COPIES)!(subFrameEvent, 'host', 'p1', 'a1', removeCopiesInput))
      .rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    vi.mocked(BrowserWindow.fromWebContents).mockReturnValueOnce(null);
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.MANAGED_CREATE_AGENT)!(event, 'host', 'p1', createAgentInput))
      .rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
  });

  it('registers and forwards the #4662 PR 3 repository part & template review/import IPC handlers behind the human-window gate without defaulting approvePermissions', async () => {
    const { BrowserWindow } = await import('electron');
    const frame = {};
    const event = { sender: { mainFrame: frame }, senderFrame: frame };
    const subFrameEvent = { sender: { mainFrame: frame }, senderFrame: {} };

    const reviewPartInput = { key: 'block:guide' };
    await handlers.get(IPC.ANNEX_CLIENT.MANAGED_REVIEW_PROJECT_PART)!(event, 'host', 'p1', reviewPartInput);
    expect(annexClient.requestReviewProjectPart).toHaveBeenCalledExactlyOnceWith('host', 'p1', reviewPartInput);
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.MANAGED_REVIEW_PROJECT_PART)!(subFrameEvent, 'host', 'p1', reviewPartInput))
      .rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    const addPartInput = { key: 'block:guide', hash: 'h1', choice: { mode: 'copy' as const, name: 'Guide' } };
    await handlers.get(IPC.ANNEX_CLIENT.MANAGED_ADD_PROJECT_PART)!(event, 'host', 'p1', addPartInput);
    expect(annexClient.requestAddProjectPart).toHaveBeenCalledExactlyOnceWith('host', 'p1', addPartInput);
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.MANAGED_ADD_PROJECT_PART)!(subFrameEvent, 'host', 'p1', addPartInput))
      .rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    const updatePartInput = { expectedRevision: 1, hash: 'h2' };
    await handlers.get(IPC.ANNEX_CLIENT.MANAGED_UPDATE_PROJECT_PART)!(event, 'host', 'p1', 'part-1', updatePartInput);
    expect(annexClient.requestUpdateProjectPart).toHaveBeenCalledExactlyOnceWith('host', 'p1', 'part-1', updatePartInput);
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.MANAGED_UPDATE_PROJECT_PART)!(subFrameEvent, 'host', 'p1', 'part-1', updatePartInput))
      .rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    const keepPartInput = { hash: 'h2' };
    await handlers.get(IPC.ANNEX_CLIENT.MANAGED_KEEP_PROJECT_PART)!(event, 'host', 'p1', 'part-1', keepPartInput);
    expect(annexClient.requestKeepProjectPart).toHaveBeenCalledExactlyOnceWith('host', 'p1', 'part-1', keepPartInput);
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.MANAGED_KEEP_PROJECT_PART)!(subFrameEvent, 'host', 'p1', 'part-1', keepPartInput))
      .rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    // Review template: exact pass-through of both false and true, and missing approvePermissions is refused (never defaulted to true)
    const reviewTplFalse = { key: 'starter', approvePermissions: false };
    await handlers.get(IPC.ANNEX_CLIENT.MANAGED_REVIEW_PROJECT_TEMPLATE)!(event, 'host', 'p1', reviewTplFalse);
    expect(annexClient.requestReviewProjectTemplate).toHaveBeenLastCalledWith('host', 'p1', reviewTplFalse);
    const reviewTplTrue = { key: 'starter', approvePermissions: true };
    await handlers.get(IPC.ANNEX_CLIENT.MANAGED_REVIEW_PROJECT_TEMPLATE)!(event, 'host', 'p1', reviewTplTrue);
    expect(annexClient.requestReviewProjectTemplate).toHaveBeenLastCalledWith('host', 'p1', reviewTplTrue);
    expect(() => handlers.get(IPC.ANNEX_CLIENT.MANAGED_REVIEW_PROJECT_TEMPLATE)!(event, 'host', 'p1', { key: 'starter' }))
      .toThrow('approvePermissions must be a boolean');
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.MANAGED_REVIEW_PROJECT_TEMPLATE)!(subFrameEvent, 'host', 'p1', reviewTplFalse))
      .rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    // Add template: exact pass-through of both false and true, missing choice.approvePermissions refused
    const addTplFalse = { key: 'starter', hash: 'h2', choice: { name: 'Starter', approvePermissions: false } };
    await handlers.get(IPC.ANNEX_CLIENT.MANAGED_ADD_PROJECT_TEMPLATE)!(event, 'host', 'p1', addTplFalse);
    expect(annexClient.requestAddProjectTemplate).toHaveBeenLastCalledWith('host', 'p1', addTplFalse);
    const addTplTrue = { key: 'starter', hash: 'h2', choice: { name: 'Starter', approvePermissions: true } };
    await handlers.get(IPC.ANNEX_CLIENT.MANAGED_ADD_PROJECT_TEMPLATE)!(event, 'host', 'p1', addTplTrue);
    expect(annexClient.requestAddProjectTemplate).toHaveBeenLastCalledWith('host', 'p1', addTplTrue);
    expect(() => handlers.get(IPC.ANNEX_CLIENT.MANAGED_ADD_PROJECT_TEMPLATE)!(event, 'host', 'p1', { key: 'starter', hash: 'h2', choice: { name: 'Starter' } }))
      .toThrow('choice.approvePermissions must be a boolean');
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.MANAGED_ADD_PROJECT_TEMPLATE)!(subFrameEvent, 'host', 'p1', addTplTrue))
      .rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    // Update template: exact pass-through, missing choice.approvePermissions refused
    const updateTplInput = { hash: 'h3', choice: { approvePermissions: false, targets: [{ projectId: 'p1', agentId: 'a1' }] } };
    await handlers.get(IPC.ANNEX_CLIENT.MANAGED_UPDATE_PROJECT_TEMPLATE)!(event, 'host', 'p1', 'tmpl-1', updateTplInput);
    expect(annexClient.requestUpdateProjectTemplate).toHaveBeenCalledExactlyOnceWith('host', 'p1', 'tmpl-1', updateTplInput);
    expect(() => handlers.get(IPC.ANNEX_CLIENT.MANAGED_UPDATE_PROJECT_TEMPLATE)!(event, 'host', 'p1', 'tmpl-1', { hash: 'h3', choice: { targets: [] } }))
      .toThrow('choice.approvePermissions must be a boolean');
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.MANAGED_UPDATE_PROJECT_TEMPLATE)!(subFrameEvent, 'host', 'p1', 'tmpl-1', updateTplInput))
      .rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    const keepTplInput = { hash: 'h3' };
    await handlers.get(IPC.ANNEX_CLIENT.MANAGED_KEEP_PROJECT_TEMPLATE)!(event, 'host', 'p1', 'tmpl-1', keepTplInput);
    expect(annexClient.requestKeepProjectTemplate).toHaveBeenCalledExactlyOnceWith('host', 'p1', 'tmpl-1', keepTplInput);
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.MANAGED_KEEP_PROJECT_TEMPLATE)!(subFrameEvent, 'host', 'p1', 'tmpl-1', keepTplInput))
      .rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    vi.mocked(BrowserWindow.fromWebContents).mockReturnValueOnce(null);
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.MANAGED_ADD_PROJECT_TEMPLATE)!(event, 'host', 'p1', addTplTrue))
      .rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
  });

  it('registers #4675 project parity handlers behind assertParityHumanWindow with no default confirm', async () => {
    const mainFrame = { id: 1 };
    const event = { sender: { mainFrame }, senderFrame: mainFrame };
    const subFrameEvent = { sender: { mainFrame }, senderFrame: { id: 2 } };
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue({} as never);

    await handlers.get(IPC.ANNEX_CLIENT.PROJECT_CLUBHOUSE_FILES)!(event, 'host', 'p1');
    expect(annexClient.requestProjectClubhouseFiles).toHaveBeenCalledExactlyOnceWith('host', 'p1');

    const wrapper = { binary: 'wrap', separator: '--', orchestratorMap: {} };
    await handlers.get(IPC.ANNEX_CLIENT.PROJECT_WRITE_LAUNCH_WRAPPER)!(event, 'host', 'p1', wrapper);
    expect(annexClient.requestProjectWriteLaunchWrapper).toHaveBeenLastCalledWith('host', 'p1', wrapper);
    await handlers.get(IPC.ANNEX_CLIENT.PROJECT_WRITE_LAUNCH_WRAPPER)!(event, 'host', 'p1');
    expect(annexClient.requestProjectWriteLaunchWrapper).toHaveBeenLastCalledWith('host', 'p1', null);
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.PROJECT_WRITE_LAUNCH_WRAPPER)!(subFrameEvent, 'host', 'p1', wrapper))
      .rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    const catalog = [{ id: 'ado', name: 'ADO', description: '' }];
    await handlers.get(IPC.ANNEX_CLIENT.PROJECT_WRITE_MCP_CATALOG)!(event, 'host', 'p1', catalog);
    expect(annexClient.requestProjectWriteMcpCatalog).toHaveBeenCalledExactlyOnceWith('host', 'p1', catalog);
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.PROJECT_WRITE_MCP_CATALOG)!(subFrameEvent, 'host', 'p1', catalog))
      .rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    await handlers.get(IPC.ANNEX_CLIENT.PROJECT_WRITE_DEFAULT_MCPS)!(event, 'host', 'p1', ['ado']);
    expect(annexClient.requestProjectWriteDefaultMcps).toHaveBeenCalledExactlyOnceWith('host', 'p1', ['ado']);
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.PROJECT_WRITE_DEFAULT_MCPS)!(subFrameEvent, 'host', 'p1', ['ado']))
      .rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    const linkOp = { type: 'link', a: 'p1', b: 'p2' };
    await handlers.get(IPC.ANNEX_CLIENT.PROJECT_LINKS_APPLY)!(event, 'host', linkOp);
    expect(annexClient.requestProjectLinksApply).toHaveBeenCalledExactlyOnceWith('host', linkOp);
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.PROJECT_LINKS_APPLY)!(subFrameEvent, 'host', linkOp))
      .rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    await handlers.get(IPC.ANNEX_CLIENT.PROJECT_RESET)!(event, 'host', 'p1', 'Alpha');
    expect(annexClient.requestProjectReset).toHaveBeenCalledExactlyOnceWith('host', 'p1', 'Alpha');
    expect(() => handlers.get(IPC.ANNEX_CLIENT.PROJECT_RESET)!(event, 'host', 'p1', ''))
      .toThrow('arg3 must be at least 1 character');
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.PROJECT_RESET)!(subFrameEvent, 'host', 'p1', 'Alpha'))
      .rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    await handlers.get(IPC.ANNEX_CLIENT.PROJECT_IMPORT_RETIRE_REVIEW)!(event, 'host', 'dispatcher', 'imp-1', '/p');
    expect(annexClient.requestProjectImportRetireReview).toHaveBeenCalledExactlyOnceWith('host', 'dispatcher', 'imp-1', '/p');
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.PROJECT_IMPORT_RETIRE_REVIEW)!(subFrameEvent, 'host', 'dispatcher', 'imp-1', '/p'))
      .rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    await handlers.get(IPC.ANNEX_CLIENT.PROJECT_IMPORT_RETIRE)!(event, 'host', 'rev-1');
    expect(annexClient.requestProjectImportRetire).toHaveBeenCalledExactlyOnceWith('host', 'rev-1');
    expect(() => handlers.get(IPC.ANNEX_CLIENT.PROJECT_IMPORT_RETIRE)!(event, 'host', ''))
      .toThrow('arg2 must be at least 1 character');
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.PROJECT_IMPORT_RETIRE)!(subFrameEvent, 'host', 'rev-1'))
      .rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    vi.mocked(BrowserWindow.fromWebContents).mockReturnValueOnce(null);
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.PROJECT_RESET)!(event, 'host', 'p1', 'Alpha'))
      .rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
  });

  it('registers the 6 #4677 group-project parity handlers gated by assertParityHumanWindow with local shapes and no default confirm', async () => {
    const REMOTE_FP = 'aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99';
    const membership = { groupProjectId: 'gp_1', managed: true, autoJoin: false, members: [], excluded: [] };
    const hosts = [{ machine: null, name: 'This computer', state: 'online' as const }];
    const outcome = { requestId: 'rc_1', host: REMOTE_FP, hostName: 'Studio', status: 'created' as const, groupProjectId: 'gp_remote', project: null };
    vi.mocked(annexClient.requestGroupParityAddMember).mockResolvedValue({ membership });
    vi.mocked(annexClient.requestGroupParityExcludeMember).mockResolvedValue({ membership });
    vi.mocked(annexClient.requestGroupParityConfirmUnlinkedMembers).mockResolvedValue({ membership });
    vi.mocked(annexClient.requestGroupParitySetAutomaticMembership).mockResolvedValue({ membership });
    vi.mocked(annexClient.requestGroupParityCreateHosts).mockResolvedValue({ hosts });
    vi.mocked(annexClient.requestGroupParityCreateOnHost).mockResolvedValue({ outcome });

    const mainFrame = { id: 1 };
    const event = { sender: { mainFrame }, senderFrame: mainFrame } as unknown as Electron.IpcMainInvokeEvent;
    const subFrameEvent = { sender: { mainFrame }, senderFrame: { id: 2 } } as unknown as Electron.IpcMainInvokeEvent;

    await expect(handlers.get(IPC.ANNEX_CLIENT.GP_ADD_MEMBER)!(event, 'sat-1', 'gp_1', 'a1')).resolves.toEqual(membership);
    expect(annexClient.requestGroupParityAddMember).toHaveBeenCalledExactlyOnceWith('sat-1', 'gp_1', 'a1');
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.GP_ADD_MEMBER)!(subFrameEvent, 'sat-1', 'gp_1', 'a1')).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    await expect(handlers.get(IPC.ANNEX_CLIENT.GP_EXCLUDE_MEMBER)!(event, 'sat-1', 'gp_1', 'a1')).resolves.toEqual(membership);
    expect(annexClient.requestGroupParityExcludeMember).toHaveBeenCalledExactlyOnceWith('sat-1', 'gp_1', 'a1');
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.GP_EXCLUDE_MEMBER)!(subFrameEvent, 'sat-1', 'gp_1', 'a1')).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    await expect(handlers.get(IPC.ANNEX_CLIENT.GP_CONFIRM_UNLINKED_MEMBERS)!(event, 'sat-1', 'gp_1', { confirmLeaving: ['a1'] })).resolves.toEqual(membership);
    expect(annexClient.requestGroupParityConfirmUnlinkedMembers).toHaveBeenCalledExactlyOnceWith('sat-1', 'gp_1', ['a1']);
    expect(() => handlers.get(IPC.ANNEX_CLIENT.GP_CONFIRM_UNLINKED_MEMBERS)!(event, 'sat-1', 'gp_1', {})).toThrow('confirmLeaving');
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.GP_CONFIRM_UNLINKED_MEMBERS)!(subFrameEvent, 'sat-1', 'gp_1', { confirmLeaving: ['a1'] })).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    await expect(handlers.get(IPC.ANNEX_CLIENT.GP_SET_AUTOMATIC_MEMBERSHIP)!(event, 'sat-1', 'gp_1', { autoJoin: true, includeLinkedComputers: false })).resolves.toEqual(membership);
    expect(annexClient.requestGroupParitySetAutomaticMembership).toHaveBeenCalledExactlyOnceWith('sat-1', 'gp_1', { autoJoin: true, includeLinkedComputers: false });
    expect(() => handlers.get(IPC.ANNEX_CLIENT.GP_SET_AUTOMATIC_MEMBERSHIP)!(event, 'sat-1', 'gp_1', { autoJoin: true })).toThrow('Invalid automatic membership options');
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.GP_SET_AUTOMATIC_MEMBERSHIP)!(subFrameEvent, 'sat-1', 'gp_1', { autoJoin: true, includeLinkedComputers: false })).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    await expect(handlers.get(IPC.ANNEX_CLIENT.GP_CREATE_HOSTS)!(event, 'sat-1')).resolves.toEqual(hosts);
    expect(annexClient.requestGroupParityCreateHosts).toHaveBeenCalledExactlyOnceWith('sat-1');
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.GP_CREATE_HOSTS)!(subFrameEvent, 'sat-1')).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    const createOpts = { scope: { level: 'app' as const, reach: 'network' as const } };
    await expect(handlers.get(IPC.ANNEX_CLIENT.GP_CREATE_ON_HOST)!(event, 'sat-1', REMOTE_FP, 'Squad', createOpts)).resolves.toEqual(outcome);
    expect(annexClient.requestGroupParityCreateOnHost).toHaveBeenLastCalledWith('sat-1', REMOTE_FP, 'Squad', createOpts);
    await expect(handlers.get(IPC.ANNEX_CLIENT.GP_CREATE_ON_HOST)!(event, 'sat-1', REMOTE_FP, 'Squad', createOpts, 'rc_1')).resolves.toEqual(outcome);
    expect(annexClient.requestGroupParityCreateOnHost).toHaveBeenLastCalledWith('sat-1', REMOTE_FP, 'Squad', createOpts, 'rc_1');
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.GP_CREATE_ON_HOST)!(subFrameEvent, 'sat-1', REMOTE_FP, 'Squad', createOpts)).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);

    vi.mocked(BrowserWindow.fromWebContents).mockReturnValueOnce(null);
    await expect(async () => handlers.get(IPC.ANNEX_CLIENT.GP_ADD_MEMBER)!(event, 'sat-1', 'gp_1', 'a1')).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
  });

});


const availabilityIpc = vi.hoisted(() => ({ read: vi.fn(() => ({})), change: vi.fn(async (_raw: unknown, current: () => void) => { current(); return {}; }) }));
vi.mock('../services/host-availability-host', () => ({ hostAvailability: { read: availabilityIpc.read }, changeHostAvailability: availabilityIpc.change }));

const startupProbe = vi.hoisted(() => vi.fn(async (_host: string, current: () => void, _signal: AbortSignal) => { current(); return {}; }));
vi.mock('../services/annex-startup-probe', () => ({ probeStartupStatus: startupProbe }));
