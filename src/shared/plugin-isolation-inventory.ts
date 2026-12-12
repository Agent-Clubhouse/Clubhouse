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

function scopedStorageEntries(scope: keyof StorageAPI): Record<`storage.${typeof scope}.${keyof ScopedStorage}`, PluginApiInventoryEntry> {
  return {
    [`storage.${scope}.read`]: {
      route: 'broker-main',
      permission: 'storage',
      versions: V_ALL,
      callShape: 'async',
      notes: `Main computes ${scope} KV root from port identity; never trusts caller pluginId.`,
    },
    [`storage.${scope}.write`]: {
      route: 'broker-main',
      permission: 'storage',
      versions: V_ALL,
      callShape: 'async',
      notes: `Main computes ${scope} KV root from port identity; reserved namespaces unreachable.`,
    },
    [`storage.${scope}.delete`]: {
      route: 'broker-main',
      permission: 'storage',
      versions: V_ALL,
      callShape: 'async',
      notes: `Main computes ${scope} KV root from port identity.`,
    },
    [`storage.${scope}.list`]: {
      route: 'broker-main',
      permission: 'storage',
      versions: V_ALL,
      callShape: 'async',
      notes: `Main lists keys under port-bound ${scope} KV root only.`,
    },
  } as Record<`storage.${typeof scope}.${keyof ScopedStorage}`, PluginApiInventoryEntry>;
}

function annexEntry(callShape: 'async' | 'subscription', notes: string): PluginApiInventoryEntry {
  return {
    route: 'broker-main',
    permission: 'annex',
    versions: V_ALL,
    callShape,
    notes,
  };
}

export const PLUGIN_ISOLATION_INVENTORY: Readonly<Record<PluginApiMemberKey, PluginApiInventoryEntry>> = {
  // ── project (ProjectAPI) ─────────────────────────────────────────────
  'project.readFile': {
    route: 'broker-main',
    permission: 'files',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main resolves relative path within activation project root (realpath-checked).',
  },
  'project.writeFile': {
    route: 'broker-main',
    permission: 'files',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main resolves relative path within activation project root (realpath-checked).',
  },
  'project.deleteFile': {
    route: 'broker-main',
    permission: 'files',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main resolves relative path within activation project root (realpath-checked).',
  },
  'project.fileExists': {
    route: 'broker-main',
    permission: 'files',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main checks existence within activation project root.',
  },
  'project.listDirectory': {
    route: 'broker-main',
    permission: 'files',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main lists directory entries within activation project root.',
  },
  'project.projectPath': {
    route: 'read-model',
    permission: 'files',
    versions: V_ALL,
    callShape: 'property',
    notes: 'Readonly string supplied in the activation read-model snapshot.',
  },
  'project.projectId': {
    route: 'read-model',
    permission: 'files',
    versions: V_ALL,
    callShape: 'property',
    notes: 'Readonly string supplied in the activation read-model snapshot.',
  },

  // ── projects (ProjectsAPI) ───────────────────────────────────────────
  'projects.list': {
    route: 'read-model',
    permission: 'projects',
    versions: V_ALL,
    callShape: 'sync',
    notes: 'Reads pushed projects snapshot; absent without projects permission.',
  },
  'projects.getActive': {
    route: 'read-model',
    permission: 'projects',
    versions: V_ALL,
    callShape: 'sync',
    notes: 'Reads active project from pushed projects snapshot.',
  },

  // ── git (GitAPI) ─────────────────────────────────────────────────────
  'git.status': {
    route: 'broker-main',
    permission: 'git',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main runs git status against the activation project (or remote Annex host).',
  },
  'git.log': {
    route: 'broker-main',
    permission: 'git',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main runs git log against the activation project (or remote Annex host).',
  },
  'git.currentBranch': {
    route: 'broker-main',
    permission: 'git',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main resolves optional subPath within project root before querying branch.',
  },
  'git.diff': {
    route: 'broker-main',
    permission: 'git',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main runs git diff scoped to the activation project cwd.',
  },

  // ── storage (StorageAPI) ─────────────────────────────────────────────
  ...scopedStorageEntries('project'),
  ...scopedStorageEntries('projectLocal'),
  ...scopedStorageEntries('global'),

  // ── ui (UIAPI) ───────────────────────────────────────────────────────
  'ui.EmptyState': {
    route: 'in-frame',
    permission: 'notifications',
    versions: V_ALL,
    callShape: 'component',
    notes: 'Pure presentational React component reimplemented in-frame using pushed theme CSS variables.',
  },
  'ui.showNotice': {
    route: 'broker-host',
    permission: 'notifications',
    versions: V_ALL,
    callShape: 'sync',
    notes: 'Fire-and-forget post to host renderer notification/log surface.',
  },
  'ui.showError': {
    route: 'broker-host',
    permission: 'notifications',
    versions: V_ALL,
    callShape: 'sync',
    notes: 'Fire-and-forget post to host renderer error notification/log surface.',
  },
  'ui.showConfirm': {
    route: 'broker-host',
    permission: 'notifications',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Rendered in host modal layer above plugin frames; resolves only from trusted host click.',
  },
  'ui.showInput': {
    route: 'broker-host',
    permission: 'notifications',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Rendered in host modal layer above plugin frames; resolves only from trusted host input.',
  },
  'ui.showApprovalDialog': {
    route: 'broker-host',
    permission: 'notifications',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Introduced in API 0.8 (present on factory across versions). Rendered in host modal layer; resolves only from trusted host click. Never answers agent/tool approvals.',
  },
  'ui.openExternalUrl': {
    route: 'broker-main',
    permission: 'notifications',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main validates allowed external URL schemes (http/https/mailto) before shell.openExternal.',
  },

  // ── commands (CommandsAPI) ───────────────────────────────────────────
  'commands.register': {
    route: 'broker-host',
    permission: 'commands',
    versions: V_ALL,
    callShape: 'subscription',
    notes: 'Main namespaces commandId with port pluginId before forwarding to host command registry.',
  },
  'commands.execute': {
    route: 'broker-host',
    permission: 'commands',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Forwarded to host command registry with port pluginId namespace.',
  },
  'commands.registerWithHotkey': {
    route: 'broker-host',
    permission: 'commands',
    versions: V_ALL,
    callShape: 'subscription',
    notes: 'Registers port-namespaced command and hotkey binding in host registry.',
  },
  'commands.getBinding': {
    route: 'read-model',
    permission: 'commands',
    versions: V_ALL,
    callShape: 'sync',
    notes: 'Reads current binding for this plugin from pushed hotkey-bindings snapshot.',
  },
  'commands.clearBinding': {
    route: 'broker-host',
    permission: 'commands',
    versions: V_ALL,
    callShape: 'sync',
    notes: 'Fire-and-forget clear in host hotkey registry, scoped to port pluginId.',
  },

  // ── events (EventsAPI) ───────────────────────────────────────────────
  'events.on': {
    route: 'broker-host',
    permission: 'events',
    versions: V_ALL,
    callShape: 'subscription',
    notes: 'Subscribes to host plugin event bus via broker-forwarded subscription stream.',
  },

  // ── settings (SettingsAPI) ───────────────────────────────────────────
  'settings.get': {
    route: 'read-model',
    permission: null,
    versions: V_ALL,
    callShape: 'sync',
    notes: 'Reads plugin-scoped settings snapshot; optional runtime type guard executes in-frame.',
  },
  'settings.getAll': {
    route: 'read-model',
    permission: null,
    versions: V_ALL,
    callShape: 'sync',
    notes: 'Returns shallow snapshot of this plugin’s settings.',
  },
  'settings.set': {
    route: 'broker-main',
    permission: null,
    versions: V_ALL,
    callShape: 'sync',
    notes: 'Fire-and-forget write routed through main scoped to port pluginId and mirrored to host store.',
  },
  'settings.onChange': {
    route: 'read-model',
    permission: null,
    versions: V_ALL,
    callShape: 'subscription',
    notes: 'Subscribes to pushed plugin settings snapshot diffs in-frame.',
  },

  // ── agents (AgentsAPI) ───────────────────────────────────────────────
  'agents.list': {
    route: 'read-model',
    permission: 'agents',
    versions: V_ALL,
    callShape: 'sync',
    notes: 'Reads pushed agents snapshot; absent without agents permission.',
  },
  'agents.createDurable': {
    route: 'broker-host',
    permission: 'agents',
    conditionalPermissions: ['agents.free-agent-mode'],
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main enforces agents.free-agent-mode for freeAgentMode or access above ask before forwarding spawn to host.',
  },
  'agents.runQuick': {
    route: 'broker-host',
    permission: 'agents',
    conditionalPermissions: ['agents.free-agent-mode'],
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main enforces agents.free-agent-mode when freeAgentMode is requested before forwarding spawn to host.',
  },
  'agents.kill': {
    route: 'broker-host',
    permission: 'agents',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Forwards agent kill to host agentStore (or remote Annex host for namespaced IDs).',
  },
  'agents.resume': {
    route: 'broker-host',
    permission: 'agents',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Forwards durable agent resume/wake to host agentStore (or remote Annex host).',
  },
  'agents.listCompleted': {
    route: 'read-model',
    permission: 'agents',
    versions: V_ALL,
    callShape: 'sync',
    notes: 'Reads pushed completed quick-agents snapshot.',
  },
  'agents.dismissCompleted': {
    route: 'broker-host',
    permission: 'agents',
    versions: V_ALL,
    callShape: 'sync',
    notes: 'Fire-and-forget dismissal in host quickAgentStore.',
  },
  'agents.getDetailedStatus': {
    route: 'read-model',
    permission: 'agents',
    versions: V_ALL,
    callShape: 'sync',
    notes: 'Reads pushed detailed agent status snapshot.',
  },
  'agents.getModelOptions': {
    route: 'broker-main',
    permission: 'agents',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main queries provider model options for the target project/orchestrator.',
  },
  'agents.listOrchestrators': {
    route: 'read-model',
    permission: 'agents',
    versions: V_ALL,
    callShape: 'sync',
    notes: 'Reads pushed orchestrators capability snapshot.',
  },
  'agents.checkOrchestratorAvailability': {
    route: 'broker-main',
    permission: 'agents',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main checks provider binary/runtime availability.',
  },
  'agents.onStatusChange': {
    route: 'read-model',
    permission: 'agents',
    versions: V_ALL,
    callShape: 'subscription',
    notes: 'Derives agent status transitions in-frame from pushed agents snapshot stream.',
  },
  'agents.onAnyChange': {
    route: 'read-model',
    permission: 'agents',
    versions: V_ALL,
    callShape: 'subscription',
    notes: 'Fires in-frame whenever the pushed agents or detailed-status snapshot updates.',
  },
  'agents.listSessions': {
    route: 'broker-main',
    permission: 'agents',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main queries historical agent sessions (or remote Annex host).',
  },
  'agents.readSessionTranscript': {
    route: 'broker-main',
    permission: 'agents',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main reads paginated session transcript (or remote Annex host).',
  },
  'agents.getSessionSummary': {
    route: 'broker-main',
    permission: 'agents',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main reads aggregated session summary (or remote Annex host).',
  },
  'agents.spawnCompanion': {
    route: 'removed',
    permission: 'agents',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Companion agents removed in Clubhouse 1.0; always rejects in-frame.',
  },
  'agents.getCompanionStatus': {
    route: 'removed',
    permission: 'agents',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Companion agents removed in Clubhouse 1.0; always rejects in-frame.',
  },
  'agents.getCompanionWorkspace': {
    route: 'removed',
    permission: 'agents',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Companion agents removed in Clubhouse 1.0; always rejects in-frame.',
  },

  // ── navigation (NavigationAPI) ───────────────────────────────────────
  'navigation.focusAgent': {
    route: 'broker-host',
    permission: 'navigation',
    versions: V_ALL,
    callShape: 'sync',
    notes: 'Fire-and-forget UI navigation forwarded to host renderer.',
  },
  'navigation.setExplorerTab': {
    route: 'broker-host',
    permission: 'navigation',
    versions: V_ALL,
    callShape: 'sync',
    notes: 'Fire-and-forget explorer tab switch forwarded to host renderer.',
  },
  'navigation.popOutAgent': {
    route: 'broker-host',
    permission: 'navigation',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Host resolves agent metadata and opens popout window.',
  },
  'navigation.toggleSidebar': {
    route: 'broker-host',
    permission: 'navigation',
    versions: V_ALL,
    callShape: 'sync',
    notes: 'Fire-and-forget sidebar collapse toggle forwarded to host renderer.',
  },
  'navigation.toggleAccessoryPanel': {
    route: 'broker-host',
    permission: 'navigation',
    versions: V_ALL,
    callShape: 'sync',
    notes: 'Fire-and-forget accessory panel toggle forwarded to host renderer.',
  },

  // ── widgets (WidgetsAPI) ─────────────────────────────────────────────
  'widgets.AgentTerminal': {
    route: 'broker-host',
    permission: 'widgets',
    versions: V_ALL,
    callShape: 'component',
    notes: 'Drop-in slot placeholder in-frame reporting bounding rect; host renders real terminal overlay.',
  },
  'widgets.AgentView': {
    route: 'broker-host',
    permission: 'widgets',
    versions: V_ALL,
    callShape: 'component',
    notes: 'Added within API 0.9 (present on factory). Drop-in slot placeholder; host renders real chat/terminal overlay.',
  },
  'widgets.SleepingAgent': {
    route: 'broker-host',
    permission: 'widgets',
    versions: V_ALL,
    callShape: 'component',
    notes: 'Drop-in slot placeholder in-frame; host renders real SleepingAgent overlay.',
  },
  'widgets.AgentAvatar': {
    route: 'in-frame',
    permission: 'widgets',
    versions: V_ALL,
    callShape: 'component',
    notes: 'Reimplemented in-frame from pushed agent avatar/status read-model data.',
  },
  'widgets.QuickAgentGhost': {
    route: 'broker-host',
    permission: 'widgets',
    versions: V_ALL,
    callShape: 'component',
    notes: 'Drop-in slot placeholder in-frame; host renders QuickAgentGhost overlay and relays callbacks.',
  },
  'widgets.PopoutPlaceholder': {
    route: 'broker-host',
    permission: 'widgets',
    versions: V_ALL,
    callShape: 'component',
    notes: 'Added in API 0.9 (present on factory). Drop-in slot placeholder; host renders PopoutPlaceholder overlay.',
  },

  // ── terminal (TerminalAPI) ───────────────────────────────────────────
  'terminal.spawn': {
    route: 'broker-main',
    permission: 'terminal',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main namespaces sessionId with port pluginId and enforces ownership.',
  },
  'terminal.write': {
    route: 'broker-main',
    permission: 'terminal',
    versions: V_ALL,
    callShape: 'sync',
    notes: 'Fire-and-forget write restricted to PTY sessions owned by this port.',
  },
  'terminal.resize': {
    route: 'broker-main',
    permission: 'terminal',
    versions: V_ALL,
    callShape: 'sync',
    notes: 'Fire-and-forget resize restricted to PTY sessions owned by this port.',
  },
  'terminal.kill': {
    route: 'broker-main',
    permission: 'terminal',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Kills a PTY session owned by this port.',
  },
  'terminal.getBuffer': {
    route: 'broker-main',
    permission: 'terminal',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Reads replay buffer for a PTY session owned by this port.',
  },
  'terminal.isBusy': {
    route: 'broker-main',
    permission: 'terminal',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Queries foreground busy state for a PTY session owned by this port.',
  },
  'terminal.onData': {
    route: 'broker-main',
    permission: 'terminal',
    versions: V_ALL,
    callShape: 'subscription',
    notes: 'Streams PTY bytes from main over port only for sessions owned by this port.',
  },
  'terminal.onExit': {
    route: 'broker-main',
    permission: 'terminal',
    versions: V_ALL,
    callShape: 'subscription',
    notes: 'Streams PTY exit code from main over port only for sessions owned by this port.',
  },
  'terminal.ShellTerminal': {
    route: 'broker-host',
    permission: 'terminal',
    versions: V_ALL,
    callShape: 'component',
    notes: 'Drop-in slot placeholder reporting rect; host draws xterm overlay so PTY bytes stay out of frame unless onData is subscribed.',
  },

  // ── logging (LoggingAPI) ─────────────────────────────────────────────
  'logging.debug': {
    route: 'broker-main',
    permission: 'logging',
    versions: V_ALL,
    callShape: 'sync',
    notes: 'Fire-and-forget log entry stamped with port pluginId namespace in main.',
  },
  'logging.info': {
    route: 'broker-main',
    permission: 'logging',
    versions: V_ALL,
    callShape: 'sync',
    notes: 'Fire-and-forget log entry stamped with port pluginId namespace in main.',
  },
  'logging.warn': {
    route: 'broker-main',
    permission: 'logging',
    versions: V_ALL,
    callShape: 'sync',
    notes: 'Fire-and-forget log entry stamped with port pluginId namespace in main.',
  },
  'logging.error': {
    route: 'broker-main',
    permission: 'logging',
    versions: V_ALL,
    callShape: 'sync',
    notes: 'Fire-and-forget log entry stamped with port pluginId namespace in main.',
  },
  'logging.fatal': {
    route: 'broker-main',
    permission: 'logging',
    versions: V_ALL,
    callShape: 'sync',
    notes: 'Fire-and-forget log entry stamped with port pluginId namespace in main.',
  },

  // ── files (FilesAPI) ─────────────────────────────────────────────────
  'files.dataDir': {
    route: 'read-model',
    permission: 'files',
    versions: V_ALL,
    callShape: 'property',
    notes: 'Readonly data directory path computed in main from port identity and pushed at bootstrap.',
  },
  'files.readTree': {
    route: 'broker-main',
    permission: 'files',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main resolves path within project root (or declared external root via forRoot).',
  },
  'files.readFile': {
    route: 'broker-main',
    permission: 'files',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main resolves path within project root (or declared external root via forRoot).',
  },
  'files.readBinary': {
    route: 'broker-main',
    permission: 'files',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main resolves path within project root (or declared external root via forRoot).',
  },
  'files.writeFile': {
    route: 'broker-main',
    permission: 'files',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main resolves path within project root (or declared external root via forRoot).',
  },
  'files.stat': {
    route: 'broker-main',
    permission: 'files',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main resolves path within project root (or declared external root via forRoot).',
  },
  'files.rename': {
    route: 'broker-main',
    permission: 'files',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main validates both source and destination within root.',
  },
  'files.copy': {
    route: 'broker-main',
    permission: 'files',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main validates both source and destination within root.',
  },
  'files.mkdir': {
    route: 'broker-main',
    permission: 'files',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main validates target path within root.',
  },
  'files.delete': {
    route: 'broker-main',
    permission: 'files',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main validates target path within root.',
  },
  'files.showInFolder': {
    route: 'broker-main',
    permission: 'files',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main validates target path within root before revealing in OS file manager.',
  },
  'files.forRoot': {
    route: 'broker-main',
    permission: 'files.external',
    versions: V_ALL,
    callShape: 'sync',
    notes: 'Sync handle constructor in-frame validated against manifest externalRoots; main resolves root from trusted manifest + settings on every file call.',
  },
  'files.watch': {
    route: 'broker-main',
    permission: 'files.watch',
    versions: V_ALL,
    callShape: 'subscription',
    notes: 'Main manages project-scoped file watcher and streams batched FileEvents over port.',
  },
  'files.search': {
    route: 'broker-main',
    permission: 'files',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main runs scoped search within project root (or declared external root via forRoot).',
  },

  // ── process (ProcessAPI) ─────────────────────────────────────────────
  'process.exec': {
    route: 'broker-main',
    permission: 'process',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main enforces manifest allowedCommands allowlist using port identity (never trusts caller pluginId).',
  },

  // ── badges (BadgesAPI) ───────────────────────────────────────────────
  'badges.set': {
    route: 'broker-host',
    permission: 'badges',
    versions: V_ALL,
    callShape: 'sync',
    notes: 'Fire-and-forget badge update forwarded to host badgeStore, namespaced by port pluginId.',
  },
  'badges.clear': {
    route: 'broker-host',
    permission: 'badges',
    versions: V_ALL,
    callShape: 'sync',
    notes: 'Fire-and-forget badge clear forwarded to host badgeStore, namespaced by port pluginId.',
  },
  'badges.clearAll': {
    route: 'broker-host',
    permission: 'badges',
    versions: V_ALL,
    callShape: 'sync',
    notes: 'Fire-and-forget clear of all badges owned by port pluginId in host badgeStore.',
  },

  // ── agentConfig (AgentConfigAPI) ─────────────────────────────────────
  'agentConfig.injectSkill': {
    route: 'broker-main',
    permission: 'agent-config',
    conditionalPermissions: ['agent-config.cross-project'],
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main enforces plugin prefix, target project bilateral consent, and internal _agentconfig bookkeeping.',
  },
  'agentConfig.removeSkill': {
    route: 'broker-main',
    permission: 'agent-config',
    conditionalPermissions: ['agent-config.cross-project'],
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main removes plugin-prefixed skill and updates internal bookkeeping.',
  },
  'agentConfig.listInjectedSkills': {
    route: 'broker-main',
    permission: 'agent-config',
    conditionalPermissions: ['agent-config.cross-project'],
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main reads internal bookkeeping for port pluginId.',
  },
  'agentConfig.injectAgentTemplate': {
    route: 'broker-main',
    permission: 'agent-config',
    conditionalPermissions: ['agent-config.cross-project'],
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main writes plugin-prefixed agent template and updates internal bookkeeping.',
  },
  'agentConfig.removeAgentTemplate': {
    route: 'broker-main',
    permission: 'agent-config',
    conditionalPermissions: ['agent-config.cross-project'],
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main removes plugin-prefixed agent template and updates internal bookkeeping.',
  },
  'agentConfig.listInjectedAgentTemplates': {
    route: 'broker-main',
    permission: 'agent-config',
    conditionalPermissions: ['agent-config.cross-project'],
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main reads internal bookkeeping for port pluginId.',
  },
  'agentConfig.appendInstructions': {
    route: 'broker-main',
    permission: 'agent-config',
    conditionalPermissions: ['agent-config.cross-project'],
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main creates/updates plugin-attributed managed instruction part.',
  },
  'agentConfig.removeInstructionAppend': {
    route: 'broker-main',
    permission: 'agent-config',
    conditionalPermissions: ['agent-config.cross-project'],
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main removes plugin-attributed managed instruction part.',
  },
  'agentConfig.getInstructionAppend': {
    route: 'broker-main',
    permission: 'agent-config',
    conditionalPermissions: ['agent-config.cross-project'],
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main reads plugin-attributed managed instruction part (or pre-#3245 legacy block).',
  },
  'agentConfig.addPermissionAllowRules': {
    route: 'broker-main',
    permission: 'agent-config.permissions',
    conditionalPermissions: ['agent-config.cross-project'],
    versions: V_ALL,
    callShape: 'async',
    notes: 'Deprecated no-op since #3245; main still enforces agent-config.permissions and target validation.',
  },
  'agentConfig.addPermissionDenyRules': {
    route: 'broker-main',
    permission: 'agent-config.permissions',
    conditionalPermissions: ['agent-config.cross-project'],
    versions: V_ALL,
    callShape: 'async',
    notes: 'Deprecated no-op since #3245; main still enforces agent-config.permissions and target validation.',
  },
  'agentConfig.removePermissionRules': {
    route: 'broker-main',
    permission: 'agent-config.permissions',
    conditionalPermissions: ['agent-config.cross-project'],
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main removes pre-#3245 saved permission rules for port pluginId.',
  },
  'agentConfig.getPermissionRules': {
    route: 'broker-main',
    permission: 'agent-config.permissions',
    conditionalPermissions: ['agent-config.cross-project'],
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main reads pre-#3245 saved permission rules for port pluginId.',
  },
  'agentConfig.injectMcpServers': {
    route: 'broker-main',
    permission: 'agent-config.mcp',
    conditionalPermissions: ['agent-config.cross-project'],
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main creates/updates plugin-attributed managed MCP server parts.',
  },
  'agentConfig.removeMcpServers': {
    route: 'broker-main',
    permission: 'agent-config.mcp',
    conditionalPermissions: ['agent-config.cross-project'],
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main removes plugin-attributed managed MCP server parts.',
  },
  'agentConfig.getInjectedMcpServers': {
    route: 'broker-main',
    permission: 'agent-config.mcp',
    conditionalPermissions: ['agent-config.cross-project'],
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main reads internal injected-mcp bookkeeping for port pluginId.',
  },
  'agentConfig.registerAgentTemplate': {
    route: 'removed',
    permission: 'agent-config',
    versions: V_ALL,
    callShape: 'subscription',
    notes: 'Deprecated no-op since #2901; returns a no-op Disposable in-frame with no broker traffic.',
  },
  'agentConfig.contributeWrapperPreset': {
    route: 'broker-main',
    permission: 'agent-config',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main writes project launch wrapper preset, stamping contributingPluginId from port identity.',
  },
  'agentConfig.removeWrapperPreset': {
    route: 'broker-main',
    permission: 'agent-config',
    conditionalPermissions: ['agent-config.cross-project'],
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main clears project launch wrapper preset after target validation.',
  },

  // ── sounds (SoundsAPI) ───────────────────────────────────────────────
  'sounds.registerPack': {
    route: 'broker-main',
    permission: 'sounds',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Resolves without effect; sound packs were removed.',
  },
  'sounds.unregisterPack': {
    route: 'broker-main',
    permission: 'sounds',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Resolves without effect; sound packs were removed.',
  },
  'sounds.listPacks': {
    route: 'broker-main',
    permission: 'sounds',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Resolves to an empty list; sound packs were removed.',
  },

  // ── theme (ThemeAPI) ─────────────────────────────────────────────────
  'theme.getCurrent': {
    route: 'read-model',
    permission: 'theme',
    versions: V_ALL,
    callShape: 'sync',
    notes: 'Reads pushed theme snapshot; theme CSS variables are also injected into plugin frames.',
  },
  'theme.onDidChange': {
    route: 'read-model',
    permission: 'theme',
    versions: V_ALL,
    callShape: 'subscription',
    notes: 'Subscribes to pushed theme snapshot updates in-frame.',
  },
  'theme.getColor': {
    route: 'read-model',
    permission: 'theme',
    versions: V_ALL,
    callShape: 'sync',
    notes: 'Resolves token against pushed theme snapshot in-frame.',
  },

  // ── workspace (WorkspaceAPI) ─────────────────────────────────────────
  'workspace.root': {
    route: 'read-model',
    permission: 'workspace',
    versions: V_ALL,
    callShape: 'property',
    notes: 'Readonly workspace path computed in main from port identity and pushed at bootstrap.',
  },
  'workspace.readFile': {
    route: 'broker-main',
    permission: 'workspace',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main resolves path within port-bound plugin workspace root.',
  },
  'workspace.writeFile': {
    route: 'broker-main',
    permission: 'workspace',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main resolves path within port-bound plugin workspace root.',
  },
  'workspace.mkdir': {
    route: 'broker-main',
    permission: 'workspace',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main resolves path within port-bound plugin workspace root.',
  },
  'workspace.delete': {
    route: 'broker-main',
    permission: 'workspace',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main resolves path within port-bound plugin workspace root.',
  },
  'workspace.stat': {
    route: 'broker-main',
    permission: 'workspace',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main resolves path within port-bound plugin workspace root.',
  },
  'workspace.exists': {
    route: 'broker-main',
    permission: 'workspace',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main resolves path within port-bound plugin workspace root.',
  },
  'workspace.listDir': {
    route: 'broker-main',
    permission: 'workspace',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main lists entries within port-bound plugin workspace root.',
  },
  'workspace.readTree': {
    route: 'broker-main',
    permission: 'workspace',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Main reads tree within port-bound plugin workspace root.',
  },
  'workspace.watch': {
    route: 'broker-main',
    permission: 'workspace.watch',
    versions: V_ALL,
    callShape: 'subscription',
    notes: 'Main manages workspace-scoped watcher and streams FileEvents over port.',
  },
  'workspace.forPlugin': {
    route: 'broker-main',
    permission: 'workspace.cross-plugin',
    conditionalPermissions: ['workspace.watch'],
    versions: V_ALL,
    callShape: 'sync',
    notes: 'Sync handle factory validated against read-model; main enforces target workspace.shared bilateral consent on every read-only operation.',
  },
  'workspace.forProject': {
    route: 'broker-main',
    permission: 'workspace.cross-project',
    conditionalPermissions: ['workspace.watch'],
    versions: V_ALL,
    callShape: 'sync',
    notes: 'Sync handle factory validated against read-model; main enforces bilateral target-project enablement on every operation.',
  },

  // ── canvas (CanvasAPI) ───────────────────────────────────────────────
  'canvas.registerWidgetType': {
    route: 'broker-host',
    permission: 'canvas',
    versions: V_ALL,
    callShape: 'subscription',
    notes: 'Registers manifest-declared widget metadata with host; widget component renders into a same-origin surface frame.',
  },
  'canvas.queryWidgets': {
    route: 'read-model',
    permission: 'canvas',
    versions: V_ALL,
    callShape: 'sync',
    notes: 'Filters pushed canvas widget handle snapshot in-frame.',
  },

  // ── window (WindowAPI) ───────────────────────────────────────────────
  'window.setTitle': {
    route: 'broker-host',
    permission: null,
    versions: V_ALL,
    callShape: 'sync',
    notes: 'Fire-and-forget update to host pluginTitles store scoped to port pluginId.',
  },
  'window.resetTitle': {
    route: 'broker-host',
    permission: null,
    versions: V_ALL,
    callShape: 'sync',
    notes: 'Fire-and-forget reset in host pluginTitles store scoped to port pluginId.',
  },
  'window.getTitle': {
    route: 'read-model',
    permission: null,
    versions: V_ALL,
    callShape: 'sync',
    notes: 'Reads effective plugin title from pushed snapshot (defaulting to manifest title).',
  },
  'window.usePopoutState': {
    route: 'read-model',
    permission: null,
    versions: V_ALL,
    callShape: 'hook',
    notes: 'Added in API 0.9 (present on factory). React hook subscribing in-frame to pushed popout-entries snapshot.',
  },

  // ── mcp (McpAPI — removed in Clubhouse 1.0) ──────────────────────────
  'mcp.contributeTools': {
    route: 'removed',
    permission: null,
    versions: V_ALL,
    callShape: 'async',
    notes: 'Removed in Clubhouse 1.0; rejects in-frame with no broker method.',
  },
  'mcp.removeTools': {
    route: 'removed',
    permission: null,
    versions: V_ALL,
    callShape: 'async',
    notes: 'Removed in Clubhouse 1.0; rejects in-frame with no broker method.',
  },
  'mcp.listContributedTools': {
    route: 'removed',
    permission: null,
    versions: V_ALL,
    callShape: 'async',
    notes: 'Removed in Clubhouse 1.0; rejects in-frame with no broker method.',
  },
  'mcp.onToolCall': {
    route: 'removed',
    permission: null,
    versions: V_ALL,
    callShape: 'subscription',
    notes: 'Removed in Clubhouse 1.0; returns a no-op Disposable in-frame with no broker method.',
  },

  // ── annex (AnnexAPI — requires API >= 0.9 permission gate) ───────────
  'annex.getSatellites': annexEntry('async', 'Main lists paired/known Annex satellites.'),
  'annex.scan': annexEntry('async', 'Main triggers Annex discovery scan.'),
  'annex.connect': annexEntry('async', 'Main connects to a known satellite by fingerprint.'),
  'annex.disconnect': annexEntry('async', 'Main disconnects from a satellite.'),
  'annex.retry': annexEntry('async', 'Main retries a satellite connection.'),
  'annex.getDiscovered': annexEntry('async', 'Main returns discovered unpaired Annex services.'),
  'annex.pairWith': annexEntry('async', 'Main initiates PIN pairing with a discovered satellite.'),
  'annex.forgetSatellite': annexEntry('async', 'Main removes one satellite from known peers.'),
  'annex.forgetAllSatellites': annexEntry('async', 'Main removes all known satellites.'),
  'annex.agentSpawn': annexEntry('async', 'Main forwards agent spawn to remote satellite.'),
  'annex.agentKill': annexEntry('async', 'Main forwards agent kill to remote satellite.'),
  'annex.agentWake': annexEntry('async', 'Main forwards agent wake to remote satellite.'),
  'annex.agentCreateDurable': annexEntry('async', 'Main forwards durable agent creation to remote satellite.'),
  'annex.agentDeleteDurable': annexEntry('async', 'Main forwards durable agent deletion to remote satellite.'),
  'annex.agentWorktreeStatus': annexEntry('async', 'Main queries remote agent worktree status.'),
  'annex.agentReorder': annexEntry('async', 'Main reorders agents on remote satellite.'),
  'annex.ptyInput': annexEntry('async', 'Main sends PTY input to remote satellite.'),
  'annex.ptyResize': annexEntry('async', 'Main sends PTY resize to remote satellite.'),
  'annex.ptySpawnShell': annexEntry('async', 'Main spawns shell session on remote satellite.'),
  'annex.ptyGetBuffer': annexEntry('async', 'Main fetches buffered PTY output from remote satellite.'),
  'annex.clipboardImage': annexEntry('async', 'Main sends clipboard image to remote PTY.'),
  'annex.fileTree': annexEntry('async', 'Main reads remote project file tree.'),
  'annex.fileRead': annexEntry('async', 'Main reads remote project file.'),
  'annex.gitOperation': annexEntry('async', 'Main runs git operation on remote project.'),
  'annex.canvasMutation': annexEntry('async', 'Main sends canvas mutation to remote satellite.'),
  'annex.sessionList': annexEntry('async', 'Main lists remote agent sessions.'),
  'annex.sessionTranscript': annexEntry('async', 'Main reads remote agent session transcript.'),
  'annex.sessionSummary': annexEntry('async', 'Main reads remote agent session summary.'),
  'annex.gpGet': annexEntry('async', 'Main fetches remote group project.'),
  'annex.gpUpdate': annexEntry('async', 'Main updates remote group project fields.'),
  'annex.gpBulletinDigest': annexEntry('async', 'Main fetches remote group project bulletin digest.'),
  'annex.gpBulletinTopic': annexEntry('async', 'Main fetches remote group project bulletin topic.'),
  'annex.gpBulletinAll': annexEntry('async', 'Main fetches all remote group project bulletin messages.'),
  'annex.gpBulletinPost': annexEntry('async', 'Main posts remote group project bulletin message.'),
  'annex.gpShoulderTap': annexEntry('async', 'Deprecated; main forwards to remote bulletin inbox.'),
  'annex.gpDeleteMessage': annexEntry('async', 'Main deletes remote group project bulletin message.'),
  'annex.gpDeleteTopic': annexEntry('async', 'Main deletes remote group project bulletin topic.'),
  'annex.gpSetTopicProtection': annexEntry('async', 'Main sets remote bulletin topic protection.'),
  'annex.gpInjectMessage': annexEntry('async', 'Main injects message into remote agent PTY.'),
  'annex.gpSetPolling': annexEntry('async', 'Deprecated; main returns current remote notices configuration.'),
  'annex.onSatellitesChanged': annexEntry('subscription', 'Main streams Annex satellite list updates over port.'),
  'annex.onDiscoveredChanged': annexEntry('subscription', 'Main streams Annex discovered service updates over port.'),
  'annex.onSatelliteEvent': annexEntry('subscription', 'Main streams Annex satellite events over port.'),

  // ── context (PluginContextInfo) ──────────────────────────────────────
  'context.mode': {
    route: 'read-model',
    permission: null,
    versions: V_ALL,
    callShape: 'property',
    notes: 'Immutable render mode ("project" | "app") delivered at frame bootstrap.',
  },
  'context.projectId': {
    route: 'read-model',
    permission: null,
    versions: V_ALL,
    callShape: 'property',
    notes: 'Immutable activation projectId (if any) delivered at frame bootstrap.',
  },
  'context.projectPath': {
    route: 'read-model',
    permission: null,
    versions: V_ALL,
    callShape: 'property',
    notes: 'Immutable activation projectPath (if any) delivered at frame bootstrap.',
  },

  // ── hub (legacy API 0.7 / 0.8 compatibility shim, removed in 0.9) ────
  hub: {
    route: 'removed',
    permission: null,
    versions: V_07_08,
    callShape: 'namespace',
    notes: 'Hub was removed in API 0.9 (#2757); API 0.7 and 0.8 receive Object.freeze({}) in-frame.',
  },
};

/**
 * Exhaustive inventory for the sub-handle interfaces returned by
 * `workspace.forPlugin()` (`WorkspaceReadonlyAPI`) and `workspace.forProject()`
 * (`WorkspaceProjectAPI`). `files.forRoot()` returns a `FilesAPI` whose members
 * mirror `files.*` under the `files.external` permission.
 */
export const PLUGIN_WORKSPACE_SUBHANDLE_INVENTORY: Readonly<Record<WorkspaceSubhandleMemberKey, PluginApiInventoryEntry>> = {
  'workspace.forPlugin.root': {
    route: 'read-model',
    permission: 'workspace.cross-plugin',
    versions: V_ALL,
    callShape: 'property',
    notes: 'Target plugin workspace root supplied by main after bilateral workspace.shared check.',
  },
  'workspace.forPlugin.readFile': {
    route: 'broker-main',
    permission: 'workspace.cross-plugin',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Read-only file read in target plugin workspace; main verifies target workspace.shared.',
  },
  'workspace.forPlugin.stat': {
    route: 'broker-main',
    permission: 'workspace.cross-plugin',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Read-only stat in target plugin workspace; main verifies target workspace.shared.',
  },
  'workspace.forPlugin.exists': {
    route: 'broker-main',
    permission: 'workspace.cross-plugin',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Read-only existence check in target plugin workspace; main verifies target workspace.shared.',
  },
  'workspace.forPlugin.listDir': {
    route: 'broker-main',
    permission: 'workspace.cross-plugin',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Read-only directory listing in target plugin workspace; main verifies target workspace.shared.',
  },
  'workspace.forPlugin.watch': {
    route: 'broker-main',
    permission: 'workspace.cross-plugin',
    conditionalPermissions: ['workspace.watch'],
    versions: V_ALL,
    callShape: 'subscription',
    notes: 'Read-only file watch in target plugin workspace; requires both workspace.cross-plugin and workspace.watch.',
  },
  'workspace.forProject.projectPath': {
    route: 'read-model',
    permission: 'workspace.cross-project',
    versions: V_ALL,
    callShape: 'property',
    notes: 'Target project path supplied by main after bilateral enablement check.',
  },
  'workspace.forProject.projectId': {
    route: 'read-model',
    permission: 'workspace.cross-project',
    versions: V_ALL,
    callShape: 'property',
    notes: 'Target project ID supplied by main after bilateral enablement check.',
  },
  'workspace.forProject.readFile': {
    route: 'broker-main',
    permission: 'workspace.cross-project',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Reads within target project plugin-data directory for port pluginId.',
  },
  'workspace.forProject.writeFile': {
    route: 'broker-main',
    permission: 'workspace.cross-project',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Writes within target project plugin-data directory for port pluginId.',
  },
  'workspace.forProject.exists': {
    route: 'broker-main',
    permission: 'workspace.cross-project',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Checks file existence within target project plugin-data directory for port pluginId.',
  },
  'workspace.forProject.listDir': {
    route: 'broker-main',
    permission: 'workspace.cross-project',
    versions: V_ALL,
    callShape: 'async',
    notes: 'Lists entries within target project plugin-data directory for port pluginId.',
  },
  'workspace.forProject.watch': {
    route: 'broker-main',
    permission: 'workspace.cross-project',
    conditionalPermissions: ['workspace.watch'],
    versions: V_ALL,
    callShape: 'subscription',
    notes: 'Watches target project plugin-data directory; requires workspace.cross-project and workspace.watch.',
  },
};

/** Return every classified `PluginAPI` member key present in `version`. */
export function inventoryKeysForVersion(version: SupportedPluginApiVersion): PluginApiMemberKey[] {
  return (Object.entries(PLUGIN_ISOLATION_INVENTORY) as [PluginApiMemberKey, PluginApiInventoryEntry][])
    .filter(([, entry]) => entry.versions.includes(version))
    .map(([key]) => key);
}
