import type { ManagedHookStatus, ManagedHookRequest, ManagedHookActionResult } from '../shared/managed-hook-types';
import { ipcRenderer, webUtils } from 'electron';
import { IPC } from '../shared/ipc-channels';
import type {
  InertManagedPartSummary,
  ManagedAgentSetup,
  ManagedAgentStatus,
  ManagedConvertPreview,
  ManagedPart,
  ManagedPartConsumer,
  ManagedPartContent,
  ManagedPartKind,
  ManagedPartSummary,
  ManagedPersonaCopies,
  ManagedPersonaCopiesRemoval,
  ManagedPlainChoice,
  ManagedPlainPreview,
  ManagedPluginDiscoveryResult,
  ManagedPluginImportPreview,
  ManagedPluginInspection,
  ManagedPluginMcpGovernanceStatus,
  ManagedPluginImpactPreview,
  ManagedPluginLifecycleReceipt,
  ManagedPluginLifecycleRequest,
  ManagedPluginForkTarget,
  ManagedPreview,
  ManagedResult,
  ManagedSetupProjectionPreview,
  ManagedTemplate,
  ManagedTemplateChange,
  ManagedTemplatePushTarget,
  ManagedTemplateSettings,
  ProjectPartChoice,
  ProjectPartReview,
  ProjectPartsInventory,
  ProjectTemplateReview,
  ProjectTemplatesInventory,
} from '../shared/managed-agents-types';
import type { DurableAgentConfig } from '../shared/types';

type SetupInput = Omit<ManagedAgentSetup, 'version'>;
const call = <T>(channel: string, ...args: unknown[]): Promise<ManagedResult<T>> => ipcRenderer.invoke(channel, ...args);

const managed = {
  /** Content-free, read-only lifecycle inspection (#4260). */
  restartStatus: (projectPath: string, agentId: string) => call<import('../shared/managed-agents-types').ManagedRestartStatus>(IPC.MANAGED.RESTART_STATUS, projectPath, agentId),
  listParts: (kind: ManagedPartKind) => call<ManagedPartSummary[]>(IPC.MANAGED.LIST_PARTS, kind),
  getPart: (id: string) => call<ManagedPart>(IPC.MANAGED.GET_PART, id),
  createPart: (input: { name: string; description?: string; content: ManagedPartContent }) => call<ManagedPartSummary>(IPC.MANAGED.CREATE_PART, input),
  updatePart: (input: { id: string; expectedRevision: number; expectedName?: string; expectedDescription?: string; name?: string; description?: string; content?: ManagedPartContent }) => call<ManagedPartSummary>(IPC.MANAGED.UPDATE_PART, input),
  forkPart: (id: string, agent?: { projectPath: string; agentId: string }, name?: string) => call<ManagedPartSummary>(IPC.MANAGED.FORK_PART, id, agent, name),
  backToShared: (projectPath: string, agentId: string, id: string) => call<void>(IPC.MANAGED.BACK_TO_SHARED, projectPath, agentId, id),
  deletePart: (id: string, expectedRevision: number, mode: 'copy' | 'remove') => call<void>(IPC.MANAGED.DELETE_PART, id, expectedRevision, mode),
  /** Blocks in the agent's setup that repeat a built-in persona's text (#3579). Reads only. */
  personaCopies: (projectPath: string, agentId: string) => call<ManagedPersonaCopies[]>(IPC.MANAGED.PERSONA_COPIES, projectPath, agentId),
  /** Remove a block's duplicate persona copies as a new revision. Refused as stale when the block or the count offered changed. */
  removePersonaCopies: (projectPath: string, agentId: string, id: string, expectedRevision: number, expectedRemoved: number) => call<ManagedPersonaCopiesRemoval>(IPC.MANAGED.REMOVE_PERSONA_COPIES, projectPath, agentId, id, expectedRevision, expectedRemoved),
  /** Save an earlier revision of a custom part as its newest (Undo). */
  restorePartRevision: (id: string, revision: number, expectedRevision: number) => call<ManagedPartSummary>(IPC.MANAGED.RESTORE_PART_REVISION, id, revision, expectedRevision),
  consumers: (id: string) => call<ManagedPartConsumer[]>(IPC.MANAGED.CONSUMERS, id),
  getSetup: (projectPath: string, agentId: string) => call<ManagedAgentSetup | null>(IPC.MANAGED.GET_SETUP, projectPath, agentId),
  saveSetup: (projectPath: string, agentId: string, setup: SetupInput) => call<ManagedAgentSetup>(IPC.MANAGED.SAVE_SETUP, projectPath, agentId, setup),
  /** Switch to plain (#2927). Refused when the files changed since the preview the token came from. */
  unmanage: (projectPath: string, agentId: string, choice: ManagedPlainChoice) => call<void>(IPC.MANAGED.UNMANAGE, projectPath, agentId, choice),
  /** What Switch to plain leaves in the agent's folder, and what can come back from before managed. Writes nothing. */
  previewUnmanage: (projectPath: string, agentId: string) => call<ManagedPlainPreview>(IPC.MANAGED.PREVIEW_UNMANAGE, projectPath, agentId),
  preview: (projectPath: string, agentId: string, setup?: SetupInput) => call<ManagedPreview>(IPC.MANAGED.PREVIEW, projectPath, agentId, setup),
  /** What a New agent draft would get at its first start, rendered as delivery renders it. */
  previewDraft: (projectPath: string, input: { name: string; setup: SetupInput; settings?: ManagedTemplateSettings }) => call<ManagedPreview>(IPC.MANAGED.PREVIEW_DRAFT, projectPath, input),
  /** Effort levels by model id for a CLI; `default` is its default model's. */
  modelEfforts: (cli: string, projectPath?: string) => call<Record<string, string[]>>(IPC.MANAGED.MODEL_EFFORTS, cli, projectPath),
  listTemplates: () => call<Array<ManagedTemplate & { usedBy: number }>>(IPC.MANAGED.LIST_TEMPLATES),
  saveTemplate: (input: Omit<ManagedTemplate, 'builtin' | 'updatedAt' | 'id'> & { id?: string }) => call<ManagedTemplate>(IPC.MANAGED.SAVE_TEMPLATE, input),
  deleteTemplate: (id: string) => call<void>(IPC.MANAGED.DELETE_TEMPLATE, id),
  templateFromAgent: (projectPath: string, agentId: string, name: string, description?: string) => call<ManagedTemplate>(IPC.MANAGED.TEMPLATE_FROM_AGENT, projectPath, agentId, name, description),
  previewTemplatePush: (id: string, next: Pick<ManagedTemplate, 'setup' | 'settings'>) =>
    call<{ changes: ManagedTemplateChange[]; targets: ManagedTemplatePushTarget[] }>(IPC.MANAGED.PREVIEW_TEMPLATE_PUSH, id, next),
  pushTemplate: (id: string, next: Pick<ManagedTemplate, 'setup' | 'settings'>, targets: Array<{ projectPath: string; agentId: string }>) => call<{ failed: Array<{ agentId: string; message: string }> }>(IPC.MANAGED.PUSH_TEMPLATE, id, next, targets),
  getDefaultHelperTemplate: () => call<string>(IPC.MANAGED.GET_DEFAULT_HELPER_TEMPLATE),
  setDefaultHelperTemplate: (id: string) => call<void>(IPC.MANAGED.SET_DEFAULT_HELPER_TEMPLATE, id),
  /** Whether orchestrators may name a template, or add and remove parts, for their helpers. */
  getHelperTemplateChoice: () => call<boolean>(IPC.MANAGED.GET_HELPER_TEMPLATE_CHOICE),
  setHelperTemplateChoice: (on: boolean) => call<void>(IPC.MANAGED.SET_HELPER_TEMPLATE_CHOICE, on),
  createAgent: (projectPath: string, input: { name: string; color: string; templateId?: string; setup?: SetupInput; settings?: ManagedTemplateSettings; creationRequestId?: string }) =>
    call<DurableAgentConfig>(IPC.MANAGED.CREATE_AGENT, projectPath, input),
  convertAgent: (projectPath: string, agentId: string, keep: boolean, templateId?: string) => call<ManagedAgentSetup>(IPC.MANAGED.CONVERT_AGENT, projectPath, agentId, keep, templateId),
  /** What "Keep what it has now" would make of the agent's files. Writes nothing. */
  previewConvert: (projectPath: string, agentId: string) => call<ManagedConvertPreview>(IPC.MANAGED.PREVIEW_CONVERT, projectPath, agentId),
  applySettings: (projectPath: string, agentId: string, settings: ManagedTemplateSettings) => call<void>(IPC.MANAGED.APPLY_SETTINGS, projectPath, agentId, settings),
  status: (projectPath: string, agentId: string) => call<ManagedAgentStatus>(IPC.MANAGED.STATUS, projectPath, agentId),
  /** `status` for many agents in one call, answered in the same order (#5445). */
  statusBatch: (agents: Array<{ projectPath: string; agentId: string }>) => call<Array<ManagedResult<ManagedAgentStatus>>>(IPC.MANAGED.STATUS_BATCH, agents),
  /** Hide "Switched to managed when Clubhouse updated" for this agent (D59). */
  dismissMigrationNotice: (projectPath: string, agentId: string) => call<void>(IPC.MANAGED.DISMISS_MIGRATION_NOTICE, projectPath, agentId),
  /** The root-file names git ignores for the whole repository while the project has managed agents (D97). */
  projectGitExcludes: (projectPath: string) => call<string[]>(IPC.MANAGED.PROJECT_GIT_EXCLUDES, projectPath),
  isWorking: (agentId: string) => call<boolean>(IPC.MANAGED.IS_WORKING, agentId),
  restart: (projectPath: string, agentId: string, options?: { fresh?: boolean; whenTurnEnds?: boolean }) => call<{ resumed: boolean; noSession?: boolean }>(IPC.MANAGED.RESTART, projectPath, agentId, options),
  setClubhouseFeatures: (projectPath: string, agentId: string, on: boolean) => call<void>(IPC.MANAGED.SET_CLUBHOUSE_FEATURES, projectPath, agentId, on),
  /**
   * Skill import (#2894): each file's real executable bit, or null when it
   * can't be told (Windows, or a file that isn't on disk). The paths never
   * reach page code: they are resolved here from the File objects.
   */
  executableBits: (files: File[]) => {
    const paths = files.map((f) => { try { return webUtils.getPathForFile(f); } catch { return ''; } });
    return call<Array<boolean | null>>(IPC.MANAGED.EXECUTABLE_BITS, paths);
  },
  /** What the project's repository offers under .clubhouse/parts/, read now. Reads only. */
  projectParts: (projectPath: string) => call<ProjectPartsInventory>(IPC.MANAGED.PROJECT_PARTS, projectPath),
  reviewProjectPart: (projectPath: string, key: string) => call<ProjectPartReview>(IPC.MANAGED.REVIEW_PROJECT_PART, projectPath, key),
  /** Add a reviewed repository part to the library. `hash` is the copy reviewed. Selecting it for an agent is a separate save. */
  addProjectPart: (projectPath: string, key: string, hash: string, choice: ProjectPartChoice) => call<ManagedPartSummary>(IPC.MANAGED.ADD_PROJECT_PART, projectPath, key, hash, choice),
  updateProjectPart: (projectPath: string, partId: string, expectedRevision: number, hash: string) => call<ManagedPartSummary>(IPC.MANAGED.UPDATE_PROJECT_PART, projectPath, partId, expectedRevision, hash),
  keepProjectPart: (projectPath: string, partId: string, hash: string) => call<void>(IPC.MANAGED.KEEP_PROJECT_PART, projectPath, partId, hash),
  /** Every registered project that offers templates under .clubhouse/parts/templates/, read now. Reads only. */
  projectTemplates: () => call<ProjectTemplatesInventory[]>(IPC.MANAGED.PROJECT_TEMPLATES),
  reviewProjectTemplate: (projectPath: string, key: string, approvePermissions: boolean) => call<ProjectTemplateReview>(IPC.MANAGED.REVIEW_PROJECT_TEMPLATE, projectPath, key, approvePermissions),
  addProjectTemplate: (projectPath: string, key: string, hash: string, choice: { name: string; approvePermissions: boolean }) => call<ManagedTemplate>(IPC.MANAGED.ADD_PROJECT_TEMPLATE, projectPath, key, hash, choice),
  /** Update from the repository through the template push: only the agents in `targets` get the changes, at their next start. */
  updateProjectTemplate: (projectPath: string, templateId: string, hash: string, choice: { approvePermissions: boolean; targets: Array<{ projectPath: string; agentId: string }> }) =>
    call<{ failed: Array<{ agentId: string; message: string }> }>(IPC.MANAGED.UPDATE_PROJECT_TEMPLATE, projectPath, templateId, hash, choice),
  keepProjectTemplate: (projectPath: string, templateId: string, hash: string) => call<void>(IPC.MANAGED.KEEP_PROJECT_TEMPLATE, projectPath, templateId, hash),
  /** Parts, templates or setups changed somewhere. Returns an unsubscribe function. */
  onChanged: (listener: () => void): (() => void) => {
    const handler = () => listener();
    ipcRenderer.on(IPC.MANAGED.CHANGED, handler);
    return () => { ipcRenderer.removeListener(IPC.MANAGED.CHANGED, handler); };
  },
  /** Host-only, redacted bundled MCP proposals. These methods cannot activate or approve an installation. */
  listPluginHooks: (projectPath: string, agentId: string) =>
    call<ManagedHookStatus[]>(IPC.MANAGED.LIST_PLUGIN_HOOKS, projectPath, agentId),
  pluginHookAction: (projectPath: string, agentId: string, request: ManagedHookRequest) =>
    call<ManagedHookActionResult>(IPC.MANAGED.PLUGIN_HOOK_ACTION, projectPath, agentId, request),
  listPluginMcpGovernance: (projectPath: string, agentId: string) =>
    call<ManagedPluginMcpGovernanceStatus[]>(IPC.MANAGED.LIST_PLUGIN_MCP_GOVERNANCE, projectPath, agentId),
  proposePluginMcp: (projectPath: string, agentId: string, pluginId: string, constituentKey: string) =>
    call<ManagedPluginMcpGovernanceStatus>(IPC.MANAGED.PROPOSE_PLUGIN_MCP, projectPath, agentId, pluginId, constituentKey),
  reviewPluginMcp: (projectPath: string, agentId: string, pluginId: string, constituentKey: string, recordId: string, digest: string) =>
    call<ManagedPluginMcpGovernanceStatus>(IPC.MANAGED.REVIEW_PLUGIN_MCP, projectPath, agentId, pluginId, constituentKey, recordId, digest),
  revokePluginMcp: (projectPath: string, agentId: string, pluginId: string, constituentKey: string, recordId: string) =>
    call<ManagedPluginMcpGovernanceStatus>(IPC.MANAGED.REVOKE_PLUGIN_MCP, projectPath, agentId, pluginId, constituentKey, recordId),
  /** Managed plugins (#6004 Phase 1): list imported plugins in the library. */
  listPlugins: () => call<InertManagedPartSummary[]>(IPC.MANAGED.LIST_PLUGINS),
  /** Safe metadata & constituent inspection for one imported managed plugin. */
  inspectPlugin: (id: string) => call<ManagedPluginInspection>(IPC.MANAGED.INSPECT_PLUGIN, id),
  /** Discover plugin candidates in registered project sources (inert, read-only). */
  discoverPlugins: (projectPath?: string) => call<ManagedPluginDiscoveryResult[]>(IPC.MANAGED.DISCOVER_PLUGINS, projectPath),
  /** Preview importing a discovered plugin candidate as an independent disabled copy. */
  previewPluginImport: (projectPath: string, candidateId: string, name?: string) =>
    call<ManagedPluginImportPreview>(IPC.MANAGED.PREVIEW_PLUGIN_IMPORT, projectPath, candidateId, name),
  /** Import a discovered plugin candidate as an independent disabled copy. */
  importPlugin: (projectPath: string, candidateId: string, name: string) =>
    call<InertManagedPartSummary>(IPC.MANAGED.IMPORT_PLUGIN, projectPath, candidateId, name),
  previewPluginImpact: (request: ManagedPluginLifecycleRequest) =>
    call<ManagedPluginImpactPreview>(IPC.MANAGED.PREVIEW_PLUGIN_IMPACT, request),
  commitPluginImpact: (pluginId: string, confirmationToken: string, targetPlanDigest: string) =>
    call<ManagedPluginLifecycleReceipt>(IPC.MANAGED.COMMIT_PLUGIN_IMPACT, pluginId, confirmationToken, targetPlanDigest),
  forkPlugin: (pluginId: string, target: ManagedPluginForkTarget, name: string) =>
    call<ManagedPluginLifecycleReceipt>(IPC.MANAGED.FORK_PLUGIN, pluginId, target, name),
  /** Live canonical plugin projection & Antigravity 24,000-byte UTF-8 budget preview. */
  previewSetup: (input: { setup: SetupInput; provider?: string; projectPath?: string; agentId?: string; agentName?: string }) =>
    call<ManagedSetupProjectionPreview>(IPC.MANAGED.PREVIEW_SETUP, input),
};

export const managedAgents = { managed };
