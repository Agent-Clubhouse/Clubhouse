import { registerCliConfigScopesHandlers } from './cli-config-scopes-handlers';
import { registerContentContextMenu } from './content-context-menu-handlers';
import { enableSettingsAudit } from '../services/settings-audit';
import { registerPtyHandlers } from './pty-handlers';
import { registerProjectHandlers } from './project-handlers';
import { registerHtmlPreviewHandlers } from './html-preview-handlers';
import { registerAgentArtifactHandlers } from './agent-artifact-handlers';
import { registerFileHandlers } from './file-handlers';
import { registerGitHandlers } from './git-handlers';
import { registerAgentHandlers } from './agent-handlers';
import { registerChatHandlers } from './chat-handlers';
import { registerAgentSettingsHandlers } from './agent-settings-handlers';
import { registerLegacyDefaultsHandlers } from './legacy-defaults-handlers';
import { registerManagedAgentsHandlers } from './managed-agents-handlers';
import { registerMcpInstallEntryHandlers } from './mcp-install-entry-handlers';
import { registerAppHandlers } from './app-handlers';
import { registerPluginHandlers } from './plugin-handlers';
import { registerProcessHandlers } from './process-handlers';
import { registerWindowHandlers } from './window-handlers';
import { registerAnnexHandlers, maybeStartAnnex, maybeStartAnnexClient } from './annex-handlers';
import { registerAgentPanelHandlers } from './agent-panel-handlers';
import { registerPanelBrowserHandlers } from './panel-browser-handlers';
import { registerMcpBindingHandlers, startMcpBridge, restorePersistedBindings, ensureMcpBridgeStarted } from './mcp-binding-handlers';
import { setMcpBridgeStarter } from '../services/mcp-bridge-starter';
import { registerCanvasIndexHandlers } from './canvas-index-handlers';
import { registerGroupProjectHandlers } from './group-project-handlers';
import { registerAnnexClientHandlers } from './annex-client-handlers';
import { registerMarketplaceHandlers } from './marketplace-handlers';
import { registerSettingsHandlers } from './settings-handlers';
import { registerGoobersHandlers } from './goobers-handlers';
import { registerVoiceHandlers } from './voice-handlers';
import { registerVoiceRemoteHandlers } from './voice-remote-handlers';
import { registerVoiceGroupHandlers } from './voice-group-handlers';
import { watchDispatcherForGroupCalls } from './voice-group-dispatcher-watch';
import { registerTelemetrySettingsHandlers } from './telemetry-settings-handlers';
import { registerFeedbackHandlers } from './feedback-handlers';
import { registerDispatcherHandlers } from './dispatcher-handlers';
import { registerActionsHandlers } from './actions-handlers';
import { registerScribeHandlers } from './scribe-handlers';
import * as hookServer from '../services/hook-server';
import { publishCliEndpoint } from '../services/cli-endpoint';
import { refreshInstalledCli } from '../services/cli-install';
import { registerBuiltinProviders, getAllProviders } from '../orchestrators';
import { registerBuiltinChatDrivers } from '../services/agent-runtime/builtin-chat-drivers';
import { autoDetectDefaults, setAntigravityPreviewOptOut } from '../services/orchestrator-settings';
import { getSettings as getExperimentalSettings, savedSettingsUnreadable } from '../services/experimental-settings';
import * as logService from '../services/log-service';
import { runStartupRetention } from '../telemetry/local-control';
import { registerDefaultBroadcastPolicies } from '../util/ipc-broadcast-policies';
import { registerAnnexStatusHandlers } from './annex-status-handlers';
import { registerDeletePatchHandlers } from './delete-patch-handlers';
import { registerHandoffPolicyHandlers } from './handoff-policy-handlers';
import { registerDeletePatchControllerHandlers } from './delete-patch-controller-handlers';
import { registerLegacyPatchPreviewHandlers } from './legacy-patch-preview-handlers';

export function registerAllHandlers(): void {
  enableSettingsAudit();
  // Register orchestrator providers before anything else. Antigravity is always
  // listed (v1.0): a saved antigravityProvider came from a preview switch that no
  // longer exists, so it is ignored. Listed is not on: the CLI stays off until the
  // person turns it on in Agents & CLIs, and first-run detection never does.
  // A host that saved it off in preview (or whose saved flags can't be read)
  // keeps it off until the person turns it on there again.
  setAntigravityPreviewOptOut(savedSettingsUnreadable() || getExperimentalSettings().antigravityProvider === false);
  const antigravity = true;
  registerBuiltinProviders({ antigravity });
  // Chat drivers only make chat available; the experimental Chat flag still decides.
  // Antigravity's driver exists only with its provider (#3797).
  registerBuiltinChatDrivers({ antigravity });

  // Auto-detect available CLIs on first run so users only see providers
  // they actually have installed.  Fire-and-forget: store.save() updates
  // the in-memory cache synchronously; the disk write is async.
  autoDetectDefaults(getAllProviders()).catch((err) => {
    logService.appLog('core:orchestrator', 'warn', 'Auto-detect orchestrator defaults failed', {
      meta: { error: err instanceof Error ? err.message : String(err) },
    });
  });

  // Initialize logging service early so handlers can use it
  logService.init();
  // After ready, off the critical path: prunes the log folder even with recording off (#2313).
  runStartupRetention();

  // Register broadcast throttle policies before handlers that emit events
  registerDefaultBroadcastPolicies();

  logService.appLog('core:startup', 'info', 'Registering IPC handlers');

  registerPtyHandlers();
  registerProjectHandlers();
  registerFileHandlers();
  registerHtmlPreviewHandlers();
  registerAgentArtifactHandlers();
  registerGitHandlers();
  registerAgentHandlers();
  registerDeletePatchHandlers();
  registerDeletePatchControllerHandlers();
  registerLegacyPatchPreviewHandlers();
  registerChatHandlers();
  registerAgentSettingsHandlers();
  registerCliConfigScopesHandlers();
  registerLegacyDefaultsHandlers();
  registerManagedAgentsHandlers();
  registerMcpInstallEntryHandlers();
  registerAppHandlers();
  registerContentContextMenu();
  registerPluginHandlers();
  registerProcessHandlers();
  registerWindowHandlers();
  registerAnnexHandlers();
  registerAnnexStatusHandlers();
  registerHandoffPolicyHandlers();
  registerAnnexClientHandlers();
  registerMarketplaceHandlers();
  registerSettingsHandlers();
  setMcpBridgeStarter(ensureMcpBridgeStarted);
  registerMcpBindingHandlers();
  registerPanelBrowserHandlers();
  registerAgentPanelHandlers();
  registerGroupProjectHandlers();
  registerCanvasIndexHandlers();
  registerDispatcherHandlers();
  registerActionsHandlers();
  registerScribeHandlers();
  // After the group-project lifecycle listener is attached, so restored
  // group-project wires post their joins and start polling.
  restorePersistedBindings();
  registerGoobersHandlers();
  registerVoiceHandlers();
  registerVoiceRemoteHandlers();
  registerVoiceGroupHandlers();
  // A group call with this computer's leg ends when its Dispatcher is turned off or stops.
  watchDispatcherForGroupCalls();
  registerTelemetrySettingsHandlers();
  registerFeedbackHandlers();

  // Start the hook server for agent status events.  The server stays enabled
  // for the app's lifetime; whether a given agent actually has Clubhouse hooks
  // injected is governed per-orchestrator (OrchestratorSettings.hookServerEnabled)
  // at spawn time — see agent-system and hook-server-toggle.
  hookServer.start().then((port) => {
    // The clubhouse CLI's way in (#2598): a new token at every start.
    publishCliEndpoint(port).catch((err) => {
      logService.appLog('core:cli', 'error', 'Failed to publish the CLI endpoint', {
        meta: { error: err?.message ?? String(err) },
      });
    });
  }).catch((err) => {
    logService.appLog('core:hook-server', 'error', 'Failed to start hook server', {
      meta: { error: err?.message ?? String(err), stack: err?.stack },
    });
  });
  refreshInstalledCli().catch((err) => {
    logService.appLog('core:cli', 'warn', 'Failed to refresh the installed clubhouse command', {
      meta: { error: err?.message ?? String(err) },
    });
  });

  // Conditionally start Annex LAN server if enabled in settings
  maybeStartAnnex();
  // Incoming file offers still waiting from before a restart go back into Needs you (#5167).
  void import('../services/handoff-artifact-host').then((host) => host.restorePendingFileOffers()).catch((err) => {
    logService.appLog('core:handoff', 'warn', 'Waiting file offers were not restored to Needs you', { meta: { error: err?.message ?? String(err) } });
  });

  // Conditionally start Annex client (Bonjour discovery) for satellite detection
  maybeStartAnnexClient();

  // The Clubhouse MCP bridge always runs: no setting turns it off.
  startMcpBridge();
}
