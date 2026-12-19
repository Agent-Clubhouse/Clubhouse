import type { FileNode, ThemeColors, HljsColors, TerminalColors, ThemeFonts, ThemeGradients } from './types';
import type { DigestSince } from './group-project-types';

// ── Disposable ──────────────────────────────────────────────────────────
export interface Disposable {
  dispose(): void;
}

// ── Manifest types ─────────────────────────────────────────────────────
export interface PluginCommandDeclaration {
  id: string;
  title: string;
  /** Default keyboard binding (e.g. "Meta+Shift+L"). */
  defaultBinding?: string;
  /** When true, the hotkey fires even in text inputs. */
  global?: boolean;
}

export interface PluginSettingDeclaration {
  key: string;
  type: 'boolean' | 'string' | 'number' | 'select' | 'directory';
  label: string;
  description?: string;
  default?: unknown;
  options?: Array<{ label: string; value: string }>;  // for 'select' type
}

export interface PluginStorageDeclaration {
  scope: 'project' | 'project-local' | 'global';
}

// ── Permission system ───────────────────────────────────────────────────
export type PluginPermission =
  | 'files'
  | 'files.external'
  | 'files.watch'
  | 'git'
  | 'terminal'
  | 'agents'
  | 'notifications'
  | 'storage'
  | 'navigation'
  | 'projects'
  | 'commands'
  | 'events'
  | 'widgets'
  | 'logging'
  | 'process'
  | 'badges'
  | 'agent-config'
  | 'agent-config.cross-project'
  | 'agent-config.permissions'
  /** Lets a plugin start agents above Ask first (Access). Name kept for the plugin API (0.7 to 0.9 allows only new aliases). */
  | 'agents.free-agent-mode'
  | 'agent-config.mcp'
  | 'sounds'
  | 'theme'
  | 'workspace'
  | 'workspace.watch'
  | 'workspace.cross-plugin'
  | 'workspace.shared'
  | 'workspace.cross-project'
  | 'canvas'
  | 'annex';

export const ALL_PLUGIN_PERMISSIONS: readonly PluginPermission[] = [
  'files',
  'files.external',
  'files.watch',
  'git',
  'terminal',
  'agents',
  'notifications',
  'storage',
  'navigation',
  'projects',
  'commands',
  'events',
  'widgets',
  'logging',
  'process',
  'badges',
  'agent-config',
  'agent-config.cross-project',
  'agent-config.permissions',
  'agents.free-agent-mode',
  'agent-config.mcp',
  'sounds',
  'theme',
  'workspace',
  'workspace.watch',
  'workspace.cross-plugin',
  'workspace.shared',
  'workspace.cross-project',
  'canvas',
  'annex',
] as const;

// ── Permission risk levels ────────────────────────────────────────────
export type PermissionRiskLevel = 'safe' | 'elevated' | 'dangerous';

/**
 * Formal parent-child hierarchy for permissions.
 * Each key is a child permission that requires its value (the parent) to also be declared.
 * The manifest validator uses this map to auto-derive parent requirements rather than
 * maintaining hand-written checks for each relationship.
 */
export const PERMISSION_HIERARCHY: Readonly<Partial<Record<PluginPermission, PluginPermission>>> = {
  'files.external': 'files',
  'files.watch': 'files',
  'agent-config.cross-project': 'agent-config',
  'agent-config.permissions': 'agent-config',
  'agent-config.mcp': 'agent-config',
  'agents.free-agent-mode': 'agents',
  'workspace.watch': 'workspace',
  'workspace.cross-plugin': 'workspace',
  'workspace.shared': 'workspace',
  'workspace.cross-project': 'workspace',
};

/**
 * Risk classification for each permission.
 * - safe: read-only or UI-only operations with minimal blast radius
 * - elevated: write access, persistent storage, cross-boundary operations, or system integration
 * - dangerous: bypasses security boundaries or grants unrestricted control
 */
export const PERMISSION_RISK_LEVELS: Readonly<Record<PluginPermission, PermissionRiskLevel>> = {
  // safe — read-only or UI-only
  logging: 'safe',
  theme: 'safe',
  events: 'safe',
  badges: 'safe',
  widgets: 'safe',
  commands: 'safe',
  navigation: 'safe',
  notifications: 'safe',
  sounds: 'safe',
  git: 'safe',

  // elevated — write access, persistent storage, or system integration
  // storage writes persistent plugin data on disk and is not yet isolated by caller identity (#1682, #4939).
  storage: 'elevated',
  files: 'elevated',
  'files.external': 'elevated',
  'files.watch': 'elevated',
  terminal: 'elevated',
  agents: 'elevated',
  projects: 'elevated',
  process: 'elevated',
  'agent-config': 'elevated',
  'agent-config.cross-project': 'elevated',
  'agent-config.mcp': 'elevated',

  // elevated — canvas widget registration
  canvas: 'elevated',

  // elevated — annex remote control
  annex: 'elevated',

  // elevated — workspace access
  workspace: 'elevated',
  'workspace.watch': 'elevated',
  'workspace.cross-plugin': 'elevated',
  'workspace.shared': 'elevated',

  // dangerous — bypasses security boundaries
  'agent-config.permissions': 'dangerous',
  'agents.free-agent-mode': 'dangerous',
  'workspace.cross-project': 'dangerous',
};

/** Display labels for risk levels. */
export const RISK_LEVEL_LABELS: Readonly<Record<PermissionRiskLevel, string>> = {
  safe: 'Safe',
  elevated: 'Elevated',
  dangerous: 'Dangerous',
};

/**
 * Return the parent permission required for a given permission, or null if it is a root permission.
 */
export function getParentPermission(permission: PluginPermission): PluginPermission | null {
  return PERMISSION_HIERARCHY[permission] ?? null;
}

/**
 * Return all ancestor permissions required for a given permission (parent, grandparent, etc.).
 */
export function getRequiredParentPermissions(permission: PluginPermission): PluginPermission[] {
  const parents: PluginPermission[] = [];
  let current: PluginPermission | null = getParentPermission(permission);
  while (current !== null) {
    parents.push(current);
    current = getParentPermission(current);
  }
  return parents;
}

export interface PluginExternalRoot {
  settingKey: string;
  root: string;
}

export const PERMISSION_DESCRIPTIONS: Record<PluginPermission, string> = {
  files: 'Read and write files within the project directory',
  'files.external': 'Access files outside the project directory',
  'files.watch': 'Watch files and directories for changes',
  git: 'Read git status, log, branch, and diffs',
  terminal: 'Spawn and control terminal sessions',
  agents: 'Spawn, monitor, and manage AI agents',
  notifications: 'Display notices, errors, and input prompts',
  storage: 'Store and retrieve persistent plugin data',
  navigation: 'Navigate the UI (focus agents, switch tabs)',
  projects: 'List and access other open projects',
  commands: 'Register and execute commands',
  events: 'Subscribe to the event bus',
  widgets: 'Use shared UI widget components',
  logging: 'Write to the application log',
  process: 'Execute allowed CLI commands',
  badges: 'Display badge indicators on tabs and rail items',
  'agent-config': 'Inject skills, agent templates, and instruction content into project agents',
  'agent-config.cross-project': 'Inject agent configuration into other projects where the plugin is also enabled (elevated)',
  'agent-config.permissions': 'Modify agent permission allow/deny rules (elevated)',
  'agents.free-agent-mode': 'Start agents above Ask first, at Auto-accept edits, Auto or Full access (elevated)',
  'agent-config.mcp': 'Inject MCP server configurations into project agents (elevated)',
  sounds: 'Nothing: Clubhouse no longer supports sound packs',
  theme: 'Read the current theme and subscribe to theme changes',
  workspace: 'Read and write files in the plugin workspace directory',
  'workspace.watch': 'Watch workspace files and directories for changes',
  'workspace.cross-plugin': 'Read another plugin\'s workspace (requires target to declare workspace.shared)',
  'workspace.shared': 'Allow other plugins with workspace.cross-plugin to read this plugin\'s workspace',
  'workspace.cross-project': 'Access workspace data scoped to other projects where the plugin is enabled',
  canvas: 'Register custom canvas widget types and query canvas widgets',
  annex: 'Declares this plugin as compatible with Annex remote control',
};

export interface PluginHelpTopic {
  id: string;
  title: string;
  content: string; // markdown
}

export interface PluginHelpContribution {
  topics?: PluginHelpTopic[];
}

export interface PluginSoundPackDeclaration {
  /** Display name for the sound pack. */
  name: string;
  /**
   * Mapping of sound event names to audio file paths relative to the plugin directory.
   * e.g., { "agent-done": "sounds/done.mp3", "error": "sounds/error.wav" }
   */
  sounds: Record<string, string>;
}

/** Declare a color theme that ships with this plugin (v0.7+). */
export interface PluginThemeDeclaration {
  /** Unique theme ID (will be prefixed with `plugin:{pluginId}:` on registration). */
  id: string;
  /** Display name for the theme. */
  name: string;
  /** Whether this is a dark or light theme. */
  type: 'dark' | 'light';
  /** Core UI colors. */
  colors: ThemeColors;
  /** Syntax highlighting colors. */
  hljs: HljsColors;
  /** Terminal colors. */
  terminal: TerminalColors;
  /** Custom font families. Not applied when the user turns off Theme gradients & fonts. */
  fonts?: ThemeFonts;
  /** CSS gradients. Not applied when the user turns off Theme gradients & fonts. */
  gradients?: ThemeGradients;
}

/** Declare agent configuration that is auto-injected on plugin registration (v0.7+). */
export interface PluginAgentConfigDeclaration {
  /** Skills to inject — mapping of skill name to markdown content. */
  skills?: Record<string, string>;
  /** MCP server configurations to inject. */
  mcpServers?: Record<string, unknown>;
  /** Agent templates to inject — mapping of template name to markdown content. */
  agentTemplates?: Record<string, string>;
}

/** Declare a global dialog action (v0.7+). */
export interface PluginGlobalDialogDeclaration {
  /** Display label for the dialog in command palette / menus. */
  label: string;
  /** SVG icon string or icon name. */
  icon?: string;
  /** Default keyboard binding (e.g. "Meta+Shift+B"). */
  defaultBinding?: string;
  /** Command ID to register for opening this dialog (auto-generated if not specified). */
  commandId?: string;
}

/** Declare a canvas widget type that ships with this plugin (v0.7+, requires 'canvas' permission). */
export interface PluginCanvasWidgetDeclaration {
  /** Unique widget type ID within the plugin (will be qualified as `plugin:{pluginId}:{id}` at runtime). */
  id: string;
  /** Display label shown in the "Add…" context menu. */
  label: string;
  /** SVG icon string or icon name shown in context menu and title bar. */
  icon?: string;
  /** Default widget size in pixels. Falls back to 480×480 if omitted. */
  defaultSize?: { width: number; height: number };
  /** Keys this widget type exposes as queryable metadata (e.g. ['url', 'sessionId']). */
  metadataKeys?: string[];
  /** When true, the widget can be pinned to the canvas controls bar (v0.9+). */
  pinnableToControls?: boolean;
}

export interface PluginContributes {
  tab?: {
    label: string;
    icon?: string;        // SVG string or icon name
    layout?: 'sidebar-content' | 'full';  // default: 'sidebar-content'
    /** Custom window/tab title (v0.8+). Defaults to label if not specified. */
    title?: string;
  };
  railItem?: {
    label: string;
    icon?: string;
    position?: 'top' | 'bottom';  // default: 'top'
    /** Custom window/tab title (v0.8+). Defaults to label if not specified. */
    title?: string;
  };
  commands?: PluginCommandDeclaration[];
  settings?: PluginSettingDeclaration[];
  storage?: PluginStorageDeclaration;
  help?: PluginHelpContribution;
  /** Accepted so older manifests load; sound packs are no longer supported. */
  sounds?: PluginSoundPackDeclaration;
  /** Declare color themes that ship with this plugin (v0.7+). */
  themes?: PluginThemeDeclaration[];
  /** Declare agent configuration to auto-inject (v0.7+). */
  agentConfig?: PluginAgentConfigDeclaration;
  /** Declare a global dialog action (v0.7+). */
  globalDialog?: PluginGlobalDialogDeclaration;
  /** Declare canvas widget types that this plugin provides (v0.7+, requires 'canvas' permission). */
  canvasWidgets?: PluginCanvasWidgetDeclaration[];
}

/**
 * Plugin kind: 'plugin' (default) has a main module; 'pack' is headless (no JS, manifest-only).
 * The 'workspace' kind (companion agents) was removed in Clubhouse 1.0; a manifest that
 * declares it loads as 'plugin', with a warning.
 */
export type PluginKind = 'plugin' | 'pack';

/** @deprecated MCP tool contribution was removed in Clubhouse 1.0. */
export interface PluginMcpToolDefinition {
  /** Tool name suffix (will be prefixed with plugin namespace). */
  name: string;
  /** Human-readable description shown to agents. */
  description: string;
  /** JSON Schema for tool arguments. */
  inputSchema: Record<string, unknown>;
}

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  description?: string;
  author?: string;
  engine: { api: number };
  /** Plugin kind: 'plugin' (default) or 'pack' (headless). */
  kind?: PluginKind;
  scope: 'project' | 'app' | 'dual';
  main?: string;                     // path to main module relative to plugin dir
  contributes?: PluginContributes;
  settingsPanel?: 'declarative' | 'custom';
  permissions?: PluginPermission[];         // required for plugins (optional for packs)
  externalRoots?: PluginExternalRoot[];     // requires 'files.external' permission
  allowedCommands?: string[];              // requires 'process' permission
  /** When true, this plugin requires MCP to be enabled and will be hidden from settings and canvas when MCP is off. */
  requiresMcp?: boolean;
}

// ── Render mode for dual-scope plugins ───────────────────────────────
export type PluginRenderMode = 'project' | 'app';

// ── Plugin status & registry ───────────────────────────────────────────
export type PluginStatus =
  | 'registered'
  | 'enabled'
  | 'activated'
  | 'deactivated'
  | 'disabled'
  | 'errored'
  | 'incompatible'
  | 'pending-approval';

export type PluginSource = 'builtin' | 'community' | 'marketplace';

export interface PluginRegistryEntry {
  manifest: PluginManifest;
  status: PluginStatus;
  error?: string;
  source: PluginSource;
  pluginPath: string;
  /** New permissions added by an update that require user approval before re-activation. */
  pendingPermissions?: PluginPermission[];
}

// ── Plugin context (per-activation) ────────────────────────────────────
export interface PluginContext {
  pluginId: string;
  pluginPath: string;
  scope: 'project' | 'app' | 'dual';
  projectId?: string;
  projectPath?: string;
  subscriptions: Disposable[];
  settings: Record<string, unknown>;
}

// ── Plugin module (what a plugin's main.js exports) ────────────────────
export interface PluginModule {
  activate?(ctx: PluginContext, api: PluginAPI): void | Promise<void>;
  deactivate?(): void | Promise<void>;
  MainPanel?: React.ComponentType<{ api: PluginAPI }>;
  SidebarPanel?: React.ComponentType<{ api: PluginAPI }>;
  SettingsPanel?: React.ComponentType<{ api: PluginAPI }>;
  /** Global dialog panel rendered as a modal overlay (v0.7+). */
  DialogPanel?: React.ComponentType<{ api: PluginAPI; onClose: () => void }>;
}

// ── Sub-API interfaces ─────────────────────────────────────────────────
export interface DirectoryEntry {
  name: string;
  path: string;
  isDirectory: boolean;
}

export interface FileEvent {
  type: 'created' | 'modified' | 'deleted';
  path: string;
}

export interface GitStatus {
  path: string;
  status: string;
  staged: boolean;
}

export interface GitCommit {
  hash: string;
  shortHash: string;
  subject: string;
  author: string;
  date: string;
}

export interface ProjectInfo {
  id: string;
  name: string;
  path: string;
}

/** A CLI (provider) agents can run on. Name kept for the plugin API (0.7 to 0.9 allows only new aliases). */
export interface PluginOrchestratorInfo {
  id: string;
  displayName: string;
  shortName: string;
  badge?: string;
  capabilities: {
    headless: boolean;
    hooks: boolean;
    sessionResume: boolean;
    permissions: boolean;
  };
}

export interface AgentInfo {
  id: string;
  name: string;
  /** 'companion' was removed with companion agents in Clubhouse 1.0. */
  kind: 'durable' | 'quick';
  status: 'running' | 'sleeping' | 'waking' | 'creating' | 'spawning' | 'error';
  color: string;
  icon?: string;
  exitCode?: number;
  mission?: string;
  projectId: string;
  branch?: string;
  worktreePath?: string;
  model?: string;
  parentAgentId?: string;
  orchestrator?: string;
  freeAgentMode?: boolean;
  /** Plugin-supplied metadata attached at spawn time. @since 0.8 */
  pluginMetadata?: Record<string, string>;
  /** IDs of MCP servers attached to this agent via launch wrapper. @since 0.9 */
  mcpIds?: string[];
}

export interface PluginAgentDetailedStatus {
  state: 'idle' | 'working' | 'needs_permission' | 'waiting_input' | 'tool_error';
  message: string;
  toolName?: string;
}

export interface CompletedQuickAgentInfo {
  id: string;
  projectId: string;
  name: string;
  mission: string;
  summary: string | null;
  filesModified: string[];
  exitCode: number;
  completedAt: number;
  parentAgentId?: string;
  /** Plugin-supplied metadata carried from the spawning agent. @since 0.8 */
  pluginMetadata?: Record<string, string>;
}

export interface ScopedStorage {
  read(key: string): Promise<unknown>;
  write(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  list(): Promise<string[]>;
}

export interface StorageAPI {
  /** Project-scoped, committed — .clubhouse/plugin-data/{pluginId}/ */
  project: ScopedStorage;
  /** Project-scoped, gitignored — .clubhouse/plugin-data-local/{pluginId}/ */
  projectLocal: ScopedStorage;
  /** Global (user home) — ~/.clubhouse/plugin-data/{pluginId}/ */
  global: ScopedStorage;
}

export interface ProjectAPI {
  readFile(relativePath: string): Promise<string>;
  writeFile(relativePath: string, content: string): Promise<void>;
  deleteFile(relativePath: string): Promise<void>;
  fileExists(relativePath: string): Promise<boolean>;
  listDirectory(relativePath?: string): Promise<DirectoryEntry[]>;
  readonly projectPath: string;
  readonly projectId: string;
}

export interface ProjectsAPI {
  list(): ProjectInfo[];
  getActive(): ProjectInfo | null;
}

export interface GitAPI {
  status(): Promise<GitStatus[]>;
  log(limit?: number): Promise<GitCommit[]>;
  currentBranch(subPath?: string): Promise<string>;
  diff(filePath: string, staged?: boolean): Promise<string>;
}

/** A single action button in an approval dialog. */
export interface ApprovalDialogAction {
  /** Value returned when this action is selected. */
  value: string;
  /** Button label shown in the dialog. */
  label: string;
  /** Visual style: 'primary' (accent), 'danger' (red), or 'default' (subtle). */
  style?: 'primary' | 'danger' | 'default';
}

/** Options for showApprovalDialog. */
export interface ApprovalDialogOptions {
  /** Dialog title (short, e.g. "Approve stage transition"). */
  title: string;
  /** Summary or context body (supports plain text). */
  summary: string;
  /** Action buttons. At least one required. First 'primary' or first action gets Enter key. */
  actions: ApprovalDialogAction[];
}

/** Optional presentation for `showConfirm`. Both fields are optional; omit the object to keep the default look. */
export interface ConfirmDialogOptions {
  /**
   * Shows the confirm button in the danger style, focuses Cancel, and confirms on Enter
   * only from the confirm button. Without it, a message containing the word "delete" is
   * treated as destructive.
   */
  destructive?: boolean;
  /** Text of the confirm button. Defaults to "Delete" for destructive dialogs, otherwise "Confirm". */
  confirmLabel?: string;
}

export interface UIAPI {
  /** Render the host's consistent empty-state presentation in plugin panels. */
  EmptyState: React.ComponentType<EmptyStateProps>;
  showNotice(message: string): void;
  showError(message: string): void;
  /** @param options Optional since 1.0; additive. */
  showConfirm(message: string, options?: ConfirmDialogOptions): Promise<boolean>;
  showInput(prompt: string, defaultValue?: string): Promise<string | null>;
  /**
   * Show a rich approval dialog with a title, summary, and multiple action buttons.
   * Returns the `value` of the selected action, or `null` if dismissed (overlay click / Escape).
   * @since 0.8
   */
  showApprovalDialog(options: ApprovalDialogOptions): Promise<string | null>;
  openExternalUrl(url: string): Promise<void>;
}

export interface EmptyStateProps {
  icon?: React.ReactNode;
  title: string;
  description?: string;
  action?: React.ReactNode;
  compact?: boolean;
}

export interface CommandsAPI {
  register(commandId: string, handler: (...args: unknown[]) => void | Promise<void>): Disposable;
  execute(commandId: string, ...args: unknown[]): Promise<void>;
  /**
   * Register a command with a keyboard binding.
   * The binding follows the format "Meta+Shift+K".
   * On collision, the first claimer keeps the binding; later claims are unbound.
   * Returns a Disposable that unregisters both the command and its hotkey.
   */
  registerWithHotkey(
    commandId: string,
    title: string,
    handler: (...args: unknown[]) => void | Promise<void>,
    defaultBinding: string,
    options?: { global?: boolean },
  ): Disposable;
  /** Get the current keyboard binding for a plugin command (null if unbound). */
  getBinding(commandId: string): string | null;
  /** Clear the keyboard binding for a plugin command. */
  clearBinding(commandId: string): void;
}

export interface EventsAPI {
  on(event: string, handler: (...args: unknown[]) => void): Disposable;
}

export interface SettingsAPI {
  get<T = unknown>(key: string, guard?: (v: unknown) => v is T): T | undefined;
  getAll(): Record<string, unknown>;
  set(key: string, value: unknown): void;
  onChange(callback: (key: string, value: unknown) => void): Disposable;
}

export interface ModelOption {
  id: string;
  label: string;
}

export interface AgentsAPI {
  list(): AgentInfo[];
  /** Create a new durable agent in a project and spawn it. Returns the new agent ID. */
  createDurable(options: {
    projectId?: string;
    name: string;
    color: string;
    model?: string;
    useWorktree?: boolean;
    orchestrator?: string;
    freeAgentMode?: boolean;
    /**
     * The agent's Access level: 'plan' | 'ask' | 'auto_edit' | 'auto' | 'full_access'.
     * Wins over `freeAgentMode`. Levels above Ask first need `agents.free-agent-mode`. @since 0.9
     * While the plugin answers an agent's MCP tool call, the level can't be above that agent's own:
     * the call throws, naming both. Name `access` then, since a Default or `freeAgentMode` may be higher.
     */
    access?: 'plan' | 'ask' | 'auto_edit' | 'auto' | 'full_access';
    mcpIds?: string[];
    /** @deprecated Structured mode was removed. Accepted for compatibility and ignored; will be removed in the next plugin API major. */
    structuredMode?: boolean;
    /** @deprecated Personas were retired (#2901). Accepted for compatibility and ignored; will be removed in the next plugin API major. */
    persona?: string;
  }): Promise<string>;
  runQuick(mission: string, options?: { model?: string; systemPrompt?: string; projectId?: string; orchestrator?: string; freeAgentMode?: boolean; metadata?: Record<string, string> }): Promise<string>;
  kill(agentId: string): Promise<void>;
  resume(agentId: string, options?: { mission?: string }): Promise<void>;
  listCompleted(projectId?: string): CompletedQuickAgentInfo[];
  dismissCompleted(projectId: string, agentId: string): void;
  getDetailedStatus(agentId: string): PluginAgentDetailedStatus | null;
  getModelOptions(projectId?: string, orchestrator?: string): Promise<ModelOption[]>;
  /** Lists the CLIs (providers) agents can run on. Name kept for the plugin API (0.7 to 0.9 allows only new aliases). */
  listOrchestrators(): PluginOrchestratorInfo[];
  /** Checks whether a CLI (provider) is installed and usable. Name kept for the plugin API (0.7 to 0.9 allows only new aliases). */
  checkOrchestratorAvailability(orchestratorId: string): Promise<{ available: boolean; error?: string }>;
  onStatusChange(callback: (agentId: string, status: string, prevStatus: string) => void): Disposable;
  /** Subscribe to any change in the agents store (status, detailed status, new/removed agents). */
  onAnyChange(callback: () => void): Disposable;
  /** List historical sessions for an agent. */
  listSessions(agentId: string): Promise<Array<{ sessionId: string; startedAt: string; lastActiveAt: string; friendlyName?: string }>>;
  /** Read paginated session transcript events. */
  readSessionTranscript(agentId: string, sessionId: string, offset: number, limit: number): Promise<import('./session-types').SessionTranscriptPage | null>;
  /** Get aggregated session summary (stats, files, tokens). */
  getSessionSummary(agentId: string, sessionId: string): Promise<import('./session-types').SessionSummary | null>;
  /** @deprecated Companion agents were removed in Clubhouse 1.0. Always rejects. */
  spawnCompanion(options?: { model?: string; systemPrompt?: string }): Promise<string>;
  /** @deprecated Companion agents were removed in Clubhouse 1.0. Always rejects. */
  getCompanionStatus(): Promise<'sleeping' | 'waking' | 'active' | 'none'>;
  /** @deprecated Companion agents were removed in Clubhouse 1.0. Always rejects. */
  getCompanionWorkspace(): Promise<string>;
}

export interface NavigationAPI {
  focusAgent(agentId: string): void;
  setExplorerTab(tabId: string): void;
  /** Open an agent in a pop-out window. */
  popOutAgent(agentId: string): Promise<void>;
  /** Toggle the sidebar panel visibility. */
  toggleSidebar(): void;
  /** Toggle the accessory panel visibility. */
  toggleAccessoryPanel(): void;
}

export interface WidgetsAPI {
  /** The agent's terminal. Blank for an agent running in chat; prefer AgentView. */
  AgentTerminal: React.ComponentType<{ agentId: string; focused?: boolean; zoneThemeId?: string }>;
  /**
   * The agent's live view: chat when it runs in the chat runtime, its terminal
   * otherwise. Added within API 0.9; hosts without it lack the key, so
   * feature-detect with `api.widgets.AgentView ?? api.widgets.AgentTerminal`.
   */
  AgentView: React.ComponentType<{ agentId: string; focused?: boolean; zoneThemeId?: string }>;
  SleepingAgent: React.ComponentType<{ agentId: string }>;
  AgentAvatar: React.ComponentType<{
    agentId: string;
    /** `2xs` is the 18px chrome size (pair it with a status dot, not the ring). Added within API 0.9. */
    size?: '2xs' | 'sm' | 'md';
    showStatusRing?: boolean;
  }>;
  QuickAgentGhost: React.ComponentType<{
    completed: CompletedQuickAgentInfo;
    onDismiss: () => void;
    onDelete?: () => void;
  }>;
  /**
   * Placeholder shown in place of a view that is currently popped out to a
   * separate window (v0.9+). Pair with `window.usePopoutState()`.
   */
  PopoutPlaceholder: React.ComponentType<{
    type: 'agent' | 'canvas';
    name?: string;
    windowId: number;
  }>;
}

// ── Canvas widget metadata ───────────────────────────────────────────
/** Flat key-value bag stored on each canvas widget instance for query/filtering. */
export type CanvasWidgetMetadata = Record<string, string | number | boolean | null>;

/** A handle returned by queryWidgets — lightweight reference to a canvas widget instance. */
export interface CanvasWidgetHandle {
  /** Internal unique widget instance ID (e.g. "cv_3"). */
  id: string;
  /** Fully-qualified widget type (e.g. "agent", "plugin:my-plugin:chart"). */
  type: string;
  /** User-facing display name (auto-deduplicated). */
  displayName: string;
  /** Queryable metadata bag. */
  metadata: CanvasWidgetMetadata;
}

/** Filter passed to queryWidgets(). All fields are optional; results match ALL specified criteria. */
export interface CanvasWidgetFilter {
  /** Match exact widget type (e.g. "agent", "plugin:my-plugin:chart"). */
  type?: string;
  /** Match widgets whose metadata contains all of these key-value pairs. */
  metadata?: CanvasWidgetMetadata;
  /** Match widget by internal ID. */
  id?: string;
  /** Substring match on display name (case-insensitive). */
  displayName?: string;
}

/** Props passed to a pinned widget component in the canvas controls bar (v0.9+). */
export interface PinnedWidgetComponentProps {
  /** The widget instance's internal ID. */
  widgetId: string;
  /** The PluginAPI for this plugin. */
  api: PluginAPI;
  /** Current metadata for this widget instance. */
  metadata: CanvasWidgetMetadata;
  /** Callback to update metadata (merges with existing). */
  onUpdateMetadata: (updates: CanvasWidgetMetadata) => void;
}

/** Descriptor provided at runtime when a plugin registers a canvas widget type. */
export interface CanvasWidgetDescriptor {
  /** Widget type ID — must match a declared canvasWidgets[].id in the plugin manifest. */
  id: string;
  /** React component rendered inside the canvas widget frame. Receives the PluginAPI + widget state. */
  component: React.ComponentType<CanvasWidgetComponentProps>;
  /** Optional callback to generate a display name from widget metadata. Defaults to the manifest label. */
  generateDisplayName?: (metadata: CanvasWidgetMetadata) => string;
  /** Compact component rendered in the canvas controls bar when pinned (v0.9+). Required if pinnableToControls is true in the manifest. */
  pinnedComponent?: React.ComponentType<PinnedWidgetComponentProps>;
}

/** Props passed to a plugin-provided canvas widget component. */
export interface CanvasWidgetComponentProps {
  /** The widget instance's internal ID. */
  widgetId: string;
  /** The PluginAPI for this plugin. */
  api: PluginAPI;
  /** Current metadata for this widget instance. */
  metadata: CanvasWidgetMetadata;
  /** Callback to update metadata (merges with existing). */
  onUpdateMetadata: (updates: CanvasWidgetMetadata) => void;
  /** Current widget size in pixels. */
  size: { width: number; height: number };
}

/** A view currently popped out to a separate OS window. */
export interface PopoutEntry {
  windowId: number;
  params: {
    type: 'agent' | 'canvas';
    agentId?: string;
    canvasId?: string;
    projectId?: string;
  };
}

/** Reactive snapshot of currently popped-out views, returned by `window.usePopoutState()`. */
export interface PopoutState {
  popouts: PopoutEntry[];
  findAgentPopout(agentId: string): PopoutEntry | undefined;
  findCanvasPopout(canvasId: string): PopoutEntry | undefined;
}

// ── Window API (v0.8+) ────────────────────────────────────────────────
export interface WindowAPI {
  /** Set a custom title for the plugin's tab/window. Overrides the manifest default. */
  setTitle(title: string): void;
  /** Reset the title back to the manifest default (contributes.tab.title or contributes.tab.label). */
  resetTitle(): void;
  /** Get the current effective title. */
  getTitle(): string;
  /**
   * React hook: reactively tracks which views are currently popped out to separate
   * windows. Call from a plugin panel component to detect when its own view (e.g. a
   * specific agent or canvas) has been popped out, so it can render
   * `widgets.PopoutPlaceholder` instead of duplicating the content. @since 0.9
   */
  usePopoutState(): PopoutState;
}

export interface CanvasAPI {
  /**
   * Register a canvas widget type at runtime. The widget type `id` must match
   * a declared `contributes.canvasWidgets[].id` in the plugin manifest.
   * Returns a Disposable that unregisters the widget type.
   */
  registerWidgetType(descriptor: CanvasWidgetDescriptor): Disposable;
  /**
   * Query all canvas widget instances matching the filter.
   * Returns lightweight handles (not React components).
   */
  queryWidgets(filter?: CanvasWidgetFilter): CanvasWidgetHandle[];
}

export interface TerminalAPI {
  /** Spawn an interactive shell in cwd (defaults to project root). For remote projects, optional namespaced agentId or opaque host worktreeId selects a host-resolved directory; cwd never grants a remote path. */
  spawn(sessionId: string, cwd?: string, agentId?: string, worktreeId?: string): Promise<void>;
  /** Write data to a terminal session. */
  write(sessionId: string, data: string): void;
  /** Resize a terminal session. */
  resize(sessionId: string, cols: number, rows: number): void;
  /** Kill a terminal session. */
  kill(sessionId: string): Promise<void>;
  /** Get buffered output for replay on reconnect. */
  getBuffer(sessionId: string): Promise<string>;
  /**
   * True when the shell is running a command (not just sitting at its prompt),
   * so closing it would interrupt work. Also true when it can't be told
   * (Windows, remote projects). False for a session that isn't running.
   */
  isBusy(sessionId: string): Promise<boolean>;
  /** Subscribe to terminal data output. */
  onData(sessionId: string, callback: (data: string) => void): Disposable;
  /** Subscribe to terminal exit events. */
  onExit(sessionId: string, callback: (exitCode: number) => void): Disposable;
  /** React component that renders an xterm.js terminal connected to a session. */
  ShellTerminal: React.ComponentType<{ sessionId: string; focused?: boolean }>;
}

export interface PluginContextInfo {
  mode: PluginRenderMode;
  projectId?: string;
  projectPath?: string;
}

export interface LoggingAPI {
  debug(msg: string, meta?: Record<string, unknown>): void;
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
  fatal(msg: string, meta?: Record<string, unknown>): void;
}

export interface FileStatInfo {
  size: number;
  isDirectory: boolean;
  isFile: boolean;
  modifiedAt: number;
}

export interface FilesAPI {
  /** Absolute path to this plugin's stable, per-plugin data directory. Auto-created before activate(). */
  readonly dataDir: string;
  readTree(relativePath?: string, options?: { includeHidden?: boolean; depth?: number }): Promise<FileNode[]>;
  readFile(relativePath: string): Promise<string>;
  readBinary(relativePath: string): Promise<string>;
  writeFile(relativePath: string, content: string): Promise<void>;
  stat(relativePath: string): Promise<FileStatInfo>;
  rename(oldRelativePath: string, newRelativePath: string): Promise<void>;
  copy(srcRelativePath: string, destRelativePath: string): Promise<void>;
  mkdir(relativePath: string): Promise<void>;
  delete(relativePath: string): Promise<void>;
  showInFolder(relativePath: string): Promise<void>;
  /** Returns a FilesAPI scoped to an external root directory (requires files.external permission). */
  forRoot(rootName: string): FilesAPI;
  /**
   * Watch files matching a glob pattern for changes (v0.7+, requires files.watch permission).
   * Callback receives batched file events. Returns a Disposable to stop watching.
   * Changes inside node_modules, .git, .webpack, dist, .next, __pycache__ and
   * coverage are left out unless a segment of the glob is aimed at the folder: its
   * literal name, brace alternatives that include it (`{src,dist}`), or its name with
   * a wildcard at one end (`dist*`). `*`, `**` and `.*` do not count. A glob naming
   * one file, or a watch rooted inside such a folder, still reports it.
   */
  watch(glob: string, callback: (events: FileEvent[]) => void): Disposable;
  /**
   * Search for text across all files in the project directory.
   */
  search(query: string, options?: {
    caseSensitive?: boolean;
    wholeWord?: boolean;
    regex?: boolean;
    includeGlobs?: string[];
    excludeGlobs?: string[];
    maxResults?: number;
    contextLines?: number;
  }): Promise<import('./types').FileSearchResult>;
}

// ── Workspace API (v0.7+) ─────────────────────────────────────────────

export interface WorkspaceAPI {
  readonly root: string;
  readFile(relativePath: string): Promise<string>;
  writeFile(relativePath: string, content: string): Promise<void>;
  mkdir(relativePath: string): Promise<void>;
  delete(relativePath: string): Promise<void>;
  stat(relativePath: string): Promise<FileStatInfo>;
  exists(relativePath: string): Promise<boolean>;
  listDir(relativePath?: string): Promise<DirectoryEntry[]>;
  readTree(relativePath?: string, opts?: { depth?: number }): Promise<FileNode[]>;
  watch(glob: string, cb: (events: FileEvent[]) => void): Disposable;
  forPlugin(pluginId: string): WorkspaceReadonlyAPI;
  forProject(projectId: string): WorkspaceProjectAPI;
}

export interface WorkspaceReadonlyAPI {
  readonly root: string;
  readFile(relativePath: string): Promise<string>;
  stat(relativePath: string): Promise<FileStatInfo>;
  exists(relativePath: string): Promise<boolean>;
  listDir(relativePath?: string): Promise<DirectoryEntry[]>;
  watch(glob: string, cb: (events: FileEvent[]) => void): Disposable;
}

export interface WorkspaceProjectAPI {
  readonly projectPath: string;
  readonly projectId: string;
  readFile(relativePath: string): Promise<string>;
  writeFile(relativePath: string, content: string): Promise<void>;
  exists(relativePath: string): Promise<boolean>;
  listDir(relativePath?: string): Promise<DirectoryEntry[]>;
  watch(glob: string, cb: (events: FileEvent[]) => void): Disposable;
}

// ── Agent Config API ──────────────────────────────────────────────────

/**
 * Options for cross-project agent config operations.
 * When `projectId` is specified, the operation targets that project instead of
 * the current project. Requires the 'agent-config.cross-project' permission,
 * and the target project must also have this plugin enabled (bilateral consent).
 */
export interface AgentConfigTargetOptions {
  projectId?: string;
}

/**
 * Since Clubhouse Mode was retired (#2901), the skill and agent template
 * methods still read and write the project's files (`.clubhouse/skills`,
 * `.clubhouse/agent-templates`), so a plugin's remove and list calls keep
 * working; no agent reads them when it starts.
 *
 * Since #3245, instructions and MCP servers become Clubhouse-managed parts in
 * the library, attributed to the plugin and the project it wrote them for. A
 * person adds them to an agent or template. The plugin's next write updates
 * the same parts, and uninstalling it removes them (agents that use one keep
 * their own copy). Nothing is written to the project's legacy agent defaults
 * any more; a write clears what the plugin had saved there before. Adding
 * permission rules does nothing: each CLI has its own syntax.
 */
export interface AgentConfigAPI {
  /**
   * Inject a skill definition into the project's source skills folder.
   * Pass `opts.projectId` to target a different project (requires 'agent-config.cross-project').
   */
  injectSkill(name: string, content: string, opts?: AgentConfigTargetOptions): Promise<void>;
  /** Remove a previously injected skill. */
  removeSkill(name: string, opts?: AgentConfigTargetOptions): Promise<void>;
  /** List skills injected by this plugin. */
  listInjectedSkills(opts?: AgentConfigTargetOptions): Promise<string[]>;
  /**
   * Inject an agent template definition into the project's source agent templates folder.
   * Pass `opts.projectId` to target a different project (requires 'agent-config.cross-project').
   */
  injectAgentTemplate(name: string, content: string, opts?: AgentConfigTargetOptions): Promise<void>;
  /** Remove a previously injected agent template. */
  removeAgentTemplate(name: string, opts?: AgentConfigTargetOptions): Promise<void>;
  /** List agent templates injected by this plugin. */
  listInjectedAgentTemplates(opts?: AgentConfigTargetOptions): Promise<string[]>;
  /**
   * Set this plugin's instructions for the project: an instruction block part,
   * "<project>: <plugin> instructions", that this call creates or updates (#3245).
   * Pass `opts.projectId` to target a different project (requires 'agent-config.cross-project').
   */
  appendInstructions(content: string, opts?: AgentConfigTargetOptions): Promise<void>;
  /** Remove this plugin's instruction part for the project. Agents that use it keep their own copy. */
  removeInstructionAppend(opts?: AgentConfigTargetOptions): Promise<void>;
  /** This plugin's instructions for the project (its part, else what it saved before #3245), or null. */
  getInstructionAppend(opts?: AgentConfigTargetOptions): Promise<string | null>;
  /**
   * @deprecated Does nothing since #3245, and logs a warning once: permission
   * rules are each CLI's own syntax, not project defaults. Still requires the
   * elevated 'agent-config.permissions' permission, so a call refused before is refused now.
   */
  addPermissionAllowRules(rules: string[], opts?: AgentConfigTargetOptions): Promise<void>;
  /** @deprecated Does nothing since #3245; see addPermissionAllowRules. */
  addPermissionDenyRules(rules: string[], opts?: AgentConfigTargetOptions): Promise<void>;
  /** Remove the permission rules this plugin saved before #3245. */
  removePermissionRules(opts?: AgentConfigTargetOptions): Promise<void>;
  /** The permission rules this plugin saved before #3245. */
  getPermissionRules(opts?: AgentConfigTargetOptions): Promise<{ allow: string[]; deny: string[] }>;
  /**
   * Set this plugin's MCP servers for the project: one MCP server part each,
   * "<project>: <plugin> <server>", created, updated or (for a server left out)
   * removed by this call (#3245). Environment values become variable names; a
   * server the catalog refuses is skipped with a warning in the plugin's log.
   * Requires the elevated 'agent-config.mcp' permission.
   * Pass `opts.projectId` to target a different project (requires 'agent-config.cross-project').
   */
  injectMcpServers(servers: Record<string, unknown>, opts?: AgentConfigTargetOptions): Promise<void>;
  /** Remove this plugin's MCP server parts for the project. Agents that use one keep their own copy. */
  removeMcpServers(opts?: AgentConfigTargetOptions): Promise<void>;
  /** Get the MCP server configurations currently injected by this plugin. */
  getInjectedMcpServers(opts?: AgentConfigTargetOptions): Promise<Record<string, unknown>>;
  /**
   * Register an agent template at runtime (v0.9+).
   * @deprecated Does nothing since Clubhouse-managed agents replaced the agent
   * template gallery (#2901). Kept so plugins that call it keep working; the
   * returned Disposable is a no-op.
   */
  registerAgentTemplate(template: {
    name: string;
    description?: string;
    icon?: string;
    promptContent: string;
    skills?: Record<string, string>;
    mcpServers?: Record<string, unknown>;
  }): Disposable;
  /**
   * Register a launch wrapper preset for the current project.
   * Writes the wrapper config and MCP catalog to project settings.
   * The preset becomes active immediately.
   */
  contributeWrapperPreset(preset: {
    binary: string;
    separator: string;
    orchestratorMap: Record<string, { subcommand: string }>;
    env?: Record<string, string>;
    mcpCatalog: Array<{ id: string; name: string; description: string }>;
    defaultMcps?: string[];
    refreshCommandId?: string;
    contributingPluginId?: string;
  }): Promise<void>;
  /** Remove the wrapper preset, MCP catalog, default MCPs, and snapshot for this project. */
  removeWrapperPreset(opts?: AgentConfigTargetOptions): Promise<void>;
}

// ── Badges API ────────────────────────────────────────────────────────
export interface BadgesAPI {
  /** Set or update a badge. Key is unique within this plugin + target combo. */
  set(options: {
    key: string;
    type: 'count' | 'dot';
    value?: number;
    target:
      | { tab: string }
      | { appPlugin: true };
  }): void;

  /** Clear a specific badge by key. */
  clear(key: string): void;

  /** Clear all badges set by this plugin. */
  clearAll(): void;
}

// ── Process API ───────────────────────────────────────────────────────
export interface ProcessExecOptions {
  timeout?: number;
}

export interface ProcessExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface ProcessAPI {
  exec(command: string, args: string[], options?: ProcessExecOptions): Promise<ProcessExecResult>;
}

// ── Sounds API ────────────────────────────────────────────────────────
// Sound packs were removed; every call resolves without doing anything.
export interface SoundsAPI {
  /** Does nothing; kept so existing plugins keep working. */
  registerPack(name?: string): Promise<void>;
  /** Does nothing; kept so existing plugins keep working. */
  unregisterPack(): Promise<void>;
  /** Always resolves to an empty list. */
  listPacks(): Promise<Array<{ id: string; name: string; source: 'user' | 'plugin' }>>;
}

// ── Theme API ─────────────────────────────────────────────────────────
export interface ThemeInfo {
  id: string;
  name: string;
  type: 'dark' | 'light';
  colors: Record<string, string>;
  hljs: Record<string, string>;
  terminal: Record<string, string>;
  /** Custom font families (absent when the user turns off Theme gradients & fonts). */
  fonts?: { ui?: string; mono?: string };
  /** CSS gradients (absent when the user turns off Theme gradients & fonts). */
  gradients?: { background?: string; surface?: string; accent?: string };
}

export interface ThemeAPI {
  /** Get the current theme ID and full color definition. */
  getCurrent(): ThemeInfo;
  /** Subscribe to theme changes (fires on user theme switch). Returns a Disposable. */
  onDidChange(callback: (theme: ThemeInfo) => void): Disposable;
  /** Get a single resolved CSS color value by token name (e.g. 'base', 'accent', 'hljs.keyword'). */
  getColor(token: string): string | null;
}

// ── MCP Tool Contribution API (removed in Clubhouse 1.0) ──────────────
// Kept so plugin code that calls it still compiles. Every method rejects
// (or, for onToolCall, returns a no-op Disposable) and logs that it is no
// longer supported.

/** Result returned by a plugin MCP tool handler. */
export interface PluginMcpToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

export interface McpAPI {
  /**
   * Register tools that other agents can call via the Clubhouse MCP.
   * Tools are namespaced per plugin: `plugin__<pluginId>__<toolName>`.
   * @deprecated Removed in Clubhouse 1.0. Always rejects.
   */
  contributeTools(tools: PluginMcpToolDefinition[]): Promise<void>;
  /** @deprecated Removed in Clubhouse 1.0. Always rejects. */
  removeTools(): Promise<void>;
  /** @deprecated Removed in Clubhouse 1.0. Always rejects. */
  listContributedTools(): Promise<string[]>;
  /**
   * Register a handler for incoming tool calls.
   * The handler receives the tool name (without namespace prefix) and arguments,
   * and must return a result.
   * @deprecated Removed in Clubhouse 1.0. Returns a Disposable that does nothing.
   */
  onToolCall(handler: (toolName: string, args: Record<string, unknown>) => Promise<PluginMcpToolResult>): Disposable;
}

// ── Annex Remote-Control API (v0.9+) ─────────────────────────────────
// Requires 'annex' permission. Provides access to remote satellite instances.

/** A satellite device connected via Annex. */
export interface AnnexSatellite {
  id: string;
  fingerprint: string;
  name: string;
  status: 'connected' | 'connecting' | 'disconnected' | 'error';
}

/** A discovered (not yet paired) device. */
export interface AnnexDiscoveredService {
  fingerprint: string;
  name: string;
  host: string;
  port: number;
}

/** An event emitted by a satellite over the Annex connection. */
export interface AnnexSatelliteEvent {
  satelliteId: string;
  type: string;
  payload: unknown;
}

export interface AnnexAPI {
  // ── Discovery & connection ───────────────────────────────────────────
  /** List currently connected/known satellites. */
  getSatellites(): Promise<AnnexSatellite[]>;
  /** Trigger a Bonjour scan for nearby satellites. */
  scan(): Promise<void>;
  /** Connect to a known satellite by fingerprint. */
  connect(fingerprint: string, bearerToken?: string): Promise<void>;
  /** Disconnect from a satellite. */
  disconnect(fingerprint: string): Promise<void>;
  /** Retry a failed connection to a satellite. */
  retry(fingerprint: string): Promise<void>;
  /** Get discovered (unpaired) devices from the last scan. */
  getDiscovered(): Promise<AnnexDiscoveredService[]>;
  /** Pair with a discovered device using a PIN. */
  pairWith(fingerprint: string, pin: string): Promise<void>;
  /** Remove a satellite from the known list. */
  forgetSatellite(fingerprint: string): Promise<void>;
  /** Remove all satellites from the known list. */
  forgetAllSatellites(): Promise<void>;

  // ── Remote agents ───────────────────────────────────────────────────
  /** Spawn an agent on a satellite. Returns the remote agent ID. */
  agentSpawn(satelliteId: string, params: unknown): Promise<string>;
  /** Kill a running agent on a satellite. */
  agentKill(satelliteId: string, agentId: string): Promise<void>;
  /** Wake a sleeping agent on a satellite. */
  agentWake(satelliteId: string, agentId: string, opts?: { resume?: boolean; mission?: string }): Promise<void>;
  /** Create a durable (persistent) agent on a satellite. */
  agentCreateDurable(satelliteId: string, projectId: string, params: {
    name: string;
    color: string;
    model?: string;
    useWorktree?: boolean;
    orchestrator?: string;
    freeAgentMode?: boolean;
    mcpIds?: string[];
  }): Promise<unknown>;
  /** Delete a durable agent on a satellite. */
  agentDeleteDurable(satelliteId: string, projectId: string, agentId: string, mode: string): Promise<unknown>;
  /** Get the worktree status for an agent on a satellite. */
  agentWorktreeStatus(satelliteId: string, projectId: string, agentId: string): Promise<unknown>;
  /** Reorder agents within a project on a satellite. */
  agentReorder(satelliteId: string, projectId: string, orderedIds: string[]): Promise<void>;

  // ── Remote PTY ──────────────────────────────────────────────────────
  /** Send input to a remote PTY session. */
  ptyInput(satelliteId: string, sessionId: string, data: string): Promise<void>;
  /** Resize a remote PTY session. */
  ptyResize(satelliteId: string, sessionId: string, cols: number, rows: number): Promise<void>;
  /** Spawn a shell session on a satellite project (optional agentId or opaque host worktreeId). */
  ptySpawnShell(satelliteId: string, sessionId: string, projectId: string, agentId?: string, worktreeId?: string): Promise<void>;
  /** Fetch buffered output for a remote PTY session. */
  ptyGetBuffer(satelliteId: string, sessionId: string): Promise<string>;
  /** Send a clipboard image to a remote PTY. */
  clipboardImage(satelliteId: string, agentId: string, base64: string, mimeType: string): Promise<void>;

  // ── Remote files & git ──────────────────────────────────────────────
  /** Read the file tree of a remote project. */
  fileTree(satelliteId: string, projectId: string, opts?: { path?: string; depth?: number; includeHidden?: boolean }): Promise<unknown[]>;
  /** Read a file from a remote project. */
  fileRead(satelliteId: string, projectId: string, path: string): Promise<string>;
  /** Perform a git operation on a remote project. */
  gitOperation(satelliteId: string, projectId: string, params: { operation: string; [key: string]: unknown }): Promise<unknown>;

  // ── Remote canvas ───────────────────────────────────────────────────
  /** Send a canvas mutation to a satellite. */
  canvasMutation(satelliteId: string, projectId: string, canvasId: string, scope: string, mutation: unknown): Promise<void>;

  // ── Remote sessions ─────────────────────────────────────────────────
  /** List sessions for a remote agent. */
  sessionList(satelliteId: string, agentId: string, projectId: string, orchestrator?: string): Promise<unknown>;
  /** Fetch a session transcript from a satellite. */
  sessionTranscript(satelliteId: string, agentId: string, sessionId: string, projectId: string, offset: number, limit: number, orchestrator?: string): Promise<unknown>;
  /** Fetch a session summary from a satellite. */
  sessionSummary(satelliteId: string, agentId: string, sessionId: string, projectId: string, orchestrator?: string): Promise<unknown>;

  // ── Remote group projects ────────────────────────────────────────────
  /** Get a group project from a satellite. */
  gpGet(satelliteId: string, groupProjectId: string): Promise<unknown>;
  /** Update group project fields on a satellite. */
  gpUpdate(satelliteId: string, groupProjectId: string, fields: { name?: string; description?: string; instructions?: string; metadata?: Record<string, unknown> }): Promise<unknown>;
  /** Get bulletin topic digest from a satellite group project. */
  gpBulletinDigest(satelliteId: string, groupProjectId: string, since?: DigestSince): Promise<unknown[]>;
  /** Get messages for a bulletin topic from a satellite group project. */
  gpBulletinTopic(satelliteId: string, groupProjectId: string, topic: string, since?: string, limit?: number): Promise<unknown[]>;
  /** Get all bulletin messages from a satellite group project. */
  gpBulletinAll(satelliteId: string, groupProjectId: string, since?: string, limit?: number): Promise<unknown[]>;
  /** Post a bulletin message to a satellite group project. */
  gpBulletinPost(satelliteId: string, groupProjectId: string, sender: string, topic: string, body: string): Promise<unknown>;
  /** Send a shoulder tap to agents in a satellite group project. */
  /** @deprecated Posts to the target inbox, or general when no target is given. Use gpBulletinPost. */
  gpShoulderTap(satelliteId: string, groupProjectId: string, targetAgentId: string | null, message: string, sender?: string): Promise<unknown>;
  /** Delete a bulletin message on a satellite group project. */
  gpDeleteMessage(satelliteId: string, groupProjectId: string, topic: string, messageId: string): Promise<boolean>;
  /** Delete a bulletin topic on a satellite group project. */
  gpDeleteTopic(satelliteId: string, groupProjectId: string, topic: string): Promise<boolean>;
  /** Set topic protection on a satellite group project. */
  gpSetTopicProtection(satelliteId: string, groupProjectId: string, topic: string, isProtected: boolean): Promise<boolean>;
  /** Inject a message into an agent's PTY on a satellite. */
  gpInjectMessage(satelliteId: string, agentId: string, message: string): Promise<boolean>;
  /** @deprecated Polling is retired. Returns the current notices configuration without changing it. */
  gpSetPolling(satelliteId: string, groupProjectId: string, enabled: boolean): Promise<unknown>;

  // ── Events ──────────────────────────────────────────────────────────
  /** Subscribe to satellite list changes. Returns a Disposable. */
  onSatellitesChanged(callback: (satellites: AnnexSatellite[]) => void): Disposable;
  /** Subscribe to discovered-device list changes. Returns a Disposable. */
  onDiscoveredChanged(callback: (services: AnnexDiscoveredService[]) => void): Disposable;
  /** Subscribe to all events from connected satellites. Returns a Disposable. */
  onSatelliteEvent(callback: (event: AnnexSatelliteEvent) => void): Disposable;
}

// ── Composite PluginAPI ────────────────────────────────────────────────
export interface PluginAPI {
  project: ProjectAPI;
  projects: ProjectsAPI;
  git: GitAPI;
  storage: StorageAPI;
  ui: UIAPI;
  commands: CommandsAPI;
  events: EventsAPI;
  settings: SettingsAPI;
  agents: AgentsAPI;
  navigation: NavigationAPI;
  widgets: WidgetsAPI;
  terminal: TerminalAPI;
  logging: LoggingAPI;
  files: FilesAPI;
  process: ProcessAPI;
  badges: BadgesAPI;
  agentConfig: AgentConfigAPI;
  sounds: SoundsAPI;
  theme: ThemeAPI;
  workspace: WorkspaceAPI;
  canvas: CanvasAPI;
  /** Window title management (v0.8+). */
  window: WindowAPI;
  /** @deprecated MCP tool contribution was removed in Clubhouse 1.0. Every method rejects. */
  mcp: McpAPI;
  /** Annex remote-control API (v0.9+, requires 'annex' permission). */
  annex: AnnexAPI;
  context: PluginContextInfo;
}

// ── Startup marker (safe mode) ─────────────────────────────────────────
export interface StartupMarker {
  timestamp: number;
  attempt: number;
  lastEnabledPlugins: string[];
}

// ── IPC request types ──────────────────────────────────────────────────
export interface PluginStorageReadRequest {
  pluginId: string;
  scope: 'project' | 'project-local' | 'global';
  key: string;
  projectPath?: string;
}

export interface PluginStorageWriteRequest {
  pluginId: string;
  scope: 'project' | 'project-local' | 'global';
  key: string;
  value: unknown;
  projectPath?: string;
}

export interface PluginStorageDeleteRequest {
  pluginId: string;
  scope: 'project' | 'project-local' | 'global';
  key: string;
  projectPath?: string;
}

export interface PluginStorageListRequest {
  pluginId: string;
  scope: 'project' | 'project-local' | 'global';
  projectPath?: string;
}

export interface PluginFileRequest {
  pluginId: string;
  scope: 'project' | 'project-local' | 'global';
  relativePath: string;
  projectPath?: string;
}

export interface PluginStorageEntry {
  key: string;
  value: unknown;
}
