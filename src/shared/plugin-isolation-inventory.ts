// Not wired into the app yet: kept for #4939 (tests check it against the API today).
/**
 * Exhaustive PluginAPI method inventory for isolated community plugin execution (#4939).
 *
 * Every member of `PluginAPI` across supported API versions (0.7, 0.8, 0.9) is
 * classified into one of five execution surfaces:
 *
 * - `broker-main`: handled directly in the main process by `PluginBroker`,
 *   authenticated by the plugin's `MessagePortMain` identity.
 * - `broker-host`: forwarded by `PluginBroker` to the trusted host renderer on
 *   a host-only channel (with main-attached `pluginId`), or rendered as a
 *   host-owned overlay / modal (never resolvable by plugin code).
 * - `read-model`: synchronous getter, readonly metadata property, or reactive
 *   subscription backed by a permission-scoped snapshot pushed from the host.
 * - `in-frame`: pure in-frame component or utility requiring no broker traffic.
 * - `removed`: retired API surface retained as a rejecting/no-op compatibility
 *   stub (never backed by a broker handler).
 *
 * The `PluginApiMemberKey` mapped type enforces compile-time exhaustiveness
 * against `src/shared/plugin-types.ts`; the companion unit tests verify
 * runtime exhaustiveness against `createPluginAPI()` for API 0.7, 0.8 and 0.9.
 */
import type {
  PluginAPI,
  PluginPermission,
  ScopedStorage,
  StorageAPI,
  WorkspaceProjectAPI,
  WorkspaceReadonlyAPI,
} from './plugin-types';

export type SupportedPluginApiVersion = 0.7 | 0.8 | 0.9;

export const INVENTORY_API_VERSIONS: readonly SupportedPluginApiVersion[] = [0.7, 0.8, 0.9] as const;

export type IsolationRoute =
  | 'broker-main'
  | 'broker-host'
  | 'read-model'
  | 'in-frame'
  | 'removed';

export type PluginApiCallShape =
  | 'async'
  | 'sync'
  | 'subscription'
  | 'component'
  | 'hook'
  | 'property'
  | 'namespace';

export interface PluginApiInventoryEntry {
  /** Target execution surface in isolated plugin mode. */
  route: IsolationRoute;
  /** Primary manifest permission required to invoke this member, or null if always available. */
  permission: PluginPermission | null;
  /** Additional sub-permissions required conditionally by specific options or targets. */
  conditionalPermissions?: readonly PluginPermission[];
  /** Supported API versions (from 0.7, 0.8, 0.9) in which this member is present on PluginAPI. */
  versions: readonly SupportedPluginApiVersion[];
  /** Call/access shape that the in-frame SDK proxy must preserve without breaking API 0.7–0.9. */
  callShape: PluginApiCallShape;
  /** Brief rationale / isolation constraint for follow-on implementation issues. */
  notes: string;
}

type LeafKeyOf<K extends keyof PluginAPI> =
  K extends 'storage'
    ? `${K}.${keyof StorageAPI & string}.${keyof ScopedStorage & string}`
    : `${K & string}.${keyof PluginAPI[K] & string}`;

/** Every leaf member key of `PluginAPI`, plus the legacy `hub` namespace exposed on API 0.7 and 0.8. */
export type PluginApiMemberKey =
  | { [K in keyof PluginAPI]: LeafKeyOf<K> }[keyof PluginAPI]
  | 'hub';

export type WorkspaceSubhandleMemberKey =
  | `workspace.forPlugin.${keyof WorkspaceReadonlyAPI & string}`
  | `workspace.forProject.${keyof WorkspaceProjectAPI & string}`;

const V_ALL: readonly SupportedPluginApiVersion[] = [0.7, 0.8, 0.9];
const V_07_08: readonly SupportedPluginApiVersion[] = [0.7, 0.8];

/** One row: where it runs, the permission it needs, its shape and why. Present in every API version unless `extra` says otherwise. */
function member(
  route: IsolationRoute,
  permission: PluginPermission | null,
  callShape: PluginApiCallShape,
  notes: string,
  extra: Partial<Pick<PluginApiInventoryEntry, 'conditionalPermissions' | 'versions'>> = {},
): PluginApiInventoryEntry {
  return { route, permission, versions: V_ALL, callShape, notes, ...extra };
}

function scopedStorageEntries(scope: keyof StorageAPI): Record<`storage.${typeof scope}.${keyof ScopedStorage}`, PluginApiInventoryEntry> {
  return {
    [`storage.${scope}.read`]: member('broker-main', 'storage', 'async', `Main computes ${scope} KV root from port identity; never trusts caller pluginId.`),
    [`storage.${scope}.write`]: member('broker-main', 'storage', 'async', `Main computes ${scope} KV root from port identity; reserved namespaces unreachable.`),
    [`storage.${scope}.delete`]: member('broker-main', 'storage', 'async', `Main computes ${scope} KV root from port identity.`),
    [`storage.${scope}.list`]: member('broker-main', 'storage', 'async', `Main lists keys under port-bound ${scope} KV root only.`),
  } as Record<`storage.${typeof scope}.${keyof ScopedStorage}`, PluginApiInventoryEntry>;
}

export const PLUGIN_ISOLATION_INVENTORY: Readonly<Record<PluginApiMemberKey, PluginApiInventoryEntry>> = {
  // ── project (ProjectAPI) ─────────────────────────────────────────────
  'project.readFile': member('broker-main', 'files', 'async', 'Main resolves relative path within activation project root (realpath-checked).'),
  'project.writeFile': member('broker-main', 'files', 'async', 'Main resolves relative path within activation project root (realpath-checked).'),
  'project.deleteFile': member('broker-main', 'files', 'async', 'Main resolves relative path within activation project root (realpath-checked).'),
  'project.fileExists': member('broker-main', 'files', 'async', 'Main checks existence within activation project root.'),
  'project.listDirectory': member('broker-main', 'files', 'async', 'Main lists directory entries within activation project root.'),
  'project.projectPath': member('read-model', 'files', 'property', 'Readonly string supplied in the activation read-model snapshot.'),
  'project.projectId': member('read-model', 'files', 'property', 'Readonly string supplied in the activation read-model snapshot.'),

  // ── projects (ProjectsAPI) ───────────────────────────────────────────
  'projects.list': member('read-model', 'projects', 'sync', 'Reads pushed projects snapshot; absent without projects permission.'),
  'projects.getActive': member('read-model', 'projects', 'sync', 'Reads active project from pushed projects snapshot.'),

  // ── git (GitAPI) ─────────────────────────────────────────────────────
  'git.status': member('broker-main', 'git', 'async', 'Main runs git status against the activation project (or remote Annex host).'),
  'git.log': member('broker-main', 'git', 'async', 'Main runs git log against the activation project (or remote Annex host).'),
  'git.currentBranch': member('broker-main', 'git', 'async', 'Main resolves optional subPath within project root before querying branch.'),
  'git.diff': member('broker-main', 'git', 'async', 'Main runs git diff scoped to the activation project cwd.'),

  // ── storage (StorageAPI) ─────────────────────────────────────────────
  ...scopedStorageEntries('project'),
  ...scopedStorageEntries('projectLocal'),
  ...scopedStorageEntries('global'),

  // ── ui (UIAPI) ───────────────────────────────────────────────────────
  'ui.EmptyState': member('in-frame', 'notifications', 'component', 'Pure presentational React component reimplemented in-frame using pushed theme CSS variables.'),
  'ui.showNotice': member('broker-host', 'notifications', 'sync', 'Fire-and-forget post to host renderer notification/log surface.'),
  'ui.showError': member('broker-host', 'notifications', 'sync', 'Fire-and-forget post to host renderer error notification/log surface.'),
  'ui.showConfirm': member('broker-host', 'notifications', 'async', 'Rendered in host modal layer above plugin frames; resolves only from trusted host click.'),
  'ui.showInput': member('broker-host', 'notifications', 'async', 'Rendered in host modal layer above plugin frames; resolves only from trusted host input.'),
  'ui.showApprovalDialog': member('broker-host', 'notifications', 'async', 'Introduced in API 0.8 (present on factory across versions). Rendered in host modal layer; resolves only from trusted host click. Never answers agent/tool approvals.'),
  'ui.openExternalUrl': member('broker-main', 'notifications', 'async', 'Main validates allowed external URL schemes (http/https/mailto) before shell.openExternal.'),

  // ── commands (CommandsAPI) ───────────────────────────────────────────
  'commands.register': member('broker-host', 'commands', 'subscription', 'Main namespaces commandId with port pluginId before forwarding to host command registry.'),
  'commands.execute': member('broker-host', 'commands', 'async', 'Forwarded to host command registry with port pluginId namespace.'),
  'commands.registerWithHotkey': member('broker-host', 'commands', 'subscription', 'Registers port-namespaced command and hotkey binding in host registry.'),
  'commands.getBinding': member('read-model', 'commands', 'sync', 'Reads current binding for this plugin from pushed hotkey-bindings snapshot.'),
  'commands.clearBinding': member('broker-host', 'commands', 'sync', 'Fire-and-forget clear in host hotkey registry, scoped to port pluginId.'),

  // ── events (EventsAPI) ───────────────────────────────────────────────
  'events.on': member('broker-host', 'events', 'subscription', 'Subscribes to host plugin event bus via broker-forwarded subscription stream.'),

  // ── settings (SettingsAPI) ───────────────────────────────────────────
  'settings.get': member('read-model', null, 'sync', 'Reads plugin-scoped settings snapshot; optional runtime type guard executes in-frame.'),
  'settings.getAll': member('read-model', null, 'sync', 'Returns shallow snapshot of this plugin’s settings.'),
  'settings.set': member('broker-main', null, 'sync', 'Fire-and-forget write routed through main scoped to port pluginId and mirrored to host store.'),
  'settings.onChange': member('read-model', null, 'subscription', 'Subscribes to pushed plugin settings snapshot diffs in-frame.'),

  // ── agents (AgentsAPI) ───────────────────────────────────────────────
  'agents.list': member('read-model', 'agents', 'sync', 'Reads pushed agents snapshot; absent without agents permission.'),
  'agents.createDurable': member('broker-host', 'agents', 'async', 'Main enforces agents.free-agent-mode for freeAgentMode or access above ask before forwarding spawn to host.', { conditionalPermissions: ['agents.free-agent-mode'] }),
  'agents.runQuick': member('broker-host', 'agents', 'async', 'Main enforces agents.free-agent-mode when freeAgentMode is requested before forwarding spawn to host.', { conditionalPermissions: ['agents.free-agent-mode'] }),
  'agents.kill': member('broker-host', 'agents', 'async', 'Forwards agent kill to host agentStore (or remote Annex host for namespaced IDs).'),
  'agents.resume': member('broker-host', 'agents', 'async', 'Forwards durable agent resume/wake to host agentStore (or remote Annex host).'),
  'agents.listCompleted': member('read-model', 'agents', 'sync', 'Reads pushed completed quick-agents snapshot.'),
  'agents.dismissCompleted': member('broker-host', 'agents', 'sync', 'Fire-and-forget dismissal in host quickAgentStore.'),
  'agents.getDetailedStatus': member('read-model', 'agents', 'sync', 'Reads pushed detailed agent status snapshot.'),
  'agents.getModelOptions': member('broker-main', 'agents', 'async', 'Main queries provider model options for the target project/orchestrator.'),
  'agents.listOrchestrators': member('read-model', 'agents', 'sync', 'Reads pushed orchestrators capability snapshot.'),
  'agents.checkOrchestratorAvailability': member('broker-main', 'agents', 'async', 'Main checks provider binary/runtime availability.'),
  'agents.onStatusChange': member('read-model', 'agents', 'subscription', 'Derives agent status transitions in-frame from pushed agents snapshot stream.'),
  'agents.onAnyChange': member('read-model', 'agents', 'subscription', 'Fires in-frame whenever the pushed agents or detailed-status snapshot updates.'),
  'agents.listSessions': member('broker-main', 'agents', 'async', 'Main queries historical agent sessions (or remote Annex host).'),
  'agents.readSessionTranscript': member('broker-main', 'agents', 'async', 'Main reads paginated session transcript (or remote Annex host).'),
  'agents.getSessionSummary': member('broker-main', 'agents', 'async', 'Main reads aggregated session summary (or remote Annex host).'),
  'agents.spawnCompanion': member('removed', 'agents', 'async', 'Companion agents removed in Clubhouse 1.0; always rejects in-frame.'),
  'agents.getCompanionStatus': member('removed', 'agents', 'async', 'Companion agents removed in Clubhouse 1.0; always rejects in-frame.'),
  'agents.getCompanionWorkspace': member('removed', 'agents', 'async', 'Companion agents removed in Clubhouse 1.0; always rejects in-frame.'),

  // ── navigation (NavigationAPI) ───────────────────────────────────────
  'navigation.focusAgent': member('broker-host', 'navigation', 'sync', 'Fire-and-forget UI navigation forwarded to host renderer.'),
  'navigation.setExplorerTab': member('broker-host', 'navigation', 'sync', 'Fire-and-forget explorer tab switch forwarded to host renderer.'),
  'navigation.popOutAgent': member('broker-host', 'navigation', 'async', 'Host resolves agent metadata and opens popout window.'),
  'navigation.toggleSidebar': member('broker-host', 'navigation', 'sync', 'Fire-and-forget sidebar collapse toggle forwarded to host renderer.'),
  'navigation.toggleAccessoryPanel': member('broker-host', 'navigation', 'sync', 'Fire-and-forget accessory panel toggle forwarded to host renderer.'),

  // ── widgets (WidgetsAPI) ─────────────────────────────────────────────
  'widgets.AgentTerminal': member('broker-host', 'widgets', 'component', 'Drop-in slot placeholder in-frame reporting bounding rect; host renders real terminal overlay.'),
  'widgets.AgentView': member('broker-host', 'widgets', 'component', 'Added within API 0.9 (present on factory). Drop-in slot placeholder; host renders real chat/terminal overlay.'),
  'widgets.SleepingAgent': member('broker-host', 'widgets', 'component', 'Drop-in slot placeholder in-frame; host renders real SleepingAgent overlay.'),
  'widgets.AgentAvatar': member('in-frame', 'widgets', 'component', 'Reimplemented in-frame from pushed agent avatar/status read-model data.'),
  'widgets.QuickAgentGhost': member('broker-host', 'widgets', 'component', 'Drop-in slot placeholder in-frame; host renders QuickAgentGhost overlay and relays callbacks.'),
  'widgets.PopoutPlaceholder': member('broker-host', 'widgets', 'component', 'Added in API 0.9 (present on factory). Drop-in slot placeholder; host renders PopoutPlaceholder overlay.'),

  // ── terminal (TerminalAPI) ───────────────────────────────────────────
  'terminal.spawn': member('broker-main', 'terminal', 'async', 'Main namespaces sessionId with port pluginId and enforces ownership.'),
  'terminal.write': member('broker-main', 'terminal', 'sync', 'Fire-and-forget write restricted to PTY sessions owned by this port.'),
  'terminal.resize': member('broker-main', 'terminal', 'sync', 'Fire-and-forget resize restricted to PTY sessions owned by this port.'),
  'terminal.kill': member('broker-main', 'terminal', 'async', 'Kills a PTY session owned by this port.'),
  'terminal.getBuffer': member('broker-main', 'terminal', 'async', 'Reads replay buffer for a PTY session owned by this port.'),
  'terminal.isBusy': member('broker-main', 'terminal', 'async', 'Queries foreground busy state for a PTY session owned by this port.'),
  'terminal.onData': member('broker-main', 'terminal', 'subscription', 'Streams PTY bytes from main over port only for sessions owned by this port.'),
  'terminal.onExit': member('broker-main', 'terminal', 'subscription', 'Streams PTY exit code from main over port only for sessions owned by this port.'),
  'terminal.ShellTerminal': member('broker-host', 'terminal', 'component', 'Drop-in slot placeholder reporting rect; host draws xterm overlay so PTY bytes stay out of frame unless onData is subscribed.'),

  // ── logging (LoggingAPI) ─────────────────────────────────────────────
  'logging.debug': member('broker-main', 'logging', 'sync', 'Fire-and-forget log entry stamped with port pluginId namespace in main.'),
  'logging.info': member('broker-main', 'logging', 'sync', 'Fire-and-forget log entry stamped with port pluginId namespace in main.'),
  'logging.warn': member('broker-main', 'logging', 'sync', 'Fire-and-forget log entry stamped with port pluginId namespace in main.'),
  'logging.error': member('broker-main', 'logging', 'sync', 'Fire-and-forget log entry stamped with port pluginId namespace in main.'),
  'logging.fatal': member('broker-main', 'logging', 'sync', 'Fire-and-forget log entry stamped with port pluginId namespace in main.'),

  // ── files (FilesAPI) ─────────────────────────────────────────────────
  'files.dataDir': member('read-model', 'files', 'property', 'Readonly data directory path computed in main from port identity and pushed at bootstrap.'),
  'files.readTree': member('broker-main', 'files', 'async', 'Main resolves path within project root (or declared external root via forRoot).'),
  'files.readFile': member('broker-main', 'files', 'async', 'Main resolves path within project root (or declared external root via forRoot).'),
  'files.readBinary': member('broker-main', 'files', 'async', 'Main resolves path within project root (or declared external root via forRoot).'),
  'files.writeFile': member('broker-main', 'files', 'async', 'Main resolves path within project root (or declared external root via forRoot).'),
  'files.stat': member('broker-main', 'files', 'async', 'Main resolves path within project root (or declared external root via forRoot).'),
  'files.rename': member('broker-main', 'files', 'async', 'Main validates both source and destination within root.'),
  'files.copy': member('broker-main', 'files', 'async', 'Main validates both source and destination within root.'),
  'files.mkdir': member('broker-main', 'files', 'async', 'Main validates target path within root.'),
  'files.delete': member('broker-main', 'files', 'async', 'Main validates target path within root.'),
  'files.showInFolder': member('broker-main', 'files', 'async', 'Main validates target path within root before revealing in OS file manager.'),
  'files.forRoot': member('broker-main', 'files.external', 'sync', 'Sync handle constructor in-frame validated against manifest externalRoots; main resolves root from trusted manifest + settings on every file call.'),
  'files.watch': member('broker-main', 'files.watch', 'subscription', 'Main manages project-scoped file watcher and streams batched FileEvents over port.'),
  'files.search': member('broker-main', 'files', 'async', 'Main runs scoped search within project root (or declared external root via forRoot).'),

  // ── process (ProcessAPI) ─────────────────────────────────────────────
  'process.exec': member('broker-main', 'process', 'async', 'Main enforces manifest allowedCommands allowlist using port identity (never trusts caller pluginId).'),

  // ── badges (BadgesAPI) ───────────────────────────────────────────────
  'badges.set': member('broker-host', 'badges', 'sync', 'Fire-and-forget badge update forwarded to host badgeStore, namespaced by port pluginId.'),
  'badges.clear': member('broker-host', 'badges', 'sync', 'Fire-and-forget badge clear forwarded to host badgeStore, namespaced by port pluginId.'),
  'badges.clearAll': member('broker-host', 'badges', 'sync', 'Fire-and-forget clear of all badges owned by port pluginId in host badgeStore.'),

  // ── agentConfig (AgentConfigAPI) ─────────────────────────────────────
  'agentConfig.injectSkill': member('broker-main', 'agent-config', 'async', 'Main enforces plugin prefix, target project bilateral consent, and internal _agentconfig bookkeeping.', { conditionalPermissions: ['agent-config.cross-project'] }),
  'agentConfig.removeSkill': member('broker-main', 'agent-config', 'async', 'Main removes plugin-prefixed skill and updates internal bookkeeping.', { conditionalPermissions: ['agent-config.cross-project'] }),
  'agentConfig.listInjectedSkills': member('broker-main', 'agent-config', 'async', 'Main reads internal bookkeeping for port pluginId.', { conditionalPermissions: ['agent-config.cross-project'] }),
  'agentConfig.injectAgentTemplate': member('broker-main', 'agent-config', 'async', 'Main writes plugin-prefixed agent template and updates internal bookkeeping.', { conditionalPermissions: ['agent-config.cross-project'] }),
  'agentConfig.removeAgentTemplate': member('broker-main', 'agent-config', 'async', 'Main removes plugin-prefixed agent template and updates internal bookkeeping.', { conditionalPermissions: ['agent-config.cross-project'] }),
  'agentConfig.listInjectedAgentTemplates': member('broker-main', 'agent-config', 'async', 'Main reads internal bookkeeping for port pluginId.', { conditionalPermissions: ['agent-config.cross-project'] }),
  'agentConfig.appendInstructions': member('broker-main', 'agent-config', 'async', 'Main creates/updates plugin-attributed managed instruction part.', { conditionalPermissions: ['agent-config.cross-project'] }),
  'agentConfig.removeInstructionAppend': member('broker-main', 'agent-config', 'async', 'Main removes plugin-attributed managed instruction part.', { conditionalPermissions: ['agent-config.cross-project'] }),
  'agentConfig.getInstructionAppend': member('broker-main', 'agent-config', 'async', 'Main reads plugin-attributed managed instruction part (or pre-#3245 legacy block).', { conditionalPermissions: ['agent-config.cross-project'] }),
  'agentConfig.addPermissionAllowRules': member('broker-main', 'agent-config.permissions', 'async', 'Deprecated no-op since #3245; main still enforces agent-config.permissions and target validation.', { conditionalPermissions: ['agent-config.cross-project'] }),
  'agentConfig.addPermissionDenyRules': member('broker-main', 'agent-config.permissions', 'async', 'Deprecated no-op since #3245; main still enforces agent-config.permissions and target validation.', { conditionalPermissions: ['agent-config.cross-project'] }),
  'agentConfig.removePermissionRules': member('broker-main', 'agent-config.permissions', 'async', 'Main removes pre-#3245 saved permission rules for port pluginId.', { conditionalPermissions: ['agent-config.cross-project'] }),
  'agentConfig.getPermissionRules': member('broker-main', 'agent-config.permissions', 'async', 'Main reads pre-#3245 saved permission rules for port pluginId.', { conditionalPermissions: ['agent-config.cross-project'] }),
  'agentConfig.injectMcpServers': member('broker-main', 'agent-config.mcp', 'async', 'Main creates/updates plugin-attributed managed MCP server parts.', { conditionalPermissions: ['agent-config.cross-project'] }),
  'agentConfig.removeMcpServers': member('broker-main', 'agent-config.mcp', 'async', 'Main removes plugin-attributed managed MCP server parts.', { conditionalPermissions: ['agent-config.cross-project'] }),
  'agentConfig.getInjectedMcpServers': member('broker-main', 'agent-config.mcp', 'async', 'Main reads internal injected-mcp bookkeeping for port pluginId.', { conditionalPermissions: ['agent-config.cross-project'] }),
  'agentConfig.registerAgentTemplate': member('removed', 'agent-config', 'subscription', 'Deprecated no-op since #2901; returns a no-op Disposable in-frame with no broker traffic.'),
  'agentConfig.contributeWrapperPreset': member('broker-main', 'agent-config', 'async', 'Main writes project launch wrapper preset, stamping contributingPluginId from port identity.'),
  'agentConfig.removeWrapperPreset': member('broker-main', 'agent-config', 'async', 'Main clears project launch wrapper preset after target validation.', { conditionalPermissions: ['agent-config.cross-project'] }),

  // ── sounds (SoundsAPI) ───────────────────────────────────────────────
  'sounds.registerPack': member('broker-main', 'sounds', 'async', 'Resolves without effect; sound packs were removed.'),
  'sounds.unregisterPack': member('broker-main', 'sounds', 'async', 'Resolves without effect; sound packs were removed.'),
  'sounds.listPacks': member('broker-main', 'sounds', 'async', 'Resolves to an empty list; sound packs were removed.'),

  // ── theme (ThemeAPI) ─────────────────────────────────────────────────
  'theme.getCurrent': member('read-model', 'theme', 'sync', 'Reads pushed theme snapshot; theme CSS variables are also injected into plugin frames.'),
  'theme.onDidChange': member('read-model', 'theme', 'subscription', 'Subscribes to pushed theme snapshot updates in-frame.'),
  'theme.getColor': member('read-model', 'theme', 'sync', 'Resolves token against pushed theme snapshot in-frame.'),

  // ── workspace (WorkspaceAPI) ─────────────────────────────────────────
  'workspace.root': member('read-model', 'workspace', 'property', 'Readonly workspace path computed in main from port identity and pushed at bootstrap.'),
  'workspace.readFile': member('broker-main', 'workspace', 'async', 'Main resolves path within port-bound plugin workspace root.'),
  'workspace.writeFile': member('broker-main', 'workspace', 'async', 'Main resolves path within port-bound plugin workspace root.'),
  'workspace.mkdir': member('broker-main', 'workspace', 'async', 'Main resolves path within port-bound plugin workspace root.'),
  'workspace.delete': member('broker-main', 'workspace', 'async', 'Main resolves path within port-bound plugin workspace root.'),
  'workspace.stat': member('broker-main', 'workspace', 'async', 'Main resolves path within port-bound plugin workspace root.'),
  'workspace.exists': member('broker-main', 'workspace', 'async', 'Main resolves path within port-bound plugin workspace root.'),
  'workspace.listDir': member('broker-main', 'workspace', 'async', 'Main lists entries within port-bound plugin workspace root.'),
  'workspace.readTree': member('broker-main', 'workspace', 'async', 'Main reads tree within port-bound plugin workspace root.'),
  'workspace.watch': member('broker-main', 'workspace.watch', 'subscription', 'Main manages workspace-scoped watcher and streams FileEvents over port.'),
  'workspace.forPlugin': member('broker-main', 'workspace.cross-plugin', 'sync', 'Sync handle factory validated against read-model; main enforces target workspace.shared bilateral consent on every read-only operation.', { conditionalPermissions: ['workspace.watch'] }),
  'workspace.forProject': member('broker-main', 'workspace.cross-project', 'sync', 'Sync handle factory validated against read-model; main enforces bilateral target-project enablement on every operation.', { conditionalPermissions: ['workspace.watch'] }),

  // ── canvas (CanvasAPI) ───────────────────────────────────────────────
  'canvas.registerWidgetType': member('broker-host', 'canvas', 'subscription', 'Registers manifest-declared widget metadata with host; widget component renders into a same-origin surface frame.'),
  'canvas.queryWidgets': member('read-model', 'canvas', 'sync', 'Filters pushed canvas widget handle snapshot in-frame.'),

  // ── window (WindowAPI) ───────────────────────────────────────────────
  'window.setTitle': member('broker-host', null, 'sync', 'Fire-and-forget update to host pluginTitles store scoped to port pluginId.'),
  'window.resetTitle': member('broker-host', null, 'sync', 'Fire-and-forget reset in host pluginTitles store scoped to port pluginId.'),
  'window.getTitle': member('read-model', null, 'sync', 'Reads effective plugin title from pushed snapshot (defaulting to manifest title).'),
  'window.usePopoutState': member('read-model', null, 'hook', 'Added in API 0.9 (present on factory). React hook subscribing in-frame to pushed popout-entries snapshot.'),

  // ── mcp (McpAPI — removed in Clubhouse 1.0) ──────────────────────────
  'mcp.contributeTools': member('removed', null, 'async', 'Removed in Clubhouse 1.0; rejects in-frame with no broker method.'),
  'mcp.removeTools': member('removed', null, 'async', 'Removed in Clubhouse 1.0; rejects in-frame with no broker method.'),
  'mcp.listContributedTools': member('removed', null, 'async', 'Removed in Clubhouse 1.0; rejects in-frame with no broker method.'),
  'mcp.onToolCall': member('removed', null, 'subscription', 'Removed in Clubhouse 1.0; returns a no-op Disposable in-frame with no broker method.'),

  // ── annex (AnnexAPI — requires API >= 0.9 permission gate) ───────────
  'annex.getSatellites': member('broker-main', 'annex', 'async', 'Main lists paired/known Annex satellites.'),
  'annex.scan': member('broker-main', 'annex', 'async', 'Main triggers Annex discovery scan.'),
  'annex.connect': member('broker-main', 'annex', 'async', 'Main connects to a known satellite by fingerprint.'),
  'annex.disconnect': member('broker-main', 'annex', 'async', 'Main disconnects from a satellite.'),
  'annex.retry': member('broker-main', 'annex', 'async', 'Main retries a satellite connection.'),
  'annex.getDiscovered': member('broker-main', 'annex', 'async', 'Main returns discovered unpaired Annex services.'),
  'annex.pairWith': member('broker-main', 'annex', 'async', 'Main initiates PIN pairing with a discovered satellite.'),
  'annex.forgetSatellite': member('broker-main', 'annex', 'async', 'Main removes one satellite from known peers.'),
  'annex.forgetAllSatellites': member('broker-main', 'annex', 'async', 'Main removes all known satellites.'),
  'annex.agentSpawn': member('broker-main', 'annex', 'async', 'Main forwards agent spawn to remote satellite.'),
  'annex.agentKill': member('broker-main', 'annex', 'async', 'Main forwards agent kill to remote satellite.'),
  'annex.agentWake': member('broker-main', 'annex', 'async', 'Main forwards agent wake to remote satellite.'),
  'annex.agentCreateDurable': member('broker-main', 'annex', 'async', 'Main forwards durable agent creation to remote satellite.'),
  'annex.agentDeleteDurable': member('broker-main', 'annex', 'async', 'Main forwards durable agent deletion to remote satellite.'),
  'annex.agentWorktreeStatus': member('broker-main', 'annex', 'async', 'Main queries remote agent worktree status.'),
  'annex.agentReorder': member('broker-main', 'annex', 'async', 'Main reorders agents on remote satellite.'),
  'annex.ptyInput': member('broker-main', 'annex', 'async', 'Main sends PTY input to remote satellite.'),
  'annex.ptyResize': member('broker-main', 'annex', 'async', 'Main sends PTY resize to remote satellite.'),
  'annex.ptySpawnShell': member('broker-main', 'annex', 'async', 'Main spawns shell session on remote satellite.'),
  'annex.ptyGetBuffer': member('broker-main', 'annex', 'async', 'Main fetches buffered PTY output from remote satellite.'),
  'annex.clipboardImage': member('broker-main', 'annex', 'async', 'Main sends clipboard image to remote PTY.'),
  'annex.fileTree': member('broker-main', 'annex', 'async', 'Main reads remote project file tree.'),
  'annex.fileRead': member('broker-main', 'annex', 'async', 'Main reads remote project file.'),
  'annex.gitOperation': member('broker-main', 'annex', 'async', 'Main runs git operation on remote project.'),
  'annex.canvasMutation': member('broker-main', 'annex', 'async', 'Main sends canvas mutation to remote satellite.'),
  'annex.sessionList': member('broker-main', 'annex', 'async', 'Main lists remote agent sessions.'),
  'annex.sessionTranscript': member('broker-main', 'annex', 'async', 'Main reads remote agent session transcript.'),
  'annex.sessionSummary': member('broker-main', 'annex', 'async', 'Main reads remote agent session summary.'),
  'annex.gpGet': member('broker-main', 'annex', 'async', 'Main fetches remote group project.'),
  'annex.gpUpdate': member('broker-main', 'annex', 'async', 'Main updates remote group project fields.'),
  'annex.gpBulletinDigest': member('broker-main', 'annex', 'async', 'Main fetches remote group project bulletin digest.'),
  'annex.gpBulletinTopic': member('broker-main', 'annex', 'async', 'Main fetches remote group project bulletin topic.'),
  'annex.gpBulletinAll': member('broker-main', 'annex', 'async', 'Main fetches all remote group project bulletin messages.'),
  'annex.gpBulletinPost': member('broker-main', 'annex', 'async', 'Main posts remote group project bulletin message.'),
  'annex.gpShoulderTap': member('broker-main', 'annex', 'async', 'Deprecated; main forwards to remote bulletin inbox.'),
  'annex.gpDeleteMessage': member('broker-main', 'annex', 'async', 'Main deletes remote group project bulletin message.'),
  'annex.gpDeleteTopic': member('broker-main', 'annex', 'async', 'Main deletes remote group project bulletin topic.'),
  'annex.gpSetTopicProtection': member('broker-main', 'annex', 'async', 'Main sets remote bulletin topic protection.'),
  'annex.gpInjectMessage': member('broker-main', 'annex', 'async', 'Main injects message into remote agent PTY.'),
  'annex.gpSetPolling': member('broker-main', 'annex', 'async', 'Deprecated; main returns current remote notices configuration.'),
  'annex.onSatellitesChanged': member('broker-main', 'annex', 'subscription', 'Main streams Annex satellite list updates over port.'),
  'annex.onDiscoveredChanged': member('broker-main', 'annex', 'subscription', 'Main streams Annex discovered service updates over port.'),
  'annex.onSatelliteEvent': member('broker-main', 'annex', 'subscription', 'Main streams Annex satellite events over port.'),

  // ── context (PluginContextInfo) ──────────────────────────────────────
  'context.mode': member('read-model', null, 'property', 'Immutable render mode ("project" | "app") delivered at frame bootstrap.'),
  'context.projectId': member('read-model', null, 'property', 'Immutable activation projectId (if any) delivered at frame bootstrap.'),
  'context.projectPath': member('read-model', null, 'property', 'Immutable activation projectPath (if any) delivered at frame bootstrap.'),

  // ── hub (legacy API 0.7 / 0.8 compatibility shim, removed in 0.9) ────
  hub: member('removed', null, 'namespace', 'Hub was removed in API 0.9 (#2757); API 0.7 and 0.8 receive Object.freeze({}) in-frame.', { versions: V_07_08 }),
};

/**
 * Exhaustive inventory for the sub-handle interfaces returned by
 * `workspace.forPlugin()` (`WorkspaceReadonlyAPI`) and `workspace.forProject()`
 * (`WorkspaceProjectAPI`). `files.forRoot()` returns a `FilesAPI` whose members
 * mirror `files.*` under the `files.external` permission.
 */
export const PLUGIN_WORKSPACE_SUBHANDLE_INVENTORY: Readonly<Record<WorkspaceSubhandleMemberKey, PluginApiInventoryEntry>> = {
  'workspace.forPlugin.root': member('read-model', 'workspace.cross-plugin', 'property', 'Target plugin workspace root supplied by main after bilateral workspace.shared check.'),
  'workspace.forPlugin.readFile': member('broker-main', 'workspace.cross-plugin', 'async', 'Read-only file read in target plugin workspace; main verifies target workspace.shared.'),
  'workspace.forPlugin.stat': member('broker-main', 'workspace.cross-plugin', 'async', 'Read-only stat in target plugin workspace; main verifies target workspace.shared.'),
  'workspace.forPlugin.exists': member('broker-main', 'workspace.cross-plugin', 'async', 'Read-only existence check in target plugin workspace; main verifies target workspace.shared.'),
  'workspace.forPlugin.listDir': member('broker-main', 'workspace.cross-plugin', 'async', 'Read-only directory listing in target plugin workspace; main verifies target workspace.shared.'),
  'workspace.forPlugin.watch': member('broker-main', 'workspace.cross-plugin', 'subscription', 'Read-only file watch in target plugin workspace; requires both workspace.cross-plugin and workspace.watch.', { conditionalPermissions: ['workspace.watch'] }),
  'workspace.forProject.projectPath': member('read-model', 'workspace.cross-project', 'property', 'Target project path supplied by main after bilateral enablement check.'),
  'workspace.forProject.projectId': member('read-model', 'workspace.cross-project', 'property', 'Target project ID supplied by main after bilateral enablement check.'),
  'workspace.forProject.readFile': member('broker-main', 'workspace.cross-project', 'async', 'Reads within target project plugin-data directory for port pluginId.'),
  'workspace.forProject.writeFile': member('broker-main', 'workspace.cross-project', 'async', 'Writes within target project plugin-data directory for port pluginId.'),
  'workspace.forProject.exists': member('broker-main', 'workspace.cross-project', 'async', 'Checks file existence within target project plugin-data directory for port pluginId.'),
  'workspace.forProject.listDir': member('broker-main', 'workspace.cross-project', 'async', 'Lists entries within target project plugin-data directory for port pluginId.'),
  'workspace.forProject.watch': member('broker-main', 'workspace.cross-project', 'subscription', 'Watches target project plugin-data directory; requires workspace.cross-project and workspace.watch.', { conditionalPermissions: ['workspace.watch'] }),
};

/** Return every classified `PluginAPI` member key present in `version`. */
export function inventoryKeysForVersion(version: SupportedPluginApiVersion): PluginApiMemberKey[] {
  return (Object.entries(PLUGIN_ISOLATION_INVENTORY) as [PluginApiMemberKey, PluginApiInventoryEntry][])
    .filter(([, entry]) => entry.versions.includes(version))
    .map(([key]) => key);
}
