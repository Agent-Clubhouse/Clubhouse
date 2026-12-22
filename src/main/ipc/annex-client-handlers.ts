import { bindOperationIpc } from '../../shared/annex-operation-binding';
import { isRemoteHookRequest, type RemoteHookRequest } from '../../shared/remote-managed-hooks';
import { isLocalManagedMcpChange } from '../../shared/remote-managed-mcps';
import { isLocalManagedSkillChange } from '../../shared/remote-managed-payloads';
import { isManagedPartTarget, isManagedPartChange } from '../../shared/remote-managed-parts';
import { isTemplateTarget, isTemplateChange } from '../../shared/remote-managed-templates';
import { isManagedSetupTarget, isManagedSetupChange, type ManagedSetupTarget } from '../../shared/remote-managed-setup';
import { humanRoleWindow } from '../services/human-role-window';
import { isAgentLaunchCatalogTarget } from '../../shared/remote-agent-launch-catalog';
import { isCheckpointTarget, type CheckpointChange } from '../../shared/remote-checkpoint-operation';
import { isUpdateRecoveryAction, type UpdateRecoveryAction } from '../../shared/annex-update-recovery';
import type { RuntimeMode } from '../../shared/agent-runtime-switch';
import type { RemoteMarketplaceIntent } from '../../shared/annex-marketplace';
import { isManagedLibraryQuery } from '../../shared/remote-managed-library';
import { parseRemoteAppSettingsPatch } from '../../shared/remote-app-settings';
import { requestRemoteReorder } from '../services/remote-reorder-commands';
import { requestRemoteShell } from '../services/remote-shell-commands';
import { isValidRemoteWorktreeId } from '../../shared/remote-worktree';
/**
 * IPC handlers for the Annex V2 client (controller side).
 */
import { ipcMain, BrowserWindow } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import * as annexClient from '../services/annex-client';
import * as annexServer from '../services/annex-server';
import * as annexPeers from '../services/annex-peers';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { assertDesktopChatAnswer } from '../../shared/desktop-mobile-commands';
import { stringArg, numberArg, objectArg, arrayArg, booleanArg, digestSinceArg, withHostSender, withHostValidatedArgs } from './validation';
import { assertHumanWindow, handle, personOnly } from './handle';
import { reviewedOperationHandler, withReadProof } from './reviewed-operation-handler';
import type { GroupProjectCreateOptions } from '../../shared/group-project-types';
import { parseHostAvailabilityTarget, parseHostAvailabilityChange } from '../../shared/host-availability';
import { withSettingsSurface } from '../services/settings-audit';
import type { RemoteActionIntent } from '../../shared/remote-actions';
import type { HelperSettingsIntent } from '../../shared/remote-helper-settings';
import type { RemoteFileRequest } from '../../shared/annex-files';
import { parseRelationshipAction, parseRelationshipAdmission, parseRelationshipSelection } from '../../shared/remote-relationships';
import type { LocalTerminalDropIntent, TerminalDropManifest, LocalTerminalDropOperation } from '../../shared/terminal-file-drop';
import { parseAgentHelperTemplateChange } from '../services/annex-agent-helper-template';
import { isAgentHelperTemplateTarget, isAgentHelperTemplateAdmission } from '../../shared/remote-agent-helper-template';
import { isAgentIconTarget, AGENT_ICON_LIMITS, type AgentIconChange } from '../../shared/remote-agent-icon';
import { isFolderSettingTarget, isFolderSettingValue, type FolderSettingChange } from '../../shared/remote-folder-setting';
import { isRevision } from '../../shared/remote-host-operation';
import type { RemoteAddProjectTemplateInput, RemoteForkManagedPartInput, RemoteReviewProjectTemplateInput, RemoteUpdateProjectTemplateInput } from '../../shared/remote-managed-writes';
import type { ProjectManagementOperation } from '../../shared/remote-project-management';
import type { RemoteTelemetryOtlpConfigInput, RemoteTelemetrySaveAcknowledgements } from '../../shared/remote-telemetry-parity';
import type { SelectedDispatcherPageQuery } from '../../shared/selected-dispatcher-details';
import type { BackfillRange, TelemetryDestinationKind } from '../../shared/telemetry/settings-types';
import type { LaunchWrapperConfig } from '../../shared/types';
import type { UsageSummaryOptions } from '../../shared/usage-summary';
import { parsePairingRecoveryRequest } from '../../shared/annex-pairing-recovery';
import { randomBytes } from 'crypto';
import { isAgentInstructionsTarget, isAgentInstructionsChange } from '../../shared/remote-agent-instructions';
import { isAgentProviderMcpTarget, isAgentProviderMcpChange, isAgentProviderMcpChangeShape, providerMcpMessageFits } from '../../shared/remote-agent-provider-mcp';
import { isAgentPermissionsTarget, isAgentPermissionsChange, isAgentPermissionsChangeShape, permissionsMessageFits } from '../../shared/remote-agent-permissions';
import { isAgentProviderSkillsAgent, isAgentProviderSkillsTarget, isAgentProviderSkillsChange } from '../../shared/remote-agent-provider-skills';

/**
 * After this machine pairs with a peer as its satellite, or forgets it, that peer
 * is no longer a controller here: cut any connection it still has to our server.
 */
function noLongerController(fingerprint: string | undefined): void {
  if (!fingerprint) return;
  annexServer.closeSocketsUnlessController(fingerprint);
  broadcastToAllWindows(IPC.ANNEX.PEERS_CHANGED, annexPeers.listPeersForDisplay());
}

function sendChecked(satelliteId: string, message: Record<string, unknown>): void {
  const result = annexClient.sendToSatellite(satelliteId, message);
  if (!result.sent) throw new Error(`Could not send to the other computer: ${result.error || 'connection unavailable'}. Reconnect and try again.`);
}

/** The remote reads requestMobileRead serves; anything else is refused before it is requested. */
const MOBILE_READ_RESOURCES: ReadonlySet<string> = new Set(['agent-settings', 'create-options', 'dispatcher-settings', 'helper-routing']);

/** The other computer: its pairing fingerprint. */
const host = stringArg();
const id = stringArg({ maxLength: 240 });
const partId = stringArg({ maxLength: 128 });

/** Never assumed: approving a template's permissions is said, one way or the other. */
function choiceSaysApproval({ choice }: { choice?: unknown }): void {
  if (!choice || typeof choice !== 'object' || typeof (choice as { approvePermissions?: unknown }).approvePermissions !== 'boolean') {
    throw new Error('choice.approvePermissions must be a boolean');
  }
}

/** What only the person at this computer may ask another one. */
const person = {
  agents: personOnly('agent_parity_human_window_required'),
  grants: personOnly('agent_grants_human_window_required'),
  app: personOnly('app_parity_human_window_required'),
  annex: personOnly('annex_parity_human_window_required'),
  managed: personOnly('managed_parity_human_window_required'),
  projects: personOnly('project_parity_human_window_required'),
  groups: personOnly('group_parity_human_window_required'),
};

export function registerAnnexClientHandlers(): void {
  ipcMain.handle(IPC.ANNEX_CLIENT.UPDATE_RECOVERY, withHostValidatedArgs([host, objectArg<UpdateRecoveryAction>({ optional: true })], async (event, fingerprint, action) => {
    assertHumanWindow(event, 'Update recovery requires a local Clubhouse window.');
    if (action !== undefined && !isUpdateRecoveryAction(action)) throw new Error('Invalid update recovery action.');
    const controller = new AbortController();
    const retired = () => controller.abort();
    event.sender.once('destroyed', retired);
    try { return await annexClient.requestUpdateRecovery(fingerprint, action, controller.signal); }
    finally { event.sender.off('destroyed', retired); }
  }, IPC.ANNEX_CLIENT.UPDATE_RECOVERY));
  handle(IPC.ANNEX_CLIENT.PROJECT_MANAGEMENT, [host, stringArg(), objectArg()], (machine, operation, input) => {
    if (!['add', 'preview', 'close', 'settings', 'update', 'defaults', 'save-defaults', 'reset-preview', 'reset', 'imports', 'cancel-import'].includes(operation)) throw new Error('Unknown project operation');
    return annexClient.requestProjectManagement(machine, operation as ProjectManagementOperation, input as Record<string, unknown>);
  });
  handle(IPC.ANNEX_CLIENT.GET_APP_SETTINGS, [host], annexClient.requestAppSettings);
  ipcMain.handle(IPC.ANNEX_CLIENT.PATCH_APP_SETTINGS, withHostValidatedArgs([host, objectArg()], async (event, fingerprint, input) => {
    assertHumanWindow(event, 'App settings require a local Clubhouse window.');
    const patch = parseRemoteAppSettingsPatch(input);
    if (!patch) throw new Error('Invalid app settings patch.');
    const controller = new AbortController();
    const retired = () => controller.abort();
    event.sender.once('destroyed', retired);
    try { return await annexClient.requestAppSettings(fingerprint, patch, controller.signal); }
    finally { event.sender.off('destroyed', retired); }
  }, IPC.ANNEX_CLIENT.PATCH_APP_SETTINGS));

  // A saved loopback address on a port Annex listens on now reaches this machine (#3608).
  annexClient.setOwnListenerPortsProvider(annexServer.liveListenerPorts);
  ipcMain.handle(IPC.ANNEX_CLIENT.GET_SATELLITES, withHostSender(() => {
    return annexClient.getSatellites();
  }, IPC.ANNEX_CLIENT.GET_SATELLITES));

  // The second argument (a bearer token) is still accepted for older callers and ignored:
  // satellites authenticate this machine by its pinned certificate.
  handle(IPC.ANNEX_CLIENT.CONNECT, [host, stringArg({ optional: true })], (fingerprint, _ignoredBearerToken) => {
    annexClient.connect(fingerprint);
  });

  handle(IPC.ANNEX_CLIENT.DISCONNECT, [host], (fingerprint) => {
    annexClient.disconnect(fingerprint);
  });

  handle(IPC.ANNEX_CLIENT.RETRY, [host], (fingerprint) => {
    annexClient.retry(fingerprint);
  });

  ipcMain.handle(IPC.ANNEX_CLIENT.SCAN, withHostSender(() => {
    annexClient.scan();
  }, IPC.ANNEX_CLIENT.SCAN));

  ipcMain.handle(IPC.ANNEX_CLIENT.GET_DISCOVERED, withHostSender(() => {
    return annexClient.getDiscoveredServices();
  }, IPC.ANNEX_CLIENT.GET_DISCOVERED));

  handle(IPC.ANNEX_CLIENT.PAIR_WITH, [host, stringArg()], async (fingerprint, pin) => {
    const result = await annexClient.pairWithService(fingerprint, pin);
    if (result.success) noLongerController(result.fingerprint);
    return result;
  });

  handle(IPC.ANNEX_CLIENT.PROBE_SERVICE, [host], annexClient.probeService);

  handle(IPC.ANNEX_CLIENT.PAIR_WITH_LINK, [host, stringArg({ optional: true })], async (link, addressOverride) => {
    const result = await annexClient.pairWithLink(link, addressOverride);
    if (result.success) noLongerController(result.fingerprint);
    return result;
  });

  handle(IPC.ANNEX_CLIENT.PAIR_WITH_ENDPOINT, [host, stringArg(), stringArg()], async (address, pin, certificateFingerprint) => {
    const result = await annexClient.pairWithEndpoint(address, pin, certificateFingerprint);
    if (result.success) noLongerController(result.fingerprint);
    return result;
  });

  handle(IPC.ANNEX_CLIENT.PTY_INPUT, [host, stringArg(), stringArg()], (satelliteId, agentId, data) => annexClient.sendToSatellite(satelliteId, {
      type: 'pty:input',
      payload: { agentId, data },
    }));

  handle(IPC.ANNEX_CLIENT.PTY_INPUT_BINARY, [host, stringArg(), stringArg()], (satelliteId, agentId, data) => {
    // ASCII is the same bytes as text, which every host takes. Anything else goes as `binary`.
    // eslint-disable-next-line no-control-regex -- The ASCII byte range decides whether PTY input can use the text transport unchanged.
    const payload = /^[\x00-\x7f]*$/.test(data) ? { agentId, data } : { agentId, binary: data };
    return annexClient.sendToSatellite(satelliteId, { type: 'pty:input', payload });
  });

  handle(IPC.ANNEX_CLIENT.PTY_RESIZE, [host, stringArg(), numberArg(), numberArg()], (satelliteId, agentId, cols, rows) => {
    // Also resize the local headless terminal cache so serialization
    // dimensions stay correct for buffer replay on tab switch.
    annexClient.resizeRemoteBuffer(satelliteId, agentId, cols, rows);
    return annexClient.sendToSatellite(satelliteId, {
      type: 'pty:resize',
      payload: { agentId, cols, rows },
    });
  });

  handle(IPC.ANNEX_CLIENT.AGENT_SPAWN, [host, objectArg()], async (satelliteId, params) => {
    const result = await annexClient.sendLifecycleCommand(satelliteId, { ...params, type: 'agent.spawn' }) as { agentId?: string };
    if (!result?.agentId) throw new Error('The host did not return the spawned agent. Check it before retrying.');
    return result.agentId;
  });

  handle(IPC.ANNEX_CLIENT.AGENT_KILL,
    [host, stringArg()],
    (satelliteId, agentId) => annexClient.sendLifecycleCommand(satelliteId, { type: 'agent.stop', agentId, waitForStopped: true }));

  handle(IPC.ANNEX_CLIENT.AGENT_WAKE, [host, stringArg(), objectArg({ optional: true })], (satelliteId, agentId, options) => {
    const wake = options as { resume?: boolean; mission?: string } | undefined;
    return annexClient.sendLifecycleCommand(satelliteId, { type: 'agent.start', agentId, resume: wake?.resume, message: wake?.mission });
  });

  handle(IPC.ANNEX_CLIENT.PTY_GET_BUFFER, [host, stringArg()], annexClient.requestPtyBuffer);

  // The same buffer with the seq it includes, for seq-ordered replay (#2324)
  handle(IPC.ANNEX_CLIENT.PTY_GET_BUFFER_SNAPSHOT, [host, stringArg()], annexClient.requestPtyBufferSnapshot);

  // Whether a satellite's shell is running a command (#4669)
  handle(IPC.ANNEX_CLIENT.PTY_IS_SHELL_BUSY, [host, stringArg()], annexClient.requestShellBusy);

  handle(IPC.ANNEX_CLIENT.FORGET_SATELLITE, [host], (fingerprint) => {
    annexClient.forgetSatellite(fingerprint);
    noLongerController(fingerprint);
  });

  // Chat across desktops (#2390): a satellite's chat agents through its phone routes and commands
  handle(IPC.ANNEX_CLIENT.AGENT_SETTINGS, [host, id], annexClient.requestAgentSettings);
  handle(IPC.ANNEX_CLIENT.DISPATCHER_DETAILS,
    [id, objectArg({ optional: true }), stringArg({ maxLength: 2048, optional: true })],
    (machine, query, expectedAgentId) => query === undefined ? annexClient.requestDispatcherDetails(machine)
      : annexClient.requestDispatcherDetails(machine, query as SelectedDispatcherPageQuery, expectedAgentId));
  handle(IPC.ANNEX_CLIENT.AGENT_DETAILS, [host, id, objectArg({ optional: true })], annexClient.requestAgentDetails);
  handle(IPC.ANNEX_CLIENT.AGENT_CHANGES, [host, id, objectArg()], annexClient.requestAgentChanges);
  handle(IPC.ANNEX_CLIENT.CONTROLLER_CHAT_PAGE, [host, objectArg({ optional: true })], annexClient.requestControllerChatPage);
  handle(IPC.ANNEX_CLIENT.CONTROLLER_CHAT_SESSIONS, [host], annexClient.requestControllerChatSessions);
  handle(IPC.ANNEX_CLIENT.CHAT_PAGE, [host, stringArg(), objectArg<Record<string, unknown>>({ optional: true })], (satelliteId, agentId, opts = {}) => {
    const { beforeSeq, limit, fullEventSeq, sessionId, permissionRequestId } = opts;
    return annexClient.requestChatPage(satelliteId, agentId, {
      ...(typeof beforeSeq === 'number' && { beforeSeq }),
      ...(typeof limit === 'number' && { limit }),
      ...(typeof fullEventSeq === 'number' && { fullEventSeq }),
      ...(typeof sessionId === 'string' && { sessionId }),
      ...(typeof permissionRequestId === 'string' && { permissionRequestId }),
    });
  });
  handle(IPC.ANNEX_CLIENT.MOBILE_READ, [host, stringArg(), stringArg({ optional: true }), objectArg<{ refresh?: boolean }>({
    optional: true,
    validate: (opts, argName) => {
      if (Object.keys(opts).some((k) => k !== 'refresh') || (opts.refresh !== undefined && typeof opts.refresh !== 'boolean')) {
        throw new Error(`${argName} must be { refresh?: boolean }`);
      }
    },
  })], (satelliteId, resource, id, options) => {
    if (!MOBILE_READ_RESOURCES.has(resource)) throw new Error('Unsupported remote read');
    return options !== undefined
      ? annexClient.requestMobileRead(satelliteId, resource, id, options)
      : annexClient.requestMobileRead(satelliteId, resource, id);
  });
  handle(IPC.ANNEX_CLIENT.CHAT_ANSWER, [host, objectArg()], (satelliteId, command) => {
    assertDesktopChatAnswer(command);
    return annexClient.answerRemoteChatInteraction(satelliteId, command);
  });
  handle(IPC.ANNEX_CLIENT.HELPER_ANSWER,
    [host, stringArg({ maxLength: 256 }), stringArg(), booleanArg({ optional: true })],
    (satelliteId, requestId, answer, force) => {
      if (answer !== 'approve' && answer !== 'decline') throw new Error('Unsupported helper answer');
      return annexClient.answerRemoteHelperRequest(satelliteId, requestId, answer, force);
    });
  handle(IPC.ANNEX_CLIENT.RUNTIME_INFO, [host, stringArg()], annexClient.requestRuntimeInfo);
  handle(IPC.ANNEX_CLIENT.RUNTIME_SWITCH, [host, stringArg(), stringArg(), stringArg({ optional: true })], (satelliteId, agentId, mode, expectedRuntime) => {
    if (mode !== 'chat' && mode !== 'terminal' || expectedRuntime !== undefined && expectedRuntime !== 'chat' && expectedRuntime !== 'terminal') throw new Error('Invalid runtime');
    return annexClient.requestRuntimeSwitch(satelliteId, agentId, mode as RuntimeMode, expectedRuntime as RuntimeMode | undefined);
  });
  handle(IPC.ANNEX_CLIENT.CHAT_COMMAND, [host, objectArg()], annexClient.sendChatCommand);
  handle(IPC.ANNEX_CLIENT.RESPOND_PERMISSION,
    [host, stringArg(), stringArg(), stringArg(), stringArg({ optional: true, maxLength: 80 })],
    (satelliteId, agentId, requestId, decision, reviewedDigest) => {
      if (decision !== 'allow' && decision !== 'deny') throw new Error('Invalid permission decision');
      return reviewedDigest === undefined
        ? annexClient.respondPermission(satelliteId, agentId, requestId, decision)
        : annexClient.respondPermission(satelliteId, agentId, requestId, decision, reviewedDigest);
    });

  // A typed host for a satellite, such as its tailnet name (#3058)
  handle(IPC.ANNEX_CLIENT.SET_SATELLITE_HOST, [host, stringArg({ minLength: 0, maxLength: 300 })], annexClient.setSatelliteHost);

  // Forget all satellites (disconnect all + remove all peers + clear state)
  ipcMain.handle(IPC.ANNEX_CLIENT.FORGET_ALL_SATELLITES, withHostSender(() => {
    const forgotten = annexPeers.listPeers().filter((p) => p.role !== 'controller').map((p) => p.fingerprint);
    annexClient.forgetAllSatellites();
    // Members also had connections to this machine: cut those too.
    for (const fingerprint of forgotten) noLongerController(fingerprint);
  }, IPC.ANNEX_CLIENT.FORGET_ALL_SATELLITES));

  handle(IPC.ANNEX_CLIENT.FILE_OPERATION, [host, stringArg(), objectArg<RemoteFileRequest>()], annexClient.requestFileOperation);

  ipcMain.handle(IPC.ANNEX_CLIENT.HUMAN_ACTIONS, withHostSender(async (event, host: string, action: string, value?: unknown) => {
    assertHumanWindow(event, 'actions_human_window_required');
    stringArg({ minLength: 1, maxLength: 256 })(host, 'host');
    if (action === 'catalog') return annexClient.requestActionsCatalog(host);
    if (action === 'admission') return annexClient.requestActionsAdmission(host);
    if (action === 'history' || action === 'status') {
      stringArg({ minLength: 1, maxLength: 200 })(value, 'id');
      return action === 'history' ? annexClient.requestActionsHistory(host, value as string) : annexClient.requestActionsOutcome(host, value as string);
    }
    if (action === 'submit') {
      objectArg<RemoteActionIntent>()(value, 'intent');
      return annexClient.submitActionsIntent(host, value as RemoteActionIntent);
    }
    throw new Error('invalid_actions_request');
  }, IPC.ANNEX_CLIENT.HUMAN_ACTIONS));

  ipcMain.handle(IPC.ANNEX_CLIENT.MARKETPLACE, withHostSender(async (event, host: string, action: string, value?: unknown) => {
    assertHumanWindow(event, 'marketplace_local_human_surface_required');
    stringArg({ maxLength: 256 })(host, 'host');
    if (action === 'catalog') return annexClient.requestMarketplaceCatalog(host);
    if (action === 'status') { stringArg({ maxLength: 80 })(value, 'operation'); return annexClient.requestMarketplaceStatus(host, value as string); }
    if (action === 'submit') {
      objectArg<RemoteMarketplaceIntent>()(value, 'intent');
      return annexClient.requestMarketplaceSubmit(host, value as RemoteMarketplaceIntent);
    }
    throw new Error('invalid_marketplace_action');
  }, IPC.ANNEX_CLIENT.MARKETPLACE));

  ipcMain.handle(IPC.ANNEX_CLIENT.HUMAN_HELPER_SETTINGS, withHostSender(async (event, host: string, action: string, value?: unknown) => {
    assertHumanWindow(event, 'helper_settings_human_window_required');
    stringArg({ minLength: 1, maxLength: 256 })(host, 'host');
    if (action === 'read') return annexClient.requestHelperSettings(host);
    if (action === 'admission') return annexClient.requestHelperSettingsAdmission(host);
    if (action === 'status') { stringArg({ minLength: 1, maxLength: 200 })(value, 'operation'); return annexClient.requestHelperSettingsOutcome(host, value as string); }
    if (action === 'submit') { objectArg<HelperSettingsIntent>()(value, 'intent'); return annexClient.submitHelperSettingsIntent(host, value as HelperSettingsIntent); }
    throw new Error('invalid_helper_settings_request');
  }, IPC.ANNEX_CLIENT.HUMAN_HELPER_SETTINGS));

  handle(IPC.ANNEX_CLIENT.FILE_TREE, [host, stringArg(), objectArg({ optional: true })], annexClient.requestFileTree);
  handle(IPC.ANNEX_CLIENT.FILE_READ, [host, stringArg(), stringArg()], annexClient.requestFileRead);

  handle(IPC.ANNEX_CLIENT.CLIPBOARD_IMAGE,
    [host, stringArg(), stringArg(), stringArg()],
    (satelliteId, agentId, base64, mimeType) => annexClient.sendToSatellite(satelliteId, {
        type: 'clipboard:image',
        payload: { agentId, base64, mimeType },
      }));

  ipcMain.handle(IPC.ANNEX_CLIENT.PTY_SPAWN_SHELL, withHostValidatedArgs(
    [host, stringArg(), stringArg(), stringArg({ optional: true }), stringArg({ optional: true })],
    async (event, satelliteId, sessionId, projectId, agentId, worktreeId) => {
      if (worktreeId !== undefined) {
        assertHumanWindow(event, 'worktree_parity_human_window_required');
        if (agentId) throw new Error('git_target_conflict');
        if (!isValidRemoteWorktreeId(worktreeId)) throw new Error('invalid_worktree_id');
      }
      try {
        await requestRemoteShell(satelliteId, 'pty:reattach-shell', { sessionId }, annexClient.sendToSatellite);
      } catch (error) {
        if ((error as { code?: string }).code !== 'session_not_found') throw error;
        await requestRemoteShell(
          satelliteId,
          'pty:spawn-shell',
          { sessionId, projectId, ...(agentId && { agentId }), ...(worktreeId && { worktreeId }) },
          annexClient.sendToSatellite,
        );
      }
    }, IPC.ANNEX_CLIENT.PTY_SPAWN_SHELL,
  ));
  handle(IPC.ANNEX_CLIENT.PTY_CLOSE_SHELL,
    [host, stringArg()],
    async (satelliteId, sessionId) => { await requestRemoteShell(satelliteId, 'pty:close', { sessionId }, annexClient.sendToSatellite); });

  handle(IPC.ANNEX_CLIENT.OPERATION_RECEIPT, [host, stringArg()], annexClient.requestOperationReceipt);

  ipcMain.handle(IPC.ANNEX_CLIENT.GIT_OPERATION, withHostValidatedArgs(
    [host, stringArg(), objectArg()],
    async (event, satelliteId, projectId, params) => {
      const gitParams = params as annexClient.GitOperationParams;
      if (gitParams.worktreeId !== undefined || gitParams.operation === 'list-worktrees') {
        assertHumanWindow(event, 'git_parity_human_window_required');
      }
      if (gitParams.worktreeId !== undefined) {
        if (gitParams.agentId !== undefined || gitParams.expectedWorktreePath !== undefined) {
          throw new Error('git_target_conflict');
        }
        if (!isValidRemoteWorktreeId(gitParams.worktreeId)) {
          throw new Error('invalid_worktree_id');
        }
      }
      return annexClient.requestGitOperation(satelliteId, projectId, gitParams);
    }, IPC.ANNEX_CLIENT.GIT_OPERATION,
  ));

  handle(IPC.ANNEX_CLIENT.SESSION_RESUME, [host, stringArg(), stringArg(), stringArg({ optional: true })], annexClient.requestSessionResume);
  handle(IPC.ANNEX_CLIENT.SESSION_LIST, [host, stringArg(), stringArg(), stringArg({ optional: true })], annexClient.requestSessionList);

  handle(IPC.ANNEX_CLIENT.SESSION_TRANSCRIPT,
    [host, stringArg(), stringArg(), stringArg(), numberArg(), numberArg(), stringArg({ optional: true })],
    annexClient.requestSessionTranscript);

  handle(IPC.ANNEX_CLIENT.SESSION_SUMMARY, [host, stringArg(), stringArg(), stringArg(), stringArg({ optional: true })], annexClient.requestSessionSummary);
  handle(IPC.ANNEX_CLIENT.AGENT_CREATE_DURABLE, [host, stringArg(), objectArg()], annexClient.requestCreateDurable);

  handle(IPC.ANNEX_CLIENT.AGENT_DELETE_DURABLE,
    [host, stringArg(), stringArg(), stringArg(), stringArg({ optional: true })],
    async (satelliteId, projectId, agentId, mode, helpers) => {
      // The satellite checks the choice and refuses anything else.
      return annexClient.requestDeleteDurable(satelliteId, projectId, agentId, mode, helpers as 'dispose' | 'keep' | undefined);
    });

  handle(IPC.ANNEX_CLIENT.AGENT_WORKTREE_STATUS, [host, stringArg(), stringArg()], annexClient.requestWorktreeStatus);

  // Remote agent parity read handlers (#4666)
  handle(IPC.ANNEX_CLIENT.AGENT_LIST_HELPERS,
    [host, id, id, booleanArg({ optional: true }), booleanArg({ optional: true })],
    (satelliteId, projectId, agentId, recursive, includeDisposed) => annexClient.requestAgentHelpers(satelliteId, projectId, agentId, { recursive, includeDisposed }));

  handle(IPC.ANNEX_CLIENT.AGENT_DISPOSE_CHECKS, [host, id, id], annexClient.requestAgentDisposeChecks);

  handle(IPC.ANNEX_CLIENT.AGENT_DELETE_HELPERS_PREVIEW,
    [host, id, id, stringArg()],
    (satelliteId, projectId, agentId, choice) => {
      if (choice !== 'dispose' && choice !== 'keep') throw new Error(`Unknown helper choice: ${choice}`);
      return annexClient.requestAgentDeleteHelpersPreview(satelliteId, projectId, agentId, choice);
    });

  handle(IPC.ANNEX_CLIENT.AGENT_HELPER_ACCESS, [host, id, id, stringArg({ optional: true, maxLength: 64 })], annexClient.requestAgentHelperAccess);
  person.grants(IPC.ANNEX_CLIENT.AGENT_GET_GRANTS, [host, id, id], annexClient.requestAgentGrants);
  handle(IPC.ANNEX_CLIENT.AGENT_GET_GRANT_TOOLS, [host], annexClient.requestAgentGrantTools);
  handle(IPC.ANNEX_CLIENT.AGENT_BACKUP_INFO, [host, id], annexClient.requestAgentBackupInfo);

  // Remote agent parity write handlers (#4666) — require local main-frame human window

  person.agents(IPC.ANNEX_CLIENT.AGENT_REMOVE_DISPOSED, [host, id, id], annexClient.requestRemoveDisposed);

  person.agents(IPC.ANNEX_CLIENT.AGENT_REMOVE_DISPOSED_MANY, [host, arrayArg(objectArg<{ projectId: string; agentId: string }>({
    validate: (v, name) => {
      if (typeof v.projectId !== 'string' || typeof v.agentId !== 'string' || !v.projectId || !v.agentId) {
        throw new Error(`${name} needs a projectId and an agentId`);
      }
    },
  }), { maxLength: 5000 })], annexClient.requestRemoveDisposedMany);

  person.agents(IPC.ANNEX_CLIENT.AGENT_TURN_OFF_ORCHESTRATION,
    [host, id, id, stringArg(), booleanArg({ optional: true })],
    (satelliteId, projectId, agentId, choice, force) => {
      if (choice !== 'keep' && choice !== 'dispose' && choice !== 'cancel') throw new Error(`Unknown choice: ${choice}`);
      return annexClient.requestTurnOffOrchestration(satelliteId, projectId, agentId, choice, force);
    });

  person.agents(IPC.ANNEX_CLIENT.AGENT_UPDATE_SESSION_NAME,
    [host, id, id, stringArg({ maxLength: 1024 }), stringArg({ optional: true, maxLength: 200 })],
    (satelliteId, projectId, agentId, sessionId, friendlyName) => annexClient.requestUpdateSessionName(satelliteId, projectId, agentId, sessionId, friendlyName ?? null));

  person.grants(IPC.ANNEX_CLIENT.AGENT_SET_GRANT, [host, id, id, objectArg()], annexClient.requestSetAgentGrant);
  person.grants(IPC.ANNEX_CLIENT.AGENT_RESET_GRANTS, [host, id, id], annexClient.requestResetAgentGrants);
  person.grants(IPC.ANNEX_CLIENT.AGENT_UNDO_GRANT_CHANGE, [host, id, id, stringArg({ maxLength: 128 })], annexClient.requestUndoAgentGrantChange);
  person.agents(IPC.ANNEX_CLIENT.AGENT_RESTORE_FROM_BACKUP, [host, id], annexClient.requestRestoreFromBackup);

  // Remote app settings and logging parity (#4140, #4674)
  handle(IPC.ANNEX_CLIENT.APP_GET_LOGGING_SETTINGS, [host], annexClient.requestAppLoggingSettings);
  person.app(IPC.ANNEX_CLIENT.APP_SAVE_LOGGING_SETTINGS, [host, objectArg()], annexClient.requestSaveAppLoggingSettings);
  handle(IPC.ANNEX_CLIENT.APP_GET_LOGGING_NAMESPACES, [host], annexClient.requestAppLoggingNamespaces);
  handle(IPC.ANNEX_CLIENT.APP_GET_THEME, [host], annexClient.requestAppTheme);
  handle(IPC.ANNEX_CLIENT.APP_GET_ORCHESTRATOR_SETTINGS, [host], annexClient.requestAppOrchestratorSettings);
  handle(IPC.ANNEX_CLIENT.APP_GET_HEADLESS_SETTINGS, [host], annexClient.requestAppHeadlessSettings);
  handle(IPC.ANNEX_CLIENT.APP_GET_ORCHESTRATION_SETTINGS, [host], annexClient.requestAppOrchestrationSettings);
  handle(IPC.ANNEX_CLIENT.APP_GET_SESSION_SETTINGS, [host], annexClient.requestAppSessionSettings);
  handle(IPC.ANNEX_CLIENT.APP_GET_EXPERIMENTAL_SETTINGS, [host], annexClient.requestAppExperimentalSettings);

  handle(IPC.ANNEX_CLIENT.APP_GET_USAGE_SUMMARY, [host, numberArg({ integer: true, min: 1 }), objectArg<UsageSummaryOptions>({
    optional: true,
    validate: (options, argName) => {
      if (options.refreshQuota !== true || Object.keys(options).length !== 1) {
        throw new Error(`${argName} must be { refreshQuota: true }`);
      }
    },
  })], (satelliteId, days, options) => {
    if (days !== 1 && days !== 7) throw new Error('days must be 1 or 7');
    return options !== undefined
      ? annexClient.requestAppUsageSummary(satelliteId, days, options)
      : annexClient.requestAppUsageSummary(satelliteId, days);
  });

  handle(IPC.ANNEX_CLIENT.APP_GET_UPDATE_STATUS, [host], annexClient.requestAppUpdateStatus);
  person.app(IPC.ANNEX_CLIENT.APP_SAVE_THEME, [host, objectArg()], annexClient.requestSaveAppTheme);
  person.app(IPC.ANNEX_CLIENT.APP_SAVE_ORCHESTRATOR_SETTINGS, [host, objectArg()], annexClient.requestSaveAppOrchestratorSettings);
  person.app(IPC.ANNEX_CLIENT.APP_SET_ORCHESTRATOR_HOOK_SERVER, [host, objectArg()], annexClient.requestSetAppOrchestratorHookServer);
  person.app(IPC.ANNEX_CLIENT.APP_SAVE_HEADLESS_SETTINGS, [host, objectArg()], annexClient.requestSaveAppHeadlessSettings);
  handle(IPC.ANNEX_CLIENT.APP_GET_DEFAULT_ACCESS, [host], annexClient.requestAppDefaultAccess);
  person.app(IPC.ANNEX_CLIENT.APP_SET_DEFAULT_ACCESS, [host, objectArg()], annexClient.requestSetAppDefaultAccess);
  person.app(IPC.ANNEX_CLIENT.APP_SAVE_ORCHESTRATION_SETTINGS, [host, objectArg()], annexClient.requestSaveAppOrchestrationSettings);
  person.app(IPC.ANNEX_CLIENT.APP_SAVE_SESSION_SETTINGS, [host, objectArg()], annexClient.requestSaveAppSessionSettings);
  handle(IPC.ANNEX_CLIENT.APP_GET_FEEDBACK_STATUS, [host], annexClient.requestAppFeedbackStatus);
  person.app(IPC.ANNEX_CLIENT.APP_CONNECT_FEEDBACK, [host, stringArg({ maxLength: 256 })], annexClient.requestConnectAppFeedback);
  person.app(IPC.ANNEX_CLIENT.APP_DISCONNECT_FEEDBACK, [host], annexClient.requestDisconnectAppFeedback);
  person.app(IPC.ANNEX_CLIENT.APP_RELEASE_HELD_FEEDBACK, [host, stringArg({ maxLength: 128 })], annexClient.requestReleaseHeldAppFeedback);
  person.app(IPC.ANNEX_CLIENT.APP_CLEAR_HELD_FEEDBACK, [host, stringArg({ maxLength: 128 })], annexClient.requestClearHeldAppFeedback);

  // Remote telemetry settings & backfill parity (#4665)
  const telemetryDestinationArg = (value: unknown, argName: string): TelemetryDestinationKind => {
    if (value !== 'azure' && value !== 'otlp' && value !== 'framebriar') {
      throw new Error(`Invalid argument ${argName}: must be a telemetry destination`);
    }
    return value;
  };
  const telemetryBackfillRangeArg = (value: unknown, argName: string): BackfillRange => {
    if (value !== 'all' && value !== 1 && value !== 7 && value !== 30) {
      throw new Error(`Invalid argument ${argName}: must be 1, 7, 30 or all`);
    }
    return value;
  };
  const telemetrySaveAckArg = objectArg<RemoteTelemetrySaveAcknowledgements>({
    optional: true,
    validate: (v, argName) => {
      for (const [key, val] of Object.entries(v)) {
        if (key === 'host') {
          if (typeof val !== 'string' || val.length === 0 || Buffer.byteLength(val, 'utf8') > 300) {
            throw new Error(`Invalid argument ${argName}.host`);
          }
        } else if (key === 'weakStorage') {
          if (typeof val !== 'boolean') throw new Error(`Invalid argument ${argName}.weakStorage`);
        } else {
          throw new Error(`Invalid argument ${argName}: unrecognized field`);
        }
      }
    },
  });
  const telemetryOtlpConfigArg = objectArg<RemoteTelemetryOtlpConfigInput>({
    validate: (v, argName) => {
      if (Object.keys(v).some((k) => k !== 'endpoint' && k !== 'headers')) {
        throw new Error(`Invalid argument ${argName}: unrecognized field`);
      }
      if (typeof v.endpoint !== 'string' || v.endpoint.trim().length === 0 || Buffer.byteLength(v.endpoint, 'utf8') > 2048) {
        throw new Error(`Invalid argument ${argName}.endpoint`);
      }
      if (!Array.isArray(v.headers) || v.headers.length > 20) {
        throw new Error(`Invalid argument ${argName}.headers`);
      }
      v.headers.forEach((h, i) => {
        if (
          !h
          || typeof h !== 'object'
          || Array.isArray(h)
          || Object.keys(h).some((k) => k !== 'name' && k !== 'value')
          || typeof (h as { name?: unknown }).name !== 'string'
          || Buffer.byteLength((h as { name: string }).name, 'utf8') > 128
          || typeof (h as { value?: unknown }).value !== 'string'
          || Buffer.byteLength((h as { value: string }).value, 'utf8') > 8192
        ) {
          throw new Error(`Invalid argument ${argName}.headers[${i}]`);
        }
      });
    },
  });

  handle(IPC.ANNEX_CLIENT.APP_GET_TELEMETRY_STATUS, [host], annexClient.requestAppTelemetryStatus);

  person.app(IPC.ANNEX_CLIENT.APP_SAVE_TELEMETRY_AZURE,
    [host, stringArg({ minLength: 1, maxLength: 4096 }), telemetrySaveAckArg],
    (satelliteId, connectionString, ack) => {
      if (Buffer.byteLength(connectionString, 'utf8') > 4096) throw new Error('Invalid argument connectionString');
      return ack !== undefined
        ? annexClient.requestAppTelemetrySaveAzure(satelliteId, connectionString, ack)
        : annexClient.requestAppTelemetrySaveAzure(satelliteId, connectionString);
    });

  person.app(IPC.ANNEX_CLIENT.APP_CLEAR_TELEMETRY_AZURE, [host], annexClient.requestAppTelemetryClearAzure);

  person.app(IPC.ANNEX_CLIENT.APP_SAVE_TELEMETRY_OTLP,
    [host, telemetryOtlpConfigArg, telemetrySaveAckArg],
    (satelliteId, input, ack) => ack !== undefined
        ? annexClient.requestAppTelemetrySaveOtlp(satelliteId, input, ack)
        : annexClient.requestAppTelemetrySaveOtlp(satelliteId, input));

  person.app(IPC.ANNEX_CLIENT.APP_CLEAR_TELEMETRY_OTLP, [host], annexClient.requestAppTelemetryClearOtlp);
  handle(IPC.ANNEX_CLIENT.APP_GET_TELEMETRY_BACKFILL_OFFER, [host, telemetryDestinationArg], annexClient.requestAppTelemetryBackfillOffer);
  handle(IPC.ANNEX_CLIENT.APP_GET_TELEMETRY_BACKFILL_STATUS, [host, telemetryDestinationArg], annexClient.requestAppTelemetryBackfillStatus);
  person.app(IPC.ANNEX_CLIENT.APP_START_TELEMETRY_BACKFILL, [host, telemetryDestinationArg, telemetryBackfillRangeArg], annexClient.requestAppTelemetryBackfillStart);
  person.app(IPC.ANNEX_CLIENT.APP_CANCEL_TELEMETRY_BACKFILL, [host, telemetryDestinationArg], annexClient.requestAppTelemetryBackfillCancel);
  person.app(IPC.ANNEX_CLIENT.APP_DISMISS_TELEMETRY_BACKFILL, [host, telemetryDestinationArg], annexClient.requestAppTelemetryBackfillDismiss);

  // Remote Annex settings and network-member parity (#4676)
  handle(IPC.ANNEX_CLIENT.ANNEX_GET_SETTINGS, [host], annexClient.requestAnnexSettings);
  handle(IPC.ANNEX_CLIENT.ANNEX_LIST_NETWORK_MEMBERS, [host], annexClient.requestAnnexNetworkMembers);
  person.annex(IPC.ANNEX_CLIENT.ANNEX_RENAME_DEVICE, [host, stringArg({ maxLength: 256 }), stringArg({ maxLength: 200 })], annexClient.requestRenameAnnexDevice);

  // Remote managed library & template write parity (#4662) — require local main-frame human window
  person.managed(IPC.ANNEX_CLIENT.MANAGED_CREATE_PART, [host, objectArg()], annexClient.requestCreateManagedPart);
  person.managed(IPC.ANNEX_CLIENT.MANAGED_UPDATE_PART, [host, partId, objectArg()], annexClient.requestUpdateManagedPart);

  person.managed(IPC.ANNEX_CLIENT.MANAGED_FORK_PART,
    [host, partId, objectArg<RemoteForkManagedPartInput>({ optional: true })],
    (satelliteId, partId, input) => input !== undefined
        ? annexClient.requestForkManagedPart(satelliteId, partId, input)
        : annexClient.requestForkManagedPart(satelliteId, partId));

  person.managed(IPC.ANNEX_CLIENT.MANAGED_DELETE_PART, [host, partId, objectArg()], annexClient.requestDeleteManagedPart);
  person.managed(IPC.ANNEX_CLIENT.MANAGED_RESTORE_PART_REVISION, [host, partId, objectArg()], annexClient.requestRestoreManagedPartRevision);
  person.managed(IPC.ANNEX_CLIENT.MANAGED_DELETE_TEMPLATE, [host, stringArg({ maxLength: 128 })], annexClient.requestDeleteManagedTemplate);
  person.managed(IPC.ANNEX_CLIENT.MANAGED_TEMPLATE_FROM_AGENT, [host, id, id, objectArg()], annexClient.requestCreateTemplateFromAgent);
  person.managed(IPC.ANNEX_CLIENT.MANAGED_CREATE_AGENT, [host, id, objectArg()], annexClient.requestCreateManagedAgent);
  person.managed(IPC.ANNEX_CLIENT.MANAGED_CONVERT_AGENT, [host, id, id, objectArg()], annexClient.requestConvertAgentToManaged);
  person.managed(IPC.ANNEX_CLIENT.MANAGED_UNMANAGE_AGENT, [host, id, id, objectArg()], annexClient.requestUnmanageAgent);
  person.managed(IPC.ANNEX_CLIENT.MANAGED_APPLY_SETTINGS, [host, id, id, objectArg()], annexClient.requestApplyManagedSettings);
  person.managed(IPC.ANNEX_CLIENT.MANAGED_SET_CLUBHOUSE_FEATURES, [host, id, id, objectArg()], annexClient.requestSetClubhouseFeatures);
  person.managed(IPC.ANNEX_CLIENT.MANAGED_REMOVE_PERSONA_COPIES, [host, id, id, objectArg()], annexClient.requestRemovePersonaCopies);
  person.managed(IPC.ANNEX_CLIENT.MANAGED_REVIEW_PROJECT_PART, [host, id, objectArg()], annexClient.requestReviewProjectPart);
  person.managed(IPC.ANNEX_CLIENT.MANAGED_ADD_PROJECT_PART, [host, id, objectArg()], annexClient.requestAddProjectPart);
  person.managed(IPC.ANNEX_CLIENT.MANAGED_UPDATE_PROJECT_PART, [host, id, partId, objectArg()], annexClient.requestUpdateProjectPart);
  person.managed(IPC.ANNEX_CLIENT.MANAGED_KEEP_PROJECT_PART, [host, id, partId, objectArg()], annexClient.requestKeepProjectPart);

  person.managed(IPC.ANNEX_CLIENT.MANAGED_REVIEW_PROJECT_TEMPLATE,
    [host, id, objectArg<RemoteReviewProjectTemplateInput>({
      validate: (v) => {
        if (typeof v.approvePermissions !== 'boolean') throw new Error('approvePermissions must be a boolean');
      },
    })],
    annexClient.requestReviewProjectTemplate);

  person.managed(IPC.ANNEX_CLIENT.MANAGED_ADD_PROJECT_TEMPLATE,
    [host, id, objectArg<RemoteAddProjectTemplateInput>({ validate: choiceSaysApproval })],
    annexClient.requestAddProjectTemplate);

  person.managed(IPC.ANNEX_CLIENT.MANAGED_UPDATE_PROJECT_TEMPLATE,
    [host, id, partId, objectArg<RemoteUpdateProjectTemplateInput>({ validate: choiceSaysApproval })],
    annexClient.requestUpdateProjectTemplate);

  person.managed(IPC.ANNEX_CLIENT.MANAGED_KEEP_PROJECT_TEMPLATE, [host, id, partId, objectArg()], annexClient.requestKeepProjectTemplate);

  // Remote project parity handlers (#4675)
  handle(IPC.ANNEX_CLIENT.PROJECT_CLUBHOUSE_FILES, [host, id], annexClient.requestProjectClubhouseFiles);

  person.projects(IPC.ANNEX_CLIENT.PROJECT_WRITE_LAUNCH_WRAPPER,
    [host, id, objectArg<LaunchWrapperConfig>({ optional: true })],
    (satelliteId, projectId, wrapper) => annexClient.requestProjectWriteLaunchWrapper(satelliteId, projectId, wrapper ?? null));

  person.projects(IPC.ANNEX_CLIENT.PROJECT_WRITE_MCP_CATALOG, [host, id, arrayArg(objectArg(), { maxLength: 1000 })], annexClient.requestProjectWriteMcpCatalog);

  person.projects(IPC.ANNEX_CLIENT.PROJECT_WRITE_DEFAULT_MCPS,
    [host, id, arrayArg(stringArg({ maxLength: 1024 }), { maxLength: 1000 })],
    annexClient.requestProjectWriteDefaultMcps);

  person.projects(IPC.ANNEX_CLIENT.PROJECT_LINKS_APPLY, [host, objectArg()], annexClient.requestProjectLinksApply);

  person.projects(IPC.ANNEX_CLIENT.PROJECT_RESET,
    [host, id, stringArg({ maxLength: 256 })],
    (satelliteId, projectId, confirmName) => {
      if (!confirmName) throw new Error('project_reset_confirmation_required');
      return annexClient.requestProjectReset(satelliteId, projectId, confirmName);
    });

  person.projects(IPC.ANNEX_CLIENT.PROJECT_IMPORT_RETIRE_REVIEW,
    [host, stringArg({ maxLength: 200 }), stringArg({ maxLength: 200 }), stringArg({ maxLength: 4096 })],
    annexClient.requestProjectImportRetireReview);

  person.projects(IPC.ANNEX_CLIENT.PROJECT_IMPORT_RETIRE, [host, stringArg({ maxLength: 200 })], (satelliteId, reviewId) => {
    if (!reviewId) throw new Error('project_import_retire_review_id_required');
    return annexClient.requestProjectImportRetire(satelliteId, reviewId);
  });

  handle(IPC.ANNEX_CLIENT.AGENT_REORDER,
    [host, stringArg(), arrayArg(stringArg())],
    (satelliteId, projectId, orderedIds) => requestRemoteReorder(satelliteId, projectId, orderedIds, annexClient.sendToSatellite));

  handle(IPC.ANNEX_CLIENT.CANVAS_MUTATION,
    [host, stringArg(), stringArg(), stringArg(), objectArg()],
    (satelliteId, projectId, canvasId, scope, mutation) => sendChecked(satelliteId, {
        type: 'canvas:mutation',
        payload: { projectId, canvasId, scope, mutation },
      }));

  handle(IPC.ANNEX_CLIENT.GP_GET, [host, stringArg()], annexClient.requestGroupProjectGet);
  handle(IPC.ANNEX_CLIENT.GP_UPDATE, [host, stringArg(), objectArg()], annexClient.requestGroupProjectUpdate);
  handle(IPC.ANNEX_CLIENT.GP_BULLETIN_DIGEST, [host, stringArg(), digestSinceArg()], annexClient.requestBulletinDigest);

  handle(IPC.ANNEX_CLIENT.GP_BULLETIN_TOPIC,
    [host, stringArg(), stringArg(), stringArg({ optional: true }), numberArg({ optional: true })],
    annexClient.requestBulletinTopicMessages);

  handle(IPC.ANNEX_CLIENT.GP_BULLETIN_ALL, [host, stringArg(), stringArg({ optional: true }), numberArg({ optional: true })], annexClient.requestBulletinAllMessages);
  handle(IPC.ANNEX_CLIENT.GP_BULLETIN_POST, [host, stringArg(), stringArg(), stringArg(), stringArg()], annexClient.requestBulletinPostMessage);

  handle(IPC.ANNEX_CLIENT.GP_SHOULDER_TAP,
    [host, stringArg(), stringArg({ optional: true }), stringArg(), stringArg({ optional: true })],
    annexClient.requestShoulderTap);

  handle(IPC.ANNEX_CLIENT.GP_DELETE_MESSAGE, [host, stringArg(), stringArg(), stringArg()], annexClient.requestDeleteMessage);
  handle(IPC.ANNEX_CLIENT.GP_DELETE_TOPIC, [host, stringArg(), stringArg()], annexClient.requestDeleteTopic);
  handle(IPC.ANNEX_CLIENT.GP_SET_TOPIC_PROTECTION, [host, stringArg(), stringArg(), booleanArg()], annexClient.requestSetTopicProtection);
  handle(IPC.ANNEX_CLIENT.GP_INJECT_MESSAGE, [host, stringArg(), stringArg()], annexClient.requestInjectMessage);

  // Deprecated plugin compatibility: polling is retired on the satellite
  handle(IPC.ANNEX_CLIENT.GP_SET_POLLING, [host, stringArg(), booleanArg()], annexClient.requestGroupProjectSetPolling);

  // Group Project proxy: lead and admin on a satellite's group project (#3360)
  ipcMain.handle(IPC.ANNEX_CLIENT.GP_GET_ROLES, withHostValidatedArgs(
    [host, stringArg()],
    async (event, satelliteId, groupProjectId) => annexClient.requestGroupProjectRoles(satelliteId, groupProjectId, humanRoleWindow(event)), IPC.ANNEX_CLIENT.GP_GET_ROLES,
  ));
  ipcMain.handle(IPC.ANNEX_CLIENT.GP_SET_ROLE, withHostValidatedArgs(
    [host, stringArg(), stringArg(), stringArg(), stringArg(), stringArg()],
    async (event, satelliteId, groupProjectId, agentId, role, mode, revision) => {
      if (role !== 'lead' && role !== 'admin') throw new Error('Role must be lead or admin.');
      if (mode !== 'allow' && mode !== 'ask' && mode !== 'off') throw new Error('Mode must be allow, ask or off.');
      return annexClient.requestGroupProjectSetRole(satelliteId, groupProjectId, agentId, role, mode, revision, humanRoleWindow(event));
    }, IPC.ANNEX_CLIENT.GP_SET_ROLE,
  ));
  // Group Project parity: membership writes and cross-host creation (#4677)
  person.groups(IPC.ANNEX_CLIENT.GP_ADD_MEMBER,
    [host, stringArg({ maxLength: 200 }), stringArg({ maxLength: 300 })],
    async (satelliteId, groupProjectId, agentId) => (await annexClient.requestGroupParityAddMember(satelliteId, groupProjectId, agentId)).membership);
  person.groups(IPC.ANNEX_CLIENT.GP_EXCLUDE_MEMBER,
    [host, stringArg({ maxLength: 200 }), stringArg({ maxLength: 300 })],
    async (satelliteId, groupProjectId, agentId) => (await annexClient.requestGroupParityExcludeMember(satelliteId, groupProjectId, agentId)).membership);
  person.groups(IPC.ANNEX_CLIENT.GP_CONFIRM_UNLINKED_MEMBERS,
    [host, stringArg({ maxLength: 200 }), objectArg<{ confirmLeaving: string[] }>({
      validate: (v) => {
        if (Object.keys(v).some((k) => k !== 'confirmLeaving')) {
          throw new Error('Unexpected fields in confirmUnlinkedMembers options.');
        }
        const confirmed = (v as { confirmLeaving?: unknown }).confirmLeaving;
        if (!Array.isArray(confirmed) || confirmed.some((address) => typeof address !== 'string')) {
          throw new Error('confirmLeaving must be a list of member addresses.');
        }
      },
    })],
    async (satelliteId, groupProjectId, options) => (await annexClient.requestGroupParityConfirmUnlinkedMembers(satelliteId, groupProjectId, options.confirmLeaving)).membership);
  person.groups(IPC.ANNEX_CLIENT.GP_SET_AUTOMATIC_MEMBERSHIP,
    [host, stringArg({ maxLength: 200 }), objectArg<{ autoJoin: boolean; includeLinkedComputers: boolean }>({
      validate: (v) => {
        if (Object.keys(v).some((k) => k !== 'autoJoin' && k !== 'includeLinkedComputers')
          || typeof v.autoJoin !== 'boolean'
          || typeof v.includeLinkedComputers !== 'boolean') {
          throw new Error('Invalid automatic membership options.');
        }
      },
    })],
    async (satelliteId, groupProjectId, options) => (await annexClient.requestGroupParitySetAutomaticMembership(satelliteId, groupProjectId, options)).membership);
  person.groups(IPC.ANNEX_CLIENT.GP_CREATE_HOSTS, [host], async (satelliteId) => (await annexClient.requestGroupParityCreateHosts(satelliteId)).hosts);
  person.groups(IPC.ANNEX_CLIENT.GP_CREATE_ON_HOST, [
    host,
    stringArg({ maxLength: 256 }),
    stringArg({ maxLength: 200 }),
    objectArg<GroupProjectCreateOptions>({ optional: true }),
    stringArg({ optional: true, maxLength: 128 }),
  ], async (satelliteId, host, name, options, retryOf) => {
    const res = retryOf !== undefined
      ? await annexClient.requestGroupParityCreateOnHost(satelliteId, host, name, options, retryOf)
      : options !== undefined
        ? await annexClient.requestGroupParityCreateOnHost(satelliteId, host, name, options)
        : await annexClient.requestGroupParityCreateOnHost(satelliteId, host, name);
    return res.outcome;
  });
  bindOperationIpc<Parameters<typeof ipcMain.handle>[1]>('host-availability', (channel, handler) => ipcMain.handle(channel, handler), withHostSender(async (event, rawTarget: unknown, rawChange?: unknown) => {
    const frame = event.senderFrame;
    const controller = new AbortController();
    const retired = () => controller.abort();
    const current = () => {
      if (controller.signal.aborted || !BrowserWindow.fromWebContents(event.sender) || !frame || frame !== event.sender.mainFrame) throw new Error('availability_human_window_required');
    };
    current();
    const target = parseHostAvailabilityTarget(rawTarget);
    const change = rawChange === undefined ? undefined : parseHostAvailabilityChange(rawChange);
    if (!target || change === null) throw new Error('invalid_availability_change');
    event.sender.once('destroyed', retired);
    try {
      if (target.kind === 'remote') return change ? await annexClient.patchHostAvailability(target.fingerprint, change, controller.signal)
        : await annexClient.requestHostAvailability(target.fingerprint, controller.signal);
      const host = await import('../services/host-availability-host');
      current();
      if (change) return await withSettingsSurface('ui', undefined, () => host.changeHostAvailability(change, current));
      const result = host.hostAvailability.read(); current(); return result;
    } finally { event.sender.off('destroyed', retired); }
  }, IPC.ANNEX_CLIENT.HOST_AVAILABILITY), IPC.ANNEX_CLIENT.HOST_AVAILABILITY);

  ipcMain.handle(IPC.ANNEX_CLIENT.STARTUP_STATUS, withHostSender(async (event, fingerprint: unknown) => {
    if (typeof fingerprint !== 'string' || !fingerprint || fingerprint.length > 256) throw new Error('invalid_startup_target');
    const frame = event.senderFrame, controller = new AbortController();
    const current = () => {
      if (controller.signal.aborted || !BrowserWindow.fromWebContents(event.sender) || !frame || frame !== event.sender.mainFrame) throw new Error('startup_human_window_required');
    };
    current();
    const retired = () => controller.abort();
    event.sender.once('destroyed', retired);
    try {
      const { probeStartupStatus } = await import('../services/annex-startup-probe');
      current();
      const result = await probeStartupStatus(fingerprint, current, controller.signal);
      current(); return result;
    } finally { event.sender.off('destroyed', retired); }
  }, IPC.ANNEX_CLIENT.STARTUP_STATUS));

  const relationshipHuman = (event: Electron.IpcMainInvokeEvent) => {
    assertHumanWindow(event, 'Relationship controls require the application main-frame human UI.');
  };
  ipcMain.handle(IPC.ANNEX_CLIENT.RELATIONSHIP_VIEW, withHostValidatedArgs([host, objectArg()], (event, host, selection) => {
    relationshipHuman(event); return annexClient.requestRelationshipView(host, parseRelationshipSelection(selection));
  }, IPC.ANNEX_CLIENT.RELATIONSHIP_VIEW));
  ipcMain.handle(IPC.ANNEX_CLIENT.RELATIONSHIP_ADMIT, withHostValidatedArgs([host, objectArg(), stringArg({ maxLength: 8192 }), objectArg()], (event, host, selection, readToken, action) => {
    relationshipHuman(event); return annexClient.requestRelationshipAdmit(host, parseRelationshipSelection(selection), readToken, parseRelationshipAction(action));
  }, IPC.ANNEX_CLIENT.RELATIONSHIP_ADMIT));
  ipcMain.handle(IPC.ANNEX_CLIENT.RELATIONSHIP_SUBMIT, withHostValidatedArgs([host, objectArg()], (event, host, admission) => {
    relationshipHuman(event); return annexClient.requestRelationshipSubmit(host, parseRelationshipAdmission(admission));
  }, IPC.ANNEX_CLIENT.RELATIONSHIP_SUBMIT));
  ipcMain.handle(IPC.ANNEX_CLIENT.RELATIONSHIP_STATUS, withHostValidatedArgs([host, objectArg()], (event, host, admission) => {
    relationshipHuman(event); return annexClient.requestRelationshipStatus(host, parseRelationshipAdmission(admission));
  }, IPC.ANNEX_CLIENT.RELATIONSHIP_STATUS));
  ipcMain.handle(IPC.ANNEX_CLIENT.AGENT_HELPER_TEMPLATE, withHostSender(async (event, host: string, action: string, raw: unknown) => {
    assertHumanWindow(event, 'agent_helper_template_human_window_required');
    stringArg({ minLength: 1, maxLength: 256 })(host, 'host');
    if (action === 'read' && isAgentHelperTemplateTarget(raw)) return annexClient.requestAgentHelperTemplate(host, raw);
    if (action === 'admit') return annexClient.admitAgentHelperTemplate(host, parseAgentHelperTemplateChange(raw));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const input = raw as Record<string, unknown>;
      if (isAgentHelperTemplateTarget(input.target) && Object.keys(input).every(k => ['target', 'operation', 'admission'].includes(k))) {
        if (action === 'submit' && isAgentHelperTemplateAdmission(input)) return annexClient.submitAgentHelperTemplate(host, input.target, input);
        if (action === 'status' && typeof input.operation === 'string' && /^[a-f0-9-]{36}$/.test(input.operation) && input.admission === undefined) return annexClient.requestAgentHelperTemplateOutcome(host, input.target, input.operation);
      }
    }
    throw new Error('agent_helper_template_invalid');
  }, IPC.ANNEX_CLIENT.AGENT_HELPER_TEMPLATE));
  // Human-click surfaces only: a main-frame request from a real window, never an agent or tool.
  const humanWindow = (event: Electron.IpcMainInvokeEvent, code: string) => {
    if (!BrowserWindow.fromWebContents(event.sender) || !event.senderFrame || event.senderFrame !== event.sender.mainFrame) throw new Error(code);
  };
  const humanOnly = (prefix: string) => (event: Electron.IpcMainInvokeEvent): [] => { humanWindow(event, `${prefix}_human_window_required`); return []; };
  ipcMain.handle(IPC.ANNEX_CLIENT.CHECKPOINT_OPERATION, reviewedOperationHandler(IPC.ANNEX_CLIENT.CHECKPOINT_OPERATION, humanOnly('checkpoint'), {
    prefix: 'checkpoint', isTarget: isCheckpointTarget, changeKeys: ['target', 'revision', 'action', 'force'],
    isChange: (change: Record<string, unknown>): change is Record<string, unknown> & CheckpointChange => isCheckpointTarget(change.target) && isRevision(change.revision) && (change.action === 'revert' || change.action === 'undo')
      && (change.force === undefined || typeof change.force === 'boolean') && !(change.action === 'undo' && change.force === true),
    read: annexClient.requestCheckpoint, submit: annexClient.submitCheckpoint, outcome: annexClient.requestCheckpointOutcome,
    review: (host, { target, revision, action, force }) => annexClient.reviewCheckpoint(host, { target, revision, action, ...(force !== undefined && { force }) }),
  }));
  ipcMain.handle(IPC.ANNEX_CLIENT.AGENT_ICON, reviewedOperationHandler(IPC.ANNEX_CLIENT.AGENT_ICON, humanOnly('agent_icon'), {
    prefix: 'agent_icon', isTarget: isAgentIconTarget, changeKeys: ['target', 'revision', 'action', 'image'],
    isChange: (change: Record<string, unknown>): change is Record<string, unknown> & AgentIconChange => isAgentIconTarget(change.target) && isRevision(change.revision)
      && (change.action === 'remove' && Object.keys(change).length === 3 || change.action === 'set' && Object.keys(change).length === 4 && typeof change.image === 'string'
        && change.image.length <= AGENT_ICON_LIMITS.dataUrlChars && change.image.startsWith('data:image/png;base64,')),
    read: annexClient.requestAgentIcon, review: annexClient.reviewAgentIcon, submit: annexClient.submitAgentIcon, outcome: annexClient.requestAgentIconOutcome,
  }));
  ipcMain.handle(IPC.ANNEX_CLIENT.FOLDER_SETTINGS, reviewedOperationHandler(IPC.ANNEX_CLIENT.FOLDER_SETTINGS, humanOnly('folder_setting'), {
    prefix: 'folder_setting', isTarget: isFolderSettingTarget, changeKeys: ['target', 'revision', 'expected', 'value'],
    isChange: (change: Record<string, unknown>): change is Record<string, unknown> & FolderSettingChange => isFolderSettingTarget(change.target) && isRevision(change.revision) && isFolderSettingValue(change.expected) && isFolderSettingValue(change.value),
    // One read lists every folder setting, so it names no target.
    otherRead: (action, _raw, host) => action === 'read' ? annexClient.requestFolderSettings(host) : undefined,
    review: annexClient.reviewFolderSetting, submit: annexClient.submitFolderSetting, outcome: annexClient.requestFolderSettingOutcome,
  }));
  ipcMain.handle(IPC.ANNEX_CLIENT.PAIRING_RECOVERY, withHostSender(async (event, fingerprint: unknown, raw: unknown) => {
    const frame = event.senderFrame, window = BrowserWindow.fromWebContents(event.sender), controller = new AbortController();
    const current = () => {
      if (!window || window.isDestroyed() || BrowserWindow.fromWebContents(event.sender) !== window
        || controller.signal.aborted || !frame || frame !== event.sender.mainFrame) throw new Error('pairing_recovery_human_window_required');
    };
    const navigate = (_event: Electron.Event, _url: string, isSameDocument: boolean, isMainFrame: boolean) => { if (isMainFrame && !isSameDocument) retire(); };
    const retire = () => controller.abort();
    current(); stringArg({ minLength: 1, maxLength: 256 })(fingerprint, 'fingerprint');
    const request = parsePairingRecoveryRequest(raw);
    if (!request) throw new Error('invalid_pairing_recovery_request');
    event.sender.once('destroyed', retire);
    event.sender.on('did-start-navigation', navigate);
    try {
      const result = await annexClient.requestPairingRecovery(fingerprint as string, request, controller.signal);
      current(); return result;
    } finally { event.sender.off('destroyed', retire); event.sender.off('did-start-navigation', navigate); }
  }, IPC.ANNEX_CLIENT.PAIRING_RECOVERY));

  const terminalDropWindows = new WeakSet<Electron.WebContents>();
  const terminalDropWindow = (event: Electron.IpcMainInvokeEvent, host: unknown): number => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window || window.isDestroyed() || !event.senderFrame || event.senderFrame !== event.sender.mainFrame) throw new Error('terminal_drop_human_window_required');
    stringArg({ minLength: 1, maxLength: 256 })(host, 'host');
    if (!terminalDropWindows.has(event.sender)) {
      terminalDropWindows.add(event.sender);
      const id = event.sender.id;
      const navigate = (_event: Electron.Event, _url: string, isSameDocument: boolean, isMainFrame: boolean) => { if (isMainFrame && !isSameDocument) retire(); };
      const retire = () => annexClient.retireTerminalDropWindow(id);
      event.sender.once('destroyed', retire);
      event.sender.on('did-start-navigation', navigate);
    }
    return event.sender.id;
  };
  ipcMain.handle(IPC.ANNEX_CLIENT.TERMINAL_DROP_CAPTURE, withHostSender((event, host: string, terminal: string) => {
    const window = terminalDropWindow(event, host); stringArg({ minLength: 1, maxLength: 256 })(terminal, 'terminal');
    return annexClient.captureTerminalDrop(window, host, terminal);
  }, IPC.ANNEX_CLIENT.TERMINAL_DROP_CAPTURE));
  ipcMain.handle(IPC.ANNEX_CLIENT.TERMINAL_DROP_BEGIN, withHostSender((event, host: string, terminal: string, intent: LocalTerminalDropIntent, manifest: TerminalDropManifest) => {
    const window = terminalDropWindow(event, host); stringArg({ minLength: 1, maxLength: 256 })(terminal, 'terminal');
    return annexClient.beginTerminalDrop(window, host, terminal, intent, manifest);
  }, IPC.ANNEX_CLIENT.TERMINAL_DROP_BEGIN));
  ipcMain.handle(IPC.ANNEX_CLIENT.TERMINAL_DROP_CHUNK, withHostSender((event, host: string, admission: LocalTerminalDropOperation, index: number, offset: number, data: string) =>
    annexClient.appendTerminalDrop(terminalDropWindow(event, host), host, admission, index, offset, data), IPC.ANNEX_CLIENT.TERMINAL_DROP_CHUNK));
  ipcMain.handle(IPC.ANNEX_CLIENT.TERMINAL_DROP_COMMIT, withHostSender((event, host: string, admission: LocalTerminalDropOperation) =>
    annexClient.commitTerminalDrop(terminalDropWindow(event, host), host, admission), IPC.ANNEX_CLIENT.TERMINAL_DROP_COMMIT));
  ipcMain.handle(IPC.ANNEX_CLIENT.TERMINAL_DROP_STATUS, withHostSender((event, host: string, operation: string) =>
    annexClient.terminalDropStatus(terminalDropWindow(event, host), host, operation), IPC.ANNEX_CLIENT.TERMINAL_DROP_STATUS));

  const fileWatchWindows = new WeakSet<Electron.WebContents>();
  const fileWatchWindow = (event: Electron.IpcMainInvokeEvent) => {
    const frame = event.senderFrame, window = BrowserWindow.fromWebContents(event.sender);
    if (!window || window.isDestroyed() || !frame || frame !== event.sender.mainFrame) throw new Error('watch_human_window_required');
    const sender = event.sender, id = sender.id;
    if (!fileWatchWindows.has(sender)) {
      fileWatchWindows.add(sender);
      const navigate = (_event: Electron.Event, _url: string, isSameDocument: boolean, isMainFrame: boolean) => { if (isMainFrame && !isSameDocument) retire(); };
      const retire = () => annexClient.retireRemoteFileWatchWindow(id);
      sender.once('destroyed', retire); sender.on('did-start-navigation', navigate);
    }
    return { id, current: () => !sender.isDestroyed() && !window.isDestroyed() && BrowserWindow.fromWebContents(sender) === window && sender.mainFrame === frame };
  };
  ipcMain.handle(IPC.ANNEX_CLIENT.FILE_WATCH_START, withHostSender((event, host: string, watch: string, intent: unknown) => {
    const window = fileWatchWindow(event);
    stringArg({ minLength: 1, maxLength: 256 })(host, 'host'); stringArg({ minLength: 1, maxLength: 128 })(watch, 'watch');
    return annexClient.startRemoteFileWatch(window.id, host, watch, intent, update => {
      if (window.current()) event.sender.send(IPC.ANNEX_CLIENT.FILE_WATCH_EVENT, update);
    }, window.current);
  }, IPC.ANNEX_CLIENT.FILE_WATCH_START));
  ipcMain.handle(IPC.ANNEX_CLIENT.FILE_WATCH_STOP, withHostSender((event, watch: string) => {
    const window = fileWatchWindow(event); stringArg({ minLength: 1, maxLength: 128 })(watch, 'watch');
    annexClient.stopRemoteFileWatch(window.id, watch);
  }, IPC.ANNEX_CLIENT.FILE_WATCH_STOP));

  const instructionDocuments = new WeakMap<Electron.WebContents, annexClient.InstructionDocumentScope>();
  const instructionDocument = (event: Electron.IpcMainInvokeEvent): annexClient.InstructionDocumentScope => {
    const sender = event.sender, frame = event.senderFrame, window = BrowserWindow.fromWebContents(sender);
    const refuse = () => { throw new Error('agent_instructions_human_window_required'); };
    if (!window || window.isDestroyed() || sender.isDestroyed() || !frame || frame !== sender.mainFrame) return refuse();
    const existing = instructionDocuments.get(sender);
    if (existing) { existing.current(); return existing; }
    const controller = new AbortController();
    const scope: annexClient.InstructionDocumentScope = { nonce: randomBytes(16).toString('hex'), signal: controller.signal,
      current() {
        if (controller.signal.aborted || sender.isDestroyed() || window.isDestroyed() || frame !== sender.mainFrame
          || BrowserWindow.fromWebContents(sender) !== window) refuse();
      } };
    const navigate = (_event: Electron.Event, _url: string, isSameDocument: boolean, isMainFrame: boolean) => { if (isMainFrame && !isSameDocument) retire(); };
    const retire = () => {
      controller.abort();
      if (instructionDocuments.get(sender) === scope) instructionDocuments.delete(sender);
      sender.off('destroyed', retire); sender.off('did-start-navigation', navigate);
    };
    sender.once('destroyed', retire); sender.on('did-start-navigation', navigate);
    instructionDocuments.set(sender, scope); return scope;
  };
  ipcMain.handle(IPC.ANNEX_CLIENT.GET_NOTIFICATION_SETTINGS, withHostSender(async (event, host: string) => {
    const document = instructionDocument(event);
    stringArg({ minLength: 1, maxLength: 256 })(host, 'host');
    const result = await annexClient.requestNotificationSettings(host, document); document.current(); return result;
  }, IPC.ANNEX_CLIENT.GET_NOTIFICATION_SETTINGS));
  ipcMain.handle(IPC.ANNEX_CLIENT.GET_MANAGED_LIBRARY, withHostSender(async (event, host: string, query: unknown) => {
    const document = instructionDocument(event);
    stringArg({ minLength: 1, maxLength: 256 })(host, 'host');
    if (!isManagedLibraryQuery(query)) throw new Error('managed_library_invalid');
    const result = await annexClient.requestManagedLibrary(host, query, document); document.current(); return result;
  }, IPC.ANNEX_CLIENT.GET_MANAGED_LIBRARY));
  ipcMain.handle(IPC.ANNEX_CLIENT.GET_AGENT_APP_DEFAULTS, withHostSender(async (event, host: string) => {
    const document = instructionDocument(event);
    stringArg({ minLength: 1, maxLength: 256 })(host, 'host');
    const result = await annexClient.requestAgentAppDefaults(host, document); document.current(); return result;
  }, IPC.ANNEX_CLIENT.GET_AGENT_APP_DEFAULTS));
  ipcMain.handle(IPC.ANNEX_CLIENT.GET_OTHER_APP_PREFERENCES, withHostSender(async (event, host: string) => {
    const document = instructionDocument(event);
    stringArg({ minLength: 1, maxLength: 256 })(host, 'host');
    const result = await annexClient.requestOtherAppPreferences(host, document); document.current(); return result;
  }, IPC.ANNEX_CLIENT.GET_OTHER_APP_PREFERENCES));
  const openDocument = (event: Electron.IpcMainInvokeEvent): [annexClient.InstructionDocumentScope] => [instructionDocument(event)];
  ipcMain.handle(IPC.ANNEX_CLIENT.AGENT_INSTRUCTIONS, reviewedOperationHandler(IPC.ANNEX_CLIENT.AGENT_INSTRUCTIONS, openDocument, {
    prefix: 'agent_instructions', isTarget: isAgentInstructionsTarget, changeKeys: ['target', 'revision', 'content', 'readProof'], isChange: withReadProof(isAgentInstructionsChange),
    read: annexClient.requestAgentInstructions, review: annexClient.reviewAgentInstructions, submit: annexClient.submitAgentInstructions, outcome: annexClient.requestAgentInstructionsOutcome,
  }));
  ipcMain.handle(IPC.ANNEX_CLIENT.AGENT_PROVIDER_SKILLS, reviewedOperationHandler(IPC.ANNEX_CLIENT.AGENT_PROVIDER_SKILLS, openDocument, {
    prefix: 'agent_provider_skills', isTarget: isAgentProviderSkillsTarget, changeKeys: ['target', 'revision', 'content', 'readProof'], isChange: withReadProof(isAgentProviderSkillsChange),
    otherRead: (action, raw, host, document) => action === 'inventory' && isAgentProviderSkillsAgent(raw) ? annexClient.requestAgentProviderSkillsInventory(host, raw, document) : undefined,
    read: annexClient.requestAgentProviderSkills, review: annexClient.reviewAgentProviderSkills, submit: annexClient.submitAgentProviderSkills, outcome: annexClient.requestAgentProviderSkillsOutcome,
  }));
  ipcMain.handle(IPC.ANNEX_CLIENT.MANAGED_HOOKS, withHostValidatedArgs(
    [stringArg({ maxLength: 256 }), objectArg<ManagedSetupTarget>({ validate: isManagedSetupTarget }), objectArg<RemoteHookRequest>({ validate: isRemoteHookRequest })],
    async (event, host, target, request) => {
      const document = instructionDocument(event);
      const result = await annexClient.requestManagedHooks(host, target, request, document);
      document.current(); return result;
    }, IPC.ANNEX_CLIENT.MANAGED_HOOKS));
  ipcMain.handle(IPC.ANNEX_CLIENT.MANAGED_SETUP, reviewedOperationHandler(IPC.ANNEX_CLIENT.MANAGED_SETUP, openDocument, {
    prefix: 'managed_setup', isTarget: isManagedSetupTarget, changeKeys: ['target', 'revision', 'setup', 'readProof'], isChange: withReadProof(isManagedSetupChange),
    read: annexClient.requestManagedSetup, review: annexClient.reviewManagedSetup, submit: annexClient.submitManagedSetup, outcome: annexClient.requestManagedSetupOutcome,
  }));
  ipcMain.handle(IPC.ANNEX_CLIENT.MANAGED_PARTS, reviewedOperationHandler(IPC.ANNEX_CLIENT.MANAGED_PARTS, openDocument, {
    prefix: 'managed_parts', isTarget: isManagedPartTarget, changeKeys: ['target', 'revision', 'action', 'draft', 'readProof'], isChange: withReadProof(isManagedPartChange),
    read: annexClient.requestManagedParts, review: annexClient.reviewManagedParts, submit: annexClient.submitManagedParts, outcome: annexClient.requestManagedPartsOutcome,
  }));
  ipcMain.handle(IPC.ANNEX_CLIENT.MANAGED_SKILLS, reviewedOperationHandler(IPC.ANNEX_CLIENT.MANAGED_SKILLS, openDocument, {
    prefix: 'managed_skills', isTarget: isManagedPartTarget, changeKeys: ['target', 'revision', 'action', 'draft', 'readProof'], isChange: isLocalManagedSkillChange,
    read: annexClient.requestManagedSkills, review: annexClient.reviewManagedSkills, submit: annexClient.submitManagedSkills, outcome: annexClient.requestManagedSkillsOutcome,
  }));
  ipcMain.handle(IPC.ANNEX_CLIENT.MANAGED_MCPS, reviewedOperationHandler(IPC.ANNEX_CLIENT.MANAGED_MCPS, openDocument, {
    prefix: 'managed_mcps', isTarget: isManagedPartTarget, changeKeys: ['target', 'revision', 'action', 'draft', 'readProof'], isChange: isLocalManagedMcpChange,
    read: annexClient.requestManagedMcps, review: annexClient.reviewManagedMcps, submit: annexClient.submitManagedMcps, outcome: annexClient.requestManagedMcpsOutcome,
  }));
  ipcMain.handle(IPC.ANNEX_CLIENT.AGENT_LAUNCH_CATALOG, withHostSender(async (event, host: string, target: unknown) => {
    const document = instructionDocument(event);
    stringArg({ minLength: 1, maxLength: 256 })(host, 'host');
    if (!isAgentLaunchCatalogTarget(target)) throw new Error('agent_launch_catalog_invalid');
    const result = await annexClient.requestAgentLaunchCatalog(host, target, document);
    document.current(); return result;
  }, IPC.ANNEX_CLIENT.AGENT_LAUNCH_CATALOG));
  ipcMain.handle(IPC.ANNEX_CLIENT.MANAGED_TEMPLATES, reviewedOperationHandler(IPC.ANNEX_CLIENT.MANAGED_TEMPLATES, openDocument, {
    prefix: 'managed_templates', isTarget: isTemplateTarget, changeKeys: ['target', 'revision', 'action', 'draft', 'consumers', 'readProof'], isChange: withReadProof(isTemplateChange),
    read: annexClient.requestManagedTemplates, review: annexClient.reviewManagedTemplates, submit: annexClient.submitManagedTemplates, outcome: annexClient.requestManagedTemplatesOutcome,
  }));
  ipcMain.handle(IPC.ANNEX_CLIENT.AGENT_PROVIDER_MCP, reviewedOperationHandler(IPC.ANNEX_CLIENT.AGENT_PROVIDER_MCP, openDocument, {
    prefix: 'agent_provider_mcp', isTarget: isAgentProviderMcpTarget, changeKeys: ['target', 'revision', 'content', 'readProof'], isChange: withReadProof(isAgentProviderMcpChange),
    isTooLarge: change => withReadProof(isAgentProviderMcpChangeShape)(change) && !providerMcpMessageFits({ revision: change.revision, content: change.content }),
    read: annexClient.requestAgentProviderMcp, review: annexClient.reviewAgentProviderMcp, submit: annexClient.submitAgentProviderMcp, outcome: annexClient.requestAgentProviderMcpOutcome,
  }));
  ipcMain.handle(IPC.ANNEX_CLIENT.AGENT_PERMISSIONS, reviewedOperationHandler(IPC.ANNEX_CLIENT.AGENT_PERMISSIONS, openDocument, {
    prefix: 'agent_permissions', isTarget: isAgentPermissionsTarget, changeKeys: ['target', 'revision', 'content', 'readProof'], isChange: withReadProof(isAgentPermissionsChange),
    isTooLarge: change => withReadProof(isAgentPermissionsChangeShape)(change) && !permissionsMessageFits({ revision: change.revision, content: change.content }),
    read: annexClient.requestAgentPermissions, review: annexClient.reviewAgentPermissions, submit: annexClient.submitAgentPermissions, outcome: annexClient.requestAgentPermissionsOutcome,
  }));

}
