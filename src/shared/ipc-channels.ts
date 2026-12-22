/** Agent Artifacts: native guest data bridge and separate trusted host UI operations. */
export const AGENT_ARTIFACT_IPC = {
  DOCUMENT: 'agent-artifact:document', DATA: 'agent-artifact:data', DELTA: 'agent-artifact:delta',
  LIST: 'agent-artifact:list', OPEN: 'agent-artifact:open', CLOSE: 'agent-artifact:close',
  CONSENT: 'agent-artifact:consent', OBSERVE: 'agent-artifact:observe',
  PREVIEW_COMMENT: 'agent-artifact:preview-comment', PREVIEW_CHANGES: 'agent-artifact:preview-changes',
  PINS: 'agent-artifact:pins', FRAME: 'agent-artifact:frame', INPUT: 'agent-artifact:input',
  CONFIRM: 'agent-artifact:confirm', STORAGE: 'agent-artifact:storage', CLEAR: 'agent-artifact:clear',
  DELETE_SNAPSHOTS: 'agent-artifact:delete-snapshots',
} as const;

export const IPC = {
  AGENT_ARTIFACT: AGENT_ARTIFACT_IPC,
  AGENT_PANEL: { PUBLISH: 'agent-panel:publish', SYNC: 'agent-panel:sync', COMMAND: 'agent-panel:command' },
  PANEL_BROWSER: {
    REGISTER_TAB: 'panel-browser:register-tab', UNREGISTER_TAB: 'panel-browser:unregister-tab',
    UNREGISTER_AGENT: 'panel-browser:unregister-agent', SET_TAKE_OVER: 'panel-browser:set-take-over',
    LIST_STATE: 'panel-browser:list-state', STATE_CHANGED: 'panel-browser:state-changed',
  },
  MCP_INSTALL: {
    LIST: 'mcp-install:list', ANSWER: 'mcp-install:answer',
    ENTER: 'mcp-install:enter', CHANGED: 'mcp-install:changed',
  },
  HTML_PREVIEW: {
    OPEN: 'html-preview:open', STATUS: 'html-preview:status', ALLOW_REMOTE: 'html-preview:allow-remote',
    CLOSE: 'html-preview:close', FULL_VIEW: 'html-preview:full-view', PERMISSIONS: 'html-preview:permissions', REVOKE: 'html-preview:revoke',
  },
  /** Clubhouse-managed agents (#2819): agent parts, templates, setups, delivery status and restart. */
  MANAGED: {
    LIST_PARTS: 'managed:list-parts',
    GET_PART: 'managed:get-part',
    CREATE_PART: 'managed:create-part',
    UPDATE_PART: 'managed:update-part',
    FORK_PART: 'managed:fork-part',
    BACK_TO_SHARED: 'managed:back-to-shared',
    DELETE_PART: 'managed:delete-part',
    CONSUMERS: 'managed:consumers',
    GET_SETUP: 'managed:get-setup',
    SAVE_SETUP: 'managed:save-setup',
    UNMANAGE: 'managed:unmanage',
    /** Switch to plain (#2927): what stays in the agent's folder, and what can come back. */
    PREVIEW_UNMANAGE: 'managed:preview-unmanage',
    PREVIEW: 'managed:preview',
    PREVIEW_DRAFT: 'managed:preview-draft',
    MODEL_EFFORTS: 'managed:model-efforts',
    LIST_TEMPLATES: 'managed:list-templates',
    SAVE_TEMPLATE: 'managed:save-template',
    DELETE_TEMPLATE: 'managed:delete-template',
    TEMPLATE_FROM_AGENT: 'managed:template-from-agent',
    PREVIEW_TEMPLATE_PUSH: 'managed:preview-template-push',
    PUSH_TEMPLATE: 'managed:push-template',
    GET_DEFAULT_HELPER_TEMPLATE: 'managed:get-default-helper-template',
    SET_DEFAULT_HELPER_TEMPLATE: 'managed:set-default-helper-template',
    GET_HELPER_TEMPLATE_CHOICE: 'managed:get-helper-template-choice',
    SET_HELPER_TEMPLATE_CHOICE: 'managed:set-helper-template-choice',
    CREATE_AGENT: 'managed:create-agent',
    CONVERT_AGENT: 'managed:convert-agent',
    PREVIEW_CONVERT: 'managed:preview-convert',
    APPLY_SETTINGS: 'managed:apply-settings',
    STATUS: 'managed:status',
    STATUS_BATCH: 'managed:status-batch',
    IS_WORKING: 'managed:is-working',
    RESTART: 'managed:restart',
    SET_CLUBHOUSE_FEATURES: 'managed:set-clubhouse-features',
    DISMISS_MIGRATION_NOTICE: 'managed:dismiss-migration-notice',
    /** Blocks in an agent's setup that repeat a built-in persona (#3579), removing the copies, and Undo. */
    PERSONA_COPIES: 'managed:persona-copies',
    REMOVE_PERSONA_COPIES: 'managed:remove-persona-copies',
    RESTORE_PART_REVISION: 'managed:restore-part-revision',
    /** The root-file names git ignores for the whole repository because of the project's managed agents (D97). */
    PROJECT_GIT_EXCLUDES: 'managed:project-git-excludes',
    /** Skill import: whether each dropped or picked file is executable, by its mode (D96). */
    EXECUTABLE_BITS: 'managed:executable-bits',
    /** Parts a project's repository offers under .clubhouse/parts/: list, review, add, update and keep mine. */
    PROJECT_PARTS: 'managed:project-parts',
    REVIEW_PROJECT_PART: 'managed:review-project-part',
    ADD_PROJECT_PART: 'managed:add-project-part',
    UPDATE_PROJECT_PART: 'managed:update-project-part',
    KEEP_PROJECT_PART: 'managed:keep-project-part',
    /** Templates projects' repositories offer under .clubhouse/parts/templates/ (D255). */
    PROJECT_TEMPLATES: 'managed:project-templates',
    REVIEW_PROJECT_TEMPLATE: 'managed:review-project-template',
    ADD_PROJECT_TEMPLATE: 'managed:add-project-template',
    UPDATE_PROJECT_TEMPLATE: 'managed:update-project-template',
    KEEP_PROJECT_TEMPLATE: 'managed:keep-project-template',
    /** Main to renderer: parts, templates or setups changed; refetch what's shown. */
    CHANGED: 'managed:changed',
    /** Content-free restart inspection, shared with the existing managed host transport (#4260). */
    RESTART_STATUS: 'managed:restart-status',
    /** Managed plugins (#6004 Phase 1): list, inspect, discover, preview import, import independent copy, and live projection/budget preview. */
    LIST_PLUGIN_HOOKS: 'managed:list-plugin-hooks',
    PLUGIN_HOOK_ACTION: 'managed:plugin-hook-action',
    LIST_PLUGIN_MCP_GOVERNANCE: 'managed:list-plugin-mcp-governance',
    PROPOSE_PLUGIN_MCP: 'managed:propose-plugin-mcp',
    REVIEW_PLUGIN_MCP: 'managed:review-plugin-mcp',
    REVOKE_PLUGIN_MCP: 'managed:revoke-plugin-mcp',
    LIST_PLUGINS: 'managed:list-plugins',
    INSPECT_PLUGIN: 'managed:inspect-plugin',
    DISCOVER_PLUGINS: 'managed:discover-plugins',
    PREVIEW_PLUGIN_IMPORT: 'managed:preview-plugin-import',
    IMPORT_PLUGIN: 'managed:import-plugin',
    PREVIEW_PLUGIN_IMPACT: 'managed:preview-plugin-impact',
    COMMIT_PLUGIN_IMPACT: 'managed:commit-plugin-impact',
    FORK_PLUGIN: 'managed:fork-plugin',
    PREVIEW_SETUP: 'managed:preview-setup',
  },
  /** The project's legacy agent defaults (#3245): read-only, imported as parts or copied into a plain agent when asked. */
  LEGACY_DEFAULTS: {
    DESCRIBE: 'legacy-defaults:describe',
    PREVIEW_IMPORT: 'legacy-defaults:preview-import',
    IMPORT: 'legacy-defaults:import',
    PREVIEW_COPY: 'legacy-defaults:preview-copy',
    COPY: 'legacy-defaults:copy',
    PREVIEW_COPY_NEW: 'legacy-defaults:preview-copy-new',
  },
  PTY: {
    SPAWN_SHELL: 'pty:spawn-shell',
    WRITE: 'pty:write',
    WRITE_BINARY: 'pty:write-binary',
    RESIZE: 'pty:resize',
    KILL: 'pty:kill',
    GET_BUFFER: 'pty:get-buffer',
    GET_BUFFER_SNAPSHOT: 'pty:get-buffer-snapshot',
    IS_SHELL_BUSY: 'pty:is-shell-busy',
    DATA: 'pty:data',
    EXIT: 'pty:exit',
    /** Main → Renderer: the PTY's size changed (agentId, cols, rows). */
    RESIZED: 'pty:resized',
  },
  PROJECT: {
    LIST: 'project:list',
    ADD: 'project:add',
    REMOVE: 'project:remove',
    PICK_DIR: 'project:pick-dir',
    CHECK_GIT: 'project:check-git',
    /** Each project's git remote as a key, for suggesting links across machines (#3066). */
    REPO_KEYS: 'project:repo-keys',
    GIT_INIT: 'project:git-init',
    UPDATE: 'project:update',
    PICK_ICON: 'project:pick-icon',
    REORDER: 'project:reorder',
    READ_ICON: 'project:read-icon',
    PICK_IMAGE: 'project:pick-image',
    SAVE_CROPPED_ICON: 'project:save-cropped-icon',
    LIST_CLUBHOUSE_FILES: 'project:list-clubhouse-files',
    RESET_PROJECT: 'project:reset-project',
    READ_LAUNCH_WRAPPER: 'project:read-launch-wrapper',
    WRITE_LAUNCH_WRAPPER: 'project:write-launch-wrapper',
    READ_MCP_CATALOG: 'project:read-mcp-catalog',
    WRITE_MCP_CATALOG: 'project:write-mcp-catalog',
    READ_DEFAULT_MCPS: 'project:read-default-mcps',
    WRITE_DEFAULT_MCPS: 'project:write-default-mcps',
    READ_WRAPPER_CATALOG_SNAPSHOT: 'project:read-wrapper-catalog-snapshot',
    WRITE_WRAPPER_CATALOG_SNAPSHOT: 'project:write-wrapper-catalog-snapshot',
    /** Pins, inactive marks, activity and the idle window, kept by main (#2458). */
    STATE_HYDRATE: 'project:state-hydrate',
    STATE_APPLY: 'project:state-apply',
    /** main → renderer: the state after a change from any window or a phone. */
    STATE_CHANGED: 'project:state-changed',
    /** main → renderer: the project list was written; windows re-read how projects look (#2597). */
    CHANGED: 'project:changed',
    IMPORT_LIST: 'project:import-list',
    IMPORT_CANCEL: 'project:import-cancel',
    IMPORT_RETIRE_REVIEW: 'project:import-retire-review',
    IMPORT_RETIRE: 'project:import-retire',
    /** Main → renderer: a repository import here may read differently, a burst at a time (#5470). */
    IMPORTS_CHANGED: 'project:imports-changed',
    LINKS_HYDRATE: 'project:links-hydrate',
    LINKS_APPLY: 'project:links-apply',
    LINKS_CHANGED: 'project:links-changed',
    GET_HANDOFF_TRANSFER_BOUNDS: 'project:get-handoff-transfer-bounds',
    SET_HANDOFF_TRANSFER_BOUNDS: 'project:set-handoff-transfer-bounds',
    GET_HANDOFF_SECRET_SETTINGS: 'project:get-handoff-secret-settings',
    SET_HANDOFF_SECRET_SETTINGS: 'project:set-handoff-secret-settings',
    PICK_HANDOFF_ARTIFACT: 'project:pick-handoff-artifact',
    LIST_HANDOFF_ARTIFACT_OFFERS: 'project:list-handoff-artifact-offers',
    SAVE_HANDOFF_ARTIFACT: 'project:save-handoff-artifact',
    PREVIEW_HANDOFF_ARTIFACT: 'project:preview-handoff-artifact',
  },
  AGENT: {
    READ_CLI_CONFIG_SCOPES: 'agent:read-cli-config-scopes',
    CREATE_DURABLE: 'agent:create-durable',
    DURABLE_CREATION_EVENT: 'agent:durable-creation-event',
    LIST_DURABLE: 'agent:list-durable',
    GET_RUNNING_STATUSES: 'agent:get-running-statuses',
    DELETE_DURABLE: 'agent:delete-durable',
    READ_INSTRUCTIONS: 'agent:read-instructions',
    SAVE_INSTRUCTIONS: 'agent:save-instructions',
    READ_MCP_CONFIG: 'agent:read-mcp-config',
    LIST_SKILLS: 'agent:list-skills',
    HOOK_EVENT: 'agent:hook-event',
    GET_WORKTREE_STATUS: 'agent:get-worktree-status',
    /** Delete a durable agent in a mode, settling its helpers first (#3182). */
    DELETE_AGENT: 'agent:delete-agent',
    LIST_HELPERS: 'agent:list-helpers',
    RESOLVE_HELPERS_FOR_DELETE: 'agent:resolve-helpers-for-delete',
    /** Main → renderer (#2229): a helper dispose the user has to decide (control "ask-everything"). */
    HELPER_DISPOSE_REQUEST: 'agent:helper-dispose-request',
    /** A dispose request was answered elsewhere (a paired phone); the main window drops it. */
    HELPER_DISPOSE_REQUEST_CLOSED: 'agent:helper-dispose-request-closed',
    GET_DISPOSE_CHECKS: 'agent:get-dispose-checks',
    DISPOSE_HELPER: 'agent:dispose-helper',
    REMOVE_DISPOSED: 'agent:remove-disposed',
    REMOVE_DISPOSED_MANY: 'agent:remove-disposed-many',
    REPORT_DISPOSE_DECISION: 'agent:report-dispose-decision',
    /** Main → renderer: a project's agents.json changed (parent links, creation, disposal, handoff). Payload: the project path. */
    CONFIGS_CHANGED: 'agent:configs-changed',
    /** Main → renderer: a paired computer set or removed an agent's icon. A set keeps the file name, so windows re-read the image. Payload: the agent id. */
    ICON_CHANGED: 'agent:icon-changed',
    /** Main → renderer (#2234): a helper start waiting on the user's approval. */
    HELPER_START_REQUEST: 'agent:helper-start-request',
    /** Main → renderer (#2234): start requests that were answered, expired or dropped. */
    HELPER_START_REQUESTS_CLOSED: 'agent:helper-start-requests-closed',
    LIST_HELPER_START_REQUESTS: 'agent:list-helper-start-requests',
    APPROVE_HELPER_START: 'agent:approve-helper-start',
    DECLINE_HELPER_START: 'agent:decline-helper-start',
    GET_ORCHESTRATION_POLICY: 'agent:get-orchestration-policy',
    SET_ORCHESTRATION_POLICY: 'agent:set-orchestration-policy',
    TURN_OFF_ORCHESTRATION: 'agent:turn-off-orchestration',
    RESOLVE_HELPER_ACCESS: 'agent:resolve-helper-access',
    RENAME_DURABLE: 'agent:rename-durable',
    UPDATE_DURABLE: 'agent:update-durable',
    READ_QUICK_SUMMARY: 'agent:read-quick-summary',
    /** Finished quick agents ("Finished, waiting on you"), kept by main (#2467). */
    FINISHED_QUICK_HYDRATE: 'agent:finished-quick-hydrate',
    FINISHED_QUICK_APPLY: 'agent:finished-quick-apply',
    /** main → renderer: the lists after a change from any window or a phone. */
    FINISHED_QUICK_CHANGED: 'agent:finished-quick-changed',
    GET_DURABLE_CONFIG: 'agent:get-durable-config',
    /** Clubhouse permissions (#2971). */
    GET_GRANTS: 'agent:get-grants',
    GET_GRANT_TOOLS: 'agent:get-grant-tools',
    SET_GRANT: 'agent:set-grant',
    RESET_GRANTS: 'agent:reset-grants',
    UNDO_GRANT_CHANGE: 'agent:undo-grant-change',
    /** Main → renderer (#2970): a Clubhouse permission request waiting on the user. */
    GRANT_REQUEST: 'agent:grant-request',
    /** Main → renderer (#2970): permission requests that were answered, expired or dropped. */
    GRANT_REQUESTS_CLOSED: 'agent:grant-requests-closed',
    LIST_GRANT_REQUESTS: 'agent:list-grant-requests',
    ANSWER_GRANT_REQUEST: 'agent:answer-grant-request',
    UPDATE_DURABLE_CONFIG: 'agent:update-durable-config',
    SPAWN_AGENT: 'agent:spawn-agent',
    SWITCH_RUNTIME: 'agent:switch-runtime',
    KILL_AGENT: 'agent:kill-agent',
    AGENT_WAKING: 'agent:agent-waking',
    AGENT_AWOKE: 'agent:agent-awoke',
    AGENT_WAKE_FAILED: 'agent:agent-wake-failed',
    AGENT_MATERIALIZATION_FAILED: 'agent:agent-materialization-failed',
    AGENT_SLEEPING: 'agent:agent-sleeping',
    /** (agentId, AgentSleepInfo): why an agent just went to sleep (#2104). */
    AGENT_SLEEP_REASON: 'agent:agent-sleep-reason',
    GET_MODEL_OPTIONS: 'agent:get-model-options',
    GET_CONTEXT_WINDOW_OPTIONS: 'agent:get-context-window-options',
    CHECK_ORCHESTRATOR: 'agent:check-orchestrator',
    GET_ORCHESTRATORS: 'agent:get-orchestrators',
    GET_SUMMARY_INSTRUCTION: 'agent:get-summary-instruction',
    READ_TRANSCRIPT: 'agent:read-transcript',
    GET_TRANSCRIPT_INFO: 'agent:get-transcript-info',
    READ_TRANSCRIPT_PAGE: 'agent:read-transcript-page',
    READ_TRANSCRIPT_FROM: 'agent:read-transcript-from',
    REORDER_DURABLE: 'agent:reorder-durable',
    PICK_ICON: 'agent:pick-icon',
    SAVE_ICON: 'agent:save-icon',
    READ_ICON: 'agent:read-icon',
    REMOVE_ICON: 'agent:remove-icon',
    READ_PERMISSIONS: 'agent:read-permissions',
    SAVE_PERMISSIONS: 'agent:save-permissions',
    READ_SKILL_CONTENT: 'agent:read-skill-content',
    WRITE_SKILL_CONTENT: 'agent:write-skill-content',
    DELETE_SKILL: 'agent:delete-skill',
    READ_CODEX_MCP_VALUES: 'agent:read-codex-mcp-values',
    SAVE_CODEX_MCP_VALUES: 'agent:save-codex-mcp-values',
    READ_MCP_RAW_JSON: 'agent:read-mcp-raw-json',
    GET_MCP_SHADOW_WARNING: 'agent:get-mcp-shadow-warning',
    WRITE_MCP_RAW_JSON: 'agent:write-mcp-raw-json',
    READ_PROJECT_AGENT_DEFAULTS: 'agent:read-project-agent-defaults',
    SAVE_PROJECT_USER_DEFAULTS: 'agent:save-project-user-defaults',
    UPDATE_PLUGIN_AGENT_DEFAULTS: 'agent:update-plugin-agent-defaults',
    /** A plugin's instructions and MCP servers as Managed Agent parts (#3245). */
    SET_PLUGIN_MANAGED_PARTS: 'agent:set-plugin-managed-parts',
    READ_PLUGIN_MANAGED_PARTS: 'agent:read-plugin-managed-parts',
    // Project source skills and agent templates: only the plugin agentConfig API's inject and remove (#2901).
    WRITE_SOURCE_SKILL_CONTENT: 'agent:write-source-skill-content',
    DELETE_SOURCE_SKILL: 'agent:delete-source-skill',
    WRITE_SOURCE_AGENT_TEMPLATE_CONTENT: 'agent:write-source-agent-template-content',
    DELETE_SOURCE_AGENT_TEMPLATE: 'agent:delete-source-agent-template',
    GET_PROJECT_CONFIG_BREAKDOWN: 'agent:get-project-config-breakdown',
    REMOVE_PLUGIN_INJECTION_ITEM: 'agent:remove-plugin-injection-item',
    LIST_SESSIONS: 'agent:list-sessions',
    UPDATE_SESSION_NAME: 'agent:update-session-name',
    READ_SESSION_TRANSCRIPT: 'agent:read-session-transcript',
    GET_SESSION_SUMMARY: 'agent:get-session-summary',
    // Backup & recovery
    GET_BACKUP_INFO: 'agent:get-backup-info',
    RESTORE_FROM_BACKUP: 'agent:restore-from-backup',
    // Durable (PTY) agent permission queue — the desktop-local approve/deny
    // path. Without these, a durable agent's permission request can only be
    // answered by a connected Annex/iOS client (issue #1553).
    LIST_PENDING_PERMISSIONS: 'agent:list-pending-permissions', // Renderer → Main
    RESOLVE_PENDING_PERMISSION: 'agent:resolve-pending-permission', // Renderer → Main
    PERMISSION_PENDING: 'agent:permission-pending',            // Main → Renderer
    PERMISSION_SETTLED: 'agent:permission-settled',            // Main → Renderer
    LIST_RECOVERED_PATCHES: 'agent:list-recovered-patches',
    READ_RECOVERED_PATCH: 'agent:read-recovered-patch',
    SAVE_RECOVERED_PATCH: 'agent:save-recovered-patch',
    PREVIEW_DELETE_PATCH_EXPORT: 'agent:preview-delete-patch-export',
  },
  CHAT: {
    EVENT: 'chat:event',                                       // Main → Renderer
    VIEW_MOUNT: 'chat:view-mount',
    VIEW_TERMINAL: 'chat:view-terminal',
    READ_TRANSCRIPT: 'chat:read-transcript',
    LIST_SESSIONS: 'chat:list-sessions',
    SEND_MESSAGE: 'chat:send-message',
    STAGE_ATTACHMENT: 'chat:stage-attachment',
    /** Rich chat content: a stored image's bytes by media reference. */
    READ_MEDIA: 'chat:read-media',
    /** Rich chat content: copy or reveal a stored image. */
    MEDIA_ACTION: 'chat:media-action',
    /** Rich chat content: load a remote image the user clicked. */
    FETCH_REMOTE_IMAGE: 'chat:fetch-remote-image',
    /** Rich chat content: which mentioned paths are files in the agent's folders. */
    STAT_PATHS: 'chat:stat-paths',
    /** Rich chat content: a file chip's preview. */
    READ_FILE_PREVIEW: 'chat:read-file-preview',
    /** Rich chat content: reveal a file chip's file, or resolve it for Files. */
    FILE_ACTION: 'chat:file-action',
    /** Rich chat content: store a local image named in agent markdown, by its path (#2422). */
    IMPORT_LOCAL_IMAGE: 'chat:import-local-image',
    INTERRUPT: 'chat:interrupt',
    /** Drop queued messages by id (all when no ids), so they're never delivered. */
    REMOVE_QUEUED: 'chat:remove-queued',
    RESPOND_PERMISSION: 'chat:respond-permission',
    ANSWER_QUESTION: 'chat:answer-question',
    SET_LEVEL: 'chat:set-level',
    SET_MODEL: 'chat:set-model',
    SET_EFFORT: 'chat:set-effort',
    GET_RUNTIME_SETTINGS: 'chat:get-runtime-settings',
    SAVE_RUNTIME_SETTINGS: 'chat:save-runtime-settings',
    GET_AGENT_RUNTIME: 'chat:get-agent-runtime',
    GET_PENDING_ASKS: 'chat:get-pending-asks',
    RETRY_HANDSHAKE: 'chat:retry-handshake',
    LIST_CHECKPOINTS: 'chat:list-checkpoints',
    GET_CHANGES: 'chat:get-changes',
    REVERT_TURN: 'chat:revert-turn',
    UNDO_REVERT: 'chat:undo-revert',
    /** Main → Renderer: an agent didn't get the chat it asked for (driver or terminal fallback). */
    RUNTIME_NOTICE: 'chat:runtime-notice',
  },
  FILE: {
    READ_TREE: 'file:read-tree',
    READ: 'file:read',
    READ_BINARY: 'file:read-binary',
    PREVIEW: 'file:preview',
    WRITE: 'file:write',
    SHOW_IN_FOLDER: 'file:show-in-folder',
    MKDIR: 'file:mkdir',
    DELETE: 'file:delete',
    TRASH: 'file:trash',
    RENAME: 'file:rename',
    COPY: 'file:copy',
    STAT: 'file:stat',
    WATCH_START: 'file:watch-start',
    WATCH_STOP: 'file:watch-stop',
    WATCH_EVENT: 'file:watch-event',
    SEARCH: 'file:search',
    OPEN_IN_EDITOR: 'file:open-in-editor',
  },
  GIT: {
    INFO: 'git:info',
    CHECKOUT: 'git:checkout',
    STAGE: 'git:stage',
    UNSTAGE: 'git:unstage',
    STAGE_ALL: 'git:stage-all',
    UNSTAGE_ALL: 'git:unstage-all',
    DISCARD: 'git:discard',
    COMMIT: 'git:commit',
    PUSH: 'git:push',
    PULL: 'git:pull',
    DIFF: 'git:diff',
    STASH: 'git:stash',
    STASH_POP: 'git:stash-pop',
    LIST_WORKTREES: 'git:list-worktrees',
    LOG: 'git:log',
    SHOW_COMMIT: 'git:show-commit',
    COMMIT_DIFF: 'git:commit-diff',
    HEAD_SHA: 'git:head-sha',
    DIFF_NUMSTAT: 'git:diff-numstat',
    BRANCH_CHANGES: 'git:branch-changes',
    BRANCH_FILE_PATCH: 'git:branch-file-patch',
    BRANCH_LOG: 'git:branch-log',
    PULL_REQUEST_INFO: 'git:pull-request-info',
    PUSH_BRANCH: 'git:push-branch',
    OPEN_PULL_REQUEST: 'git:open-pull-request',
    /** "owner/repo" of a directory's GitHub remote, or null (#2351). */
    GITHUB_REPO: 'git:github-repo',
    /** Details of a GitHub pull request, issue or commit, looked up through gh (#2351). */
    GITHUB_REF: 'git:github-ref',
  },
  APP: {
    OPEN_EXTERNAL_URL: 'app:open-external-url',
    OPEN_SETTINGS: 'app:open-settings',
    OPEN_ABOUT: 'app:open-about',

    GET_NOTIFICATION_SETTINGS: 'app:get-notification-settings',
    SAVE_NOTIFICATION_SETTINGS: 'app:save-notification-settings',
    SEND_NOTIFICATION: 'app:send-notification',
    CLOSE_NOTIFICATION: 'app:close-notification',
    NOTIFICATION_CLICKED: 'app:notification-clicked',
    /** Main→renderer: an agent deliberately requested the user's attention via notify_user. */
    AGENT_ATTENTION: 'app:agent-attention',
    NOTICE: 'app:notice',
    TAKE_PENDING_NOTICES: 'app:take-pending-notices',
    GET_THEME: 'app:get-theme',
    SAVE_THEME: 'app:save-theme',
    THEME_CHANGED: 'app:theme-changed',
    SYNC_PLUGIN_THEMES: 'app:sync-plugin-themes',
    SYNC_ACTIVE_THEME: 'app:sync-active-theme',
    UPDATE_TITLE_BAR_OVERLAY: 'app:update-title-bar-overlay',
    GET_ORCHESTRATOR_SETTINGS: 'app:get-orchestrator-settings',
    SAVE_ORCHESTRATOR_SETTINGS: 'app:save-orchestrator-settings',
    SET_ORCHESTRATOR_HOOK_SERVER: 'app:set-orchestrator-hook-server',
    GET_VERSION: 'app:get-version',
    IS_PREVIEW_ELIGIBLE: 'app:is-preview-eligible',
    /** The one-time notice that provider profiles were removed (#2749); null once shown or when there were none. */
    /** Renderer→main: true once after main reloaded this window because its renderer process died (#4507). */
    GET_ARCH_INFO: 'app:get-arch-info',
    GET_CLI_INSTALL_STATUS: 'app:get-cli-install-status',
    INSTALL_CLI: 'app:install-cli',
    UNINSTALL_CLI: 'app:uninstall-cli',
    GET_HEADLESS_SETTINGS: 'app:get-headless-settings',
    SAVE_HEADLESS_SETTINGS: 'app:save-headless-settings',
    GET_DEFAULT_ACCESS: 'app:get-default-access',
    SET_DEFAULT_ACCESS: 'app:set-default-access',
    GET_ORCHESTRATION_SETTINGS: 'app:get-orchestration-settings',
    SAVE_ORCHESTRATION_SETTINGS: 'app:save-orchestration-settings',
    ORCHESTRATION_SETTINGS_CHANGED: 'app:orchestration-settings-changed',
    GET_HELPER_ROUTING: 'app:get-helper-routing',
    UPDATE_HELPER_ROUTING: 'app:update-helper-routing',
    /** Settings › Usage: plan limits and local usage totals (docs/usage-attribution.md). */
    GET_USAGE_SUMMARY: 'app:get-usage-summary',
    SET_DOCK_BADGE: 'app:set-dock-badge',
    GET_BADGE_SETTINGS: 'app:get-badge-settings',
    SAVE_BADGE_SETTINGS: 'app:save-badge-settings',
    /** The welcome tour's own saved state (#2814), welcome-tour.json. */
    GET_WELCOME_TOUR: 'app:get-welcome-tour',
    SAVE_WELCOME_TOUR: 'app:save-welcome-tour',
    GET_UPDATE_SETTINGS: 'app:get-update-settings',
    SAVE_UPDATE_SETTINGS: 'app:save-update-settings',
    CHECK_FOR_UPDATES: 'app:check-for-updates',
    GET_UPDATE_STATUS: 'app:get-update-status',
    APPLY_UPDATE: 'app:apply-update',
    UPDATE_STATUS_CHANGED: 'app:update-status-changed',
    GET_APP_UPDATE_REQUEST: 'app:get-update-request',
    CANCEL_APP_UPDATE_REQUEST: 'app:cancel-update-request',
    APP_UPDATE_REQUEST_CHANGED: 'app:update-request-changed',
    GET_PENDING_RELEASE_NOTES: 'app:get-pending-release-notes',
    CLEAR_PENDING_RELEASE_NOTES: 'app:clear-pending-release-notes',
    GET_VERSION_HISTORY: 'app:get-version-history',
    CONTENT_CONTEXT_MENU: 'app:content-context-menu',
    READ_CLIPBOARD_TEXT: 'app:read-clipboard-text',
    READ_CLIPBOARD_IMAGE: 'app:read-clipboard-image',
    GET_SOUND_SETTINGS: 'app:get-sound-settings',
    SAVE_SOUND_SETTINGS: 'app:save-sound-settings',
    GET_SESSION_SETTINGS: 'app:get-session-settings',
    SAVE_SESSION_SETTINGS: 'app:save-session-settings',
    RESTART: 'app:restart',
    GET_EXPERIMENTAL_SETTINGS: 'app:get-experimental-settings',
    IS_EXPERIMENTAL_SETTINGS_UNREADABLE: 'app:is-experimental-settings-unreadable',
    IS_CHAT_TIP_READ_UNCERTAIN: 'app:is-chat-tip-read-uncertain',
    SAVE_EXPERIMENTAL_SETTINGS: 'app:save-experimental-settings',
    // Session resume on update
    GET_PENDING_RESUMES: 'app:get-pending-resumes',
    GET_LIVE_AGENTS_FOR_UPDATE: 'app:get-live-agents-for-update',
    RESOLVE_WORKING_AGENT: 'app:resolve-working-agent',
    CONFIRM_UPDATE_RESTART: 'app:confirm-update-restart',
    /** Dev-only: simulate update restart to test session resume flow */
    DEV_SIMULATE_UPDATE_RESTART: 'app:dev-simulate-update-restart',
    // Custom protocol handler (clubhouse://)
    /** main → renderer: a protocol link was activated while the app was running */
    PROTOCOL_ACTION: 'app:protocol-action',
    /** renderer → main: pull any protocol action queued before the renderer was ready */
    GET_PENDING_PROTOCOL_ACTION: 'app:get-pending-protocol-action',
  },
  PLUGIN: {
    DISCOVER_COMMUNITY: 'plugin:discover-community',
    STORAGE_READ: 'plugin:storage-read',
    STORAGE_WRITE: 'plugin:storage-write',
    STORAGE_DELETE: 'plugin:storage-delete',
    STORAGE_LIST: 'plugin:storage-list',
    STARTUP_MARKER_WRITE: 'plugin:startup-marker-write',
    STARTUP_MARKER_CLEAR: 'plugin:startup-marker-clear',
    SAFE_MODE_ACTIVE: 'plugin:safe-mode-active',
    MKDIR: 'plugin:mkdir',
    UNINSTALL: 'plugin:uninstall',
    LOAD_MODULE_SOURCE: 'plugin:load-module-source',
    REFRESH_MANIFEST_FROM_DISK: 'plugin:refresh-manifest-from-disk',
    CLEANUP_PROJECT_INJECTIONS: 'plugin:cleanup-project-injections',
    LIST_PROJECT_INJECTIONS: 'plugin:list-project-injections',
    LIST_ORPHANED_PLUGIN_IDS: 'plugin:list-orphaned-plugin-ids',
    /** Main to windows: a paired computer saved a plugin directory setting, which windows hold in memory. */
    SETTING_SYNCED: 'plugin:setting-synced',
    /** Main to trusted host window: forwarded `broker-host` request with main-authenticated pluginId (#4939). */
    BROKER_HOST_REQUEST: 'plugin:broker-host-request',
    /** Trusted host window to main: reply to a forwarded `broker-host` request (#4939, dormant in step 3). */
    BROKER_HOST_REPLY: 'plugin:broker-host-reply',
    /** Trusted host window to main: prepare an isolated plugin runtime activation and mint its broker port (#4939 step 4, dormant). */
    ISOLATED_ACTIVATE: 'plugin:isolated-activate',
    /** Trusted host window to main: tear down an isolated plugin runtime activation and revoke its port (#4939 step 4, dormant). */
    ISOLATED_DEACTIVATE: 'plugin:isolated-deactivate',
    /** Main to trusted host window: watchdog retired an isolated plugin runtime (#4939 step 4, dormant). */
    ISOLATED_RETIRED: 'plugin:isolated-retired',
    /** Trusted host window to main: mirror a plugin's pending-approval state to PluginBroker (#4939 step 4). */
    SET_PENDING_APPROVAL: 'plugin:set-pending-approval',
  },
  LOG: {
    GET_LOG_SETTINGS: 'log:get-settings',
    SAVE_LOG_SETTINGS: 'log:save-settings',
    GET_LOG_NAMESPACES: 'log:get-namespaces',
    GET_LOG_PATH: 'log:get-path',
  },
  PROCESS: {
    EXEC: 'process:exec',
  },
  WINDOW: {
    CREATE_POPOUT: 'window:create-popout',
    CLOSE_POPOUT: 'window:close-popout',
    LIST_POPOUTS: 'window:list-popouts',
    FOCUS_MAIN: 'window:focus-main',
    NAVIGATE_TO_AGENT: 'window:navigate-to-agent',
    GET_AGENT_STATE: 'window:get-agent-state',
    REQUEST_AGENT_STATE: 'window:request-agent-state',
    AGENT_STATE_RESPONSE: 'window:agent-state-response',
    AGENT_STATE_CHANGED: 'window:agent-state-changed',
    SET_TITLE: 'window:set-title',
    // Canvas state sync
    GET_CANVAS_STATE: 'window:get-canvas-state',
    REQUEST_CANVAS_STATE: 'window:request-canvas-state',
    CANVAS_STATE_RESPONSE: 'window:canvas-state-response',
    CANVAS_STATE_CHANGED: 'window:canvas-state-changed',
    CANVAS_MUTATION: 'window:canvas-mutation',
    REQUEST_CANVAS_MUTATION: 'window:request-canvas-mutation',
    // Popout → main: ask the main window to reload durable agents for a project.
    // Used after a popout creates a durable agent so the main window's agent
    // store catches up (otherwise its broadcast would overwrite the popout).
    REQUEST_DURABLE_RELOAD: 'window:request-durable-reload',
    // Popout lifecycle
    FOCUS_POPOUT: 'window:focus-popout',
    REVEAL_CANVAS_POPOUT: 'window:reveal-canvas-popout',
    REQUEST_CANVAS_POPOUT_REVEAL: 'window:request-canvas-popout-reveal',
    CANVAS_POPOUT_REVEALED: 'window:canvas-popout-revealed',
    CANCEL_CANVAS_POPOUT_REVEAL: 'window:cancel-canvas-popout-reveal',
    POPOUTS_CHANGED: 'window:popouts-changed',
  },
  MARKETPLACE: {
    HOST_READY: 'marketplace:host-ready',
    HOST_CLAIM: 'marketplace:host-claim',
    HOST_REFRESH_MANIFEST: 'marketplace:host-refresh-manifest',
    HOST_TASK: 'marketplace:host-task',
    HOST_REPLY: 'marketplace:host-reply',
    FETCH_REGISTRY: 'marketplace:fetch-registry',
    INSTALL_PLUGIN: 'marketplace:install-plugin',
    CHECK_PLUGIN_UPDATES: 'marketplace:check-plugin-updates',
    UPDATE_PLUGIN: 'marketplace:update-plugin',
    PLUGIN_UPDATES_CHANGED: 'marketplace:plugin-updates-changed',
    LIST_CUSTOM: 'marketplace:list-custom',
    ADD_CUSTOM: 'marketplace:add-custom',
    REMOVE_CUSTOM: 'marketplace:remove-custom',
    TOGGLE_CUSTOM: 'marketplace:toggle-custom',
    FETCH_CUSTOM_REGISTRIES: 'marketplace:fetch-custom-registries',
    GET_SETTINGS: 'marketplace:get-settings',
    SAVE_SETTINGS: 'marketplace:save-settings',
  },
  ANNEX: {
    GET_SETTINGS: 'annex:get-settings',
    SAVE_SETTINGS: 'annex:save-settings',
    GET_STATUS: 'annex:get-status',
    REGENERATE_PIN: 'annex:regenerate-pin',
    STATUS_CHANGED: 'annex:status-changed',
    AGENT_SPAWNED: 'annex:agent-spawned',
    /** A phone changed a durable agent's settings (#2452). */
    AGENT_UPDATED: 'annex:agent-updated',
    LIST_PEERS: 'annex:list-peers',
    REMOVE_PEER: 'annex:remove-peer',
    REMOVE_ALL_PEERS: 'annex:remove-all-peers',
    UNLOCK_PAIRING: 'annex:unlock-pairing',
    PEERS_CHANGED: 'annex:peers-changed',
    LIST_DEVICES: 'annex:list-devices',
    REMOVE_DEVICE: 'annex:remove-device',
    DEVICES_CHANGED: 'annex:devices-changed',
    LIST_NETWORK_MEMBERS: 'annex:list-network-members',
    RENAME_DEVICE: 'annex:rename-device',
    LOCK_STATE_CHANGED: 'annex:lock-state-changed',
    NOTIFY_PAUSE: 'annex:notify-pause',
    DISCONNECT_CONTROLLER: 'annex:disconnect-controller',
    DISABLE_AND_DISCONNECT: 'annex:disable-and-disconnect',
    PURGE_SERVER_CONFIG: 'annex:purge-server-config',
    READ_DIAGNOSTIC_STATUS: 'annex:read-diagnostic-status',
    READ_PEER_DIAGNOSTIC_STATUS: 'annex:read-peer-diagnostic-status',
  },
  ANNEX_CLIENT: {
    UPDATE_RECOVERY: 'annex-client:update-recovery',
    MARKETPLACE: 'annex-client:marketplace',
    GET_APP_SETTINGS: 'annex-client:get-app-settings',
    GET_OTHER_APP_PREFERENCES: 'annex-client:get-other-app-preferences',
    GET_NOTIFICATION_SETTINGS: 'annex-client:get-notification-settings',
    GET_MANAGED_LIBRARY: 'annex-client:get-managed-library',
    GET_AGENT_APP_DEFAULTS: 'annex-client:get-agent-app-defaults',
    PATCH_APP_SETTINGS: 'annex-client:patch-app-settings',
    GET_SATELLITES: 'annex-client:get-satellites',
    CONNECT: 'annex-client:connect',
    DISCONNECT: 'annex-client:disconnect',
    RETRY: 'annex-client:retry',
    SCAN: 'annex-client:scan',
    SATELLITES_CHANGED: 'annex-client:satellites-changed',
    SATELLITE_EVENT: 'annex-client:satellite-event',
    GET_DISCOVERED: 'annex-client:get-discovered',
    PAIR_WITH: 'annex-client:pair-with',
    PROBE_SERVICE: 'annex-client:probe-service',
    PAIR_WITH_LINK: 'annex-client:pair-with-link',
    PAIR_WITH_ENDPOINT: 'annex-client:pair-with-endpoint',
    DISCOVERED_CHANGED: 'annex-client:discovered-changed',
    PTY_INPUT: 'annex-client:pty-input',
    PTY_INPUT_BINARY: 'annex-client:pty-input-binary',
    PTY_RESIZE: 'annex-client:pty-resize',
    AGENT_SPAWN: 'annex-client:agent-spawn',
    AGENT_KILL: 'annex-client:agent-kill',
    AGENT_WAKE: 'annex-client:agent-wake',
    PTY_GET_BUFFER: 'annex-client:pty-get-buffer',
    PTY_GET_BUFFER_SNAPSHOT: 'annex-client:pty-get-buffer-snapshot',
    PTY_IS_SHELL_BUSY: 'annex-client:pty-is-shell-busy',
    FORGET_SATELLITE: 'annex-client:forget-satellite',
    SET_SATELLITE_HOST: 'annex-client:set-satellite-host',
    FORGET_ALL_SATELLITES: 'annex-client:forget-all-satellites',
    FILE_OPERATION: 'annex-client:file-operation',
    FILE_TREE: 'annex-client:file-tree',
    HUMAN_ACTIONS: 'annex-client:human-actions',
    HUMAN_HELPER_SETTINGS: 'annex-client:human-helper-settings',
    FILE_READ: 'annex-client:file-read',
    PTY_SPAWN_SHELL: 'annex-client:pty-spawn-shell',
    PTY_CLOSE_SHELL: 'annex-client:pty-close-shell',
    CLIPBOARD_IMAGE: 'annex-client:clipboard-image',
    GIT_OPERATION: 'annex-client:git-operation',
    OPERATION_RECEIPT: 'annex-client:operation-receipt',
    CHAT_PAGE: 'annex-client:chat-page',
    AGENT_SETTINGS: 'annex-client:agent-settings',
    AGENT_DETAILS: 'annex-client:agent-details',
    DISPATCHER_DETAILS: 'annex-client:dispatcher-details',
    AGENT_CHANGES: 'annex-client:agent-changes',
    CONTROLLER_CHAT_PAGE: 'annex-client:controller-chat-page',
    CONTROLLER_CHAT_SESSIONS: 'annex-client:controller-chat-sessions',
    PROJECT_MANAGEMENT: 'annex-client:project-management',
    CHAT_COMMAND: 'annex-client:chat-command',
    RUNTIME_INFO: 'annex-client:runtime-info',
    RUNTIME_SWITCH: 'annex-client:runtime-switch',
    MOBILE_READ: 'annex-client:mobile-read',
    CHAT_ANSWER: 'annex-client:chat-answer',
    HELPER_ANSWER: 'annex-client:helper-answer',
    RESPOND_PERMISSION: 'annex-client:respond-permission',
    SESSION_LIST: 'annex-client:session-list',
    SESSION_RESUME: 'annex-client:session-resume',
    SESSION_TRANSCRIPT: 'annex-client:session-transcript',
    SESSION_SUMMARY: 'annex-client:session-summary',
    AGENT_CREATE_DURABLE: 'annex-client:agent-create-durable',
    AGENT_DELETE_DURABLE: 'annex-client:agent-delete-durable',
    AGENT_WORKTREE_STATUS: 'annex-client:agent-worktree-status',
    AGENT_REORDER: 'annex-client:agent-reorder',
    CANVAS_MUTATION: 'annex-client:canvas-mutation',
    GP_GET: 'annex-client:gp-get',
    GP_UPDATE: 'annex-client:gp-update',
    GP_BULLETIN_DIGEST: 'annex-client:gp-bulletin-digest',
    GP_BULLETIN_TOPIC: 'annex-client:gp-bulletin-topic',
    GP_BULLETIN_ALL: 'annex-client:gp-bulletin-all',
    GP_BULLETIN_POST: 'annex-client:gp-bulletin-post',
    /** @deprecated Compatibility shim: posts to the board. */
    GP_SHOULDER_TAP: 'annex-client:gp-shoulder-tap',
    /** @deprecated Polling is retired; returns notices mode. */
    GP_SET_POLLING: 'annex-client:gp-set-polling',
    GP_DELETE_MESSAGE: 'annex-client:gp-delete-message',
    GP_DELETE_TOPIC: 'annex-client:gp-delete-topic',
    GP_SET_TOPIC_PROTECTION: 'annex-client:gp-set-topic-protection',
    GP_INJECT_MESSAGE: 'annex-client:gp-inject-message',
    /** A satellite group project's lead and admin holders and its own grants (#3360). */
    GP_GET_ROLES: 'annex-client:gp-get-roles',
    /** Give an agent lead or admin on a satellite group project (#3360). */
    GP_SET_ROLE: 'annex-client:gp-set-role',
    /** Group-project remote parity membership and cross-host create controls (#4677). */
    GP_ADD_MEMBER: 'annex-client:gp-add-member',
    GP_EXCLUDE_MEMBER: 'annex-client:gp-exclude-member',
    GP_CONFIRM_UNLINKED_MEMBERS: 'annex-client:gp-confirm-unlinked-members',
    GP_SET_AUTOMATIC_MEMBERSHIP: 'annex-client:gp-set-automatic-membership',
    GP_CREATE_HOSTS: 'annex-client:gp-create-hosts',
    GP_CREATE_ON_HOST: 'annex-client:gp-create-on-host',
    HOST_AVAILABILITY: 'annex-client:host-availability',
    AGENT_HELPER_TEMPLATE: 'annex-client:agent-helper-template',
    AGENT_ICON: 'annex-client:agent-icon',
    CHECKPOINT_OPERATION: 'annex-client:checkpoint-operation',
    FOLDER_SETTINGS: 'annex-client:folder-settings',
    STARTUP_STATUS: 'annex-client:startup-status',
    RELATIONSHIP_VIEW: 'annex-client:relationship-view',
    RELATIONSHIP_ADMIT: 'annex-client:relationship-admit',
    RELATIONSHIP_SUBMIT: 'annex-client:relationship-submit',
    RELATIONSHIP_STATUS: 'annex-client:relationship-status',
    PAIRING_RECOVERY: 'annex-client:pairing-recovery',
    TERMINAL_DROP_CAPTURE: 'annex-client:terminal-drop-capture',
    TERMINAL_DROP_BEGIN: 'annex-client:terminal-drop-begin',
    TERMINAL_DROP_CHUNK: 'annex-client:terminal-drop-chunk',
    TERMINAL_DROP_COMMIT: 'annex-client:terminal-drop-commit',
    TERMINAL_DROP_STATUS: 'annex-client:terminal-drop-status',
    HANDOFF_POLICY_READ: 'annex-client:handoff-policy-read',
    HANDOFF_POLICY_SUBMIT: 'annex-client:handoff-policy-submit',
    HANDOFF_POLICY_STATUS: 'annex-client:handoff-policy-status',
    FILE_WATCH_START: 'annex-client:file-watch-start',
    FILE_WATCH_STOP: 'annex-client:file-watch-stop',
    FILE_WATCH_EVENT: 'annex-client:file-watch-event',
    AGENT_INSTRUCTIONS: 'annex-client:agent-instructions',
    DELETE_PATCH_SUPPORT: 'annex-client:delete-patch-support',
    DELETE_PATCH_PREPARE: 'annex-client:delete-patch-prepare',
    DELETE_PATCH_SUBMIT: 'annex-client:delete-patch-submit',
    DELETE_PATCH_STATUS: 'annex-client:delete-patch-status',
    DELETE_PATCH_READ: 'annex-client:delete-patch-read',
    DELETE_PATCH_SAVE: 'annex-client:delete-patch-save',
    AGENT_PROVIDER_SKILLS: 'annex-client:agent-provider-skills',
    MANAGED_HOOKS: 'annex-client:managed-hooks',
    MANAGED_SETUP: 'annex-client:managed-setup',
    MANAGED_PARTS: 'annex-client:managed-parts',
    MANAGED_SKILLS: 'annex-client:managed-skills',
    MANAGED_MCPS: 'annex-client:managed-mcps',
    AGENT_LAUNCH_CATALOG: 'annex-client:agent-launch-catalog',
    MANAGED_TEMPLATES: 'annex-client:managed-templates',
    AGENT_PROVIDER_MCP: 'annex-client:agent-provider-mcp',
    AGENT_PERMISSIONS: 'annex-client:agent-permissions',
    AGENT_LIST_HELPERS: 'annex-client:agent-list-helpers',
    AGENT_DISPOSE_CHECKS: 'annex-client:agent-dispose-checks',
    AGENT_DELETE_HELPERS_PREVIEW: 'annex-client:agent-delete-helpers-preview',
    AGENT_HELPER_ACCESS: 'annex-client:agent-helper-access',
    AGENT_GET_GRANTS: 'annex-client:agent-get-grants',
    AGENT_GET_GRANT_TOOLS: 'annex-client:agent-get-grant-tools',
    AGENT_BACKUP_INFO: 'annex-client:agent-backup-info',
    AGENT_REMOVE_DISPOSED: 'annex-client:agent-remove-disposed',
    AGENT_REMOVE_DISPOSED_MANY: 'annex-client:agent-remove-disposed-many',
    AGENT_TURN_OFF_ORCHESTRATION: 'annex-client:agent-turn-off-orchestration',
    AGENT_UPDATE_SESSION_NAME: 'annex-client:agent-update-session-name',
    AGENT_SET_GRANT: 'annex-client:agent-set-grant',
    AGENT_RESET_GRANTS: 'annex-client:agent-reset-grants',
    AGENT_UNDO_GRANT_CHANGE: 'annex-client:agent-undo-grant-change',
    AGENT_RESTORE_FROM_BACKUP: 'annex-client:agent-restore-from-backup',
    APP_GET_LOGGING_SETTINGS: 'annex-client:app-get-logging-settings',
    APP_SAVE_LOGGING_SETTINGS: 'annex-client:app-save-logging-settings',
    APP_GET_LOGGING_NAMESPACES: 'annex-client:app-get-logging-namespaces',
    APP_GET_THEME: 'annex-client:app-get-theme',
    APP_SAVE_THEME: 'annex-client:app-save-theme',
    APP_GET_ORCHESTRATOR_SETTINGS: 'annex-client:app-get-orchestrator-settings',
    APP_SAVE_ORCHESTRATOR_SETTINGS: 'annex-client:app-save-orchestrator-settings',
    APP_SET_ORCHESTRATOR_HOOK_SERVER: 'annex-client:app-set-orchestrator-hook-server',
    APP_GET_HEADLESS_SETTINGS: 'annex-client:app-get-headless-settings',
    APP_SAVE_HEADLESS_SETTINGS: 'annex-client:app-save-headless-settings',
    APP_GET_DEFAULT_ACCESS: 'annex-client:app-get-default-access',
    APP_SET_DEFAULT_ACCESS: 'annex-client:app-set-default-access',
    APP_GET_ORCHESTRATION_SETTINGS: 'annex-client:app-get-orchestration-settings',
    APP_SAVE_ORCHESTRATION_SETTINGS: 'annex-client:app-save-orchestration-settings',
    APP_GET_SESSION_SETTINGS: 'annex-client:app-get-session-settings',
    APP_SAVE_SESSION_SETTINGS: 'annex-client:app-save-session-settings',
    APP_GET_EXPERIMENTAL_SETTINGS: 'annex-client:app-get-experimental-settings',
    APP_GET_USAGE_SUMMARY: 'annex-client:app-get-usage-summary',
    APP_GET_UPDATE_STATUS: 'annex-client:app-get-update-status',
    APP_GET_FEEDBACK_STATUS: 'annex-client:app-get-feedback-status',
    APP_CONNECT_FEEDBACK: 'annex-client:app-connect-feedback',
    APP_DISCONNECT_FEEDBACK: 'annex-client:app-disconnect-feedback',
    APP_RELEASE_HELD_FEEDBACK: 'annex-client:app-release-held-feedback',
    APP_CLEAR_HELD_FEEDBACK: 'annex-client:app-clear-held-feedback',
    APP_GET_TELEMETRY_STATUS: 'annex-client:app-get-telemetry-status',
    APP_SAVE_TELEMETRY_AZURE: 'annex-client:app-save-telemetry-azure',
    APP_CLEAR_TELEMETRY_AZURE: 'annex-client:app-clear-telemetry-azure',
    APP_SAVE_TELEMETRY_OTLP: 'annex-client:app-save-telemetry-otlp',
    APP_CLEAR_TELEMETRY_OTLP: 'annex-client:app-clear-telemetry-otlp',
    APP_GET_TELEMETRY_BACKFILL_OFFER: 'annex-client:app-get-telemetry-backfill-offer',
    APP_GET_TELEMETRY_BACKFILL_STATUS: 'annex-client:app-get-telemetry-backfill-status',
    APP_START_TELEMETRY_BACKFILL: 'annex-client:app-start-telemetry-backfill',
    APP_CANCEL_TELEMETRY_BACKFILL: 'annex-client:app-cancel-telemetry-backfill',
    APP_DISMISS_TELEMETRY_BACKFILL: 'annex-client:app-dismiss-telemetry-backfill',
    ANNEX_GET_SETTINGS: 'annex-client:annex-get-settings',
    ANNEX_LIST_NETWORK_MEMBERS: 'annex-client:annex-list-network-members',
    ANNEX_RENAME_DEVICE: 'annex-client:annex-rename-device',
    MANAGED_CREATE_PART: 'annex-client:managed-create-part',
    MANAGED_UPDATE_PART: 'annex-client:managed-update-part',
    MANAGED_FORK_PART: 'annex-client:managed-fork-part',
    MANAGED_DELETE_PART: 'annex-client:managed-delete-part',
    MANAGED_RESTORE_PART_REVISION: 'annex-client:managed-restore-part-revision',
    MANAGED_DELETE_TEMPLATE: 'annex-client:managed-delete-template',
    MANAGED_TEMPLATE_FROM_AGENT: 'annex-client:managed-template-from-agent',
    MANAGED_CREATE_AGENT: 'annex-client:managed-create-agent',
    MANAGED_CONVERT_AGENT: 'annex-client:managed-convert-agent',
    MANAGED_UNMANAGE_AGENT: 'annex-client:managed-unmanage-agent',
    MANAGED_APPLY_SETTINGS: 'annex-client:managed-apply-settings',
    MANAGED_SET_CLUBHOUSE_FEATURES: 'annex-client:managed-set-clubhouse-features',
    MANAGED_REMOVE_PERSONA_COPIES: 'annex-client:managed-remove-persona-copies',
    MANAGED_REVIEW_PROJECT_PART: 'annex-client:managed-review-project-part',
    MANAGED_ADD_PROJECT_PART: 'annex-client:managed-add-project-part',
    MANAGED_UPDATE_PROJECT_PART: 'annex-client:managed-update-project-part',
    MANAGED_KEEP_PROJECT_PART: 'annex-client:managed-keep-project-part',
    MANAGED_REVIEW_PROJECT_TEMPLATE: 'annex-client:managed-review-project-template',
    MANAGED_ADD_PROJECT_TEMPLATE: 'annex-client:managed-add-project-template',
    MANAGED_UPDATE_PROJECT_TEMPLATE: 'annex-client:managed-update-project-template',
    MANAGED_KEEP_PROJECT_TEMPLATE: 'annex-client:managed-keep-project-template',
    PROJECT_CLUBHOUSE_FILES: 'annex-client:project-clubhouse-files',
    PROJECT_WRITE_LAUNCH_WRAPPER: 'annex-client:project-write-launch-wrapper',
    PROJECT_WRITE_MCP_CATALOG: 'annex-client:project-write-mcp-catalog',
    PROJECT_WRITE_DEFAULT_MCPS: 'annex-client:project-write-default-mcps',
    PROJECT_LINKS_APPLY: 'annex-client:project-links-apply',
    PROJECT_RESET: 'annex-client:project-reset',
    PROJECT_IMPORT_RETIRE_REVIEW: 'annex-client:project-import-retire-review',
    PROJECT_IMPORT_RETIRE: 'annex-client:project-import-retire',
  },
  GROUP_PROJECT: {
    CREATE: 'group-project:create',
    /** #3547: the computers a group project can be created on, and creating on another one. */
    CREATE_HOSTS: 'group-project:create-hosts',
    CREATE_ON_HOST: 'group-project:create-on-host',
    GET: 'group-project:get',
    LIST: 'group-project:list',
    UPDATE: 'group-project:update',
    DELETE: 'group-project:delete',
    PREVIEW_DELETE: 'group-project:preview-delete',
    SCOPE_OPTIONS: 'group-project:scope-options',
    PREVIEW_SCOPE: 'group-project:preview-scope',
    SET_SCOPE: 'group-project:set-scope',
    DISMISS_REFUSALS: 'group-project:dismiss-refusals',
    /** #3550: changes made on a copy that wait for their host or were lately answered. Read-only, bounded. */
    GET_OPERATIONS: 'group-project:get-operations',
    /** Human main-window only: archive an unknown outcome without replay. */
    DISMISS_UNKNOWN: 'group-project:dismiss-unknown',
    /** Main → renderer: a group project's changes made on a copy moved (its id). */
    OPERATIONS_CHANGED: 'group-project:operations-changed',
    GET_BULLETIN_DIGEST: 'group-project:get-bulletin-digest',
    GET_TOPIC_MESSAGES: 'group-project:get-topic-messages',
    GET_ALL_MESSAGES: 'group-project:get-all-messages',
    CHANGED: 'group-project:changed',
    DELETED: 'group-project:deleted',
    POST_BULLETIN_MESSAGE: 'group-project:post-bulletin-message',
    DELETE_MESSAGE: 'group-project:delete-message',
    DELETE_TOPIC: 'group-project:delete-topic',
    SET_TOPIC_PROTECTION: 'group-project:set-topic-protection',
    GET_RETENTION_CONFIG: 'group-project:get-retention-config',
    SAVE_RETENTION_CONFIG: 'group-project:save-retention-config',
    CLEAR_ALL_MESSAGES: 'group-project:clear-all-messages',
    ESTIMATE_TRIM: 'group-project:estimate-trim',
    /** #3999: human-reviewed trim or clear of a board on the paired computer that holds it. Actions read, review, submit, status. */
    REMOTE_BOARD_RETENTION: 'group-project:remote-board-retention',
    /** #3999: read-only preview of a scope change of a group project on the paired computer that holds it. */
    REMOTE_SCOPE_PREVIEW: 'group-project:remote-scope-preview',
    REMOTE_SCOPE_APPLY: 'group-project:remote-scope-apply',
    REMOTE_DELETE: 'group-project:remote-delete',
    INJECT_MESSAGE: 'group-project:inject-message',
    /** Members, exclusions and the auto-join offer, from the membership record (#3357). */
    LIST_MEMBERS: 'group-project:list-members',
    /** Add an agent (removes its exclusion). */
    ADD_MEMBER: 'group-project:add-member',
    /** Exclude an agent, or drop a helper or quick agent. */
    EXCLUDE_MEMBER: 'group-project:exclude-member',
    /** Accept or dismiss "Include every agent in scope" on a migrated group project. */
    ANSWER_AUTO_JOIN_OFFER: 'group-project:answer-auto-join-offer',
    /** Host-only automatic membership policy change; turning off keeps current members explicitly. */
    SET_AUTOMATIC_MEMBERSHIP: 'group-project:set-automatic-membership',
    /** Host-only removal after reviewing the exact members of unlinked project copies who leave. */
    CONFIRM_UNLINKED_MEMBERS: 'group-project:confirm-unlinked-members',
    /** Who would auto-join with this scope and policy, before applying it. Read-only. */
    PREVIEW_AUTO_JOIN: 'group-project:preview-auto-join',
    /** Which project copies each group project covers through explicit project links. Read-only (#3549). */
    GET_COVERAGE: 'group-project:get-coverage',
    GET_ROSTER: 'group-project:get-roster',
    /** Its own grants and who holds lead and admin (#3360). */
    GET_ROLES: 'group-project:get-roles',
    /** Give an agent lead or admin on it: Allow, Ask first or Off. */
    SET_ROLE: 'group-project:set-role',
    GET_ROLE_OUTCOME: 'group-project:get-role-outcome',
    /** Turn one of its own grants on or off (deliver, wake). */
    SET_OWN_GRANT: 'group-project:set-own-grant',
    /** Main → renderer: a group project's membership changed (its id). */
    MEMBERSHIP_CHANGED: 'group-project:membership-changed',
    /** Main → renderer: boards here changed (their ids, or null for any), a burst at a time (#5470). */
    BULLETIN_CHANGED: 'group-project:bulletin-changed',
    /** Main → renderer: what a roster shows may have changed, here or on its host (ids, or null for any) (#5470). */
    ROSTER_CHANGED: 'group-project:roster-changed',
  },
  MCP_BINDING: {
    GET_BINDINGS: 'mcp-binding:get-bindings',
    LIST_CARD_TARGETS: 'mcp-binding:list-card-targets',
    ADD_CARD_CONNECTION: 'mcp-binding:add-card-connection',
    REMOVE_REMOTE_SOURCE: 'mcp-binding:remove-remote-source',
    BIND: 'mcp-binding:bind',
    UNBIND: 'mcp-binding:unbind',
    BINDINGS_CHANGED: 'mcp-binding:bindings-changed',
    REGISTER_WEBVIEW: 'mcp-binding:register-webview',
    UNREGISTER_WEBVIEW: 'mcp-binding:unregister-webview',
    SET_INSTRUCTIONS: 'mcp-binding:set-instructions',
    GET_CONNECTION_GUIDANCE: 'mcp-binding:get-connection-guidance',
    SAVE_CONNECTION_GUIDANCE: 'mcp-binding:save-connection-guidance',
    PREVIEW_CONNECTION_GUIDANCE: 'mcp-binding:preview-connection-guidance',
    GET_CONNECTION_TOOL_CATALOG: 'mcp-binding:get-connection-tool-catalog',
    SET_DISABLED_TOOLS: 'mcp-binding:set-disabled-tools',
    /** Renderer→main: the agent's Clubhouse MCP connection (AgentMcpConnection | null). */
    GET_AGENT_CONNECTION: 'mcp-binding:get-agent-connection',
    /** Renderer→main: the wires an orchestrator's connection tools made and alone own (#2232). */
    GET_TOOL_CONNECTIONS: 'mcp-binding:get-tool-connections',
    GET_DISPATCHER_LINKS: 'mcp-binding:get-dispatcher-links',
    /** The sources behind an agent's connections (#2744). */
    GET_CONNECTION_SOURCES: 'mcp-binding:get-connection-sources',
    /** Per-direction connection permissions touching an agent (D129, #2972). */
    GET_CONNECTION_GRANTS: 'mcp-binding:get-connection-grants',
    /** Main → renderer: one direction's saved tools changed (D129), so a canvas updates its own copy. */
    CONNECTION_GRANTS_CHANGED: 'mcp-binding:connection-grants-changed',
    /** The user's own link for the other direction of a one-way connection (#2972). */
    MAKE_TWO_WAY: 'mcp-binding:make-two-way',
    /** Connect an agent here with one on another machine, one way or both (#3064). */
    CONNECT_ACROSS_MACHINES: 'mcp-binding:connect-across-machines',
    /** A person turns a connection with an agent on another computer back on after that computer was removed or paired again. */
    REENABLE_ACROSS_MACHINES: 'mcp-binding:reenable-across-machines',
    /** Set the tools turned off on one direction with an agent on another machine (#3064). */
    SET_TOOLS_ACROSS_MACHINES: 'mcp-binding:set-tools-across-machines',
    /** Turn Wake it on or off for one direction between two agents on this computer (#3215). */
    SET_LOCAL_WAKE: 'mcp-binding:set-local-wake',
    /** Remove one source of one connection (#2744). */
    REMOVE_CONNECTION_SOURCE: 'mcp-binding:remove-connection-source',
    /** Main→renderer: the agent id whose connection or tool count changed. */
    AGENT_CONNECTION_CHANGED: 'mcp-binding:agent-connection-changed',
    /** Broadcast when an MCP tool is called — carries source/target/direction for wire animation. */
    TOOL_ACTIVITY: 'mcp-binding:tool-activity',
  },
  CANVAS_CMD: {
    FLUSH_REQUEST: 'canvas-cmd:flush-request',
    FLUSH_RESULT: 'canvas-cmd:flush-result',
    /** Renderer→main: run ELK layout algorithm (async). */
    ELK_LAYOUT: 'canvas-cmd:elk-layout',
    /** Renderer→main: the canvases holding an agent's card, read from disk (CanvasMembership[]). */
    GET_AGENT_CANVASES: 'canvas-cmd:get-agent-canvases',
    GET_TARGET_CANVASES: 'canvas-cmd:get-target-canvases',
    READ_FOR_NAVIGATION: 'canvas-cmd:read-for-navigation',
    RESOLVE_AGENT_TARGET: 'canvas-cmd:resolve-agent-target',
  },
  /** Actions (#2918): workflows that run on a schedule, on events, or once. */
  ACTIONS: {
    LIST: 'actions:list',
    CREATE: 'actions:create',
    UPDATE: 'actions:update',
    SET_ENABLED: 'actions:set-enabled',
    DELETE: 'actions:delete',
    RUN_NOW: 'actions:run-now',
    HISTORY: 'actions:history',
    USAGE: 'actions:usage',
    /** Main → renderer: the actions or a run changed. No payload; the renderer re-lists. */
    CHANGED: 'actions:changed',
    /** Main → renderer: a mechanical failure or an action Clubhouse turned off, for a toast. */
  },
  /** The app-wide Dispatcher agent (#2533). */
  DISPATCHER: {
    GET: 'dispatcher:get',
    WAKE: 'dispatcher:wake',
    SET_ENABLED: 'dispatcher:set-enabled',
    /** Behavior (#3045): light, standard or thorough. Resolves with the DispatcherState. */
    SET_BEHAVIOR: 'dispatcher:set-behavior',
    /** Choose models yourself (#3191): `{ byHand }`, or one job's `{ role, provider?, model?, effort?, contextWindow? }`. Resolves with the DispatcherState. */
    SET_MODELS: 'dispatcher:set-models',
    /** Starts the Dispatcher's conversation over (#3043). Memory is never touched. */
    CLEAR_CHAT: 'dispatcher:clear-chat',
    /** Start fresh (#3240): `'work'` or `'both'` conversations. Memory, agents, connections, Actions and settings stay. Resolves with a StartFreshResult. */
    START_FRESH: 'dispatcher:start-fresh',
    /** Forget everything (#3046): clears its memory and held news only. Resolves with a ForgetEverythingResult. */
    FORGET_EVERYTHING: 'dispatcher:forget-everything',
    /** Every agent that can connect to it, across projects (#3046). Resolves with ConnectableAgent[]. */
    LIST_CONNECTABLE_AGENTS: 'dispatcher:list-connectable-agents',
    /** Personality (#3047): `{ preset, text }`. Resolves with the DispatcherState. */
    SET_PERSONALITY: 'dispatcher:set-personality',
    /** First-run setup (#3047): saves name, look, provider, Behavior and personality. Resolves with the DispatcherState. */
    COMPLETE_SETUP: 'dispatcher:complete-setup',
    /** First-run setup (#3047): `later` (Set up later) or `done` (offer put away). Resolves with the DispatcherState. */
    SET_SETUP_STATUS: 'dispatcher:set-setup-status',
    /** Setup's Try it out (#3047): one sample question to the chosen model. Contacts no agent. */
    TRY_PERSONALITY: 'dispatcher:try-personality',
    /** Setup's Behavior step (#3047): whether Auto gives a level its models on a provider not saved yet. */
    CHECK_BEHAVIOR: 'dispatcher:check-behavior',
    /** Today's usage, split into conversations and background work (#3040). Resolves with a DispatcherUsageSplit. */
    GET_USAGE: 'dispatcher:get-usage',
    /** Main → renderer broadcast: DispatcherState after any change. */
    CHANGED: 'dispatcher:changed',
    /** An agent's card, for its Dispatcher card in Details (#3049). */
    GET_AGENT_CARD: 'dispatcher:get-agent-card',
    /** The user's edit of an agent's card from Details; it replaces what the agent wrote. */
    SAVE_AGENT_CARD: 'dispatcher:save-agent-card',
    /** Main → renderer: an agent's card changed (agent id). */
    AGENT_CARD_CHANGED: 'dispatcher:agent-card-changed',
    /** What its chat shows before the first message (#3048): the agents connected to it. */
    GET_TEACHING: 'dispatcher:get-teaching',
    /** The Dispatchers on this person's other computers (#3349). Resolves with a DispatcherPresenceSnapshot. */
    GET_PRESENCE: 'dispatcher:get-presence',
    /** Main → renderer broadcast: DispatcherPresenceSnapshot after a real change. */
    PRESENCE_CHANGED: 'dispatcher:presence-changed',
    /** A person's answer to an Ask-first request on another computer (#3354). Resolves when that computer took it. */
    ANSWER_REMOTE_APPROVAL: 'dispatcher:answer-remote-approval',
    /** Dispatcher inspector (#3912), read-only and refused unless Dispatcher debug is on: each role's instructions file for every CLI. */
    INSPECT_INSTRUCTIONS: 'dispatcher:inspect-instructions',
    /** Inspector: the installed skills, without content. */
    INSPECT_SKILLS: 'dispatcher:inspect-skills',
    /** Inspector: one skill's SKILL.md (`role`, `name`). */
    INSPECT_SKILL: 'dispatcher:inspect-skill',
    /** Inspector: memory/index.md and the page list. Records no read. */
    INSPECT_MEMORY_INDEX: 'dispatcher:inspect-memory-index',
    /** Inspector: one memory page (`page`). Records no read. */
    INSPECT_MEMORY_PAGE: 'dispatcher:inspect-memory-page',
    /** Inspector: the memory access record, most recent first. */
    INSPECT_MEMORY_ACCESS: 'dispatcher:inspect-memory-access',
    /** Inspector (#4757): controller generic helpers and scribes, read-only and debug-gated. */
    INSPECT_HELPERS: 'dispatcher:inspect-helpers',
    /** Inspector (#4757): one scribe's read-only debug detail (brief, cursor, working notes, episodes, spend). */
    INSPECT_SCRIBE_DETAIL: 'dispatcher:inspect-scribe-detail',
    /** The Dispatcher's controller helpers for the sidebar's Helpers row: name, task, state and time in it, waiting taps. Not debug-gated. */
    HELPER_SUMMARIES: 'dispatcher:helper-summaries',
    /** A voice call's stored log (`page`, under memory calls/ or archive/calls/ only), for the call card's View transcript. Read-only. */
    READ_CALL_LOG: 'dispatcher:read-call-log',
  },
  HOOK_SERVER: {
  },
  /** Settings → Logging → Telemetry export (spec §6.8). Masked status only. */
  TELEMETRY_SETTINGS: {
    GET_STATUS: 'telemetry-settings:get-status',
    SAVE_AZURE: 'telemetry-settings:save-azure',
    CLEAR_AZURE: 'telemetry-settings:clear-azure',
    SAVE_OTLP: 'telemetry-settings:save-otlp',
    CLEAR_OTLP: 'telemetry-settings:clear-otlp',
    SET_ENABLED: 'telemetry-settings:set-enabled',
    SET_FILTER: 'telemetry-settings:set-filter',
    SET_ADVANCED: 'telemetry-settings:set-advanced',
    SEND_TEST: 'telemetry-settings:send-test',
    GET_PREVIEW: 'telemetry-settings:get-preview',
    RESET_ID: 'telemetry-settings:reset-id',
    CLEAR_OFFLINE: 'telemetry-settings:clear-offline',
    DELETE_LOCAL_DATA: 'telemetry-settings:delete-local-data',
    RESUME: 'telemetry-settings:resume',
    /** Backfill on connect (#2920): the offer after turning a destination on, and its run. */
    BACKFILL_OFFER: 'telemetry-settings:backfill-offer',
    BACKFILL_START: 'telemetry-settings:backfill-start',
    BACKFILL_CANCEL: 'telemetry-settings:backfill-cancel',
    BACKFILL_STATUS: 'telemetry-settings:backfill-status',
    BACKFILL_DISMISS: 'telemetry-settings:backfill-dismiss',
  },
  FEEDBACK: {
    GET_STATUS: 'feedback:get-status',
    CONNECT: 'feedback:connect',
    DISCONNECT: 'feedback:disconnect',
    CAPTURE: 'feedback:capture',
    SEND: 'feedback:send',
    CANCEL: 'feedback:cancel',
    RELEASE_HELD: 'feedback:release-held',
    CLEAR_HELD: 'feedback:clear-held',
    /** Main → renderer broadcast: FeedbackStatus after any access, outbox or receipt change. */
    STATUS_CHANGED: 'feedback:status-changed',
    /** Main → main window: a draft captured from the keyboard shortcut, to review (#2101). */
    CAPTURED: 'feedback:captured',
    /** Renderer → main, fire and forget: a breadcrumb for feedback reports (#2303). */
    RECORD_BREADCRUMB: 'feedback:record-breadcrumb',
  },
  /** Experimental voice chat with the Dispatcher. No channel takes or returns a key. */
  VOICE: {
    /** Whether OPENAI_API_KEY is in the environment. Never the key. */
    GET_KEY_STATUS: 'voice:get-key-status',
    /** Re-reads the login shell for voice only; other features keep the launch environment. */
    CHECK_KEY_AGAIN: 'voice:check-key-again',
    /** Renderer → main: the media offer ({ transport: 'webrtc', offerSdp }), and nothing else. Answers a VoiceStartResult. */
    START_SESSION: 'voice:start-session',
    /** Renderer → main: end the voice session this window started, by its id when it has one. */
    STOP_SESSION: 'voice:stop-session',
    /** Main → the window that started it: the session ended (VoiceSessionEnded). */
    SESSION_ENDED: 'voice:session-ended',
    /** Main → the window that started it: a voice-initiated hang-up is playing its goodbye (VoiceSessionEnding). */
    SESSION_ENDING: 'voice:session-ending',
    /** Renderer → main: the goodbye audio on this window's session finished playing, so main can end it now. */
    PLAYBACK_DRAINED: 'voice:playback-drained',
    /** Main → the window that started it: the live session moved between active and standby (VoiceModeChanged). Never after it ends. */
    MODE_CHANGED: 'voice:mode-changed',
    /** Main → the window that started it: the call's latest words, redacted (VoiceTranscriptChanged), as they are heard. */
    TRANSCRIPT_CHANGED: 'voice:transcript-changed',
    /** Main → every window: the voice flag was saved, on or off (a boolean). */
    FLAG_CHANGED: 'voice:flag-changed',
    /** Whether the voice disclosure was accepted for its current provider and context. Answers a boolean. */
    GET_DISCLOSURE: 'voice:get-disclosure',
    /** Current provider-aware disclosure prompt and consent binding challenge (VoiceDisclosurePrompt). */
    GET_DISCLOSURE_PROMPT: 'voice:get-disclosure-prompt',
    /** Renderer → main: the person accepted the voice disclosure (optional VoiceDisclosureBinding). */
    ACCEPT_DISCLOSURE: 'voice:accept-disclosure',
    /**
     * Renderer → main, just before asking for the microphone: with voice on and
     * its disclosure accepted, this window may ask once in the next 30 s.
     * Takes nothing; answers a VoicePrepareResult (with per-call dataChannel when Azure is selected).
     */
    PREPARE: 'voice:prepare',
    /** Today's voice minutes and estimated cost on this computer, for display. Takes nothing. */
    GET_USAGE: 'voice:get-usage',
    /** After a refused microphone: which gate refused it (VoiceMicStatus). Takes nothing. */
    MIC_STATUS: 'voice:mic-status',
    /** Voice in Dispatcher settings (VoiceSettingsState): flag, disclosure, providers, keys found or missing, voices, choices. Takes nothing. */
    GET_SETTINGS: 'voice:get-settings',
    /** Renderer → main: a VoiceChoiceUpdate (provider ids and voice ids only). Answers the new VoiceSettingsState. */
    SAVE_CHOICE: 'voice:save-choice',
    /** Renderer → main: save Azure Voice Live non-secret endpoint config. Answers the new VoiceSettingsState. */
    SAVE_AZURE_CONFIG: 'voice:save-azure-config',
    /** Renderer → main: per-call data port opened on the WebRTC peer connection. */
    DATA_PORT_OPEN: 'voice:data-port-open',
    /** Renderer → main: one ordered text frame from the per-call WebRTC data channel (<= 1 MiB). */
    DATA_PORT_FRAME: 'voice:data-port-frame',
    /** Renderer → main: acknowledges one outbound frame delivered to the WebRTC data channel (backpressure). */
    DATA_PORT_ACK: 'voice:data-port-ack',
    /** Bidirectional: tear down a per-call data port. */
    DATA_PORT_CLOSE: 'voice:data-port-close',
    /** Main → owning window: one outbound text frame to send on the per-call WebRTC data channel. */
    DATA_PORT_SEND: 'voice:data-port-send',
    /** Renderer → main, from a click on Play sample: a media offer. Answers a VoiceSampleResult; main ends it within VOICE_SAMPLE_MAX_MS. */
    PLAY_SAMPLE: 'voice:play-sample',
    /** Renderer → main: end the sample this window started, by its id. */
    STOP_SAMPLE: 'voice:stop-sample',
  },
  /**
   * Experimental voice calls to another paired computer's Dispatcher. Only the
   * offer SDP goes to that computer; the key stays on it.
   */
  VOICE_REMOTE: {
    /** Renderer → main: (machine, { transport: 'webrtc', offerSdp }, resumeOf?). Answers a RemoteVoiceStartResult. */
    START: 'voice-remote:start',
    /** Renderer → main: (sessionId). Hangs up this window's call on its host. */
    STOP: 'voice-remote:stop',
    /** Renderer → main: (sessionId). Goodbye playback finished on this window's remote call; main sends the drained heartbeat. */
    PLAYBACK_DRAINED: 'voice-remote:playback-drained',
    /** Renderer → main: (sessionId, { transport: 'webrtc', offerSdp }). An ICE restart; answers a RemoteVoiceRestartResult. */
    RESTART: 'voice-remote:restart',
    /** Renderer → main: (machine). Whether that computer's Dispatcher would take a call now, read fresh from its catalog. */
    AVAILABILITY: 'voice-remote:availability',
    /** Main → the window that owns a call: a RemoteVoiceEventNotice. */
    EVENT: 'voice-remote:event',
  },
  /**
   * Experimental group voice calls (#5189), behind voiceGroupCalls. Only the
   * window that started a call controls it and hears its snapshots. No channel
   * takes or returns a key; only media offers come from the renderer.
   */
  VOICE_GROUP: {
    /** Renderer → main: the Dispatchers that can join. Answers GroupCallCandidate[] (empty while off). */
    CANDIDATES: 'voice-group:candidates',
    /** Renderer → main: (hostIds). Lists every destination to confirm. Answers GroupCallResult<GroupCallConsentRequest>. */
    PREPARE: 'voice-group:prepare',
    /** Renderer → main: the person backed out of the confirmation. */
    CANCEL_PREPARED: 'voice-group:cancel-prepared',
    /**
     * Renderer → main: (hostId), before making that host's offer (to start or rejoin). Grants this window's
     * microphone token and, for a backend that needs one (Azure Voice Live), allocates its per-call data port.
     * Answers GroupCallResult<GroupCallMediaPrep>.
     */
    PREPARE_MEDIA: 'voice-group:prepare-media',
    /** Renderer → main: (consentId, { [hostId]: media offer }). Answers GroupCallResult<GroupCallStartedView>. */
    START: 'voice-group:start',
    /** Renderer → main: (legId, media offer). A fresh session for a paused leg. Answers GroupCallResult<string> (the media answer). */
    REJOIN: 'voice-group:rejoin',
    /** Renderer → main: (legId). That participant's playback finished. */
    PLAYBACK_DRAINED: 'voice-group:playback-drained',
    /** Renderer → main: stop whoever is speaking. */
    INTERRUPT: 'voice-group:interrupt',
    /**
     * Renderer → main: (legId, keep?). Talk to that participant; it speaks
     * next. With keep ("Keep asking", #5640 Q7) it answers every exchange
     * until the person picks again or goes back to auto.
     */
    PICK: 'voice-group:pick',
    /** Renderer → main: back to auto: who answers follows names and topics again (#5640 Q7). */
    AUTO: 'voice-group:auto',
    /** Renderer → main: (legId, muted). */
    MUTE: 'voice-group:mute',
    /** Renderer → main: (legId). End that participant only. */
    END_LEG: 'voice-group:end-leg',
    /** Renderer → main: end the call for everyone. */
    END_ALL: 'voice-group:end-all',
    /** Renderer → main: the current GroupCallSnapshot, or null. */
    GET_SNAPSHOT: 'voice-group:get-snapshot',
    /** Main → the window that started the call: a GroupCallSnapshot. */
    SNAPSHOT: 'voice-group:snapshot',
    /** Renderer → main: who can be added now, and who can't and why. Answers GroupCallHosts. */
    HOSTS: 'voice-group:hosts',
    /**
     * Renderer → main: (hostId). Add one Dispatcher to the live 1:1 call with this computer's Dispatcher, or to the
     * group call. Lists every destination to confirm. Answers GroupCallResult<GroupCallConsentRequest>.
     */
    PREPARE_ADD: 'voice-group:prepare-add',
    /**
     * Renderer → main: (consentId, media offer for the new leg). Answers GroupCallResult<GroupCallStartedView>.
     * A 1:1 call is adopted in place as the `adopted` leg; on a refusal it goes on unchanged.
     */
    ADD: 'voice-group:add',
    /** Renderer → main: (legId). That leg's peer connection failed: it pauses, then leaves after the grace. */
    LEG_MEDIA_LOST: 'voice-group:leg-media-lost',
  },
  GOOBERS: {
    GET_STATE: 'goobers:get-state',
    VALIDATE_ROOT: 'goobers:validate-root',
    CONNECT: 'goobers:connect',
    DISCONNECT: 'goobers:disconnect',
    LIST_RUNS: 'goobers:list-runs',
    DAEMON_START: 'goobers:daemon-start',
    DAEMON_STOP: 'goobers:daemon-stop',
    /** Main → renderer broadcast: connection/daemon/health transitions. */
    STATE_CHANGED: 'goobers:state-changed',
    /** Main → renderer broadcast: targeted cache invalidation. */
    DATA_INVALIDATED: 'goobers:data-invalidated',
    /** Main → renderer broadcast: the saved Goobers settings changed outside a window (a paired computer saved one). */
    SETTINGS_CHANGED: 'goobers:settings-changed',
  },
  TELEMETRY: {
    /** Renderer → main, fire-and-forget: a batch of renderer telemetry items. */
    EMIT: 'telemetry:emit',
    /** Renderer → main, once: initApp() finished (spec §6.2). */
    RENDERER_READY: 'telemetry:renderer-ready',
    /** Renderer → main invoke: current { enabled, level }. */
    GET_STATE: 'telemetry:get-state',
    /** Main → renderer broadcast: { enabled, level } changed. */
    STATE_CHANGED: 'telemetry:state-changed',
  },
  /** Scribe UI management on the Dispatcher (#4756). */
  SCRIBE: {
    GET_OVERVIEW: 'scribe:get-overview',
    UPDATE_SETTINGS: 'scribe:update-settings',
    PRUNE_STORAGE: 'scribe:prune-storage',
    CLEAR_STORAGE: 'scribe:clear-storage',
    START: 'scribe:start',
    UPDATE: 'scribe:update',
    EXTEND: 'scribe:extend',
    STOP: 'scribe:stop',
    UPDATE_FINDING: 'scribe:update-finding',
    CREATE_BRIEF: 'scribe:create-brief',
    UPDATE_BRIEF: 'scribe:update-brief',
    DUPLICATE_BRIEF: 'scribe:duplicate-brief',
    DELETE_BRIEF: 'scribe:delete-brief',
    RESET_BRIEFS: 'scribe:reset-briefs',
    /** Main → renderer broadcast whenever Scribe state, settings, findings, or briefs change. */
    CHANGED: 'scribe:changed',
  },
} as const;
