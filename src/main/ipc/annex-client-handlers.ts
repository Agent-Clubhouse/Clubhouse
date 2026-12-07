import { isLocalManagedMcpChange } from '../../shared/remote-managed-mcps';
import { isLocalManagedSkillChange } from '../../shared/remote-managed-payloads';
import { isManagedPartTarget, isManagedPartChange } from '../../shared/remote-managed-parts';
import { isTemplateTarget, isTemplateChange } from '../../shared/remote-managed-templates';
import { isManagedSetupTarget, isManagedSetupChange } from '../../shared/remote-managed-setup';
import { humanRoleWindow } from '../services/human-role-window';
import { isAgentLaunchCatalogTarget } from '../../shared/remote-agent-launch-catalog';
import { isCheckpointTarget } from '../../shared/remote-checkpoint-operation';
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
import { stringArg, numberArg, objectArg, arrayArg, booleanArg, digestSinceArg, withHostSender, withHostValidatedArgs } from './validation';
import type { DigestSince } from '../../shared/group-project-types';
import { parseHostAvailabilityTarget, parseHostAvailabilityChange } from '../../shared/host-availability';
import { withSettingsSurface } from '../services/settings-audit';
import type { RemoteActionIntent } from '../../shared/remote-actions';
import type { HelperSettingsIntent } from '../../shared/remote-helper-settings';
import type { RemoteFileRequest } from '../../shared/annex-files';
import { parseRelationshipAction, parseRelationshipAdmission, parseRelationshipSelection } from '../../shared/remote-relationships';
import { parseSoundPackImport } from '../services/sound-pack-import-model';
import type { SoundPackImportCommit } from '../../shared/remote-sound-pack-import';
import type { LocalTerminalDropIntent, TerminalDropManifest, LocalTerminalDropOperation } from '../../shared/terminal-file-drop';
import { parseAgentHelperTemplateChange } from '../services/annex-agent-helper-template';
import { isAgentHelperTemplateTarget, isAgentHelperTemplateAdmission } from '../../shared/remote-agent-helper-template';
import { isAgentIconTarget, AGENT_ICON_LIMITS } from '../../shared/remote-agent-icon';
import { isFolderSettingTarget, isFolderSettingValue } from '../../shared/remote-folder-setting';
import { isHostOperationCommit, isRevision } from '../../shared/remote-host-operation';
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

export function registerAnnexClientHandlers(): void {
  ipcMain.handle(IPC.ANNEX_CLIENT.UPDATE_RECOVERY, withHostValidatedArgs([stringArg(), objectArg<UpdateRecoveryAction>({ optional: true })], async (event, fingerprint, action) => {
    if (!BrowserWindow.fromWebContents(event.sender) || !event.senderFrame || event.senderFrame !== event.sender.mainFrame) throw new Error('Update recovery requires a local Clubhouse window.');
    if (action !== undefined && !isUpdateRecoveryAction(action)) throw new Error('Invalid update recovery action.');
    const controller = new AbortController();
    const retired = () => controller.abort();
    event.sender.once('destroyed', retired);
    try { return await annexClient.requestUpdateRecovery(fingerprint, action, controller.signal); }
    finally { event.sender.off('destroyed', retired); }
  }, IPC.ANNEX_CLIENT.UPDATE_RECOVERY));
  ipcMain.handle(IPC.ANNEX_CLIENT.PROJECT_MANAGEMENT, withHostValidatedArgs([stringArg(), stringArg(), objectArg()], (_event, machine, operation, input) => {
    if (!['add', 'preview', 'close', 'settings', 'update', 'defaults', 'save-defaults', 'reset-preview', 'reset', 'imports', 'cancel-import'].includes(operation)) throw new Error('Unknown project operation');
    return annexClient.requestProjectManagement(machine, operation as import('../../shared/remote-project-management').ProjectManagementOperation, input as Record<string, unknown>);
  }, IPC.ANNEX_CLIENT.PROJECT_MANAGEMENT));
  ipcMain.handle(IPC.ANNEX_CLIENT.GET_APP_SETTINGS, withHostValidatedArgs([stringArg()], (_event, fingerprint) => annexClient.requestAppSettings(fingerprint), IPC.ANNEX_CLIENT.GET_APP_SETTINGS));
  ipcMain.handle(IPC.ANNEX_CLIENT.PATCH_APP_SETTINGS, withHostValidatedArgs([stringArg(), objectArg()], async (event, fingerprint, input) => {
    if (!BrowserWindow.fromWebContents(event.sender) || !event.senderFrame || event.senderFrame !== event.sender.mainFrame) throw new Error('App settings require a local Clubhouse window.');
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

  ipcMain.handle(IPC.ANNEX_CLIENT.CONNECT, withHostValidatedArgs(
    [stringArg(), stringArg({ optional: true })],
    // The second argument (a bearer token) is still accepted for older callers and ignored:
    // satellites authenticate this machine by its pinned certificate.
    (_event, fingerprint, _ignoredBearerToken) => {
      annexClient.connect(fingerprint);
    }, IPC.ANNEX_CLIENT.CONNECT,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.DISCONNECT, withHostValidatedArgs(
    [stringArg()],
    (_event, fingerprint) => {
      annexClient.disconnect(fingerprint);
    }, IPC.ANNEX_CLIENT.DISCONNECT,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.RETRY, withHostValidatedArgs(
    [stringArg()],
    (_event, fingerprint) => {
      annexClient.retry(fingerprint);
    }, IPC.ANNEX_CLIENT.RETRY,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.SCAN, withHostSender(() => {
    annexClient.scan();
  }, IPC.ANNEX_CLIENT.SCAN));

  ipcMain.handle(IPC.ANNEX_CLIENT.GET_DISCOVERED, withHostSender(() => {
    return annexClient.getDiscoveredServices();
  }, IPC.ANNEX_CLIENT.GET_DISCOVERED));

  ipcMain.handle(IPC.ANNEX_CLIENT.PAIR_WITH, withHostValidatedArgs(
    [stringArg(), stringArg()],
    async (_event, fingerprint, pin) => {
      const result = await annexClient.pairWithService(fingerprint, pin);
      if (result.success) noLongerController(result.fingerprint);
      return result;
    }, IPC.ANNEX_CLIENT.PAIR_WITH,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.PROBE_SERVICE, withHostValidatedArgs(
    [stringArg()],
    async (_event, fingerprint) => {
      return annexClient.probeService(fingerprint);
    }, IPC.ANNEX_CLIENT.PROBE_SERVICE,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.PAIR_WITH_LINK, withHostValidatedArgs(
    [stringArg(), stringArg({ optional: true })],
    async (_event, link, addressOverride) => {
      const result = await annexClient.pairWithLink(link, addressOverride);
      if (result.success) noLongerController(result.fingerprint);
      return result;
    }, IPC.ANNEX_CLIENT.PAIR_WITH_LINK,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.PAIR_WITH_ENDPOINT, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg()],
    async (_event, address, pin, certificateFingerprint) => {
      const result = await annexClient.pairWithEndpoint(address, pin, certificateFingerprint);
      if (result.success) noLongerController(result.fingerprint);
      return result;
    }, IPC.ANNEX_CLIENT.PAIR_WITH_ENDPOINT,
  ));

  // Proxy IPC: send PTY input to a satellite's agent
  ipcMain.handle(IPC.ANNEX_CLIENT.PTY_INPUT, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg()],
    (_event, satelliteId, agentId, data) => {
      return annexClient.sendToSatellite(satelliteId, {
        type: 'pty:input',
        payload: { agentId, data },
      });
    }, IPC.ANNEX_CLIENT.PTY_INPUT,
  ));

  // Proxy IPC: send binary PTY input (one byte per character) to a satellite
  ipcMain.handle(IPC.ANNEX_CLIENT.PTY_INPUT_BINARY, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg()],
    (_event, satelliteId, agentId, data) => {
      // ASCII is the same bytes as text, which every host takes. Anything else goes as `binary`.
      // eslint-disable-next-line no-control-regex -- The ASCII byte range decides whether PTY input can use the text transport unchanged.
      const payload = /^[\x00-\x7f]*$/.test(data) ? { agentId, data } : { agentId, binary: data };
      return annexClient.sendToSatellite(satelliteId, { type: 'pty:input', payload });
    }, IPC.ANNEX_CLIENT.PTY_INPUT_BINARY,
  ));

  // Proxy IPC: resize PTY on a satellite's agent
  ipcMain.handle(IPC.ANNEX_CLIENT.PTY_RESIZE, withHostValidatedArgs(
    [stringArg(), stringArg(), numberArg(), numberArg()],
    (_event, satelliteId, agentId, cols, rows) => {
      // Also resize the local headless terminal cache so serialization
      // dimensions stay correct for buffer replay on tab switch.
      annexClient.resizeRemoteBuffer(satelliteId, agentId, cols, rows);
      return annexClient.sendToSatellite(satelliteId, {
        type: 'pty:resize',
        payload: { agentId, cols, rows },
      });
    }, IPC.ANNEX_CLIENT.PTY_RESIZE,
  ));

  // Proxy IPC: spawn agent on a satellite
  ipcMain.handle(IPC.ANNEX_CLIENT.AGENT_SPAWN, withHostValidatedArgs(
    [stringArg(), objectArg()],
    async (_event, satelliteId, params) => {
      const result = await annexClient.sendLifecycleCommand(satelliteId, { ...params, type: 'agent.spawn' }) as { agentId?: string };
      if (!result?.agentId) throw new Error('The host did not return the spawned agent. Check it before retrying.');
      return result.agentId;
    }, IPC.ANNEX_CLIENT.AGENT_SPAWN,
  ));

  // Proxy IPC: kill agent on a satellite
  ipcMain.handle(IPC.ANNEX_CLIENT.AGENT_KILL, withHostValidatedArgs(
    [stringArg(), stringArg()],
    (_event, satelliteId, agentId) => {
      return annexClient.sendLifecycleCommand(satelliteId, { type: 'agent.stop', agentId, waitForStopped: true });
    }, IPC.ANNEX_CLIENT.AGENT_KILL,
  ));

  // Proxy IPC: wake a sleeping agent on a satellite
  ipcMain.handle(IPC.ANNEX_CLIENT.AGENT_WAKE, withHostValidatedArgs(
    [stringArg(), stringArg(), objectArg({ optional: true })],
    (_event, satelliteId, agentId, options) => {
      const wake = options as { resume?: boolean; mission?: string } | undefined;
      return annexClient.sendLifecycleCommand(satelliteId, { type: 'agent.start', agentId, resume: wake?.resume, message: wake?.mission });
    }, IPC.ANNEX_CLIENT.AGENT_WAKE,
  ));

  // Fetch PTY buffer for a remote agent from its satellite
  ipcMain.handle(IPC.ANNEX_CLIENT.PTY_GET_BUFFER, withHostValidatedArgs(
    [stringArg(), stringArg()],
    async (_event, satelliteId, agentId) => {
      return annexClient.requestPtyBuffer(satelliteId, agentId);
    }, IPC.ANNEX_CLIENT.PTY_GET_BUFFER,
  ));

  // The same buffer with the seq it includes, for seq-ordered replay (#2324)
  ipcMain.handle(IPC.ANNEX_CLIENT.PTY_GET_BUFFER_SNAPSHOT, withHostValidatedArgs(
    [stringArg(), stringArg()],
    async (_event, satelliteId, agentId) => {
      return annexClient.requestPtyBufferSnapshot(satelliteId, agentId);
    }, IPC.ANNEX_CLIENT.PTY_GET_BUFFER_SNAPSHOT,
  ));

  // Whether a satellite's shell is running a command (#4669)
  ipcMain.handle(IPC.ANNEX_CLIENT.PTY_IS_SHELL_BUSY, withHostValidatedArgs(
    [stringArg(), stringArg()],
    (_event, satelliteId, sessionId) => annexClient.requestShellBusy(satelliteId, sessionId), IPC.ANNEX_CLIENT.PTY_IS_SHELL_BUSY,
  ));

  // Permanently forget a satellite (disconnect + remove peer + clear state)
  ipcMain.handle(IPC.ANNEX_CLIENT.FORGET_SATELLITE, withHostValidatedArgs(
    [stringArg()],
    (_event, fingerprint) => {
      annexClient.forgetSatellite(fingerprint);
      noLongerController(fingerprint);
    }, IPC.ANNEX_CLIENT.FORGET_SATELLITE,
  ));

  // Chat across desktops (#2390): a satellite's chat agents through its phone routes and commands
  ipcMain.handle(IPC.ANNEX_CLIENT.AGENT_SETTINGS, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 240 })],
    (_event, machine, agentId) => annexClient.requestAgentSettings(machine, agentId), IPC.ANNEX_CLIENT.AGENT_SETTINGS,
  ));
  ipcMain.handle(IPC.ANNEX_CLIENT.DISPATCHER_DETAILS, withHostValidatedArgs(
    [stringArg({ maxLength: 240 }), objectArg({ optional: true }), stringArg({ maxLength: 2048, optional: true })],
    (_event, machine, query, expectedAgentId) => query === undefined ? annexClient.requestDispatcherDetails(machine)
      : annexClient.requestDispatcherDetails(machine, query as import('../../shared/selected-dispatcher-details').SelectedDispatcherPageQuery, expectedAgentId), IPC.ANNEX_CLIENT.DISPATCHER_DETAILS,
  ));
  ipcMain.handle(IPC.ANNEX_CLIENT.AGENT_DETAILS, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 240 }), objectArg({ optional: true })],
    (_event, machine, agentId, query) => annexClient.requestAgentDetails(machine, agentId, query as import('../../shared/remote-details-query').RemoteDetailsQuery | undefined), IPC.ANNEX_CLIENT.AGENT_DETAILS,
  ));
  ipcMain.handle(IPC.ANNEX_CLIENT.AGENT_CHANGES, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 240 }), objectArg()],
    (_event, machine, agentId, query) => annexClient.requestAgentChanges(machine, agentId, query), IPC.ANNEX_CLIENT.AGENT_CHANGES,
  ));
  ipcMain.handle(IPC.ANNEX_CLIENT.CONTROLLER_CHAT_PAGE, withHostValidatedArgs(
    [stringArg(), objectArg({ optional: true })],
    (_event, machine, opts) => annexClient.requestControllerChatPage(machine, opts as import('../../shared/controller-chat').ControllerChatQuery), IPC.ANNEX_CLIENT.CONTROLLER_CHAT_PAGE,
  ));
  ipcMain.handle(IPC.ANNEX_CLIENT.CONTROLLER_CHAT_SESSIONS, withHostValidatedArgs(
    [stringArg()],
    (_event, machine) => annexClient.requestControllerChatSessions(machine), IPC.ANNEX_CLIENT.CONTROLLER_CHAT_SESSIONS,
  ));
  ipcMain.handle(IPC.ANNEX_CLIENT.CHAT_PAGE, withHostValidatedArgs(
    [stringArg(), stringArg(), objectArg({ optional: true })],
    (_event, satelliteId, agentId, opts) => annexClient.requestChatPage(satelliteId, agentId, {
      ...(typeof (opts as { beforeSeq?: unknown } | undefined)?.beforeSeq === 'number' && { beforeSeq: (opts as { beforeSeq: number }).beforeSeq }),
      ...(typeof (opts as { limit?: unknown } | undefined)?.limit === 'number' && { limit: (opts as { limit: number }).limit }),
      ...(typeof (opts as { fullEventSeq?: unknown } | undefined)?.fullEventSeq === 'number' && { fullEventSeq: (opts as { fullEventSeq: number }).fullEventSeq }),
      ...(typeof (opts as { sessionId?: unknown } | undefined)?.sessionId === 'string' && { sessionId: (opts as { sessionId: string }).sessionId }),
      ...(typeof (opts as { permissionRequestId?: unknown } | undefined)?.permissionRequestId === 'string' && { permissionRequestId: (opts as { permissionRequestId: string }).permissionRequestId }),
    }), IPC.ANNEX_CLIENT.CHAT_PAGE,
  ));
  ipcMain.handle(IPC.ANNEX_CLIENT.MOBILE_READ, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg({ optional: true }), objectArg<{ refresh?: boolean }>({
      optional: true,
      validate: (opts, argName) => {
        if (Object.keys(opts).some((k) => k !== 'refresh') || (opts.refresh !== undefined && typeof opts.refresh !== 'boolean')) {
          throw new Error(`${argName} must be { refresh?: boolean }`);
        }
      },
    })],
    (_event, satelliteId, resource, id, options) => (
      options !== undefined
        ? annexClient.requestMobileRead(satelliteId, resource, id, options)
        : annexClient.requestMobileRead(satelliteId, resource, id)
    ), IPC.ANNEX_CLIENT.MOBILE_READ,
  ));
  ipcMain.handle(IPC.ANNEX_CLIENT.CHAT_ANSWER, withHostValidatedArgs(
    [stringArg(), objectArg()],
    (_event, satelliteId, command) => annexClient.answerRemoteChatInteraction(satelliteId, command as Record<string, unknown>), IPC.ANNEX_CLIENT.CHAT_ANSWER,
  ));
  ipcMain.handle(IPC.ANNEX_CLIENT.HELPER_ANSWER, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg(), booleanArg({ optional: true })],
    (_event, satelliteId, requestId, answer, force) => {
      if (answer !== 'approve' && answer !== 'decline') throw new Error('Unsupported helper answer');
      return annexClient.answerRemoteHelperRequest(satelliteId, requestId, answer, force);
    }, IPC.ANNEX_CLIENT.HELPER_ANSWER,
  ));
  ipcMain.handle(IPC.ANNEX_CLIENT.RUNTIME_INFO, withHostValidatedArgs(
    [stringArg(), stringArg()],
    (_event, satelliteId, agentId) => annexClient.requestRuntimeInfo(satelliteId, agentId), IPC.ANNEX_CLIENT.RUNTIME_INFO,
  ));
  ipcMain.handle(IPC.ANNEX_CLIENT.RUNTIME_SWITCH, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg(), stringArg({ optional: true })],
    (_event, satelliteId, agentId, mode, expectedRuntime) => {
      if (mode !== 'chat' && mode !== 'terminal' || expectedRuntime !== undefined && expectedRuntime !== 'chat' && expectedRuntime !== 'terminal') throw new Error('Invalid runtime');
      return annexClient.requestRuntimeSwitch(satelliteId, agentId, mode as RuntimeMode, expectedRuntime as RuntimeMode | undefined);
    }, IPC.ANNEX_CLIENT.RUNTIME_SWITCH,
  ));
  ipcMain.handle(IPC.ANNEX_CLIENT.CHAT_COMMAND, withHostValidatedArgs(
    [stringArg(), objectArg()],
    (_event, satelliteId, command) => annexClient.sendChatCommand(satelliteId, command as Record<string, unknown>), IPC.ANNEX_CLIENT.CHAT_COMMAND,
  ));
  ipcMain.handle(IPC.ANNEX_CLIENT.RESPOND_PERMISSION, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg(), stringArg(), stringArg({ optional: true, maxLength: 80 })],
    (_event, satelliteId, agentId, requestId, decision, reviewedDigest) => {
      if (decision !== 'allow' && decision !== 'deny') throw new Error('Invalid permission decision');
      return reviewedDigest === undefined
        ? annexClient.respondPermission(satelliteId, agentId, requestId, decision)
        : annexClient.respondPermission(satelliteId, agentId, requestId, decision, reviewedDigest);
    }, IPC.ANNEX_CLIENT.RESPOND_PERMISSION,
  ));

  // A typed host for a satellite, such as its tailnet name (#3058)
  ipcMain.handle(IPC.ANNEX_CLIENT.SET_SATELLITE_HOST, withHostValidatedArgs(
    [stringArg(), stringArg({ minLength: 0, maxLength: 300 })],
    (_event, fingerprint, host) => annexClient.setSatelliteHost(fingerprint, host), IPC.ANNEX_CLIENT.SET_SATELLITE_HOST,
  ));

  // Forget all satellites (disconnect all + remove all peers + clear state)
  ipcMain.handle(IPC.ANNEX_CLIENT.FORGET_ALL_SATELLITES, withHostSender(() => {
    const forgotten = annexPeers.listPeers().filter((p) => p.role !== 'controller').map((p) => p.fingerprint);
    annexClient.forgetAllSatellites();
    // Members also had connections to this machine: cut those too.
    for (const fingerprint of forgotten) noLongerController(fingerprint);
  }, IPC.ANNEX_CLIENT.FORGET_ALL_SATELLITES));

  ipcMain.handle(IPC.ANNEX_CLIENT.FILE_OPERATION, withHostValidatedArgs(
    [stringArg(), stringArg(), objectArg<RemoteFileRequest>()],
    (_event, satelliteId, projectId, request) => annexClient.requestFileOperation(satelliteId, projectId, request), IPC.ANNEX_CLIENT.FILE_OPERATION,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.HUMAN_ACTIONS, withHostSender(async (event, host: string, action: string, value?: unknown) => {
    if (!BrowserWindow.fromWebContents(event.sender) || !event.senderFrame || event.senderFrame !== event.sender.mainFrame) throw new Error('actions_human_window_required');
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
    if (!BrowserWindow.fromWebContents(event.sender) || !event.senderFrame || event.senderFrame !== event.sender.mainFrame) throw new Error('marketplace_local_human_surface_required');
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
    if (!BrowserWindow.fromWebContents(event.sender) || !event.senderFrame || event.senderFrame !== event.sender.mainFrame) throw new Error('helper_settings_human_window_required');
    stringArg({ minLength: 1, maxLength: 256 })(host, 'host');
    if (action === 'read') return annexClient.requestHelperSettings(host);
    if (action === 'admission') return annexClient.requestHelperSettingsAdmission(host);
    if (action === 'status') { stringArg({ minLength: 1, maxLength: 200 })(value, 'operation'); return annexClient.requestHelperSettingsOutcome(host, value as string); }
    if (action === 'submit') { objectArg<HelperSettingsIntent>()(value, 'intent'); return annexClient.submitHelperSettingsIntent(host, value as HelperSettingsIntent); }
    throw new Error('invalid_helper_settings_request');
  }, IPC.ANNEX_CLIENT.HUMAN_HELPER_SETTINGS));

  // File system proxy: read file tree from satellite
  ipcMain.handle(IPC.ANNEX_CLIENT.FILE_TREE, withHostValidatedArgs(
    [stringArg(), stringArg(), objectArg({ optional: true })],
    async (_event, satelliteId, projectId, options) => {
      return annexClient.requestFileTree(satelliteId, projectId, options);
    }, IPC.ANNEX_CLIENT.FILE_TREE,
  ));

  // File system proxy: read file content from satellite
  ipcMain.handle(IPC.ANNEX_CLIENT.FILE_READ, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg()],
    async (_event, satelliteId, projectId, path) => {
      return annexClient.requestFileRead(satelliteId, projectId, path);
    }, IPC.ANNEX_CLIENT.FILE_READ,
  ));

  // Forward clipboard image to a satellite agent
  ipcMain.handle(IPC.ANNEX_CLIENT.CLIPBOARD_IMAGE, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg(), stringArg()],
    (_event, satelliteId, agentId, base64, mimeType) => {
      return annexClient.sendToSatellite(satelliteId, {
        type: 'clipboard:image',
        payload: { agentId, base64, mimeType },
      });
    }, IPC.ANNEX_CLIENT.CLIPBOARD_IMAGE,
  ));

  // Remote parity handlers (#4666, #4669) — require local main-frame human window
  const assertParityHumanWindow = (event: Electron.IpcMainInvokeEvent, code: string) => {
    if (!BrowserWindow.fromWebContents(event.sender) || !event.senderFrame || event.senderFrame !== event.sender.mainFrame) {
      throw new Error(code);
    }
  };

  // PTY proxy: spawn a shell on a satellite
  ipcMain.handle(IPC.ANNEX_CLIENT.PTY_SPAWN_SHELL, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg(), stringArg({ optional: true }), stringArg({ optional: true })],
    async (event, satelliteId, sessionId, projectId, agentId, worktreeId) => {
      if (worktreeId !== undefined) {
        assertParityHumanWindow(event, 'worktree_parity_human_window_required');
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
  ipcMain.handle(IPC.ANNEX_CLIENT.PTY_CLOSE_SHELL, withHostValidatedArgs(
    [stringArg(), stringArg()],
    async (_event, satelliteId, sessionId) => { await requestRemoteShell(satelliteId, 'pty:close', { sessionId }, annexClient.sendToSatellite); }, IPC.ANNEX_CLIENT.PTY_CLOSE_SHELL,
  ));

  // Git proxy: execute git operation on satellite
  ipcMain.handle(IPC.ANNEX_CLIENT.OPERATION_RECEIPT, withHostValidatedArgs(
    [stringArg(), stringArg()],
    (_event, satelliteId, id) => annexClient.requestOperationReceipt(satelliteId, id), IPC.ANNEX_CLIENT.OPERATION_RECEIPT,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.GIT_OPERATION, withHostValidatedArgs(
    [stringArg(), stringArg(), objectArg()],
    async (event, satelliteId, projectId, params) => {
      const gitParams = params as annexClient.GitOperationParams;
      if (gitParams.worktreeId !== undefined || gitParams.operation === 'list-worktrees') {
        assertParityHumanWindow(event, 'git_parity_human_window_required');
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

  // Session proxy: list sessions on satellite
  ipcMain.handle(IPC.ANNEX_CLIENT.SESSION_RESUME, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg(), stringArg({ optional: true })],
    (_event, host, agentId, sessionId, message) => annexClient.requestSessionResume(host, agentId, sessionId, message), IPC.ANNEX_CLIENT.SESSION_RESUME,
  ));
  ipcMain.handle(IPC.ANNEX_CLIENT.SESSION_LIST, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg(), stringArg({ optional: true })],
    async (_event, satelliteId, agentId, projectId, orchestrator) => {
      return annexClient.requestSessionList(satelliteId, agentId, projectId, orchestrator);
    }, IPC.ANNEX_CLIENT.SESSION_LIST,
  ));

  // Session proxy: read session transcript from satellite
  ipcMain.handle(IPC.ANNEX_CLIENT.SESSION_TRANSCRIPT, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg(), stringArg(), numberArg(), numberArg(), stringArg({ optional: true })],
    async (_event, satelliteId, agentId, sessionId, projectId, offset, limit, orchestrator) => {
      return annexClient.requestSessionTranscript(satelliteId, agentId, sessionId, projectId, offset, limit, orchestrator);
    }, IPC.ANNEX_CLIENT.SESSION_TRANSCRIPT,
  ));

  // Session proxy: get session summary from satellite
  ipcMain.handle(IPC.ANNEX_CLIENT.SESSION_SUMMARY, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg(), stringArg(), stringArg({ optional: true })],
    async (_event, satelliteId, agentId, sessionId, projectId, orchestrator) => {
      return annexClient.requestSessionSummary(satelliteId, agentId, sessionId, projectId, orchestrator);
    }, IPC.ANNEX_CLIENT.SESSION_SUMMARY,
  ));

  // Proxy IPC: create a durable agent on a satellite
  ipcMain.handle(IPC.ANNEX_CLIENT.AGENT_CREATE_DURABLE, withHostValidatedArgs(
    [stringArg(), stringArg(), objectArg()],
    async (_event, satelliteId, projectId, params) => {
      return annexClient.requestCreateDurable(satelliteId, projectId, params as {
        name: string; color: string; model?: string; useWorktree?: boolean;
        orchestrator?: string; freeAgentMode?: boolean; mcpIds?: string[];
      });
    }, IPC.ANNEX_CLIENT.AGENT_CREATE_DURABLE,
  ));

  // Proxy IPC: delete a durable agent on a satellite
  ipcMain.handle(IPC.ANNEX_CLIENT.AGENT_DELETE_DURABLE, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg(), stringArg(), stringArg({ optional: true })],
    async (_event, satelliteId, projectId, agentId, mode, helpers) => {
      // The satellite checks the choice and refuses anything else.
      return annexClient.requestDeleteDurable(satelliteId, projectId, agentId, mode, helpers as 'dispose' | 'keep' | undefined);
    }, IPC.ANNEX_CLIENT.AGENT_DELETE_DURABLE,
  ));

  // Proxy IPC: get worktree status for a remote agent
  ipcMain.handle(IPC.ANNEX_CLIENT.AGENT_WORKTREE_STATUS, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg()],
    async (_event, satelliteId, projectId, agentId) => {
      return annexClient.requestWorktreeStatus(satelliteId, projectId, agentId);
    }, IPC.ANNEX_CLIENT.AGENT_WORKTREE_STATUS,
  ));

  // Remote agent parity read handlers (#4666)
  ipcMain.handle(IPC.ANNEX_CLIENT.AGENT_LIST_HELPERS, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 240 }), stringArg({ maxLength: 240 }), booleanArg({ optional: true }), booleanArg({ optional: true })],
    (_event, satelliteId, projectId, agentId, recursive, includeDisposed) =>
      annexClient.requestAgentHelpers(satelliteId, projectId, agentId, { recursive, includeDisposed }), IPC.ANNEX_CLIENT.AGENT_LIST_HELPERS,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.AGENT_DISPOSE_CHECKS, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 240 }), stringArg({ maxLength: 240 })],
    (_event, satelliteId, projectId, agentId) =>
      annexClient.requestAgentDisposeChecks(satelliteId, projectId, agentId), IPC.ANNEX_CLIENT.AGENT_DISPOSE_CHECKS,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.AGENT_DELETE_HELPERS_PREVIEW, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 240 }), stringArg({ maxLength: 240 }), stringArg()],
    (_event, satelliteId, projectId, agentId, choice) => {
      if (choice !== 'dispose' && choice !== 'keep') throw new Error(`Unknown helper choice: ${choice}`);
      return annexClient.requestAgentDeleteHelpersPreview(satelliteId, projectId, agentId, choice);
    }, IPC.ANNEX_CLIENT.AGENT_DELETE_HELPERS_PREVIEW,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.AGENT_HELPER_ACCESS, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 240 }), stringArg({ maxLength: 240 }), stringArg({ optional: true, maxLength: 64 })],
    (_event, satelliteId, projectId, agentId, helperProvider) =>
      annexClient.requestAgentHelperAccess(satelliteId, projectId, agentId, helperProvider), IPC.ANNEX_CLIENT.AGENT_HELPER_ACCESS,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.AGENT_GET_GRANTS, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 240 }), stringArg({ maxLength: 240 })],
    async (event, satelliteId, projectId, agentId) => {
      if (!BrowserWindow.fromWebContents(event.sender) || !event.senderFrame || event.senderFrame !== event.sender.mainFrame) {
        throw new Error('agent_grants_human_window_required');
      }
      return annexClient.requestAgentGrants(satelliteId, projectId, agentId);
    }, IPC.ANNEX_CLIENT.AGENT_GET_GRANTS,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.AGENT_GET_GRANT_TOOLS, withHostValidatedArgs(
    [stringArg()],
    (_event, satelliteId) => annexClient.requestAgentGrantTools(satelliteId), IPC.ANNEX_CLIENT.AGENT_GET_GRANT_TOOLS,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.AGENT_BACKUP_INFO, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 240 })],
    (_event, satelliteId, projectId) => annexClient.requestAgentBackupInfo(satelliteId, projectId), IPC.ANNEX_CLIENT.AGENT_BACKUP_INFO,
  ));

  // Remote agent parity write handlers (#4666) — require local main-frame human window

  ipcMain.handle(IPC.ANNEX_CLIENT.AGENT_REMOVE_DISPOSED, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 240 }), stringArg({ maxLength: 240 })],
    async (event, satelliteId, projectId, agentId) => {
      assertParityHumanWindow(event, 'agent_parity_human_window_required');
      return annexClient.requestRemoveDisposed(satelliteId, projectId, agentId);
    }, IPC.ANNEX_CLIENT.AGENT_REMOVE_DISPOSED,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.AGENT_REMOVE_DISPOSED_MANY, withHostValidatedArgs(
    [stringArg(), arrayArg(objectArg<{ projectId: string; agentId: string }>({
      validate: (v, name) => {
        if (typeof v.projectId !== 'string' || typeof v.agentId !== 'string' || !v.projectId || !v.agentId) {
          throw new Error(`${name} needs a projectId and an agentId`);
        }
      },
    }), { maxLength: 5000 })],
    async (event, satelliteId, entries) => {
      assertParityHumanWindow(event, 'agent_parity_human_window_required');
      return annexClient.requestRemoveDisposedMany(satelliteId, entries);
    }, IPC.ANNEX_CLIENT.AGENT_REMOVE_DISPOSED_MANY,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.AGENT_TURN_OFF_ORCHESTRATION, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 240 }), stringArg({ maxLength: 240 }), stringArg(), booleanArg({ optional: true })],
    async (event, satelliteId, projectId, agentId, choice, force) => {
      assertParityHumanWindow(event, 'agent_parity_human_window_required');
      if (choice !== 'keep' && choice !== 'dispose' && choice !== 'cancel') throw new Error(`Unknown choice: ${choice}`);
      return annexClient.requestTurnOffOrchestration(satelliteId, projectId, agentId, choice, force);
    }, IPC.ANNEX_CLIENT.AGENT_TURN_OFF_ORCHESTRATION,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.AGENT_UPDATE_SESSION_NAME, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 240 }), stringArg({ maxLength: 240 }), stringArg({ maxLength: 1024 }), stringArg({ optional: true, maxLength: 200 })],
    async (event, satelliteId, projectId, agentId, sessionId, friendlyName) => {
      assertParityHumanWindow(event, 'agent_parity_human_window_required');
      return annexClient.requestUpdateSessionName(satelliteId, projectId, agentId, sessionId, friendlyName ?? null);
    }, IPC.ANNEX_CLIENT.AGENT_UPDATE_SESSION_NAME,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.AGENT_SET_GRANT, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 240 }), stringArg({ maxLength: 240 }), objectArg<Omit<import('../../shared/agent-grant-changes').GrantChange, 'by' | 'at'>>()],
    async (event, satelliteId, projectId, agentId, change) => {
      assertParityHumanWindow(event, 'agent_grants_human_window_required');
      return annexClient.requestSetAgentGrant(satelliteId, projectId, agentId, change);
    }, IPC.ANNEX_CLIENT.AGENT_SET_GRANT,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.AGENT_RESET_GRANTS, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 240 }), stringArg({ maxLength: 240 })],
    async (event, satelliteId, projectId, agentId) => {
      assertParityHumanWindow(event, 'agent_grants_human_window_required');
      return annexClient.requestResetAgentGrants(satelliteId, projectId, agentId);
    }, IPC.ANNEX_CLIENT.AGENT_RESET_GRANTS,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.AGENT_RESTORE_FROM_BACKUP, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 240 })],
    async (event, satelliteId, projectId) => {
      assertParityHumanWindow(event, 'agent_parity_human_window_required');
      return annexClient.requestRestoreFromBackup(satelliteId, projectId);
    }, IPC.ANNEX_CLIENT.AGENT_RESTORE_FROM_BACKUP,
  ));

  // Remote app settings and logging parity (#4140, #4674)
  ipcMain.handle(IPC.ANNEX_CLIENT.APP_GET_LOGGING_SETTINGS, withHostValidatedArgs(
    [stringArg()],
    (_event, satelliteId) => annexClient.requestAppLoggingSettings(satelliteId), IPC.ANNEX_CLIENT.APP_GET_LOGGING_SETTINGS,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.APP_SAVE_LOGGING_SETTINGS, withHostValidatedArgs(
    [stringArg(), objectArg<import('../../shared/remote-app-parity').RemoteLoggingSettingsPatch>()],
    async (event, satelliteId, patch) => {
      assertParityHumanWindow(event, 'app_parity_human_window_required');
      return annexClient.requestSaveAppLoggingSettings(satelliteId, patch);
    }, IPC.ANNEX_CLIENT.APP_SAVE_LOGGING_SETTINGS,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.APP_GET_LOGGING_NAMESPACES, withHostValidatedArgs(
    [stringArg()],
    (_event, satelliteId) => annexClient.requestAppLoggingNamespaces(satelliteId), IPC.ANNEX_CLIENT.APP_GET_LOGGING_NAMESPACES,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.APP_GET_THEME, withHostValidatedArgs(
    [stringArg()],
    (_event, satelliteId) => annexClient.requestAppTheme(satelliteId), IPC.ANNEX_CLIENT.APP_GET_THEME,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.APP_GET_ORCHESTRATOR_SETTINGS, withHostValidatedArgs(
    [stringArg()],
    (_event, satelliteId) => annexClient.requestAppOrchestratorSettings(satelliteId), IPC.ANNEX_CLIENT.APP_GET_ORCHESTRATOR_SETTINGS,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.APP_GET_HEADLESS_SETTINGS, withHostValidatedArgs(
    [stringArg()],
    (_event, satelliteId) => annexClient.requestAppHeadlessSettings(satelliteId), IPC.ANNEX_CLIENT.APP_GET_HEADLESS_SETTINGS,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.APP_GET_ORCHESTRATION_SETTINGS, withHostValidatedArgs(
    [stringArg()],
    (_event, satelliteId) => annexClient.requestAppOrchestrationSettings(satelliteId), IPC.ANNEX_CLIENT.APP_GET_ORCHESTRATION_SETTINGS,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.APP_GET_SESSION_SETTINGS, withHostValidatedArgs(
    [stringArg()],
    (_event, satelliteId) => annexClient.requestAppSessionSettings(satelliteId), IPC.ANNEX_CLIENT.APP_GET_SESSION_SETTINGS,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.APP_GET_EXPERIMENTAL_SETTINGS, withHostValidatedArgs(
    [stringArg()],
    (_event, satelliteId) => annexClient.requestAppExperimentalSettings(satelliteId), IPC.ANNEX_CLIENT.APP_GET_EXPERIMENTAL_SETTINGS,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.APP_GET_USAGE_SUMMARY, withHostValidatedArgs(
    [stringArg(), numberArg({ integer: true, min: 1 }), objectArg<import('../../shared/usage-summary').UsageSummaryOptions>({
      optional: true,
      validate: (options, argName) => {
        if (options.refreshQuota !== true || Object.keys(options).length !== 1) {
          throw new Error(`${argName} must be { refreshQuota: true }`);
        }
      },
    })],
    (_event, satelliteId, days, options) => {
      if (days !== 1 && days !== 7) throw new Error('days must be 1 or 7');
      return options !== undefined
        ? annexClient.requestAppUsageSummary(satelliteId, days, options)
        : annexClient.requestAppUsageSummary(satelliteId, days);
    }, IPC.ANNEX_CLIENT.APP_GET_USAGE_SUMMARY,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.APP_LIST_SOUND_PACKS, withHostValidatedArgs(
    [stringArg()],
    (_event, satelliteId) => annexClient.requestAppSoundPacks(satelliteId), IPC.ANNEX_CLIENT.APP_LIST_SOUND_PACKS,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.APP_GET_UPDATE_STATUS, withHostValidatedArgs(
    [stringArg()],
    (_event, satelliteId) => annexClient.requestAppUpdateStatus(satelliteId), IPC.ANNEX_CLIENT.APP_GET_UPDATE_STATUS,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.APP_SAVE_THEME, withHostValidatedArgs(
    [stringArg(), objectArg<import('../../shared/remote-app-parity').RemoteThemeSaveRequest>()],
    async (event, satelliteId, input) => {
      assertParityHumanWindow(event, 'app_parity_human_window_required');
      return annexClient.requestSaveAppTheme(satelliteId, input);
    }, IPC.ANNEX_CLIENT.APP_SAVE_THEME,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.APP_SAVE_ORCHESTRATOR_SETTINGS, withHostValidatedArgs(
    [stringArg(), objectArg<import('../../shared/remote-app-parity').RemoteOrchestratorSettingsPatch>()],
    async (event, satelliteId, patch) => {
      assertParityHumanWindow(event, 'app_parity_human_window_required');
      return annexClient.requestSaveAppOrchestratorSettings(satelliteId, patch);
    }, IPC.ANNEX_CLIENT.APP_SAVE_ORCHESTRATOR_SETTINGS,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.APP_SET_ORCHESTRATOR_HOOK_SERVER, withHostValidatedArgs(
    [stringArg(), objectArg<import('../../shared/remote-app-parity').RemoteOrchestratorHookServerRequest>()],
    async (event, satelliteId, input) => {
      assertParityHumanWindow(event, 'app_parity_human_window_required');
      return annexClient.requestSetAppOrchestratorHookServer(satelliteId, input);
    }, IPC.ANNEX_CLIENT.APP_SET_ORCHESTRATOR_HOOK_SERVER,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.APP_SAVE_HEADLESS_SETTINGS, withHostValidatedArgs(
    [stringArg(), objectArg<import('../../shared/remote-app-parity').RemoteHeadlessSettingsPatch>()],
    async (event, satelliteId, patch) => {
      assertParityHumanWindow(event, 'app_parity_human_window_required');
      return annexClient.requestSaveAppHeadlessSettings(satelliteId, patch);
    }, IPC.ANNEX_CLIENT.APP_SAVE_HEADLESS_SETTINGS,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.APP_GET_DEFAULT_ACCESS, withHostValidatedArgs(
    [stringArg()],
    (_event, satelliteId) => annexClient.requestAppDefaultAccess(satelliteId), IPC.ANNEX_CLIENT.APP_GET_DEFAULT_ACCESS,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.APP_SET_DEFAULT_ACCESS, withHostValidatedArgs(
    [stringArg(), objectArg<import('../../shared/remote-app-parity').RemoteDefaultAccessRequest>()],
    async (event, satelliteId, input) => {
      assertParityHumanWindow(event, 'app_parity_human_window_required');
      return annexClient.requestSetAppDefaultAccess(satelliteId, input);
    }, IPC.ANNEX_CLIENT.APP_SET_DEFAULT_ACCESS,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.APP_SAVE_ORCHESTRATION_SETTINGS, withHostValidatedArgs(
    [stringArg(), objectArg<import('../../shared/remote-app-parity').RemoteOrchestrationSettingsPatch>()],
    async (event, satelliteId, patch) => {
      assertParityHumanWindow(event, 'app_parity_human_window_required');
      return annexClient.requestSaveAppOrchestrationSettings(satelliteId, patch);
    }, IPC.ANNEX_CLIENT.APP_SAVE_ORCHESTRATION_SETTINGS,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.APP_SAVE_SESSION_SETTINGS, withHostValidatedArgs(
    [stringArg(), objectArg<import('../../shared/remote-app-parity').RemoteSessionSettingsPatch>()],
    async (event, satelliteId, patch) => {
      assertParityHumanWindow(event, 'app_parity_human_window_required');
      return annexClient.requestSaveAppSessionSettings(satelliteId, patch);
    }, IPC.ANNEX_CLIENT.APP_SAVE_SESSION_SETTINGS,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.APP_DELETE_SOUND_PACK, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 100 })],
    async (event, satelliteId, packId) => {
      assertParityHumanWindow(event, 'app_parity_human_window_required');
      return annexClient.requestDeleteAppSoundPack(satelliteId, packId);
    }, IPC.ANNEX_CLIENT.APP_DELETE_SOUND_PACK,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.APP_GET_FEEDBACK_STATUS, withHostValidatedArgs(
    [stringArg()],
    (_event, satelliteId) => annexClient.requestAppFeedbackStatus(satelliteId), IPC.ANNEX_CLIENT.APP_GET_FEEDBACK_STATUS,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.APP_CONNECT_FEEDBACK, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 256 })],
    async (event, satelliteId, invitation) => {
      assertParityHumanWindow(event, 'app_parity_human_window_required');
      return annexClient.requestConnectAppFeedback(satelliteId, invitation);
    }, IPC.ANNEX_CLIENT.APP_CONNECT_FEEDBACK,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.APP_DISCONNECT_FEEDBACK, withHostValidatedArgs(
    [stringArg()],
    async (event, satelliteId) => {
      assertParityHumanWindow(event, 'app_parity_human_window_required');
      return annexClient.requestDisconnectAppFeedback(satelliteId);
    }, IPC.ANNEX_CLIENT.APP_DISCONNECT_FEEDBACK,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.APP_RELEASE_HELD_FEEDBACK, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 128 })],
    async (event, satelliteId, releaseToken) => {
      assertParityHumanWindow(event, 'app_parity_human_window_required');
      return annexClient.requestReleaseHeldAppFeedback(satelliteId, releaseToken);
    }, IPC.ANNEX_CLIENT.APP_RELEASE_HELD_FEEDBACK,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.APP_CLEAR_HELD_FEEDBACK, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 128 })],
    async (event, satelliteId, clearToken) => {
      assertParityHumanWindow(event, 'app_parity_human_window_required');
      return annexClient.requestClearHeldAppFeedback(satelliteId, clearToken);
    }, IPC.ANNEX_CLIENT.APP_CLEAR_HELD_FEEDBACK,
  ));

  // Remote telemetry settings & backfill parity (#4665)
  const telemetryDestinationArg = (value: unknown, argName: string): import('../../shared/telemetry/settings-types').TelemetryDestinationKind => {
    if (value !== 'azure' && value !== 'otlp' && value !== 'framebriar') {
      throw new Error(`Invalid argument ${argName}: must be a telemetry destination`);
    }
    return value;
  };
  const telemetryBackfillRangeArg = (value: unknown, argName: string): import('../../shared/telemetry/settings-types').BackfillRange => {
    if (value !== 'all' && value !== 1 && value !== 7 && value !== 30) {
      throw new Error(`Invalid argument ${argName}: must be 1, 7, 30 or all`);
    }
    return value;
  };
  const telemetrySaveAckArg = objectArg<import('../../shared/remote-telemetry-parity').RemoteTelemetrySaveAcknowledgements>({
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
  const telemetryOtlpConfigArg = objectArg<import('../../shared/remote-telemetry-parity').RemoteTelemetryOtlpConfigInput>({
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

  ipcMain.handle(IPC.ANNEX_CLIENT.APP_GET_TELEMETRY_STATUS, withHostValidatedArgs(
    [stringArg()],
    (_event, satelliteId) => annexClient.requestAppTelemetryStatus(satelliteId), IPC.ANNEX_CLIENT.APP_GET_TELEMETRY_STATUS,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.APP_SAVE_TELEMETRY_AZURE, withHostValidatedArgs(
    [stringArg(), stringArg({ minLength: 1, maxLength: 4096 }), telemetrySaveAckArg],
    async (event, satelliteId, connectionString, ack) => {
      assertParityHumanWindow(event, 'app_parity_human_window_required');
      if (Buffer.byteLength(connectionString, 'utf8') > 4096) throw new Error('Invalid argument connectionString');
      return ack !== undefined
        ? annexClient.requestAppTelemetrySaveAzure(satelliteId, connectionString, ack)
        : annexClient.requestAppTelemetrySaveAzure(satelliteId, connectionString);
    }, IPC.ANNEX_CLIENT.APP_SAVE_TELEMETRY_AZURE,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.APP_CLEAR_TELEMETRY_AZURE, withHostValidatedArgs(
    [stringArg()],
    async (event, satelliteId) => {
      assertParityHumanWindow(event, 'app_parity_human_window_required');
      return annexClient.requestAppTelemetryClearAzure(satelliteId);
    }, IPC.ANNEX_CLIENT.APP_CLEAR_TELEMETRY_AZURE,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.APP_SAVE_TELEMETRY_OTLP, withHostValidatedArgs(
    [stringArg(), telemetryOtlpConfigArg, telemetrySaveAckArg],
    async (event, satelliteId, input, ack) => {
      assertParityHumanWindow(event, 'app_parity_human_window_required');
      return ack !== undefined
        ? annexClient.requestAppTelemetrySaveOtlp(satelliteId, input, ack)
        : annexClient.requestAppTelemetrySaveOtlp(satelliteId, input);
    }, IPC.ANNEX_CLIENT.APP_SAVE_TELEMETRY_OTLP,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.APP_CLEAR_TELEMETRY_OTLP, withHostValidatedArgs(
    [stringArg()],
    async (event, satelliteId) => {
      assertParityHumanWindow(event, 'app_parity_human_window_required');
      return annexClient.requestAppTelemetryClearOtlp(satelliteId);
    }, IPC.ANNEX_CLIENT.APP_CLEAR_TELEMETRY_OTLP,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.APP_GET_TELEMETRY_BACKFILL_OFFER, withHostValidatedArgs(
    [stringArg(), telemetryDestinationArg],
    (_event, satelliteId, destination) => annexClient.requestAppTelemetryBackfillOffer(satelliteId, destination), IPC.ANNEX_CLIENT.APP_GET_TELEMETRY_BACKFILL_OFFER,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.APP_GET_TELEMETRY_BACKFILL_STATUS, withHostValidatedArgs(
    [stringArg(), telemetryDestinationArg],
    (_event, satelliteId, destination) => annexClient.requestAppTelemetryBackfillStatus(satelliteId, destination), IPC.ANNEX_CLIENT.APP_GET_TELEMETRY_BACKFILL_STATUS,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.APP_START_TELEMETRY_BACKFILL, withHostValidatedArgs(
    [stringArg(), telemetryDestinationArg, telemetryBackfillRangeArg],
    async (event, satelliteId, destination, range) => {
      assertParityHumanWindow(event, 'app_parity_human_window_required');
      return annexClient.requestAppTelemetryBackfillStart(satelliteId, destination, range);
    }, IPC.ANNEX_CLIENT.APP_START_TELEMETRY_BACKFILL,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.APP_CANCEL_TELEMETRY_BACKFILL, withHostValidatedArgs(
    [stringArg(), telemetryDestinationArg],
    async (event, satelliteId, destination) => {
      assertParityHumanWindow(event, 'app_parity_human_window_required');
      return annexClient.requestAppTelemetryBackfillCancel(satelliteId, destination);
    }, IPC.ANNEX_CLIENT.APP_CANCEL_TELEMETRY_BACKFILL,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.APP_DISMISS_TELEMETRY_BACKFILL, withHostValidatedArgs(
    [stringArg(), telemetryDestinationArg],
    async (event, satelliteId, destination) => {
      assertParityHumanWindow(event, 'app_parity_human_window_required');
      return annexClient.requestAppTelemetryBackfillDismiss(satelliteId, destination);
    }, IPC.ANNEX_CLIENT.APP_DISMISS_TELEMETRY_BACKFILL,
  ));

  // Remote Annex settings and network-member parity (#4676)
  ipcMain.handle(IPC.ANNEX_CLIENT.ANNEX_GET_SETTINGS, withHostValidatedArgs(
    [stringArg()],
    (_event, satelliteId) => annexClient.requestAnnexSettings(satelliteId), IPC.ANNEX_CLIENT.ANNEX_GET_SETTINGS,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.ANNEX_LIST_NETWORK_MEMBERS, withHostValidatedArgs(
    [stringArg()],
    (_event, satelliteId) => annexClient.requestAnnexNetworkMembers(satelliteId), IPC.ANNEX_CLIENT.ANNEX_LIST_NETWORK_MEMBERS,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.ANNEX_RENAME_DEVICE, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 256 }), stringArg({ maxLength: 200 })],
    async (event, satelliteId, fingerprint, name) => {
      assertParityHumanWindow(event, 'annex_parity_human_window_required');
      return annexClient.requestRenameAnnexDevice(satelliteId, fingerprint, name);
    }, IPC.ANNEX_CLIENT.ANNEX_RENAME_DEVICE,
  ));

  // Remote managed library & template write parity (#4662) — require local main-frame human window
  ipcMain.handle(IPC.ANNEX_CLIENT.MANAGED_CREATE_PART, withHostValidatedArgs(
    [stringArg(), objectArg<import('../../shared/remote-managed-writes').RemoteCreateManagedPartInput>()],
    async (event, satelliteId, input) => {
      assertParityHumanWindow(event, 'managed_parity_human_window_required');
      return annexClient.requestCreateManagedPart(satelliteId, input);
    }, IPC.ANNEX_CLIENT.MANAGED_CREATE_PART,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.MANAGED_UPDATE_PART, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 128 }), objectArg<import('../../shared/remote-managed-writes').RemoteUpdateManagedPartInput>()],
    async (event, satelliteId, partId, input) => {
      assertParityHumanWindow(event, 'managed_parity_human_window_required');
      return annexClient.requestUpdateManagedPart(satelliteId, partId, input);
    }, IPC.ANNEX_CLIENT.MANAGED_UPDATE_PART,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.MANAGED_FORK_PART, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 128 }), objectArg<import('../../shared/remote-managed-writes').RemoteForkManagedPartInput>({ optional: true })],
    async (event, satelliteId, partId, input) => {
      assertParityHumanWindow(event, 'managed_parity_human_window_required');
      return input !== undefined
        ? annexClient.requestForkManagedPart(satelliteId, partId, input)
        : annexClient.requestForkManagedPart(satelliteId, partId);
    }, IPC.ANNEX_CLIENT.MANAGED_FORK_PART,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.MANAGED_DELETE_PART, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 128 }), objectArg<import('../../shared/remote-managed-writes').RemoteDeleteManagedPartInput>()],
    async (event, satelliteId, partId, input) => {
      assertParityHumanWindow(event, 'managed_parity_human_window_required');
      return annexClient.requestDeleteManagedPart(satelliteId, partId, input);
    }, IPC.ANNEX_CLIENT.MANAGED_DELETE_PART,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.MANAGED_RESTORE_PART_REVISION, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 128 }), objectArg<import('../../shared/remote-managed-writes').RemoteRestorePartRevisionInput>()],
    async (event, satelliteId, partId, input) => {
      assertParityHumanWindow(event, 'managed_parity_human_window_required');
      return annexClient.requestRestoreManagedPartRevision(satelliteId, partId, input);
    }, IPC.ANNEX_CLIENT.MANAGED_RESTORE_PART_REVISION,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.MANAGED_DELETE_TEMPLATE, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 128 })],
    async (event, satelliteId, templateId) => {
      assertParityHumanWindow(event, 'managed_parity_human_window_required');
      return annexClient.requestDeleteManagedTemplate(satelliteId, templateId);
    }, IPC.ANNEX_CLIENT.MANAGED_DELETE_TEMPLATE,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.MANAGED_TEMPLATE_FROM_AGENT, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 240 }), stringArg({ maxLength: 240 }), objectArg<import('../../shared/remote-managed-writes').RemoteTemplateFromAgentInput>()],
    async (event, satelliteId, projectId, agentId, input) => {
      assertParityHumanWindow(event, 'managed_parity_human_window_required');
      return annexClient.requestCreateTemplateFromAgent(satelliteId, projectId, agentId, input);
    }, IPC.ANNEX_CLIENT.MANAGED_TEMPLATE_FROM_AGENT,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.MANAGED_CREATE_AGENT, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 240 }), objectArg<import('../../shared/remote-managed-writes').RemoteCreateManagedAgentInput>()],
    async (event, satelliteId, projectId, input) => {
      assertParityHumanWindow(event, 'managed_parity_human_window_required');
      return annexClient.requestCreateManagedAgent(satelliteId, projectId, input);
    }, IPC.ANNEX_CLIENT.MANAGED_CREATE_AGENT,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.MANAGED_CONVERT_AGENT, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 240 }), stringArg({ maxLength: 240 }), objectArg<import('../../shared/remote-managed-writes').RemoteConvertManagedAgentInput>()],
    async (event, satelliteId, projectId, agentId, input) => {
      assertParityHumanWindow(event, 'managed_parity_human_window_required');
      return annexClient.requestConvertAgentToManaged(satelliteId, projectId, agentId, input);
    }, IPC.ANNEX_CLIENT.MANAGED_CONVERT_AGENT,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.MANAGED_UNMANAGE_AGENT, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 240 }), stringArg({ maxLength: 240 }), objectArg<import('../../shared/remote-managed-writes').RemoteUnmanageAgentInput>()],
    async (event, satelliteId, projectId, agentId, input) => {
      assertParityHumanWindow(event, 'managed_parity_human_window_required');
      return annexClient.requestUnmanageAgent(satelliteId, projectId, agentId, input);
    }, IPC.ANNEX_CLIENT.MANAGED_UNMANAGE_AGENT,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.MANAGED_APPLY_SETTINGS, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 240 }), stringArg({ maxLength: 240 }), objectArg<import('../../shared/remote-managed-writes').RemoteApplyManagedSettingsInput>()],
    async (event, satelliteId, projectId, agentId, input) => {
      assertParityHumanWindow(event, 'managed_parity_human_window_required');
      return annexClient.requestApplyManagedSettings(satelliteId, projectId, agentId, input);
    }, IPC.ANNEX_CLIENT.MANAGED_APPLY_SETTINGS,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.MANAGED_SET_CLUBHOUSE_FEATURES, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 240 }), stringArg({ maxLength: 240 }), objectArg<import('../../shared/remote-managed-writes').RemoteSetClubhouseFeaturesInput>()],
    async (event, satelliteId, projectId, agentId, input) => {
      assertParityHumanWindow(event, 'managed_parity_human_window_required');
      return annexClient.requestSetClubhouseFeatures(satelliteId, projectId, agentId, input);
    }, IPC.ANNEX_CLIENT.MANAGED_SET_CLUBHOUSE_FEATURES,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.MANAGED_REMOVE_PERSONA_COPIES, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 240 }), stringArg({ maxLength: 240 }), objectArg<import('../../shared/remote-managed-writes').RemoteRemovePersonaCopiesInput>()],
    async (event, satelliteId, projectId, agentId, input) => {
      assertParityHumanWindow(event, 'managed_parity_human_window_required');
      return annexClient.requestRemovePersonaCopies(satelliteId, projectId, agentId, input);
    }, IPC.ANNEX_CLIENT.MANAGED_REMOVE_PERSONA_COPIES,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.MANAGED_REVIEW_PROJECT_PART, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 240 }), objectArg<import('../../shared/remote-managed-writes').RemoteReviewProjectPartInput>()],
    async (event, satelliteId, projectId, input) => {
      assertParityHumanWindow(event, 'managed_parity_human_window_required');
      return annexClient.requestReviewProjectPart(satelliteId, projectId, input);
    }, IPC.ANNEX_CLIENT.MANAGED_REVIEW_PROJECT_PART,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.MANAGED_ADD_PROJECT_PART, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 240 }), objectArg<import('../../shared/remote-managed-writes').RemoteAddProjectPartInput>()],
    async (event, satelliteId, projectId, input) => {
      assertParityHumanWindow(event, 'managed_parity_human_window_required');
      return annexClient.requestAddProjectPart(satelliteId, projectId, input);
    }, IPC.ANNEX_CLIENT.MANAGED_ADD_PROJECT_PART,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.MANAGED_UPDATE_PROJECT_PART, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 240 }), stringArg({ maxLength: 128 }), objectArg<import('../../shared/remote-managed-writes').RemoteUpdateProjectPartInput>()],
    async (event, satelliteId, projectId, partId, input) => {
      assertParityHumanWindow(event, 'managed_parity_human_window_required');
      return annexClient.requestUpdateProjectPart(satelliteId, projectId, partId, input);
    }, IPC.ANNEX_CLIENT.MANAGED_UPDATE_PROJECT_PART,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.MANAGED_KEEP_PROJECT_PART, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 240 }), stringArg({ maxLength: 128 }), objectArg<import('../../shared/remote-managed-writes').RemoteKeepProjectPartInput>()],
    async (event, satelliteId, projectId, partId, input) => {
      assertParityHumanWindow(event, 'managed_parity_human_window_required');
      return annexClient.requestKeepProjectPart(satelliteId, projectId, partId, input);
    }, IPC.ANNEX_CLIENT.MANAGED_KEEP_PROJECT_PART,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.MANAGED_REVIEW_PROJECT_TEMPLATE, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 240 }), objectArg<import('../../shared/remote-managed-writes').RemoteReviewProjectTemplateInput>({
      validate: (v) => {
        if (typeof v.approvePermissions !== 'boolean') throw new Error('approvePermissions must be a boolean');
      },
    })],
    async (event, satelliteId, projectId, input) => {
      assertParityHumanWindow(event, 'managed_parity_human_window_required');
      return annexClient.requestReviewProjectTemplate(satelliteId, projectId, input);
    }, IPC.ANNEX_CLIENT.MANAGED_REVIEW_PROJECT_TEMPLATE,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.MANAGED_ADD_PROJECT_TEMPLATE, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 240 }), objectArg<import('../../shared/remote-managed-writes').RemoteAddProjectTemplateInput>({
      validate: (v) => {
        if (!v.choice || typeof v.choice !== 'object' || typeof (v.choice as { approvePermissions?: unknown }).approvePermissions !== 'boolean') {
          throw new Error('choice.approvePermissions must be a boolean');
        }
      },
    })],
    async (event, satelliteId, projectId, input) => {
      assertParityHumanWindow(event, 'managed_parity_human_window_required');
      return annexClient.requestAddProjectTemplate(satelliteId, projectId, input);
    }, IPC.ANNEX_CLIENT.MANAGED_ADD_PROJECT_TEMPLATE,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.MANAGED_UPDATE_PROJECT_TEMPLATE, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 240 }), stringArg({ maxLength: 128 }), objectArg<import('../../shared/remote-managed-writes').RemoteUpdateProjectTemplateInput>({
      validate: (v) => {
        if (!v.choice || typeof v.choice !== 'object' || typeof (v.choice as { approvePermissions?: unknown }).approvePermissions !== 'boolean') {
          throw new Error('choice.approvePermissions must be a boolean');
        }
      },
    })],
    async (event, satelliteId, projectId, templateId, input) => {
      assertParityHumanWindow(event, 'managed_parity_human_window_required');
      return annexClient.requestUpdateProjectTemplate(satelliteId, projectId, templateId, input);
    }, IPC.ANNEX_CLIENT.MANAGED_UPDATE_PROJECT_TEMPLATE,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.MANAGED_KEEP_PROJECT_TEMPLATE, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 240 }), stringArg({ maxLength: 128 }), objectArg<import('../../shared/remote-managed-writes').RemoteKeepProjectTemplateInput>()],
    async (event, satelliteId, projectId, templateId, input) => {
      assertParityHumanWindow(event, 'managed_parity_human_window_required');
      return annexClient.requestKeepProjectTemplate(satelliteId, projectId, templateId, input);
    }, IPC.ANNEX_CLIENT.MANAGED_KEEP_PROJECT_TEMPLATE,
  ));

  // Remote project parity handlers (#4675)
  ipcMain.handle(IPC.ANNEX_CLIENT.PROJECT_CLUBHOUSE_FILES, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 240 })],
    (_event, satelliteId, projectId) => annexClient.requestProjectClubhouseFiles(satelliteId, projectId), IPC.ANNEX_CLIENT.PROJECT_CLUBHOUSE_FILES,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.PROJECT_WRITE_LAUNCH_WRAPPER, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 240 }), objectArg<import('../../shared/types').LaunchWrapperConfig>({ optional: true })],
    async (event, satelliteId, projectId, wrapper) => {
      assertParityHumanWindow(event, 'project_parity_human_window_required');
      return annexClient.requestProjectWriteLaunchWrapper(satelliteId, projectId, wrapper ?? null);
    }, IPC.ANNEX_CLIENT.PROJECT_WRITE_LAUNCH_WRAPPER,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.PROJECT_WRITE_MCP_CATALOG, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 240 }), arrayArg(objectArg<import('../../shared/types').McpCatalogEntry>(), { maxLength: 1000 })],
    async (event, satelliteId, projectId, catalog) => {
      assertParityHumanWindow(event, 'project_parity_human_window_required');
      return annexClient.requestProjectWriteMcpCatalog(satelliteId, projectId, catalog);
    }, IPC.ANNEX_CLIENT.PROJECT_WRITE_MCP_CATALOG,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.PROJECT_WRITE_DEFAULT_MCPS, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 240 }), arrayArg(stringArg({ maxLength: 1024 }), { maxLength: 1000 })],
    async (event, satelliteId, projectId, mcpIds) => {
      assertParityHumanWindow(event, 'project_parity_human_window_required');
      return annexClient.requestProjectWriteDefaultMcps(satelliteId, projectId, mcpIds);
    }, IPC.ANNEX_CLIENT.PROJECT_WRITE_DEFAULT_MCPS,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.PROJECT_LINKS_APPLY, withHostValidatedArgs(
    [stringArg(), objectArg<import('../../shared/project-links').ProjectLinksOp>()],
    async (event, satelliteId, op) => {
      assertParityHumanWindow(event, 'project_parity_human_window_required');
      return annexClient.requestProjectLinksApply(satelliteId, op);
    }, IPC.ANNEX_CLIENT.PROJECT_LINKS_APPLY,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.PROJECT_RESET, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 240 }), stringArg({ maxLength: 256 })],
    async (event, satelliteId, projectId, confirmName) => {
      assertParityHumanWindow(event, 'project_parity_human_window_required');
      if (!confirmName) throw new Error('project_reset_confirmation_required');
      return annexClient.requestProjectReset(satelliteId, projectId, confirmName);
    }, IPC.ANNEX_CLIENT.PROJECT_RESET,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.PROJECT_IMPORT_RETIRE_REVIEW, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 200 }), stringArg({ maxLength: 200 }), stringArg({ maxLength: 4096 })],
    async (event, satelliteId, agentId, importId, destination) => {
      assertParityHumanWindow(event, 'project_parity_human_window_required');
      return annexClient.requestProjectImportRetireReview(satelliteId, agentId, importId, destination);
    }, IPC.ANNEX_CLIENT.PROJECT_IMPORT_RETIRE_REVIEW,
  ));

  ipcMain.handle(IPC.ANNEX_CLIENT.PROJECT_IMPORT_RETIRE, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 200 })],
    async (event, satelliteId, reviewId) => {
      assertParityHumanWindow(event, 'project_parity_human_window_required');
      if (!reviewId) throw new Error('project_import_retire_review_id_required');
      return annexClient.requestProjectImportRetire(satelliteId, reviewId);
    }, IPC.ANNEX_CLIENT.PROJECT_IMPORT_RETIRE,
  ));

  // Proxy IPC: reorder durable agents on a satellite
  ipcMain.handle(IPC.ANNEX_CLIENT.AGENT_REORDER, withHostValidatedArgs(
    [stringArg(), stringArg(), arrayArg(stringArg())],
    (_event, satelliteId, projectId, orderedIds) => {
      return requestRemoteReorder(satelliteId, projectId, orderedIds, annexClient.sendToSatellite);
    }, IPC.ANNEX_CLIENT.AGENT_REORDER,
  ));

  // Proxy IPC: forward canvas mutation to a satellite
  ipcMain.handle(IPC.ANNEX_CLIENT.CANVAS_MUTATION, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg(), stringArg(), objectArg()],
    (_event, satelliteId, projectId, canvasId, scope, mutation) => {
      return sendChecked(satelliteId, {
        type: 'canvas:mutation',
        payload: { projectId, canvasId, scope, mutation },
      });
    }, IPC.ANNEX_CLIENT.CANVAS_MUTATION,
  ));

  // Group Project proxy: get a group project from a satellite
  ipcMain.handle(IPC.ANNEX_CLIENT.GP_GET, withHostValidatedArgs(
    [stringArg(), stringArg()],
    async (_event, satelliteId, groupProjectId) => {
      return annexClient.requestGroupProjectGet(satelliteId, groupProjectId);
    }, IPC.ANNEX_CLIENT.GP_GET,
  ));

  // Group Project proxy: update a group project on a satellite
  ipcMain.handle(IPC.ANNEX_CLIENT.GP_UPDATE, withHostValidatedArgs(
    [stringArg(), stringArg(), objectArg()],
    async (_event, satelliteId, groupProjectId, fields) => {
      return annexClient.requestGroupProjectUpdate(satelliteId, groupProjectId, fields as {
        name?: string; description?: string; instructions?: string; metadata?: Record<string, unknown>;
      });
    }, IPC.ANNEX_CLIENT.GP_UPDATE,
  ));

  // Group Project proxy: get bulletin digest from satellite
  ipcMain.handle(IPC.ANNEX_CLIENT.GP_BULLETIN_DIGEST, withHostValidatedArgs(
    [stringArg(), stringArg(), digestSinceArg()],
    async (_event, satelliteId, groupProjectId, since) => {
      return annexClient.requestBulletinDigest(satelliteId, groupProjectId, since as DigestSince | undefined);
    }, IPC.ANNEX_CLIENT.GP_BULLETIN_DIGEST,
  ));

  // Group Project proxy: get topic messages from satellite
  ipcMain.handle(IPC.ANNEX_CLIENT.GP_BULLETIN_TOPIC, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg(), stringArg({ optional: true }), numberArg({ optional: true })],
    async (_event, satelliteId, groupProjectId, topic, since, limit) => {
      return annexClient.requestBulletinTopicMessages(satelliteId, groupProjectId, topic, since, limit);
    }, IPC.ANNEX_CLIENT.GP_BULLETIN_TOPIC,
  ));

  // Group Project proxy: get all bulletin messages from satellite
  ipcMain.handle(IPC.ANNEX_CLIENT.GP_BULLETIN_ALL, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg({ optional: true }), numberArg({ optional: true })],
    async (_event, satelliteId, groupProjectId, since, limit) => {
      return annexClient.requestBulletinAllMessages(satelliteId, groupProjectId, since, limit);
    }, IPC.ANNEX_CLIENT.GP_BULLETIN_ALL,
  ));

  // Group Project proxy: post bulletin message to satellite
  ipcMain.handle(IPC.ANNEX_CLIENT.GP_BULLETIN_POST, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg(), stringArg(), stringArg()],
    async (_event, satelliteId, groupProjectId, sender, topic, body) => {
      return annexClient.requestBulletinPostMessage(satelliteId, groupProjectId, sender, topic, body);
    }, IPC.ANNEX_CLIENT.GP_BULLETIN_POST,
  ));

  // Group Project proxy: shoulder tap / broadcast on satellite
  ipcMain.handle(IPC.ANNEX_CLIENT.GP_SHOULDER_TAP, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg({ optional: true }), stringArg(), stringArg({ optional: true })],
    async (_event, satelliteId, groupProjectId, targetAgentId, message, sender) => {
      return annexClient.requestShoulderTap(satelliteId, groupProjectId, targetAgentId, message, sender);
    }, IPC.ANNEX_CLIENT.GP_SHOULDER_TAP,
  ));

  // Group Project proxy: delete bulletin message on satellite
  ipcMain.handle(IPC.ANNEX_CLIENT.GP_DELETE_MESSAGE, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg(), stringArg()],
    async (_event, satelliteId, groupProjectId, topic, messageId) => {
      return annexClient.requestDeleteMessage(satelliteId, groupProjectId, topic, messageId);
    }, IPC.ANNEX_CLIENT.GP_DELETE_MESSAGE,
  ));

  // Group Project proxy: delete bulletin topic on satellite
  ipcMain.handle(IPC.ANNEX_CLIENT.GP_DELETE_TOPIC, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg()],
    async (_event, satelliteId, groupProjectId, topic) => {
      return annexClient.requestDeleteTopic(satelliteId, groupProjectId, topic);
    }, IPC.ANNEX_CLIENT.GP_DELETE_TOPIC,
  ));

  // Group Project proxy: set topic protection on satellite
  ipcMain.handle(IPC.ANNEX_CLIENT.GP_SET_TOPIC_PROTECTION, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg(), booleanArg()],
    async (_event, satelliteId, groupProjectId, topic, isProtected) => {
      return annexClient.requestSetTopicProtection(satelliteId, groupProjectId, topic, isProtected);
    }, IPC.ANNEX_CLIENT.GP_SET_TOPIC_PROTECTION,
  ));

  // Group Project proxy: inject message into agent on satellite
  ipcMain.handle(IPC.ANNEX_CLIENT.GP_INJECT_MESSAGE, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg()],
    async (_event, satelliteId, agentId, message) => {
      return annexClient.requestInjectMessage(satelliteId, agentId, message);
    }, IPC.ANNEX_CLIENT.GP_INJECT_MESSAGE,
  ));

  // Deprecated plugin compatibility: polling is retired on the satellite
  ipcMain.handle(IPC.ANNEX_CLIENT.GP_SET_POLLING, withHostValidatedArgs(
    [stringArg(), stringArg(), booleanArg()],
    async (_event, satelliteId, groupProjectId, enabled) => {
      return annexClient.requestGroupProjectSetPolling(satelliteId, groupProjectId, enabled as boolean);
    }, IPC.ANNEX_CLIENT.GP_SET_POLLING,
  ));

  // Group Project proxy: lead and admin on a satellite's group project (#3360)
  ipcMain.handle(IPC.ANNEX_CLIENT.GP_GET_ROLES, withHostValidatedArgs(
    [stringArg(), stringArg()],
    async (event, satelliteId, groupProjectId) => annexClient.requestGroupProjectRoles(satelliteId, groupProjectId, humanRoleWindow(event)), IPC.ANNEX_CLIENT.GP_GET_ROLES,
  ));
  ipcMain.handle(IPC.ANNEX_CLIENT.GP_SET_ROLE, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg(), stringArg(), stringArg(), stringArg()],
    async (event, satelliteId, groupProjectId, agentId, role, mode, revision) => {
      if (role !== 'lead' && role !== 'admin') throw new Error('Role must be lead or admin.');
      if (mode !== 'allow' && mode !== 'ask' && mode !== 'off') throw new Error('Mode must be allow, ask or off.');
      return annexClient.requestGroupProjectSetRole(satelliteId, groupProjectId, agentId, role, mode, revision, humanRoleWindow(event));
    }, IPC.ANNEX_CLIENT.GP_SET_ROLE,
  ));
  // Group Project parity: membership writes and cross-host creation (#4677)
  ipcMain.handle(IPC.ANNEX_CLIENT.GP_ADD_MEMBER, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 200 }), stringArg({ maxLength: 300 })],
    async (event, satelliteId, groupProjectId, agentId) => {
      assertParityHumanWindow(event, 'group_parity_human_window_required');
      const res = await annexClient.requestGroupParityAddMember(satelliteId, groupProjectId, agentId);
      return res.membership;
    }, IPC.ANNEX_CLIENT.GP_ADD_MEMBER,
  ));
  ipcMain.handle(IPC.ANNEX_CLIENT.GP_EXCLUDE_MEMBER, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 200 }), stringArg({ maxLength: 300 })],
    async (event, satelliteId, groupProjectId, agentId) => {
      assertParityHumanWindow(event, 'group_parity_human_window_required');
      const res = await annexClient.requestGroupParityExcludeMember(satelliteId, groupProjectId, agentId);
      return res.membership;
    }, IPC.ANNEX_CLIENT.GP_EXCLUDE_MEMBER,
  ));
  ipcMain.handle(IPC.ANNEX_CLIENT.GP_CONFIRM_UNLINKED_MEMBERS, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 200 }), objectArg<{ confirmLeaving: string[] }>({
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
    async (event, satelliteId, groupProjectId, options) => {
      assertParityHumanWindow(event, 'group_parity_human_window_required');
      const res = await annexClient.requestGroupParityConfirmUnlinkedMembers(satelliteId, groupProjectId, options.confirmLeaving);
      return res.membership;
    }, IPC.ANNEX_CLIENT.GP_CONFIRM_UNLINKED_MEMBERS,
  ));
  ipcMain.handle(IPC.ANNEX_CLIENT.GP_SET_AUTOMATIC_MEMBERSHIP, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 200 }), objectArg<{ autoJoin: boolean; includeLinkedComputers: boolean }>({
      validate: (v) => {
        if (Object.keys(v).some((k) => k !== 'autoJoin' && k !== 'includeLinkedComputers')
          || typeof v.autoJoin !== 'boolean'
          || typeof v.includeLinkedComputers !== 'boolean') {
          throw new Error('Invalid automatic membership options.');
        }
      },
    })],
    async (event, satelliteId, groupProjectId, options) => {
      assertParityHumanWindow(event, 'group_parity_human_window_required');
      const res = await annexClient.requestGroupParitySetAutomaticMembership(satelliteId, groupProjectId, options);
      return res.membership;
    }, IPC.ANNEX_CLIENT.GP_SET_AUTOMATIC_MEMBERSHIP,
  ));
  ipcMain.handle(IPC.ANNEX_CLIENT.GP_CREATE_HOSTS, withHostValidatedArgs(
    [stringArg()],
    async (event, satelliteId) => {
      assertParityHumanWindow(event, 'group_parity_human_window_required');
      const res = await annexClient.requestGroupParityCreateHosts(satelliteId);
      return res.hosts;
    }, IPC.ANNEX_CLIENT.GP_CREATE_HOSTS,
  ));
  ipcMain.handle(IPC.ANNEX_CLIENT.GP_CREATE_ON_HOST, withHostValidatedArgs(
    [
      stringArg(),
      stringArg({ maxLength: 256 }),
      stringArg({ maxLength: 200 }),
      objectArg<import('../../shared/group-project-types').GroupProjectCreateOptions>({ optional: true }),
      stringArg({ optional: true, maxLength: 128 }),
    ],
    async (event, satelliteId, host, name, options, retryOf) => {
      assertParityHumanWindow(event, 'group_parity_human_window_required');
      const res = retryOf !== undefined
        ? await annexClient.requestGroupParityCreateOnHost(satelliteId, host, name, options, retryOf)
        : options !== undefined
          ? await annexClient.requestGroupParityCreateOnHost(satelliteId, host, name, options)
          : await annexClient.requestGroupParityCreateOnHost(satelliteId, host, name);
      return res.outcome;
    }, IPC.ANNEX_CLIENT.GP_CREATE_ON_HOST,
  ));
  ipcMain.handle(IPC.ANNEX_CLIENT.HOST_AVAILABILITY, withHostSender(async (event, rawTarget: unknown, rawChange?: unknown) => {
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
  }, IPC.ANNEX_CLIENT.HOST_AVAILABILITY));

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
    if (!BrowserWindow.fromWebContents(event.sender) || !event.senderFrame || event.senderFrame !== event.sender.mainFrame) {
      throw new Error('Relationship controls require the application main-frame human UI.');
    }
  };
  ipcMain.handle(IPC.ANNEX_CLIENT.RELATIONSHIP_VIEW, withHostValidatedArgs([stringArg(), objectArg()], (event, host, selection) => {
    relationshipHuman(event); return annexClient.requestRelationshipView(host, parseRelationshipSelection(selection));
  }, IPC.ANNEX_CLIENT.RELATIONSHIP_VIEW));
  ipcMain.handle(IPC.ANNEX_CLIENT.RELATIONSHIP_ADMIT, withHostValidatedArgs([stringArg(), objectArg(), stringArg({ maxLength: 8192 }), objectArg()], (event, host, selection, readToken, action) => {
    relationshipHuman(event); return annexClient.requestRelationshipAdmit(host, parseRelationshipSelection(selection), readToken, parseRelationshipAction(action));
  }, IPC.ANNEX_CLIENT.RELATIONSHIP_ADMIT));
  ipcMain.handle(IPC.ANNEX_CLIENT.RELATIONSHIP_SUBMIT, withHostValidatedArgs([stringArg(), objectArg()], (event, host, admission) => {
    relationshipHuman(event); return annexClient.requestRelationshipSubmit(host, parseRelationshipAdmission(admission));
  }, IPC.ANNEX_CLIENT.RELATIONSHIP_SUBMIT));
  ipcMain.handle(IPC.ANNEX_CLIENT.RELATIONSHIP_STATUS, withHostValidatedArgs([stringArg(), objectArg()], (event, host, admission) => {
    relationshipHuman(event); return annexClient.requestRelationshipStatus(host, parseRelationshipAdmission(admission));
  }, IPC.ANNEX_CLIENT.RELATIONSHIP_STATUS));
  ipcMain.handle(IPC.ANNEX_CLIENT.AGENT_HELPER_TEMPLATE, withHostSender(async (event, host: string, action: string, raw: unknown) => {
    if (!BrowserWindow.fromWebContents(event.sender) || !event.senderFrame || event.senderFrame !== event.sender.mainFrame) throw new Error('agent_helper_template_human_window_required');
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
  const record = (v: unknown, keys: string[]): Record<string, unknown> => {
    if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).some(k => !keys.includes(k))) throw new Error('invalid_request');
    return v as Record<string, unknown>;
  };
  ipcMain.handle(IPC.ANNEX_CLIENT.CHECKPOINT_OPERATION, withHostSender(async (event, host: string, action: string, raw: unknown) => {
    humanWindow(event, 'checkpoint_human_window_required');
    stringArg({ minLength: 1, maxLength: 256 })(host, 'host');
    if (action === 'read' && isCheckpointTarget(raw)) return annexClient.requestCheckpoint(host, raw);
    if (action === 'review') {
      const change = record(raw, ['target', 'revision', 'action', 'force']);
      if (!isCheckpointTarget(change.target) || !isRevision(change.revision) || change.action !== 'revert' && change.action !== 'undo'
        || change.force !== undefined && typeof change.force !== 'boolean' || change.action === 'undo' && change.force === true) throw new Error('checkpoint_invalid');
      return annexClient.reviewCheckpoint(host, { target: change.target, revision: change.revision, action: change.action, ...(change.force !== undefined && { force: change.force as boolean }) });
    }
    const input = record(raw, ['target', 'operation', 'admission']);
    if (isCheckpointTarget(input.target)) {
      if (action === 'submit' && isHostOperationCommit({ operation: input.operation, admission: input.admission })) return annexClient.submitCheckpoint(host, input.target, { operation: input.operation as string, admission: input.admission as string });
      if (action === 'status' && typeof input.operation === 'string' && /^[a-f0-9-]{36}$/.test(input.operation) && input.admission === undefined) return annexClient.requestCheckpointOutcome(host, input.target, input.operation);
    }
    throw new Error('checkpoint_invalid');
  }, IPC.ANNEX_CLIENT.CHECKPOINT_OPERATION));
  ipcMain.handle(IPC.ANNEX_CLIENT.AGENT_ICON, withHostSender(async (event, host: string, action: string, raw: unknown) => {
    humanWindow(event, 'agent_icon_human_window_required');
    stringArg({ minLength: 1, maxLength: 256 })(host, 'host');
    if (action === 'read' && isAgentIconTarget(raw)) return annexClient.requestAgentIcon(host, raw);
    if (action === 'review') {
      const change = record(raw, ['target', 'revision', 'action', 'image']);
      if (!isAgentIconTarget(change.target) || !isRevision(change.revision)) throw new Error('agent_icon_invalid');
      if (change.action === 'remove' && Object.keys(change).length === 3) return annexClient.reviewAgentIcon(host, { target: change.target, revision: change.revision, action: 'remove' });
      if (change.action === 'set' && Object.keys(change).length === 4 && typeof change.image === 'string' && change.image.length <= AGENT_ICON_LIMITS.dataUrlChars
        && change.image.startsWith('data:image/png;base64,')) return annexClient.reviewAgentIcon(host, { target: change.target, revision: change.revision, action: 'set', image: change.image });
      throw new Error('agent_icon_invalid');
    }
    const input = record(raw, ['target', 'operation', 'admission']);
    if (isAgentIconTarget(input.target)) {
      if (action === 'submit' && isHostOperationCommit({ operation: input.operation, admission: input.admission })) return annexClient.submitAgentIcon(host, input.target, { operation: input.operation as string, admission: input.admission as string });
      if (action === 'status' && typeof input.operation === 'string' && /^[a-f0-9-]{36}$/.test(input.operation) && input.admission === undefined) return annexClient.requestAgentIconOutcome(host, input.target, input.operation);
    }
    throw new Error('agent_icon_invalid');
  }, IPC.ANNEX_CLIENT.AGENT_ICON));
  ipcMain.handle(IPC.ANNEX_CLIENT.FOLDER_SETTINGS, withHostSender(async (event, host: string, action: string, raw?: unknown) => {
    humanWindow(event, 'folder_setting_human_window_required');
    stringArg({ minLength: 1, maxLength: 256 })(host, 'host');
    if (action === 'read') return annexClient.requestFolderSettings(host);
    if (action === 'review') {
      const change = record(raw, ['target', 'revision', 'expected', 'value']);
      if (!isFolderSettingTarget(change.target) || !isRevision(change.revision) || !isFolderSettingValue(change.expected) || !isFolderSettingValue(change.value)) throw new Error('folder_setting_invalid');
      return annexClient.reviewFolderSetting(host, { target: change.target, revision: change.revision, expected: change.expected, value: change.value });
    }
    const input = record(raw, ['target', 'operation', 'admission']);
    if (isFolderSettingTarget(input.target)) {
      if (action === 'submit' && isHostOperationCommit({ operation: input.operation, admission: input.admission })) return annexClient.submitFolderSetting(host, input.target, { operation: input.operation as string, admission: input.admission as string });
      if (action === 'status' && typeof input.operation === 'string' && /^[a-f0-9-]{36}$/.test(input.operation) && input.admission === undefined) return annexClient.requestFolderSettingOutcome(host, input.target, input.operation);
    }
    throw new Error('folder_setting_invalid');
  }, IPC.ANNEX_CLIENT.FOLDER_SETTINGS));
  ipcMain.handle(IPC.ANNEX_CLIENT.SOUND_PACK_IMPORTS, withHostSender(async (event, host: string, action: string, value?: unknown) => {
    if (!BrowserWindow.fromWebContents(event.sender) || !event.senderFrame || event.senderFrame !== event.sender.mainFrame) throw new Error('sound_pack_human_window_required');
    stringArg({ minLength: 1, maxLength: 256 })(host, 'host');
    if (action === 'capabilities') return annexClient.requestSoundPackImportCapabilities(host);
    if (action === 'catalog') return annexClient.requestSoundPackImportCatalog(host);
    if (action === 'review') return annexClient.reviewSoundPackImport(host, parseSoundPackImport(value).input);
    if (action === 'status') {
      stringArg({ minLength: 36, maxLength: 36 })(value, 'operation');
      return annexClient.requestSoundPackImportOutcome(host, value as string);
    }
    if (action === 'submit') {
      if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !['operation', 'admission'].includes(k))) throw new Error('invalid_sound_pack_admission');
      const commit = value as SoundPackImportCommit;
      if (!/^[a-f0-9-]{36}$/.test(commit.operation) || !/^[a-f0-9]{64}$/.test(commit.admission)) throw new Error('invalid_sound_pack_admission');
      return annexClient.submitSoundPackImport(host, commit);
    }
    throw new Error('invalid_sound_pack_request');
  }, IPC.ANNEX_CLIENT.SOUND_PACK_IMPORTS));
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
  ipcMain.handle(IPC.ANNEX_CLIENT.AGENT_INSTRUCTIONS, withHostSender(async (event, host: string, action: string, raw: unknown) => {
    const document = instructionDocument(event);
    stringArg({ minLength: 1, maxLength: 256 })(host, 'host');
    let result: unknown;
    if (action === 'read' && isAgentInstructionsTarget(raw)) result = await annexClient.requestAgentInstructions(host, raw, document);
    else if (action === 'review') {
      const input = record(raw, ['target', 'revision', 'content', 'readProof']), { readProof, ...change } = input;
      if (!isAgentInstructionsChange(change) || typeof readProof !== 'string' || !/^[a-f0-9]{64}$/.test(readProof)) throw new Error('agent_instructions_invalid');
      result = await annexClient.reviewAgentInstructions(host, { ...change, readProof }, document);
    } else {
      const input = record(raw, ['target', 'operation', 'admission']);
      if (!isAgentInstructionsTarget(input.target)) throw new Error('agent_instructions_invalid');
      if (action === 'submit' && isHostOperationCommit({ operation: input.operation, admission: input.admission })) result = await annexClient.submitAgentInstructions(host, input.target, { operation: input.operation as string, admission: input.admission as string }, document);
      else if (action === 'status' && input.admission === undefined && typeof input.operation === 'string' && /^[a-f0-9-]{36}$/.test(input.operation)) result = await annexClient.requestAgentInstructionsOutcome(host, input.target, input.operation, document);
      else throw new Error('agent_instructions_invalid');
    }
    document.current(); return result;
  }, IPC.ANNEX_CLIENT.AGENT_INSTRUCTIONS));
  ipcMain.handle(IPC.ANNEX_CLIENT.AGENT_PROVIDER_SKILLS, withHostSender(async (event, host: string, action: string, raw: unknown) => {
    const document = instructionDocument(event);
    stringArg({ minLength: 1, maxLength: 256 })(host, 'host');
    let result: unknown;
    if (action === 'inventory' && isAgentProviderSkillsAgent(raw)) result = await annexClient.requestAgentProviderSkillsInventory(host, raw, document);
    else if (action === 'read' && isAgentProviderSkillsTarget(raw)) result = await annexClient.requestAgentProviderSkills(host, raw, document);
    else if (action === 'review') {
      const input = record(raw, ['target', 'revision', 'content', 'readProof']), { readProof, ...change } = input;
      if (!isAgentProviderSkillsChange(change) || typeof readProof !== 'string' || !/^[a-f0-9]{64}$/.test(readProof)) throw new Error('agent_provider_skills_invalid');
      result = await annexClient.reviewAgentProviderSkills(host, { ...change, readProof }, document);
    } else {
      const input = record(raw, ['target', 'operation', 'admission']);
      if (!isAgentProviderSkillsTarget(input.target)) throw new Error('agent_provider_skills_invalid');
      if (action === 'submit' && isHostOperationCommit({ operation: input.operation, admission: input.admission })) result = await annexClient.submitAgentProviderSkills(host, input.target, { operation: input.operation as string, admission: input.admission as string }, document);
      else if (action === 'status' && input.admission === undefined && typeof input.operation === 'string' && /^[a-f0-9-]{36}$/.test(input.operation)) result = await annexClient.requestAgentProviderSkillsOutcome(host, input.target, input.operation, document);
      else throw new Error('agent_provider_skills_invalid');
    }
    document.current(); return result;
  }, IPC.ANNEX_CLIENT.AGENT_PROVIDER_SKILLS));
  ipcMain.handle(IPC.ANNEX_CLIENT.MANAGED_SETUP, withHostSender(async (event, host: string, action: string, raw: unknown) => {
    const document = instructionDocument(event);
    stringArg({ minLength: 1, maxLength: 256 })(host, 'host');
    let result: unknown;
    if (action === 'read' && isManagedSetupTarget(raw)) result = await annexClient.requestManagedSetup(host, raw, document);
    else if (action === 'review') {
      const input = record(raw, ['target', 'revision', 'setup', 'readProof']), { readProof, ...change } = input;
      if (!isManagedSetupChange(change) || typeof readProof !== 'string' || !/^[a-f0-9]{64}$/.test(readProof)) throw new Error('managed_setup_invalid');
      result = await annexClient.reviewManagedSetup(host, { ...change, readProof }, document);
    } else {
      const input = record(raw, ['target', 'operation', 'admission']);
      if (!isManagedSetupTarget(input.target)) throw new Error('managed_setup_invalid');
      if (action === 'submit' && isHostOperationCommit({ operation: input.operation, admission: input.admission })) result = await annexClient.submitManagedSetup(host, input.target, { operation: input.operation as string, admission: input.admission as string }, document);
      else if (action === 'status' && input.admission === undefined && typeof input.operation === 'string' && /^[a-f0-9-]{36}$/.test(input.operation)) result = await annexClient.requestManagedSetupOutcome(host, input.target, input.operation, document);
      else throw new Error('managed_setup_invalid');
    }
    document.current(); return result;
  }, IPC.ANNEX_CLIENT.MANAGED_SETUP));
  ipcMain.handle(IPC.ANNEX_CLIENT.MANAGED_PARTS, withHostSender(async (event, host: string, action: string, raw: unknown) => {
    const document = instructionDocument(event);
    stringArg({ minLength: 1, maxLength: 256 })(host, 'host');
    let result: unknown;
    if (action === 'read' && isManagedPartTarget(raw)) result = await annexClient.requestManagedParts(host, raw, document);
    else if (action === 'review') {
      const input = record(raw, ['target', 'revision', 'action', 'draft', 'readProof']), { readProof, ...change } = input;
      if (!isManagedPartChange(change) || typeof readProof !== 'string' || !/^[a-f0-9]{64}$/.test(readProof)) throw new Error('managed_parts_invalid');
      result = await annexClient.reviewManagedParts(host, { ...change, readProof }, document);
    } else {
      const input = record(raw, ['target', 'operation', 'admission']);
      if (!isManagedPartTarget(input.target)) throw new Error('managed_parts_invalid');
      if (action === 'submit' && isHostOperationCommit({ operation: input.operation, admission: input.admission })) result = await annexClient.submitManagedParts(host, input.target, { operation: input.operation as string, admission: input.admission as string }, document);
      else if (action === 'status' && input.admission === undefined && typeof input.operation === 'string' && /^[a-f0-9-]{36}$/.test(input.operation)) result = await annexClient.requestManagedPartsOutcome(host, input.target, input.operation, document);
      else throw new Error('managed_parts_invalid');
    }
    document.current(); return result;
  }, IPC.ANNEX_CLIENT.MANAGED_PARTS));
  ipcMain.handle(IPC.ANNEX_CLIENT.MANAGED_SKILLS, withHostSender(async (event, host: string, action: string, raw: unknown) => {
    const document = instructionDocument(event);
    stringArg({ minLength: 1, maxLength: 256 })(host, 'host');
    let result: unknown;
    if (action === 'read' && isManagedPartTarget(raw)) result = await annexClient.requestManagedSkills(host, raw, document);
    else if (action === 'review') {
      const change = record(raw, ['target', 'revision', 'action', 'draft', 'readProof']);
      if (!isLocalManagedSkillChange(change)) throw new Error('managed_skills_invalid');
      result = await annexClient.reviewManagedSkills(host, change, document);
    } else {
      const input = record(raw, ['target', 'operation', 'admission']);
      if (!isManagedPartTarget(input.target)) throw new Error('managed_skills_invalid');
      if (action === 'submit' && isHostOperationCommit({ operation: input.operation, admission: input.admission })) result = await annexClient.submitManagedSkills(host, input.target, { operation: input.operation as string, admission: input.admission as string }, document);
      else if (action === 'status' && input.admission === undefined && typeof input.operation === 'string' && /^[a-f0-9-]{36}$/.test(input.operation)) result = await annexClient.requestManagedSkillsOutcome(host, input.target, input.operation, document);
      else throw new Error('managed_skills_invalid');
    }
    document.current(); return result;
  }, IPC.ANNEX_CLIENT.MANAGED_SKILLS));
  ipcMain.handle(IPC.ANNEX_CLIENT.MANAGED_MCPS, withHostSender(async (event, host: string, action: string, raw: unknown) => {
    const document = instructionDocument(event);
    stringArg({ minLength: 1, maxLength: 256 })(host, 'host');
    let result: unknown;
    if (action === 'read' && isManagedPartTarget(raw)) result = await annexClient.requestManagedMcps(host, raw, document);
    else if (action === 'review') {
      const change = record(raw, ['target', 'revision', 'action', 'draft', 'readProof']);
      if (!isLocalManagedMcpChange(change)) throw new Error('managed_mcps_invalid');
      result = await annexClient.reviewManagedMcps(host, change, document);
    } else {
      const input = record(raw, ['target', 'operation', 'admission']);
      if (!isManagedPartTarget(input.target)) throw new Error('managed_mcps_invalid');
      if (action === 'submit' && isHostOperationCommit({ operation: input.operation, admission: input.admission })) result = await annexClient.submitManagedMcps(host, input.target, { operation: input.operation as string, admission: input.admission as string }, document);
      else if (action === 'status' && input.admission === undefined && typeof input.operation === 'string' && /^[a-f0-9-]{36}$/.test(input.operation)) result = await annexClient.requestManagedMcpsOutcome(host, input.target, input.operation, document);
      else throw new Error('managed_mcps_invalid');
    }
    document.current(); return result;
  }, IPC.ANNEX_CLIENT.MANAGED_MCPS));
  ipcMain.handle(IPC.ANNEX_CLIENT.AGENT_LAUNCH_CATALOG, withHostSender(async (event, host: string, target: unknown) => {
    const document = instructionDocument(event);
    stringArg({ minLength: 1, maxLength: 256 })(host, 'host');
    if (!isAgentLaunchCatalogTarget(target)) throw new Error('agent_launch_catalog_invalid');
    const result = await annexClient.requestAgentLaunchCatalog(host, target, document);
    document.current(); return result;
  }, IPC.ANNEX_CLIENT.AGENT_LAUNCH_CATALOG));
  ipcMain.handle(IPC.ANNEX_CLIENT.MANAGED_TEMPLATES, withHostSender(async (event, host: string, action: string, raw: unknown) => {
    const document = instructionDocument(event);
    stringArg({ minLength: 1, maxLength: 256 })(host, 'host');
    let result: unknown;
    if (action === 'read' && isTemplateTarget(raw)) result = await annexClient.requestManagedTemplates(host, raw, document);
    else if (action === 'review') {
      const input = record(raw, ['target', 'revision', 'action', 'draft', 'consumers', 'readProof']), { readProof, ...change } = input;
      if (!isTemplateChange(change) || typeof readProof !== 'string' || !/^[a-f0-9]{64}$/.test(readProof)) throw new Error('managed_templates_invalid');
      result = await annexClient.reviewManagedTemplates(host, { ...change, readProof }, document);
    } else {
      const input = record(raw, ['target', 'operation', 'admission']);
      if (!isTemplateTarget(input.target)) throw new Error('managed_templates_invalid');
      if (action === 'submit' && isHostOperationCommit({ operation: input.operation, admission: input.admission })) result = await annexClient.submitManagedTemplates(host, input.target, { operation: input.operation as string, admission: input.admission as string }, document);
      else if (action === 'status' && input.admission === undefined && typeof input.operation === 'string' && /^[a-f0-9-]{36}$/.test(input.operation)) result = await annexClient.requestManagedTemplatesOutcome(host, input.target, input.operation, document);
      else throw new Error('managed_templates_invalid');
    }
    document.current(); return result;
  }, IPC.ANNEX_CLIENT.MANAGED_TEMPLATES));
  ipcMain.handle(IPC.ANNEX_CLIENT.AGENT_PROVIDER_MCP, withHostSender(async (event, host: string, action: string, raw: unknown) => {
    const document = instructionDocument(event);
    stringArg({ minLength: 1, maxLength: 256 })(host, 'host');
    let result: unknown;
    if (action === 'read' && isAgentProviderMcpTarget(raw)) result = await annexClient.requestAgentProviderMcp(host, raw, document);
    else if (action === 'review') {
      const input = record(raw, ['target', 'revision', 'content', 'readProof']), { readProof, ...change } = input;
      if (!isAgentProviderMcpChangeShape(change) || typeof readProof !== 'string' || !/^[a-f0-9]{64}$/.test(readProof)) throw new Error('agent_provider_mcp_invalid');
      if (!providerMcpMessageFits({ revision: change.revision, content: change.content })) throw new Error('agent_provider_mcp_too_large');
      if (!isAgentProviderMcpChange(change)) throw new Error('agent_provider_mcp_invalid');
      result = await annexClient.reviewAgentProviderMcp(host, { ...change, readProof }, document);
    } else {
      const input = record(raw, ['target', 'operation', 'admission']);
      if (!isAgentProviderMcpTarget(input.target)) throw new Error('agent_provider_mcp_invalid');
      if (action === 'submit' && isHostOperationCommit({ operation: input.operation, admission: input.admission })) result = await annexClient.submitAgentProviderMcp(host, input.target, { operation: input.operation as string, admission: input.admission as string }, document);
      else if (action === 'status' && input.admission === undefined && typeof input.operation === 'string' && /^[a-f0-9-]{36}$/.test(input.operation)) result = await annexClient.requestAgentProviderMcpOutcome(host, input.target, input.operation, document);
      else throw new Error('agent_provider_mcp_invalid');
    }
    document.current(); return result;
  }, IPC.ANNEX_CLIENT.AGENT_PROVIDER_MCP));
  ipcMain.handle(IPC.ANNEX_CLIENT.AGENT_PERMISSIONS, withHostSender(async (event, host: string, action: string, raw: unknown) => {
    const document = instructionDocument(event);
    stringArg({ minLength: 1, maxLength: 256 })(host, 'host');
    let result: unknown;
    if (action === 'read' && isAgentPermissionsTarget(raw)) result = await annexClient.requestAgentPermissions(host, raw, document);
    else if (action === 'review') {
      const input = record(raw, ['target', 'revision', 'content', 'readProof']), { readProof, ...change } = input;
      if (!isAgentPermissionsChangeShape(change) || typeof readProof !== 'string' || !/^[a-f0-9]{64}$/.test(readProof)) throw new Error('agent_permissions_invalid');
      if (!permissionsMessageFits({ revision: change.revision, content: change.content })) throw new Error('agent_permissions_too_large');
      if (!isAgentPermissionsChange(change)) throw new Error('agent_permissions_invalid');
      result = await annexClient.reviewAgentPermissions(host, { ...change, readProof }, document);
    } else {
      const input = record(raw, ['target', 'operation', 'admission']);
      if (!isAgentPermissionsTarget(input.target)) throw new Error('agent_permissions_invalid');
      if (action === 'submit' && isHostOperationCommit({ operation: input.operation, admission: input.admission })) result = await annexClient.submitAgentPermissions(host, input.target, { operation: input.operation as string, admission: input.admission as string }, document);
      else if (action === 'status' && input.admission === undefined && typeof input.operation === 'string' && /^[a-f0-9-]{36}$/.test(input.operation)) result = await annexClient.requestAgentPermissionsOutcome(host, input.target, input.operation, document);
      else throw new Error('agent_permissions_invalid');
    }
    document.current(); return result;
  }, IPC.ANNEX_CLIENT.AGENT_PERMISSIONS));

}
