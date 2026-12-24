import { captureIconCleanup } from './icon-cleanup';
import { assertRemoteManagementAuthority } from './remote-management-authority';
import type { SettingsCommitPrecondition } from './settings-store';
import { validateExecutionPolicy } from '../../shared/execution-policy';
import { validateDurableAgentAutoRouting } from '../../shared/agent-auto-routing';
import { noteProviderSelection, withAgentActivity } from './agent-transition';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { app } from 'electron';
import { DurableAgentConfig, DurableConfigUpdates, OrchestratorId, SessionInfo, DeleteResult, HelperCascadeResult, HelperDeleteChoice, HelperDisposeBlock, HelperDisposeChecks, HelperHandoff, HelperHandoffHow, HELPER_HANDOFF_HOWS } from '../../shared/types';
import type { DurableWorktreeOptions } from '../../shared/types';
import { type DurableConfigPersistence, type DurableConfigUpdateResult } from '../../shared/durable-config-result';
import { isDisposedAgent, isEffortValue, parentLinkError } from '../../shared/agent-helpers';
import { appLog } from './log-service';
import { logFailure } from './log-failure';
import { agentAccess, getPermissionMode } from './free-agent-settings';
import { accessForLegacyToggle, isAccessLevel, legacyFreeAgentMode, type AccessLevel } from '../../shared/agent-access';
import { resolveOrchestrator, isAgentRunning } from './agent-system';
import type { HelperContextStatus, HelperRouting } from '../../shared/helper-routing';
import { auditChanges, type AuditKeyFormat } from './settings-audit';
import { contextWindowCheck } from './context-window';
import { pathExists } from './fs-utils';
import { normalizeIdleSleep } from '../../shared/idle-sleep';
import type { ScribeRun } from '../../shared/scribe';
import { setAgentIdleSleep } from './chat-idle-settings';
import { validateAgentGitName } from '../../shared/agent-name';
import { helperRequestedAccessFor, type HelperRequestedAccess, type OrchestrationPolicyConfig } from '../../shared/orchestration-policy';
import { witnessWorktree, type WorktreeWitness } from './clubhouse-delivered-files';
import { branchesDisposedWith, hasWorkAtRisk, LANDING_COMMIT_PATTERN, removeScratchWorktrees, SHA_PATTERN, workLostWith } from './agent-loss-checks';
import { CLUBHOUSE_MCP_PART_ID, managedPluginSelections, type ManagedAgentSetup } from '../../shared/managed-agents-types';
import { noteManagedSettingsChanged } from './managed-agents/changed-notice';
import { forgetDelivery } from './managed-agents/delivery-records';
import { removeAgentChatMedia } from './agent-runtime/chat-media-retention';
import { removeAgentTranscripts } from './agent-runtime/chat-transcript';
import { dropGrantRequestsFor } from './grant-requests';
import { AsyncLocalStorage } from 'node:async_hooks';
import { assertDeleteReview, hasDeleteReview, noteDeleteReviewEffect } from './delete-review-guard';
import { providerDescriptor } from '../../shared/providers/descriptors';
import { SavePatchError, listIgnored, patchBase, savePatchRefusal, sharedGitDir, snapshotWorktree, worktreeHead, worktreeTree, writeProvenPatch } from './save-patch-before-delete';
import { isWithin } from './managed-agents/worktree-paths';
import { peekProjectsChecked } from './project-store';
import { agentRegistry } from './agent-registry';
import { AgentNotFoundError, ManagedAgentClubhouseFeaturesError } from './agent-errors';
import { errorText } from '../../shared/error-text';
import { currentCreationGit, execGitFileAsync } from './agent-git';
import { type SavedBeforeDelete, saveWorktreeBeforeDelete, saveRefusedMessage, savedDeleteMessage, planWorktreeSessionConfigSave, SAVE_MAX_BUFFER, assertTreeSessionConfigClassifiable, assertNoUnpushedSessionConfigCommits, gitFailureText } from './save-worktree-before-delete';
import { writeAgentIconFile } from './agent-icon-files';
import { isSameProject } from './agent-ids';
import { orIfMissing } from '../util/missing-file';
import { inNamedOrder } from '../../shared/named-order';
import {
  type AgentConfigWritePrecondition,
  agentsBackupPath,
  agentsConfigPath,
  baselineOf,
  cloneAgent,
  cloneAgents,
  configCache,
  durableConfigFailure,
  DurableConfigValidationError,
  flushAgentConfig,
  isAgentRecord,
  noteFailureStage,
  notifyAgentConfigChanged,
  readAgents,
  readAgentsEntry,
  setCreationRecovery,
  validatingField,
  writeAgents,
} from './agent-config-store';
import { getDurableConfig, peekDurableConfigs, peekDurableConfigsComplete } from './agent-config-queries';
import { afterDeletion, helpersEnded, isLocalHelperOf, releaseForeignHelpersOf, releaseHelpersOf } from './agent-ending';
import { removeAgentWorktree, type SavePatchScope, savePatchScope } from './agent-worktree-removal';
import {
  activeCreations, beginDurableCreation, creationInProgressResult, type DurableCreationCopyOptions, isCreationOwnedElsewhere,
  isDurableCreationActive, recoverInterruptedCreations, stopDurableCreation, writeCreationMutation,
} from './agent-durable-creation';
export { resolveAgentWorktreePath, branchFromProblem } from './agent-worktree-plan';
export { projectKey, isSameProject } from './agent-ids';
export { readAgentIconData, agentIconFilePath, writeAgentIconFile } from './agent-icon-files';
export { ensureGitignore } from './project-gitignore';
export { withDurableCreationGit, durableCreationPrecondition } from './agent-git';
export {
  AgentConfigFlushError, agentConfigGeneration, AGENTS_FILE_CHECK_INTERVAL_MS, clearAgentConfigCache, durableConfigFailure,
  DurableConfigValidationError, flushAgentConfig, flushAllAgentConfigs, initializeDurableProject, initializeDurableProjects,
  isChatTipAgentReadUncertain, normalizeHelperFields, onAgentConfigChanged, retireUnpersistedAgentConfig, settleAgentsFileChecksForTests,
  validateAgentConfigs, type AgentConfigChangeListener, type AgentConfigFlushFailure, type AgentConfigFlushFailureKind,
  type AgentConfigWritePrecondition,
} from './agent-config-store';
export {
  CACHED_DURABLE_CONFIGS_MAX_AGENTS, CACHED_DURABLE_CONFIGS_MAX_BYTES, getBackupInfo, getDurableConfig, isLoadedDurableAgentId,
  listDurable, listDurableChecked, peekCachedDurableConfig, peekCachedDurableConfigs, peekDurableConfigs, peekDurableConfigsChecked,
  peekDurableConfigsComplete, readDurableRegistrationLease, restoreFromBackup, type CachedDurableConfigsSnapshot,
  type DurableRegistrationLease, type DurableSource,
} from './agent-config-queries';
export { setDeletionCleanup } from './agent-ending';
export { deleteAgentBranch, getWorktreeStatus } from './agent-worktree-removal';
export {
  beginDurableCreation, checkDurableCreation, DurableCreationCancelledError, finishImportedCreation, INTERRUPTED_CREATION_REASON,
  isDurableCreationActive, onDurableCreationEvent, preserveImportedCreationFailure, recoverInterruptedCreations,
  type DurableCreationCopyOptions, type DurableCreationHandle, type DurableCreationListener, type DurableCreationRunOptions,
} from './agent-durable-creation';
export { AgentNotFoundError, ManagedAgentClubhouseFeaturesError };

setCreationRecovery(recoverInterruptedCreations);

/** What the catalog said about a saved context choice, checked before an update touches the agent. */
interface ContextWindowPreflight {
  /** The project's CLI, for an agent with none of its own. */
  projectCli?: string;
  /** A kept choice the update's model doesn't offer. */
  refused?: { value: string; message: string };
}

/**
 * Checks a context choice against the CLI and model the update ends with
 * (#2660). A catalog read can take seconds, so this runs before the update's
 * read-change-write and changes nothing: a refused choice leaves the whole
 * update unapplied. A new choice must be on offer. A new model keeps a choice
 * only while it's still offered; one it can't check stays, and launch decides.
 */
async function preflightContextWindow(projectPath: string, agentId: string, updates: DurableConfigUpdates): Promise<ContextWindowPreflight> {
  const agent = (await readAgentsEntry(projectPath)).agentsById.get(agentId);
  if (!agent) return {};
  const projectCli = updates.orchestrator !== undefined && !agent.orchestrator
    ? await resolveOrchestrator(projectPath).then((p) => p.id).catch((): undefined => undefined)
    : undefined;
  const cliChanged = updates.orchestrator !== undefined && updates.orchestrator !== (agent.orchestrator || projectCli);
  const named = updates.model && updates.model !== 'default' ? updates.model : undefined;
  const model = updates.model !== undefined ? named : cliChanged ? undefined : agent.model;
  const preflight: ContextWindowPreflight = { projectCli };
  const cli = updates.orchestrator ?? agent.orchestrator;
  if (updates.contextWindow) {
    const check = await contextWindowCheck(projectPath, cli, model, updates.contextWindow);
    if (check.state !== 'ok') throw new DurableConfigValidationError('contextWindow', check.message);
    return preflight;
  }
  // A new CLI clears the choice without asking; see updateDurableConfig.
  const kept = agent.contextWindow;
  if (updates.contextWindow === undefined && kept && !cliChanged && model !== agent.model) {
    const check = await contextWindowCheck(projectPath, cli, model, kept);
    if (check.state === 'refused') preflight.refused = { value: kept, message: check.message };
  }
  return preflight;
}

/** A launch found the saved context choice no longer offered (#2660): clear it and say why. */
export async function clearContextWindow(projectPath: string, agentId: string, notice: string): Promise<void> {
  const { agents, agentsById } = await readAgentsEntry(projectPath);
  const agent = agentsById.get(agentId);
  if (!agent?.contextWindow) return;
  delete agent.contextWindow;
  agent.contextWindowNotice = notice;
  await writeAgents(projectPath, agents);
}

/**
 * What the audit keeps of an agent's settings (#2671). `bookkeeping` isn't a
 * setting, and a key missing here doesn't compile, so a new one is a decision.
 */
const AGENT_AUDIT_KEYS: Record<keyof DurableConfigUpdates, AuditKeyFormat | 'bookkeeping'> = {
  orchestrator: 'value',
  providerTransition: 'changed',
  providerMove: 'bookkeeping',
  autoRouting: 'changed',
  lastAutoSwitch: 'bookkeeping',
  model: 'value',
  contextWindow: 'value',
  freeAgentMode: 'value',
  access: 'value',
  sandbox: 'value',
  approvalPolicy: 'value',
  runtimeMode: 'value',
  idleSleep: 'value',
  effort: 'value',
  helperTemplateId: 'value',
  mission: 'value',
  sourceControlProvider: 'value',
  // These can hold commands, env or credentials, so never their values.
  quickAgentDefaults: 'changed',
  mcpIds: 'changed',
  mcpConfigs: 'changed',
  buildCommand: 'changed',
  testCommand: 'changed',
  lintCommand: 'changed',
  lastSessionId: 'bookkeeping',
  lastSleep: 'bookkeeping',
};

const AGENT_AUDIT_CATALOG: Readonly<Record<string, AuditKeyFormat>> = {
  ...Object.fromEntries(Object.entries(AGENT_AUDIT_KEYS).filter((e): e is [string, AuditKeyFormat] => e[1] !== 'bookkeeping')),
};

/** updateDurable's fields: a name or an emoji says nothing about behaviour, and a name is free text. */
const AGENT_IDENTITY_AUDIT_CATALOG: Readonly<Record<string, AuditKeyFormat>> = { name: 'changed', color: 'value', icon: 'changed', emoji: 'changed' };

function pickAudited(agent: DurableAgentConfig, catalog: Readonly<Record<string, AuditKeyFormat>>): Record<string, unknown> {
  const record = agent as unknown as Record<string, unknown>;
  return Object.fromEntries(Object.keys(catalog).map((key) => [key, record[key]]));
}

/** Main-only non-image identity patch for one guarded mixed settings acceptance. */
export interface DurableSettingsIdentityPatch { name?: string; color?: string; emoji?: string | null }

/** Set an optional field, or drop it when there is nothing to keep. */
function setOrDrop<K extends keyof DurableAgentConfig>(agent: DurableAgentConfig, key: K, value: DurableAgentConfig[K] | null | false | ''): void {
  if (value) Object.assign(agent, { [key]: value });
  else Reflect.deleteProperty(agent, key);
}

/** An emoji and an image icon are mutually exclusive, so an emoji drops the image. */
function applyIdentity(agent: DurableAgentConfig, identity: DurableSettingsIdentityPatch): void {
  if (identity.name !== undefined) agent.name = identity.name;
  if (identity.color !== undefined) agent.color = identity.color;
  if (identity.emoji === undefined) return;
  setOrDrop(agent, 'emoji', identity.emoji);
  if (identity.emoji) delete agent.icon;
}

/** Another CLI can't resume this one's session or use its context choice (#2593). `previous` is where the saved sessions came from. */
function forgetCliState(agent: DurableAgentConfig, previous: OrchestratorId | undefined, keepContextWindow = false): void {
  delete agent.lastSessionId;
  delete agent.providerTransition;
  if (agent.contextWindow && !keepContextWindow) {
    agent.contextWindowNotice = 'Cleared the saved context choice, because it was for another CLI.';
    delete agent.contextWindow;
  }
  // Older entries don't say whose they are; after this, nothing else can tell.
  if (previous) {
    for (const session of agent.sessionHistory ?? []) session.orchestrator ??= previous;
  }
}

async function updateDurableConfigInner(
  projectPath: string,
  agentId: string,
  updates: DurableConfigUpdates,
  beforeCommit?: () => void | Promise<void>,
  precondition?: ManagedSetupCommitPrecondition,
  orchestration?: { config: OrchestrationPolicyConfig | undefined },
  onPersisted?: (snapshot: Readonly<DurableAgentConfig> | null) => void,
  identity?: DurableSettingsIdentityPatch,
  writePrecondition?: AgentConfigWritePrecondition,
): Promise<DurableConfigPersistence> {
  // Checked before anything changes, so a bad value never half-applies.
  // Each refusal names its field, for the typed result (#5335).
  validatingField('sandbox', () => validateExecutionPolicy({ sandbox: updates.sandbox }));
  validatingField('approvalPolicy', () => validateExecutionPolicy({ approvalPolicy: updates.approvalPolicy }));
  if (updates.autoRouting !== undefined && updates.autoRouting !== null) {
    validatingField('autoRouting', () => validateDurableAgentAutoRouting(updates.autoRouting));
  }
  if (identity !== undefined && (!precondition || !identity || Array.isArray(identity)
    || Object.keys(identity).some(key => !['name', 'color', 'emoji'].includes(key))
    || identity.name !== undefined && typeof identity.name !== 'string'
    || identity.color !== undefined && typeof identity.color !== 'string'
    || identity.emoji !== undefined && identity.emoji !== null && typeof identity.emoji !== 'string')) throw new DurableConfigValidationError('identity', 'Invalid guarded identity patch');
  if (onPersisted && (!beforeCommit || updates.orchestrator === undefined)) throw new Error('A persistence receipt requires a guided durable commit');
  if (updates.providerTransition !== undefined && !beforeCommit) throw new DurableConfigValidationError('providerTransition', 'providerTransition requires a guided commit');
  if (updates.effort !== undefined && updates.effort !== null && !isEffortValue(updates.effort)) {
    throw new DurableConfigValidationError('effort', 'effort must be an effort level such as low, medium or high');
  }
  if (updates.helperTemplateId !== undefined && updates.helperTemplateId !== null
    && (typeof updates.helperTemplateId !== 'string' || updates.helperTemplateId.length > 128)) {
    throw new DurableConfigValidationError('helperTemplateId', 'helperTemplateId must be a template id');
  }
  if ('lastSessionId' in updates) await getDurableConfig(projectPath, agentId, { forLaunch: true });
  const preflight = await preflightContextWindow(projectPath, agentId, updates);
  // Guarded template writes prepare before reading the mutable cache snapshot.
  if (precondition) {
    if (beforeCommit) await beforeCommit();
    await currentCreationGit()?.assertCurrent();
    await precondition.prepare();
  }
  const entry = await readAgentsEntry(projectPath);
  let agents = entry.agents;
  let agent = entry.agentsById.get(agentId);
  if (!agent) {
    if (precondition || orchestration) throw new AgentNotFoundError();
    return 'not_written';
  }
  if (!precondition) {
    if (beforeCommit) await beforeCommit();
    await currentCreationGit()?.assertCurrent();
  }
  precondition?.check(agent);
  if (writePrecondition) {
    if (writePrecondition.prepare) await writePrecondition.prepare();
    writePrecondition.check();
    agents = cloneAgents(agents);
    agent = agents.find(row => row.id === agentId)!;
    precondition?.check(agent);
  }
  if (updates.providerTransition !== undefined && updates.providerTransition !== null) {
    const marker = updates.providerTransition;
    if (!beforeCommit || marker.version !== 2 || !providerDescriptor(marker.provider)?.supportsReadOnlyManagedMcpArgs || marker.agentId !== agentId
      || marker.delivery !== 'read_only_managed' || marker.provider !== (updates.orchestrator ?? agent.orchestrator)
      || !/^[a-f0-9]{64}$/.test(marker.composition) || !/^[a-f0-9]{64}$/.test(marker.nativeFingerprint)) throw new DurableConfigValidationError('providerTransition', 'Invalid provider transition');
  }
  // Access/Context acknowledgements are durable save results (#4259), not cache acceptance.
  // Reuse the canonical flush and field-wise rollback path used for creation mutations.
  const persistedChoice = updates.access !== undefined || updates.contextWindow !== undefined;
  const importedBefore = currentCreationGit() || persistedChoice || (beforeCommit && updates.orchestrator !== undefined) ? cloneAgent(agent) : undefined;
  const persistenceBefore = precondition?.persistence ? cloneAgent(agent) : undefined;
  const rollbackProvider = beforeCommit && updates.orchestrator !== undefined ? structuredClone(agent) : undefined;
  const auditBefore = pickAudited(agent, AGENT_AUDIT_CATALOG);
  const identityAuditBefore = identity && pickAudited(agent, AGENT_IDENTITY_AUDIT_CATALOG);
  const writtenFields = new Set([...Object.keys(updates).filter(key => updates[key as keyof DurableConfigUpdates] !== undefined),
    ...Object.keys(identity ?? {}).filter(key => identity![key as keyof DurableSettingsIdentityPatch] !== undefined), ...(orchestration ? ['orchestration'] : [])]);
  // Same synchronous acceptance as the config axes, after the original-record check.
  if (identity) applyIdentity(agent, identity);
  if (identity?.emoji) writtenFields.add('icon');
  if (updates.quickAgentDefaults !== undefined) {
    agent.quickAgentDefaults = updates.quickAgentDefaults;
  }
  if (updates.orchestrator !== undefined) {
    // No CLI of its own means the project's, which is what its sessions came from.
    const previous = agent.orchestrator || preflight.projectCli;
    if (updates.orchestrator !== previous) {
      for (const key of ['lastSessionId', 'providerTransition', 'effort', 'routing']) writtenFields.add(key);
      if (updates.model === undefined) writtenFields.add('model');
      // Every setting path comes through here: full settings, the card, the phone.
      forgetCliState(agent, previous, updates.contextWindow !== undefined);
      if (updates.providerMove === undefined) {
        writtenFields.add('providerMove');
        delete agent.providerMove;
      }
      if (updates.model === undefined) delete agent.model;
      // A value only means something to the CLI it was chosen for.
      if (updates.contextWindow === undefined) {
        // A CLI change owns the cleared choice even if an older pending writer already cleared it.
        writtenFields.add('contextWindow'); writtenFields.add('contextWindowNotice');
      }
      delete agent.effort;
      delete agent.routing;
    }
    agent.orchestrator = updates.orchestrator;
  }
  for (const key of ['providerTransition', 'providerMove', 'autoRouting', 'lastAutoSwitch'] as const) {
    if (updates[key] === null) delete agent[key];
    else if (updates[key] !== undefined) Object.assign(agent, { [key]: structuredClone(updates[key]) });
  }
  if (updates.model !== undefined) {
    const modelBefore = agent.model;
    setOrDrop(agent, 'model', updates.model !== 'default' && updates.model);
    // A level was checked against the old model (#2671).
    if (agent.model !== modelBefore) {
      writtenFields.add('effort'); writtenFields.add('routing');
      delete agent.effort;
      delete agent.routing;
    }
  }
  if (updates.contextWindow === null) {
    writtenFields.add('contextWindowNotice');
    delete agent.contextWindow;
    delete agent.contextWindowNotice;
  } else if (updates.contextWindow !== undefined) {
    writtenFields.add('contextWindowNotice');
    agent.contextWindow = updates.contextWindow;
    delete agent.contextWindowNotice;
  } else if (preflight.refused && agent.contextWindow === preflight.refused.value) {
    writtenFields.add('contextWindow'); writtenFields.add('contextWindowNotice');
    delete agent.contextWindow;
    agent.contextWindowNotice = preflight.refused.message;
  }
  // Access (#2761): the level is saved, and the legacy flag is written beside it.
  // A legacy on/off alone (an older phone) moves to the nearest level.
  if (updates.access !== undefined || updates.freeAgentMode !== undefined) {
    const current = agentAccess(agent, projectPath);
    const level = isAccessLevel(updates.access)
      ? updates.access
      : accessForLegacyToggle(current, updates.freeAgentMode === true, getPermissionMode(projectPath));
    // A legacy on/off that changes nothing leaves an agent saved before #2761 as it was,
    // so its setup fingerprint and its launch stay exactly as before.
    if (isAccessLevel(updates.access) || agent.access !== undefined || level !== current) {
      writtenFields.add('access'); writtenFields.add('freeAgentMode');
      agent.access = level;
      setOrDrop(agent, 'freeAgentMode', legacyFreeAgentMode(level));
      // A person editing a helper's Access makes it the canonical ceiling for future
      // wakes and Auto reroutes, replacing any stale start_helper requestedAccess (#5260).
      if (agent.parentAgentId) {
        writtenFields.add('requestedAccess');
        agent.requestedAccess = helperRequestedAccessFor(level);
      }
    }
  }
  // The effort comes after the CLI and model, which clear it: a level set with a new model is for that model.
  for (const key of ['effort', 'sandbox', 'approvalPolicy'] as const) {
    if (updates[key] === null) delete agent[key];
    else if (updates[key] !== undefined) Object.assign(agent, { [key]: updates[key] });
  }
  for (const key of ['helperTemplateId', 'lastSleep', 'mission', 'buildCommand', 'testCommand', 'lintCommand', 'sourceControlProvider'] as const) {
    if (updates[key]) Object.assign(agent, { [key]: updates[key] });
    else if (updates[key] !== undefined) delete agent[key];
  }
  // A quarantined session (#3240) is never the resume id again.
  if (updates.lastSessionId !== undefined && !(updates.lastSessionId && agent.quarantinedSessionIds?.includes(updates.lastSessionId))) {
    setOrDrop(agent, 'lastSessionId', updates.lastSessionId);
  }
  if (updates.mcpIds !== undefined) setOrDrop(agent, 'mcpIds', !!updates.mcpIds?.length && updates.mcpIds);
  if (updates.mcpConfigs !== undefined) {
    setOrDrop(agent, 'mcpConfigs', Object.keys(updates.mcpConfigs ?? {}).length > 0 && updates.mcpConfigs);
  }
  if (updates.runtimeMode !== undefined) {
    setOrDrop(agent, 'runtimeMode', (updates.runtimeMode === 'chat' || updates.runtimeMode === 'terminal') && updates.runtimeMode);
  }
  if (updates.idleSleep !== undefined) {
    const idleSleep = normalizeIdleSleep(updates.idleSleep);
    if (idleSleep === 'inherit') delete agent.idleSleep;
    else agent.idleSleep = idleSleep;
  }
  // The policy service has validated this patch. Commit it with the native
  // settings after the same fresh-record authorization check, in one mutation.
  if (orchestration) {
    if (orchestration.config && Object.keys(orchestration.config).length > 0) agent.orchestration = { ...orchestration.config };
    else delete agent.orchestration;
  }
  try {
    await writeCreationMutation(projectPath, agents, agent, importedBefore, { accepted: precondition?.accepted, persistence: precondition?.persistence, persistenceBefore, writtenFields: [...writtenFields], writePrecondition });
    // Guided Save acknowledges durable persistence, not just the debounced cache.
    if (rollbackProvider) await flushAgentConfig(projectPath).catch((error: unknown) => { throw noteFailureStage(error, 'flush'); });
  } catch (err) {
    // writeCreationMutation already retires only this operation's field receipts.
    // A whole-record provider restore here would erase later accepted writers.
    if (persistedChoice) {
      notifyAgentConfigChanged(projectPath);
      if (agent.managed) noteManagedSettingsChanged();
    }
    throw err;
  }
  // The baseline is the exact last acknowledged disk snapshot, including any
  // accepted external merge. Never expose the mutable cache or acknowledge
  // before flush succeeds. Receipt observers cannot undo an acknowledged write.
  if (onPersisted && rollbackProvider) {
    let persisted: DurableAgentConfig | null = null;
    try {
      const saved = configCache.get(projectPath);
      persisted = (saved && baselineOf(saved).find((item) => item.id === agentId)) ?? null;
    } catch { /* telemetry-exempt: missing receipt evidence remains explicitly unverified. */ }
    try { onPersisted(persisted); }
    catch { /* telemetry-exempt: an observer failure must not turn durable success into a failed save. */ }
  }
  if (updates.orchestrator !== undefined) noteProviderSelection(agentId, updates.orchestrator);
  // A managed agent's setup-changed bar compares these with what its session started on.
  // Auto-sleep and the helper template apply at once, but Settings and Preview show them, so they refresh too.
  if (agent.managed && (updates.orchestrator !== undefined || updates.model !== undefined || updates.freeAgentMode !== undefined || updates.access !== undefined || updates.sandbox !== undefined || updates.approvalPolicy !== undefined
    || updates.effort !== undefined || updates.idleSleep !== undefined || updates.helperTemplateId !== undefined
    // The Setup card and the composer show what the next start uses (#2790).
    || updates.contextWindow !== undefined)) noteManagedSettingsChanged();
  await auditChanges('agent', 'agent', agentId, auditBefore, pickAudited(agent, AGENT_AUDIT_CATALOG), AGENT_AUDIT_CATALOG);
  if (identityAuditBefore) await auditChanges('agent', 'agent', agentId, identityAuditBefore, pickAudited(agent, AGENT_IDENTITY_AUDIT_CATALOG), AGENT_IDENTITY_AUDIT_CATALOG);
  // A running chat session picks the new timeout up now.
  if (updates.idleSleep !== undefined) setAgentIdleSleep(agentId, agent.idleSleep);
  // writeCreationMutation awaits the disk write exactly when it has a `before` record.
  return importedBefore ? 'flushed' : 'cached';
}

/** Persist the last CLI session ID for a durable agent */
export async function updateSessionId(projectPath: string, agentId: string, sessionId: string | null): Promise<void> {
  await getDurableConfig(projectPath, agentId, { forLaunch: true });
  await updateDurableConfig(projectPath, agentId, { lastSessionId: sessionId });
}

/** How many quarantined session ids an agent keeps. Older ones are long gone from its resume id. */
const MAX_QUARANTINED_SESSIONS = 20;

/**
 * Stop resuming a native session that fails every turn (#3240): it joins the
 * agent's quarantined ids, and stops being its resume id when it is one. The
 * session history entry stays, so it is still listed under Sessions. Returns
 * whether the resume id was cleared.
 */
export async function quarantineSession(projectPath: string, agentId: string, sessionId: string): Promise<boolean> {
  await getDurableConfig(projectPath, agentId, { forLaunch: true });
  const { agents, agentsById } = await readAgentsEntry(projectPath);
  const agent = agentsById.get(agentId);
  if (!agent) return false;
  const kept = (agent.quarantinedSessionIds ?? []).filter((id) => id !== sessionId);
  agent.quarantinedSessionIds = [...kept, sessionId].slice(-MAX_QUARANTINED_SESSIONS);
  const cleared = agent.lastSessionId === sessionId;
  if (cleared) delete agent.lastSessionId;
  await writeAgents(projectPath, agents);
  return cleared;
}

/** Maximum number of sessions to keep in history per agent */
const MAX_SESSION_HISTORY = 50;

const mostRecentFirst = (a: SessionInfo, b: SessionInfo) => new Date(b.lastActiveAt).getTime() - new Date(a.lastActiveAt).getTime();

/** Add or update a session entry in the agent's session history */
export async function addSessionEntry(projectPath: string, agentId: string, entry: SessionInfo, beforeCommit?: () => void): Promise<void> {
  await getDurableConfig(projectPath, agentId, { forLaunch: true });
  const { agents, agentsById } = await readAgentsEntry(projectPath);
  const agent = agentsById.get(agentId);
  if (!agent) return;

  beforeCommit?.();

  agent.sessionHistory ??= [];

  // Update existing entry or add new one
  const idx = agent.sessionHistory.findIndex((s) => s.sessionId === entry.sessionId);
  if (idx >= 0) {
    // Preserve existing friendly name if the new entry doesn't have one
    agent.sessionHistory[idx] = { ...entry, friendlyName: entry.friendlyName || agent.sessionHistory[idx].friendlyName };
  } else {
    agent.sessionHistory.push(entry);
  }

  // Trim to max size (keep most recent)
  if (agent.sessionHistory.length > MAX_SESSION_HISTORY) {
    agent.sessionHistory = agent.sessionHistory.sort(mostRecentFirst).slice(0, MAX_SESSION_HISTORY);
  }

  // Preserve late history, but never restore an old provider's resume pointer
  // after a saved provider change, or a quarantined session's (#3240).
  const quarantined = agent.quarantinedSessionIds?.includes(entry.sessionId) ?? false;
  if (!quarantined && (!entry.orchestrator || !agent.orchestrator || entry.orchestrator === agent.orchestrator)) {
    agent.lastSessionId = entry.sessionId;
  }

  await writeAgents(projectPath, agents);
}

/**
 * Record that a session is active now: add it to the agent's session history
 * (started now) if it isn't there, otherwise move its lastActiveAt, keeping
 * when it started and its friendly name. Also sets lastSessionId. Chat runs
 * call this when the CLI reports its native session id and when the session
 * ends, so chat sessions reach the Sessions picker the way terminal runs do.
 */
export async function touchSessionEntry(projectPath: string, agentId: string, sessionId: string, orchestrator: OrchestratorId, at: string = new Date().toISOString()): Promise<void> {
  await getDurableConfig(projectPath, agentId, { forLaunch: true });
  const { agentsById } = await readAgentsEntry(projectPath);
  const existing = agentsById.get(agentId)?.sessionHistory?.find((s) => s.sessionId === sessionId);
  await addSessionEntry(projectPath, agentId, {
    sessionId,
    startedAt: existing?.startedAt ?? at,
    lastActiveAt: at,
    orchestrator,
    ...(existing?.friendlyName && { friendlyName: existing.friendlyName }),
  });
}

/** Set or clear the friendly name for a session */
export async function updateSessionName(projectPath: string, agentId: string, sessionId: string, friendlyName: string | null): Promise<void> {
  const { agents, agentsById } = await readAgentsEntry(projectPath);
  const agent = agentsById.get(agentId);
  if (!agent?.sessionHistory) return;

  const session = agent.sessionHistory.find((s) => s.sessionId === sessionId);
  if (!session) return;

  if (friendlyName) session.friendlyName = friendlyName;
  else delete session.friendlyName;

  await writeAgents(projectPath, agents);
}

/** Get session history for an agent */
export async function getSessionHistory(projectPath: string, agentId: string): Promise<SessionInfo[]> {
  const agent = await getDurableConfig(projectPath, agentId);
  if (!agent?.sessionHistory) return [];
  return [...agent.sessionHistory].sort(mostRecentFirst);
}

// ---------------------------------------------------------------------------
// Durable creation (#2226)
//
// beginDurableCreation checks the request, reserves the folder and branch,
// writes the agent's record in a 'creating' state (flushed to disk before any
// git work) and starts the slow part at once: resolving the base commit,
// `git branch`, `git worktree add` (which can take a minute on a big repo) and
// the instruction/config injection. It returns once the record exists, with a
// `done` promise for the rest. createDurable awaits `done`; the asynchronous
// API (agent-creation.ts) returns the id straight away.
//
// Ownership: Clubhouse only ever deletes a folder it made itself (claimed with
// a non-recursive mkdir before `worktree add`, recorded as folderOwned), and a
// branch it created itself (recorded for good on the agent as branchOwned +
// branchStartSha, and deleted only while it still points at that commit and
// is not checked out). A creation interrupted by a quit is found on the
// next launch (once per project) and cleaned up, unless another live Clubhouse
// instance owns it.
// ---------------------------------------------------------------------------

/**
 * Cancel a creation in progress: stops git, removes the partial worktree and
 * any branch Clubhouse made, and removes the agent's record. If the creation
 * finished (ready or failed) just before the cancel took effect, the agent is
 * deleted the normal way instead. Resolves false when the agent is not being
 * created.
 */
export async function cancelDurableCreation(projectPath: string, agentId: string): Promise<boolean> {
  const active = activeCreations.get(agentId);
  if (!(await stopDurableCreation(projectPath, agentId))) return false;
  if ((await readAgentsEntry(active!.projectPath)).agentsById.has(agentId)) {
    await deleteDurable(active!.projectPath, agentId);
  }
  return true;
}

export async function createDurable(
  projectPath: string,
  name: string,
  color: string,
  model?: string,
  useWorktree: boolean = true,
  orchestrator?: OrchestratorId,
  /** Access (#2761): a level, or the legacy Free Agent Mode on/off. Unset gives the Default access. */
  access?: boolean | AccessLevel,
  mcpIds?: string[],
  mcpConfigs?: Record<string, Record<string, string>>,
  worktreeOptions: DurableWorktreeOptions = {},
  copyOptions: DurableCreationCopyOptions = {},
): Promise<DurableAgentConfig> {
  const handle = await beginDurableCreation(projectPath, {
    ...worktreeOptions,
    ...(copyOptions.creationRequestId && { creationRequestId: copyOptions.creationRequestId }),
    name, color, model, useWorktree, orchestrator, mcpIds, mcpConfigs,
    ...(typeof access === 'boolean' ? { freeAgentMode: access } : access !== undefined ? { access } : {}),
  }, { keepFailedRecord: false, ...copyOptions, emitEvents: !!copyOptions.creationRequestId });
  // The caller gets the error, so a failed agent leaves no record behind.
  return handle.done;
}

/**
 * `beforeCommit` runs after the read, right before the new order is accepted
 * (the cache update in writeAgents happens synchronously after it); throwing
 * there leaves the order unchanged.
 */
export async function reorderDurable(projectPath: string, orderedIds: string[], beforeCommit?: () => void): Promise<DurableAgentConfig[]> {
  const result = inNamedOrder(await readAgents(projectPath), orderedIds);
  beforeCommit?.();
  await writeAgents(projectPath, result);
  return result;
}

async function renameDurableGuardedInner(projectPath: string, agentId: string, newName: string): Promise<void> {
  const { agents, agentsById } = await readAgentsEntry(projectPath);
  const agent = agentsById.get(agentId);
  if (!agent) return;
  agent.name = newName;
  await writeAgents(projectPath, agents, false, undefined, undefined, { agentId, fields: ['name'] });
}

async function updateDurableInner(
  projectPath: string,
  agentId: string,
  updates: { name?: string; color?: string; icon?: string | null; emoji?: string | null },
  writePrecondition?: AgentConfigWritePrecondition,
): Promise<void> {
  const entry = await readAgentsEntry(projectPath);
  if (writePrecondition?.prepare) await writePrecondition.prepare();
  writePrecondition?.check();
  const agents = writePrecondition ? cloneAgents(entry.agents) : entry.agents;
  const agent = writePrecondition ? agents.find(row => row.id === agentId) : entry.agentsById.get(agentId);
  if (!agent) return;
  const iconDirectory = path.join(app.getPath('home'), app.isPackaged ? '.clubhouse' : '.clubhouse-dev', 'agent-icons');
  const cleanupIcon = updates.icon !== undefined || updates.emoji !== undefined ? captureIconCleanup(iconDirectory, agentId, [
    { file: agentsConfigPath(projectPath), rows: value => Array.isArray(value) && value.every(isAgentRecord) ? value : undefined },
    { file: agentsBackupPath(projectPath), optional: true, rows: value => Array.isArray(value) && value.every(isAgentRecord) ? value : undefined },
  ], () => { const entry = configCache.get(projectPath); return !!entry && !entry.pendingFlush && !entry.dirty; }) : undefined;
  const auditBefore = pickAudited(agent, AGENT_IDENTITY_AUDIT_CATALOG);
  if (updates.icon !== undefined) setOrDrop(agent, 'icon', updates.icon);
  applyIdentity(agent, updates);
  await writeAgents(projectPath, agents, false, undefined, undefined, { agentId, fields: [...Object.keys(updates), ...(updates.emoji ? ['icon'] : [])] }, writePrecondition);
  writePrecondition?.committed?.();
  if (cleanupIcon) { await flushAgentConfig(projectPath); await cleanupIcon(); }
  await auditChanges('agent', 'agent', agentId, auditBefore, pickAudited(agent, AGENT_IDENTITY_AUDIT_CATALOG), AGENT_IDENTITY_AUDIT_CATALOG);
}

async function deleteDurableGuardedInner(projectPath: string, agentId: string, report?: (outcome: NonNullable<DeleteResult['branch']>) => void): Promise<void> {
  await assertDeleteReview(projectPath, agentId);
  const patch = savePatchScope.getStore();
  patch?.check(projectPath, agentId);
  // Deleting an agent that is still being created stops the creation, which
  // cleans up after itself. If it finished just before the stop took effect,
  // the record is still there and is deleted below like any other (#2226).
  await stopDurableCreation(projectPath, agentId);
  const { agentsById } = await readAgentsEntry(projectPath);
  const agent = agentsById.get(agentId);
  patch?.check(projectPath, agentId, agent ?? null);
  if (!agent) return;

  if (agent.creation?.state === 'creating' && !activeCreations.has(agentId) && isCreationOwnedElsewhere(agent.creation)) {
    throw new Error(`${agent.name} can't be deleted because it is still being created in another Clubhouse window`);
  }

  await assertDeleteReview(projectPath, agentId);
  const branch = agent.worktreePath ? await removeAgentWorktree(projectPath, agent, patch?.witness) : undefined;

  // Re-read: the cache may have been replaced while git ran.
  const agents = await readAgents(projectPath);
  patch?.check(projectPath, agentId, agents.find((row) => row.id === agentId) ?? null);
  if (patch && !patch.worktreeRemoved) throw new SavePatchError('removal_not_observed');
  const released: string[] = [];
  noteDeleteReviewEffect();
  await writeAgents(projectPath, releaseHelpersOf(agents.filter((a) => a.id !== agentId), agentId, released));
  if (patch) patch.recordRemoved = true;
  dropGrantRequestsFor(agentId);
  helpersEnded([agentId, ...released]);
  forgetDelivery(agentId);
  await releaseForeignHelpersOf(projectPath, agentId);
  // Its chat can't be opened any more, so nothing can show its images (#2828)
  // or its conversations (#4485).
  assertRemoteManagementAuthority();
  await removeAgentChatMedia(agentId);
  await removeAgentTranscripts(agentId);
  await afterDeletion(agentId);
  if (branch) report?.(branch);
}

/** The worktree a delete has to save first. With nothing to save, the agent is deleted here and the result comes back instead. */
async function worktreeToSave(projectPath: string, agentId: string): Promise<DeleteResult | { agent: DurableAgentConfig; wt: string }> {
  // Mid-create there is no finished worktree to save; deleting cancels the creation (#2226).
  if (isDurableCreationActive(agentId)) {
    await deleteDurable(projectPath, agentId);
    return { ok: true, message: 'Creation cancelled' };
  }
  const { agentsById } = await readAgentsEntry(projectPath);
  const agent = agentsById.get(agentId);
  if (!agent) return { ok: false, message: 'Agent not found' };

  const wt = agent.worktreePath;
  if (!wt) {
    await deleteDurable(projectPath, agentId);
    return { ok: true, message: 'Deleted (no worktree)' };
  }
  return { agent, wt };
}

async function deleteCommitAndPushGuardedInner(projectPath: string, agentId: string): Promise<DeleteResult> {
  const target = await worktreeToSave(projectPath, agentId);
  if ('ok' in target) return target;
  const { agent, wt } = target;

  let saved: SavedBeforeDelete;
  try {
    saved = await saveWorktreeBeforeDelete(wt, agent, { commitMessage: 'Save work before deletion' });
  } catch (err: any) {
    appLog('core:agent-config', 'error', 'Failed to commit during agent deletion', {
      meta: { agentId, error: err.message },
    });
    return { ok: false, message: saveRefusedMessage(err.message || 'Failed to commit') };
  }

  await deleteDurable(projectPath, agentId);
  return { ok: true, message: savedDeleteMessage(saved) };
}

/**
 * The branch an agent's work is saved to before deletion: `<name>/cleanup`.
 * Names can be renamed freely after creation, so when that is not a valid
 * branch name this falls back to the standby branch's prefix, then the id.
 */
export function cleanupBranchFor(agent: Pick<DurableAgentConfig, 'id' | 'name' | 'branch'>): string {
  const standbyPrefix = agent.branch?.endsWith('/standby') ? agent.branch.slice(0, -'/standby'.length) : undefined;
  for (const prefix of [agent.name, standbyPrefix, agent.id]) {
    if (!prefix) continue;
    const candidate = `${prefix}/cleanup`;
    if (!validateAgentGitName(candidate, 'branch')) return candidate;
  }
  return 'clubhouse-agent/cleanup';
}

async function deleteWithCleanupBranchGuardedInner(projectPath: string, agentId: string): Promise<DeleteResult> {
  const target = await worktreeToSave(projectPath, agentId);
  if ('ok' in target) return target;
  const { agent, wt } = target;

  const cleanupBranch = cleanupBranchFor(agent);

  let onCleanupBranch = false;
  let saved: SavedBeforeDelete;
  try {
    // Preflight session config classification before creating or switching branches.
    await planWorktreeSessionConfigSave(wt);
    let existingCleanupBranch = false;
    try {
      const tip = (await execGitFileAsync(['rev-parse', '--verify', '--quiet', `refs/heads/${cleanupBranch}^{commit}`], wt)).trim();
      existingCleanupBranch = /^[0-9a-f]{40,64}$/i.test(tip);
    } catch {
      // telemetry-exempt: cleanup branch does not exist yet.
    }
    const preflightRemote = (await execGitFileAsync(['remote'], wt, SAVE_MAX_BUFFER)).trim();
    if (existingCleanupBranch) {
      await assertTreeSessionConfigClassifiable(wt, `refs/heads/${cleanupBranch}`);
      if (preflightRemote) {
        await assertNoUnpushedSessionConfigCommits(wt, `refs/heads/${cleanupBranch}`);
      }
    } else if (preflightRemote) {
      await assertNoUnpushedSessionConfigCommits(wt, 'HEAD');
    }

    // Create and checkout cleanup branch
    try {
      await execGitFileAsync(['checkout', '-b', cleanupBranch], wt);
    } catch {
      // Branch may exist, try just checking out
      try {
        await execGitFileAsync(['checkout', cleanupBranch], wt);
      } catch (err) {
        throw new Error(`Couldn't switch to ${cleanupBranch}: ${gitFailureText(err)}`);
      }
    }
    onCleanupBranch = true;

    saved = await saveWorktreeBeforeDelete(wt, agent, {
      commitMessage: 'Cleanup: save work before agent deletion',
      branch: cleanupBranch,
    });
  } catch (err: any) {
    appLog('core:agent-config', 'error', 'Failed to create cleanup branch during agent deletion', {
      meta: { agentId, error: err.message },
    });
    // Left on the cleanup branch: its files are intact there, and switching back could fail too.
    const where = onCleanupBranch ? ` The worktree is now on ${cleanupBranch}.` : '';
    return { ok: false, message: saveRefusedMessage(err.message || 'Failed to create cleanup branch', where) };
  }

  await deleteDurable(projectPath, agentId);
  return { ok: true, message: savedDeleteMessage(saved, cleanupBranch) };
}

/** Saving a patch is for the person at this computer, not for a delete an agent asked for and someone reviewed. */
function assertNotReviewed(): void {
  if (hasDeleteReview()) throw new SavePatchError('reviewed_delete');
}

function savePatchFailure(error: unknown, scope?: SavePatchScope): DeleteResult {
  const refused = savePatchRefusal(error);
  appLog('core:agent-config', 'info', 'Plain patch deletion refused', { meta: { reason: refused.code } });
  if (scope?.removalAttempted && !scope.worktreeRemoved && scope.patchIntact()) {
    return {
      ok: false,
      message: `The patch at ${scope.savePath} is complete: it holds everything that was in the worktree when the removal started, except ignored files. The worktree was not removed completely; a file in it may still be open in another program. `
        + 'Anything written there since then is not in the patch.',
    };
  }
  const disposition = scope?.recordRemoved ? 'The worktree was removed and its agent record changed; later cleanup did not finish.'
    : scope?.worktreeRemoved ? 'Worktree removal was observed; agent membership cleanup remains pending.'
      : scope?.removalAttempted ? 'Removal was attempted; the original worktree disposition is unknown.' : 'Nothing was stopped or deleted.';
  return { ok: false, message: `${refused.message} ${disposition} Any saved patch was kept.`, ...(scope?.branch && { branch: structuredClone(scope.branch) }) };
}

/** The folders of all registered projects. Refuses when one is in the worktree, because it would be deleted too. */
async function projectsOutside(root: string, projectPath: string): Promise<string[]> {
  const { projects, readable } = await peekProjectsChecked();
  if (!readable || !projects.some((project) => project.path === projectPath)) throw new SavePatchError('projects_unreadable');
  const realRoot = await fsp.realpath(root);
  for (const project of projects) {
    if (isWithin(realRoot, await orIfMissing(fsp.realpath(project.path), project.path))) throw new SavePatchError('project_in_worktree');
  }
  return projects.map((project) => project.path);
}

/** The agent and worktree a patch is saved from. Changes nothing; refuses an agent that can't be saved this way. */
async function captureSavePatchSource(projectPath: string, agentId: string, expected?: Readonly<DurableAgentConfig>, windowCurrent: () => void = () => {}) {
  assertNotReviewed();
  windowCurrent();
  await assertDeleteReview(projectPath, agentId);
  if (isDurableCreationActive(agentId)) throw new SavePatchError('creation_in_progress');
  const agent = (await readAgentsEntry(projectPath)).agentsById.get(agentId);
  if (!agent?.worktreePath || isDisposedAgent(agent) || agent.creation?.state === 'creating') throw new SavePatchError('finished_worktree_required');
  const root = agent.worktreePath, record = JSON.stringify(agent);
  let retired = false;
  const check = (row: DurableAgentConfig | null | undefined = configCache.get(projectPath)?.agentsById.get(agentId)) => {
    windowCurrent();
    if (retired || (row !== undefined && JSON.stringify(row) !== record)) throw new SavePatchError('agent_changed');
    const running = [...agentRegistry.getAllRegistrations()].some(([id, { cwd }]) => cwd && isWithin(root, cwd) && isAgentRunning(id));
    if (running || isAgentRunning(agentId) || isDurableCreationActive(agentId)) throw new SavePatchError('not_stopped');
  };
  if (expected) check(expected);
  check();
  const witness = await witnessWorktree(root);
  if (!witness?.identity) throw new SavePatchError('finished_worktree_required');
  const { listHelpersEverywhere } = await import('./helper-index');
  if ((await listHelpersEverywhere(projectPath, agentId)).length > 0) throw new SavePatchError('has_helpers');
  // A repository of its own at that path would go with all its commits.
  if (await sharedGitDir(projectPath) !== await sharedGitDir(root)) throw new SavePatchError('worktree_replaced');
  const head = await worktreeHead(root);
  if (head.ref !== (agent.branch ? `refs/heads/${agent.branch}` : 'HEAD')) throw new SavePatchError('other_branch');
  const base = await patchBase(root, agent.branch, agent.branchStartSha);
  const ignored = await listIgnored(root);
  check();
  return {
    projectPath, agentId, root, witness, base, ignored, check,
    /** Every later check refuses. */
    retire() { retired = true; },
    /** The worktree as a tree, when its commit, its ignored files and the projects around it are as captured. */
    async snapshot(): Promise<{ tree: string; projects: string[] }> {
      const projects = await projectsOutside(root, projectPath);
      if ((await worktreeHead(root)).commit !== head.commit || (await listIgnored(root)).digest !== ignored.digest) throw new SavePatchError('worktree_changed');
      return { tree: await snapshotWorktree(root, base), projects };
    },
  };
}
type SavePatchSource = Awaited<ReturnType<typeof captureSavePatchSource>>;

/** What the delete dialog shows before a patch is saved. Already refuses a worktree that no patch could hold. */
export async function captureSavePatchPreview(projectPath: string, agentId: string, windowCurrent?: () => void): Promise<SavePatchSource> {
  const source = await captureSavePatchSource(projectPath, agentId, undefined, windowCurrent);
  await source.snapshot();
  source.check();
  return source;
}

const savePatchPreview = new AsyncLocalStorage<{ source: SavePatchSource; current(): void; admit(): void }>();
/** Saves from what the dialog showed. Only the dialog's own window creates this scope; `admit` runs before the first removal. */
export function withSavePatchPreview<T>(source: SavePatchSource, current: () => void, operation: () => Promise<T>, admit: () => void = current): Promise<T> {
  current();
  source.check();
  return savePatchPreview.run({ source, current, admit }, operation);
}

/** Saves the patch and proves it. The delete itself only happens in `run`. */
export async function prepareSaveAsPatch(projectPath: string, agentId: string, savePath: string, expected?: Readonly<DurableAgentConfig>) {
  assertNotReviewed();
  const preview = savePatchPreview.getStore();
  const source = preview?.source ?? await captureSavePatchSource(projectPath, agentId, expected);
  const isSource = (project: string, agent: string) => source.projectPath === project && source.agentId === agent;
  if (!isSource(projectPath, agentId)) throw new SavePatchError('agent_changed');
  if (expected) source.check(expected);
  preview?.current();
  if (!preview && source.ignored.summary.files + source.ignored.summary.folders > 0) throw new SavePatchError('preview_required');
  const { tree, projects } = await source.snapshot();
  const assertSaved = await writeProvenPatch(source.root, source.base, tree, savePath, projects);
  const scope: SavePatchScope = {
    savePath, witness: source.witness, removalAttempted: false, worktreeRemoved: false, recordRemoved: false,
    check(project, agent, row) {
      preview?.current();
      if (!isSource(project, agent)) throw new SavePatchError('agent_changed');
      source.check(row);
      assertSaved();
    },
    patchIntact() {
      try {
        assertSaved();
        return true;
      } catch {
        // telemetry-exempt: a patch that was changed or removed is an answer here; the delete's own failure is logged.
        return false;
      }
    },
    async beforeRemoval() {
      // A snapshot's own checks can take a while, so the files are looked at once more after them.
      if ((await source.snapshot()).tree !== tree || await worktreeTree(source.root) !== tree
        || (await listIgnored(source.root)).digest !== source.ignored.digest) throw new SavePatchError('worktree_changed');
      scope.check(projectPath, agentId);
      if (!scope.removalAttempted) preview?.admit();
    },
  };
  let used = false;
  return {
    current: () => scope.check(projectPath, agentId),
    failure: (error: unknown) => savePatchFailure(error, scope),
    async run<T>(operation: () => Promise<T>): Promise<T> {
      assertNotReviewed();
      scope.check(projectPath, agentId);
      if (used) throw new SavePatchError('patch_changed');
      used = true;
      return await savePatchScope.run(scope, operation);
    },
  };
}

async function deleteSaveAsPatchGuardedInner(projectPath: string, agentId: string, savePath: string): Promise<DeleteResult> {
  const scope = savePatchScope.getStore();
  try {
    if (!scope) {
      const prepared = await prepareSaveAsPatch(projectPath, agentId, savePath);
      return await prepared.run(() => deleteSaveAsPatchGuardedInner(projectPath, agentId, savePath));
    }
    assertNotReviewed();
    if (scope.savePath !== savePath) throw new SavePatchError('patch_changed');
    let branch: DeleteResult['branch'];
    await deleteDurable(projectPath, agentId, (value) => { branch = value; });
    if (!scope.worktreeRemoved || !scope.recordRemoved) throw new SavePatchError('removal_not_observed');
    return { ok: true, message: `Patch saved to ${savePath}`, ...(branch && { branch }) };
  } catch (error) {
    return savePatchFailure(error, scope);
  }
}

async function deleteForceGuardedInner(projectPath: string, agentId: string): Promise<DeleteResult> {
  try {
    const agent = await getDurableConfig(projectPath, agentId);
    let branch: DeleteResult['branch'];
    await deleteDurable(projectPath, agentId, (value) => { branch = value; });
    return { ok: true, message: agent?.worktreePath ? 'Deleted the agent and its worktree' : 'Deleted the agent', ...(branch && { branch }) };
  } catch (err: any) {
    return { ok: false, message: err.message || 'Failed to force delete' };
  }
}

async function deleteUnregisterGuardedInner(projectPath: string, agentId: string): Promise<DeleteResult> {
  // "Remove from list" keeps the files, which a creation in progress cannot promise (#2226).
  const creating = creationInProgressResult(agentId);
  if (creating) return creating;
  const agents = await readAgents(projectPath);
  const creatingElsewhere = agents.find((a) => a.id === agentId);
  if (creatingElsewhere?.creation?.state === 'creating' && isCreationOwnedElsewhere(creatingElsewhere.creation)) {
    return { ok: false, message: 'The agent is still being created in another Clubhouse window' };
  }
  const filtered = agents.filter((a) => a.id !== agentId);
  const released: string[] = [];
  await assertDeleteReview(projectPath, agentId);
  noteDeleteReviewEffect();
  await writeAgents(projectPath, releaseHelpersOf(filtered, agentId, released));
  if (filtered.length < agents.length) dropGrantRequestsFor(agentId);
  helpersEnded([agentId, ...released]);
  forgetDelivery(agentId);
  await releaseForeignHelpersOf(projectPath, agentId);
  // Only when it was in this project: chat files are keyed by agent id alone (#2828, #4485).
  if (filtered.length < agents.length) {
    await removeAgentChatMedia(agentId);
    await removeAgentTranscripts(agentId);
    await afterDeletion(agentId);
  }
  const agent = agents.find((a) => a.id === agentId);
  return { ok: true, message: 'Removed from agents list (files left on disk)', ...(agent?.branch && { branch: { status: 'kept' as const, reason: 'worktree kept' } }) };
}

/**
 * Take deleted helpers' records out of agents.json, once `save` has kept them
 * elsewhere. Leaves alone every id that isn't a deleted helper here and every
 * record that changed while it was saved, and takes nothing from a list that
 * may be missing records. Returns the ids taken, when agents.json is written.
 */
export async function takeDisposedRows(
  projectPath: string, ids: ReadonlySet<string>, save: (rows: DurableAgentConfig[]) => Promise<void>,
): Promise<string[]> {
  if (!(await peekDurableConfigsComplete(projectPath)).complete) return [];
  const rows = cloneAgents((await readAgents(projectPath)).filter((agent) => ids.has(agent.id) && isDisposedAgent(agent)));
  if (!rows.length || !(await peekDurableConfigsComplete(projectPath)).complete) return [];
  await save(rows);
  const saved = new Map(rows.map((agent) => [agent.id, JSON.stringify(agent)]));
  const agents = await readAgents(projectPath);
  const kept = agents.filter((agent) => !saved.has(agent.id) || saved.get(agent.id) !== JSON.stringify(agent));
  if (kept.length === agents.length) return [];
  await writeAgents(projectPath, kept);
  await flushAgentConfig(projectPath);
  const left = new Set(kept.map((agent) => agent.id));
  return rows.map((agent) => agent.id).filter((id) => !left.has(id));
}

// --- Helpers (#2224) ---
//
// A helper is a durable agent whose `parentAgentId` names another durable
// agent, in the same project or, with `parentProjectPath` (#2511), in another
// one. Disposing a helper removes its worktree and branch but keeps its row
// and session history with `disposedAt` set. The functions here that take a
// parent's project only see helpers in that project; helper-index.ts finds
// them in every project.

/**
 * The helpers of an agent in sidebar order: direct ones, or every live helper
 * below it with `recursive`. Disposed ones only when asked (never recursive).
 */
export async function listHelpers(
  projectPath: string,
  agentId: string,
  options: { includeDisposed?: boolean; recursive?: boolean } = {},
): Promise<DurableAgentConfig[]> {
  const agents = [...await peekDurableConfigs(projectPath)];
  if (options.recursive) return liveDescendants(agents, agentId);
  return agents.filter((a) => isLocalHelperOf(a, agentId) && (options.includeDisposed || !isDisposedAgent(a)));
}

/** Parameters for atomically reassigning a helper's managing orchestrator (#5888). */
export interface TransferHelperParentParams {
  expectedParentId: string;
  newParentId: string;
  /** The new manager's project path; stored as `parentProjectPath` only when it differs from the helper's project. */
  newParentProjectPath: string;
  /** Optional predicate run under `withAgentActivity` right before committing; return a refusal reason to abort. */
  guard?: (agent: Readonly<DurableAgentConfig>) => string | null;
}

/**
 * Atomically reassign a helper's managing orchestrator (`parentAgentId` and
 * `parentProjectPath`) without touching its worktree, branch, session or files
 * (#5888). Serialized under `withAgentActivity` so concurrent config edits,
 * wakes or disposals cannot interleave.
 */
async function transferHelperParentGuardedInner(
  projectPath: string,
  helperId: string,
  params: TransferHelperParentParams,
): Promise<DurableAgentConfig> {
  const { expectedParentId, newParentId, newParentProjectPath, guard } = params;
  const sameProject = await isSameProject(projectPath, newParentProjectPath);
  const { agents, agentsById } = await readAgentsEntry(projectPath);
  const agent = agentsById.get(helperId);
  if (!agent) throw new Error('Helper not found');
  if (isDisposedAgent(agent)) throw new Error('A disposed helper cannot be transferred');
  if (!agent.parentAgentId) throw new Error('Only helper agents can be transferred');
  if (agent.scribe === true) throw new Error('A Scribe helper cannot be transferred');
  if (agent.controllerHelper === true) throw new Error('A Dispatcher controller helper cannot be transferred');
  if (agent.parentAgentId !== expectedParentId) {
    throw new Error('Helper ownership changed while preparing the transfer');
  }
  if (agent.creation?.state === 'creating') {
    throw new Error('A helper that is still being created cannot be transferred');
  }
  if (agent.creation?.state === 'failed') {
    throw new Error('A helper that failed to create cannot be transferred');
  }
  if (newParentId === helperId) {
    throw new Error('A helper cannot be its own parent');
  }
  if (sameProject) {
    const error = parentLinkError(agents, helperId, newParentId);
    if (error) throw new Error(error);
    if (isDisposedAgent(agentsById.get(newParentId))) {
      throw new Error('A disposed agent cannot manage helpers');
    }
  }
  if (guard) {
    const refusal = guard(agent);
    if (refusal) throw new Error(refusal);
  }
  agent.parentAgentId = newParentId;
  if (sameProject) delete agent.parentProjectPath;
  else agent.parentProjectPath = newParentProjectPath;
  await writeAgents(projectPath, agents);
  return cloneAgent(agent);
}

/**
 * Record how a helper's parent took its work (#2229, #5883). Only a live helper
 * of `parentAgentId` can be handed off. Automatically captures the helper
 * worktree's current HEAD SHA when readable and stores an optional validated
 * `landingCommit` hint. The hand-off record alone is never disposal proof.
 * Returns the stored record. Never disposes.
 */
export async function setHelperHandoff(
  projectPath: string,
  helperId: string,
  parentAgentId: string,
  handoff: { how: HelperHandoffHow; note: string; landingCommit?: string },
): Promise<HelperHandoff> {
  if (!HELPER_HANDOFF_HOWS.includes(handoff.how)) throw new Error(`Unknown handoff: ${String(handoff.how)}`);
  let landingCommit: string | undefined;
  if (handoff.landingCommit !== undefined) {
    const trimmed = handoff.landingCommit.trim();
    if (!LANDING_COMMIT_PATTERN.test(trimmed)) {
      throw new Error('Invalid landingCommit: must be a 7-64 character hex commit SHA');
    }
    landingCommit = trimmed.toLowerCase();
  }
  const { agents, agentsById } = await readAgentsEntry(projectPath);
  const helper = agentsById.get(helperId);
  if (!helper || helper.parentAgentId !== parentAgentId) throw new Error('Not a helper of this agent');
  if (isDisposedAgent(helper)) throw new Error(`${helper.name} was already deleted`);
  let headSha: string | undefined;
  const wt = helper.worktreePath;
  if (wt && await pathExists(path.join(wt, '.git'))) {
    try {
      const sha = (await execGitFileAsync(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], wt)).trim();
      if (SHA_PATTERN.test(sha)) headSha = sha.toLowerCase();
    } catch {
      // telemetry-exempt: HEAD SHA capture at hand-off is advisory and must never fail hand_off
    }
  }
  const record: HelperHandoff = {
    how: handoff.how,
    note: handoff.note,
    at: new Date().toISOString(),
    ...(headSha ? { headSha } : {}),
    ...(landingCommit ? { landingCommit } : {}),
  };
  helper.handoff = record;
  await writeAgents(projectPath, agents);
  return record;
}

/** Check `precondition` and apply `fn` to an agent's record without yielding in between, then save it. A missing agent throws. */
async function mutateGuardedRecord(
  projectPath: string,
  agentId: string,
  precondition: ManagedSetupCommitPrecondition | undefined,
  writtenFields: readonly string[],
  fn: (agent: DurableAgentConfig) => void,
  /** Asked when the write happens, not when the change was requested. */
  deferWrites?: () => boolean | undefined,
): Promise<DurableAgentConfig> {
  const scope = currentCreationGit();
  // Preparation may let the file watcher replace a clean cache. Read the
  // mutation snapshot afterward, so its disk baseline still precedes it.
  if (scope) await scope.assertCurrent();
  if (precondition) await precondition.prepare();
  const { agents, agentsById } = await readAgentsEntry(projectPath);
  const agent = agentsById.get(agentId);
  if (!agent) throw new AgentNotFoundError();
  precondition?.check(agent);
  scope?.assertConsent();
  scope?.assertFilesystem();
  const before = scope ? cloneAgent(agent) : undefined;
  const persistenceBefore = precondition?.persistence ? cloneAgent(agent) : undefined;
  fn(agent);
  await writeCreationMutation(projectPath, agents, agent, before, { deferFlush: deferWrites?.(), accepted: precondition?.accepted, persistence: precondition?.persistence, persistenceBefore, writtenFields });
  return agent;
}

/**
 * Store an agent's own orchestration policy fields (#2228), or clear them all
 * with undefined. Callers go through services/orchestration-policy.ts, which
 * validates, keeps the tool gate in sync and handles helpers on turn-off.
 */
async function setOrchestrationConfigInner(
  projectPath: string,
  agentId: string,
  config: OrchestrationPolicyConfig | undefined,
  precondition?: ManagedSetupCommitPrecondition,
  settingsUpdates?: DurableConfigUpdates,
  identity?: DurableSettingsIdentityPatch,
): Promise<void> {
  if (identity && (!settingsUpdates || !precondition)) throw new Error('Guarded mixed settings required');
  if (settingsUpdates) {
    await updateDurableConfigInner(projectPath, agentId, settingsUpdates, undefined, precondition, { config }, undefined, identity);
    return;
  }
  await mutateGuardedRecord(projectPath, agentId, precondition, ['orchestration'], (agent) => {
    if (config && Object.keys(config).length > 0) agent.orchestration = { ...config };
    else delete agent.orchestration;
  });
}

/**
 * Clubhouse-managed agents (#2819): set or clear what an agent is built from.
 * Written only by services/managed-agents. Clearing leaves the files the last
 * managed start wrote, now the person's to manage. A missing agent throws.
 */
export interface ManagedSetupCommitPrecondition {
  prepare(): Promise<void>;
  check(agent: DurableAgentConfig): void;
  /** Private detached receipt, before synchronous listeners; never authority or a persistence claim. */
  accepted?(snapshot: Readonly<DurableAgentConfig>): void;
  /** Retained until this accepted dirty revision reaches the atomic primary rename. */
  persistence?: SettingsCommitPrecondition;
}

async function setManagedSetupInner(projectPath: string, agentId: string, setup: ManagedAgentSetup | null, precondition?: ManagedSetupCommitPrecondition): Promise<void> {
  let managedBefore!: ReturnType<typeof managedAuditFields>;
  const fields = ['managed', 'switchedToManagedAt'] as const;
  const agent = await mutateGuardedRecord(projectPath, agentId, precondition, fields, (agent) => {
    managedBefore = managedAuditFields(agent);
    if (setup) {
      if (setup.version !== 1 && setup.version !== 2) throw new Error('Managed setup version is unsupported.');
      if (agent.managed && agent.managed.version !== 1 && agent.managed.version !== 2) throw new Error('Saved managed setup version is unsupported.');
      if (agent.managed?.plugins?.length && setup.plugins === undefined) throw new Error('Explicitly preserve or clear managed plugin selections.');
      const plugins = managedPluginSelections(setup.plugins);
      // When it was first switched: tells a saved switch from one that was cut short.
      if (!agent.managed && !agent.switchedToManagedAt) agent.switchedToManagedAt = new Date().toISOString();
      // The Clubhouse MCP part is in every managed setup and can't be left out: the Clubhouse MCP always runs.
      const mcps = setup.mcps.includes(CLUBHOUSE_MCP_PART_ID) ? [...setup.mcps] : [CLUBHOUSE_MCP_PART_ID, ...setup.mcps];
      agent.managed = {
        version: plugins.length ? 2 : 1, blocks: [...setup.blocks], skills: [...setup.skills], mcps,
        ...(plugins.length ? { plugins } : {}),
        ...(setup.templateId ? { templateId: setup.templateId } : {}),
        // Bookkeeping for Details (D90, D91): what start_helper changed, and who saved it when.
        ...(setup.helperChanges ? { helperChanges: { added: [...setup.helperChanges.added], removed: [...setup.helperChanges.removed] } } : {}),
        ...(setup.updatedAt ? { updatedAt: setup.updatedAt } : {}),
        ...(setup.updatedBy ? { updatedBy: setup.updatedBy } : {}),
      };
      // A saved persona or Clubhouse features off stays in the record (saved legacy values are never deleted):
      // nothing reads them while the agent is managed, and Switch to plain finds them as they were.
    } else {
      delete agent.managed;
    }
  }, () => activeCreations.get(agentId)?.deferWritesUntilReady);
  await auditChanges('agent', 'agent', agentId, managedBefore, managedAuditFields(agent), MANAGED_AUDIT_CATALOG);
}

/**
 * A managed setup in the settings audit (D13): whether the agent is managed
 * and the template it came from as values; the part lists only as changed.
 * Part ids say nothing secret, but a list isn't a value to keep.
 */
const MANAGED_AUDIT_CATALOG: Readonly<Record<string, AuditKeyFormat>> = {
  managed: 'value',
  'managed.templateId': 'value',
  'managed.blocks': 'changed',
  'managed.skills': 'changed',
  'managed.mcps': 'changed',
  // Managing an agent clears these two.
  clubhouseFeatures: 'value',
  persona: 'value',
};

function managedAuditFields(agent: DurableAgentConfig): Record<string, unknown> {
  return {
    managed: !!agent.managed,
    'managed.templateId': agent.managed?.templateId,
    'managed.blocks': agent.managed?.blocks,
    'managed.skills': agent.managed?.skills,
    'managed.mcps': agent.managed?.mcps,
    clubhouseFeatures: agent.clubhouseFeatures,
    persona: agent.persona,
  };
}

/**
 * Unmanaged agents (#2893): false turns off Clubhouse hooks (status,
 * permission prompts). The Clubhouse MCP always runs, so it stays on.
 */
async function setClubhouseFeaturesInner(projectPath: string, agentId: string, on: boolean, precondition?: ManagedSetupCommitPrecondition): Promise<void> {
  if (precondition) await precondition.prepare();
  const { agents, agentsById } = await readAgentsEntry(projectPath);
  const agent = agentsById.get(agentId);
  if (!agent) throw new AgentNotFoundError();
  if (agent.managed) throw new ManagedAgentClubhouseFeaturesError();
  precondition?.check(agent);
  const before = { clubhouseFeatures: agent.clubhouseFeatures };
  if (on) delete agent.clubhouseFeatures;
  else agent.clubhouseFeatures = false;
  await writeAgents(projectPath, agents);
  precondition?.accepted?.(cloneAgent(agent));
  await auditChanges('agent', 'agent', agentId, before, { clubhouseFeatures: agent.clubhouseFeatures }, { clubhouseFeatures: 'value' });
}

/** Serialized precondition checked under withAgentActivity before setHelperStartFields writes (#5260). */
export interface HelperStartFieldsGuard {
  /** Require `agent.parentAgentId === parentAgentId` and not disposed; otherwise skip the mutation. */
  parentAgentId?: string;
  /** Require `agent.pendingTask ?? null` to equal this exact value before mutating. */
  expectedPendingTask?: string | null;
  /** Require an additional predicate against the live record under withAgentActivity. */
  match?: (agent: Readonly<DurableAgentConfig>) => boolean;
}

/** What start_helper keeps on a helper (#2227). null clears a field; undefined leaves it. */
export interface HelperStartFields {
  pendingTask?: string | null;
  requestedAccess?: HelperRequestedAccess | null;
  /** What became of a context choice at the start, recorded on the helper's `routing`. */
  routingContext?: HelperContextStatus;
  /** A Scribe's changed watch list, brief or end time. */
  scribeRun?: ScribeRun;
  /**
   * Auto re-routing on wake: switches an Auto helper's CLI/model/effort and
   * saves the new routing decision while keeping its worktree, branch and identity.
   * When the CLI changes, clears the previous CLI's resume session id and context choice.
   */
  reroute?: {
    orchestrator: OrchestratorId;
    model: string | null;
    effort: string | null;
    routing: HelperRouting;
  };
  /** Optional serialized precondition checked under withAgentActivity before writing (#5260). */
  guard?: HelperStartFieldsGuard;
}

/**
 * Record or clear the start_helper fields of a helper (#2227): the task it
 * has yet to receive and the access start asked for. A person's explicit Access
 * edit in updateDurableConfig also keeps requestedAccess in sync (#5260). A
 * missing agent or failed guard is a no-op returning false.
 */
async function setHelperStartFieldsInner(projectPath: string, agentId: string, fields: HelperStartFields): Promise<boolean> {
  const { agents, agentsById } = await readAgentsEntry(projectPath);
  const existing = agentsById.get(agentId);
  if (!existing) return false;
  const { guard } = fields;
  if (guard?.parentAgentId !== undefined && (existing.parentAgentId !== guard.parentAgentId || isDisposedAgent(existing))) return false;
  if (guard?.expectedPendingTask !== undefined && (existing.pendingTask ?? null) !== guard.expectedPendingTask) return false;
  if (guard?.match && !guard.match(existing)) return false;
  const agent = fields.reroute ? cloneAgent(existing) : existing;
  const nextAgents = fields.reroute ? agents.map((entry) => (entry === existing ? agent : entry)) : agents;
  const before = `${agent.pendingTask ?? ''}\0${agent.requestedAccess ?? ''}\0${agent.routing?.context.status ?? ''}`;
  if (fields.scribeRun) agent.scribeRun = structuredClone(fields.scribeRun);
  if (fields.pendingTask !== undefined) setOrDrop(agent, 'pendingTask', fields.pendingTask);
  if (fields.requestedAccess !== undefined) setOrDrop(agent, 'requestedAccess', fields.requestedAccess);
  let reroutedCli: OrchestratorId | undefined;
  if (fields.reroute) {
    const { orchestrator, model, effort, routing } = fields.reroute;
    if (orchestrator !== agent.orchestrator) {
      forgetCliState(agent, agent.orchestrator);
      agent.orchestrator = orchestrator;
      reroutedCli = orchestrator;
    }
    setOrDrop(agent, 'model', model !== 'default' && model);
    setOrDrop(agent, 'effort', effort);
    agent.routing = structuredClone(routing);
  }
  if (fields.routingContext && agent.routing) agent.routing = { ...agent.routing, context: { status: fields.routingContext } };
  if (!fields.reroute && !fields.scribeRun && `${agent.pendingTask ?? ''}\0${agent.requestedAccess ?? ''}\0${agent.routing?.context.status ?? ''}` === before) return true;
  await writeAgents(projectPath, nextAgents);
  if (reroutedCli) noteProviderSelection(agentId, reroutedCli);
  return true;
}

/**
 * Why a helper's creation stops it being disposed, or null. A creation running
 * in this process does not block: disposeAgent cancels it and lets it settle
 * first. One still marked 'creating' that this process is not running (another
 * Clubhouse instance owns it) blocks, since its worktree is not ours to touch.
 */
export function helperCreationBlock(agent: DurableAgentConfig): string | null {
  return agent.creation?.state === 'creating' && !isDurableCreationActive(agent.id)
    ? 'it is still being created in another Clubhouse window'
    : null;
}

/**
 * The delete status checks for an agent before its worktree and branch go:
 * uncommitted files, commits deleting the branch would destroy, and commits
 * not merged into the base branch. Fails closed: if any check can't run, the
 * result carries `error` and disposal is blocked.
 */
export async function getDisposeChecks(
  projectPath: string,
  agentId: string,
  options: { alsoDisposed?: string[] } = {},
): Promise<HelperDisposeChecks> {
  const agentsById = new Map((await peekDurableConfigs(projectPath)).map((agent) => [agent.id, agent]));
  const agent = agentsById.get(agentId);
  if (!agent) return { dirty: 0, unpushed: 0, unmerged: null, error: 'agent not found' };
  const creating = helperCreationBlock(agent);
  if (creating) return { dirty: 0, unpushed: 0, unmerged: null, error: creating };
  if (isDisposedAgent(agent)) return { dirty: 0, unpushed: 0, unmerged: 0 };
  // A creation running here has made nothing anyone worked in; disposing cancels it.
  if (isDurableCreationActive(agentId)) return { dirty: 0, unpushed: 0, unmerged: 0 };
  try {
    // A parent in another project (#2511) has its branch in another repository.
    const parentBranch = agent.parentAgentId && !agent.parentProjectPath ? agentsById.get(agent.parentAgentId)?.branch : undefined;
    return await workLostWith(projectPath, agent, parentBranch, options.alsoDisposed ?? []);
  } catch (err) {
    // telemetry-exempt: the failure blocks disposal and reaches the user in the result
    return { dirty: 0, unpushed: 0, unmerged: null, error: `couldn't check, ${errorText(err)}` };
  }
}

/**
 * Remove a helper's worktree and branch and mark it disposed, keeping its row.
 * With `expectedParentId` (#2229), the helper must still belong to that parent
 * at both reads, otherwise this throws. At the first read nothing has been
 * removed yet. At the re-read after git ran, a helper released meanwhile is
 * not marked disposed: its `worktreePath` is cleared (the folder is gone), it
 * stays an ordinary agent, and the error carries `worktreeRemoved: true`.
 */
async function disposeAgent(projectPath: string, agentId: string, options: { expectedParentId?: string; admitted?: WorktreeWitness | null } = {}): Promise<void> {
  await assertDeleteReview(projectPath, agentId);
  const checkParent = (row: DurableAgentConfig) => {
    if (options.expectedParentId !== undefined && row.parentAgentId !== options.expectedParentId) {
      throw new Error(`${row.name} is no longer a helper of this agent`);
    }
  };
  // A creation still running is cancelled and settled first (#2226): a
  // cancelled creation removes its partial worktree, owned branch and row, so
  // nothing is left to dispose. One that finished just before the cancel took
  // effect is disposed below like any other.
  await stopDurableCreation(projectPath, agentId);
  const { agentsById } = await readAgentsEntry(projectPath);
  const agent = agentsById.get(agentId);
  if (!agent || isDisposedAgent(agent)) return;
  checkParent(agent);
  const creating = helperCreationBlock(agent);
  if (creating) throw new Error(`${agent.name} can't be deleted because ${creating}`);
  await assertDeleteReview(projectPath, agentId);
  // First, so a branch checked out only in one of them can still be cleaned up.
  await removeScratchWorktrees(projectPath, agent);
  if (agent.worktreePath) await removeAgentWorktree(projectPath, agent, options.admitted);

  // Re-read: the cache may have been replaced while git ran.
  const { agents, agentsById: current } = await readAgentsEntry(projectPath);
  const row = current.get(agentId);
  if (!row) return;
  if (options.expectedParentId !== undefined && row.parentAgentId !== options.expectedParentId) {
    // The folder is already gone; don't leave the row pointing at it.
    delete row.worktreePath;
    await writeAgents(projectPath, agents);
    throw Object.assign(
      new Error(`${row.name} stopped being a helper of this agent while it was disposed; its worktree folder was already removed`),
      { worktreeRemoved: true },
    );
  }
  row.disposedAt = new Date().toISOString();
  delete row.worktreePath;
  noteDeleteReviewEffect();
  await writeAgents(projectPath, agents);
  dropGrantRequestsFor(agentId);
  helpersEnded([agentId]);
  // A disposed helper never starts again, and the next one gets a new id: free what its sessions kept.
  forgetDelivery(agentId);
  await afterDeletion(agentId);
}

/**
 * The helper's folder as it is before its checks run, so removal can tell that
 * it is still that one. Throws when that can't be read: looking again later
 * could take a replacement for the folder that was checked.
 */
async function witnessForDispose(agent: DurableAgentConfig): Promise<WorktreeWitness | null | undefined> {
  // A creation still running is cancelled by the disposal itself; its folder isn't settled yet.
  if (!agent.worktreePath || agent.creation?.state === 'creating') return undefined;
  return witnessWorktree(agent.worktreePath);
}

/**
 * Dispose one helper after the delete status checks. With work at risk it
 * changes nothing and returns the checks, unless `force` is set. A check that
 * couldn't run (or a creation owned by another window) blocks even a forced
 * dispose (#2229): force overrides known work, never an unknown.
 */
export async function disposeHelper(
  projectPath: string,
  agentId: string,
  options: { force?: boolean; expectedParentId?: string } = {},
): Promise<DeleteResult & { checks?: HelperDisposeChecks; worktreeRemoved?: boolean }> {
  const { agentsById } = await readAgentsEntry(projectPath);
  const agent = agentsById.get(agentId);
  if (!agent) return { ok: false, message: 'Agent not found' };
  if (options.expectedParentId !== undefined && agent.parentAgentId !== options.expectedParentId) {
    return { ok: false, message: `${agent.name} is no longer a helper of this agent` };
  }
  if (isDisposedAgent(agent)) return { ok: true, message: 'Already deleted' };
  let admitted: WorktreeWitness | null | undefined;
  try {
    admitted = await witnessForDispose(agent);
  } catch (err) {
    // telemetry-exempt: returned to the caller as a failed check
    const error = `couldn't check, ${errorText(err)}`;
    return { ok: false, message: `${agent.name} wasn't deleted (${error})`, checks: { dirty: 0, unpushed: 0, unmerged: null, error } };
  }
  const checks = await getDisposeChecks(projectPath, agentId);
  if (checks.error || (!options.force && hasWorkAtRisk(checks))) {
    return {
      ok: false,
      message: checks.error ? `${agent.name} wasn't deleted (${checks.error})`
        : `${agent.name} has work that deleting would lose${checks.scratch ? `, including in ${checks.scratch.map((entry) => entry.path).join(', ')}` : ''}`,
      checks,
    };
  }
  try {
    await disposeAgent(projectPath, agentId, { expectedParentId: options.expectedParentId, admitted });
  } catch (err) {
    // telemetry-exempt: returned to the caller as a failed result
    const worktreeRemoved = (err as { worktreeRemoved?: unknown } | null)?.worktreeRemoved === true;
    return { ok: false, message: errorText(err), checks, ...(worktreeRemoved ? { worktreeRemoved } : {}) };
  }
  return { ok: true, message: 'Deleted', checks };
}

/** Every live helper below an agent, nearest first. */
function liveDescendants(agents: DurableAgentConfig[], agentId: string): DurableAgentConfig[] {
  const result: DurableAgentConfig[] = [];
  const seen = new Set<string>([agentId]);
  const queue = [agentId];
  while (queue.length > 0) {
    const parentId = queue.shift()!;
    for (const agent of agents) {
      if (!isLocalHelperOf(agent, parentId) || seen.has(agent.id)) continue;
      seen.add(agent.id);
      queue.push(agent.id);
      if (!isDisposedAgent(agent)) result.push(agent);
    }
  }
  return result;
}

/**
 * Settle an orchestrator's helpers before it is deleted, so none is orphaned.
 * Helpers in other projects (#2511) are settled with the rest.
 * - 'dispose' disposes every live helper below it, helpers of helpers too.
 *   It runs the delete status checks first, in every project, before
 *   anything is disposed; if any helper has uncommitted, unpushed or unmerged
 *   work it changes nothing and returns `blocked`, unless `force` is set.
 *   `force` never overrides a check that couldn't run or a helper still being
 *   created: those always block.
 * - 'keep' makes its direct helpers ordinary durable agents. Their own
 *   helpers stay attached to them.
 * `dryRun` runs the checks and reports what would happen without changing
 * anything. The caller stops running helpers first and deletes the
 * orchestrator after.
 */
export async function resolveHelpersForDelete(
  projectPath: string,
  agentId: string,
  choice: HelperDeleteChoice,
  options: { force?: boolean; dryRun?: boolean } = {},
): Promise<HelperCascadeResult> {
  const agents = [...await peekDurableConfigs(projectPath)];
  if (!agents.some((a) => a.id === agentId)) return { ok: false, message: 'Agent not found' };
  const { listHelpersEverywhere } = await import('./helper-index');

  if (choice === 'keep') {
    const released = await listHelpersEverywhere(projectPath, agentId);
    const ids = released.map(({ config }) => config.id);
    if (released.length === 0) return { ok: true, message: 'No helpers', helperIds: [] };
    if (options.dryRun) return { ok: true, message: `Would keep ${released.length} helper(s)`, helperIds: ids };
    const kept: string[] = [];
    // This is an explicit mutation. Verify first, then load the mutable entry
    // so its merge baseline still includes the helper links being removed.
    if (!await getDurableConfig(projectPath, agentId, { forLaunch: true })) throw new AgentNotFoundError();
    const current = await readAgents(projectPath);
    noteDeleteReviewEffect();
    await writeAgents(projectPath, releaseHelpersOf(current, agentId, kept));
    helpersEnded(kept);
    await releaseForeignHelpersOf(projectPath, agentId);
    return { ok: true, message: `Kept ${released.length} helper(s)`, helperIds: ids };
  }

  const helpers = await listHelpersEverywhere(projectPath, agentId, { recursive: true });
  if (helpers.length === 0) return { ok: true, message: 'No helpers', helperIds: [] };

  // Every branch this cascade removes, per project, so one helper's work kept
  // only on a sibling's branch is not counted as safe. Branch names are only
  // compared within a project: another repository's branch of the same name
  // keeps nothing safe.
  const disposedBranches = new Map<string, Set<string>>();
  const branchErrors = new Map<string, string>();
  for (const { projectPath: helperPath, config: helper } of helpers) {
    try {
      const names = disposedBranches.get(helperPath) ?? new Set<string>();
      for (const name of await branchesDisposedWith(helper)) names.add(name);
      disposedBranches.set(helperPath, names);
    } catch (err) {
      // telemetry-exempt: blocks this helper below and reaches the user in the result
      branchErrors.set(helper.id, `couldn't check, ${errorText(err)}`);
    }
  }
  const admitted = new Map<string, WorktreeWitness | null | undefined>();
  const checked = await Promise.all(helpers.map(async ({ projectPath: helperPath, config: helper }) => {
    let branchError = branchErrors.get(helper.id);
    try {
      admitted.set(helper.id, await witnessForDispose(helper));
    } catch (err) {
      // telemetry-exempt: blocks this helper below and reaches the user in the result
      branchError = `couldn't check, ${errorText(err)}`;
    }
    return {
      helper,
      checks: branchError
        ? { dirty: 0, unpushed: 0, unmerged: null, error: branchError }
        : await getDisposeChecks(helperPath, helper.id, { alsoDisposed: [...(disposedBranches.get(helperPath) ?? [])] }),
    };
  }));
  const blocked: HelperDisposeBlock[] = checked
    .filter(({ checks }) => hasWorkAtRisk(checks))
    .map(({ helper, checks }) => ({ agentId: helper.id, name: helper.name, checks }));
  // `force` overrides work at risk only. A check that couldn't run, or a
  // creation still in flight, blocks even a forced dispose (#2228).
  const unchecked = blocked.filter(({ checks }) => !!checks.error);
  if (unchecked.length > 0 && options.force) {
    return {
      ok: false,
      message: unchecked.length === 1
        ? `${unchecked[0].name} couldn't be checked (${unchecked[0].checks.error}), so it can't be deleted, even with force`
        : `${unchecked.length} helpers couldn't be checked, so they can't be deleted, even with force`,
      blocked: unchecked,
    };
  }
  if (blocked.length > 0 && !options.force) {
    return {
      ok: false,
      message: blocked.length === 1
        ? `${blocked[0].name} has work that deleting would lose, or couldn't be checked`
        : `${blocked.length} helpers have work that deleting would lose, or couldn't be checked`,
      blocked,
    };
  }

  if (options.dryRun) {
    return { ok: true, message: `Would delete ${helpers.length} helper(s)`, helperIds: helpers.map(({ config }) => config.id) };
  }
  const disposed: string[] = [];
  const disposedAgents: NonNullable<HelperCascadeResult['disposedAgents']> = [];
  const failed: NonNullable<HelperCascadeResult['failed']> = [];
  for (const { projectPath: helperPath, config: helper } of helpers) {
    try {
      await disposeAgent(helperPath, helper.id, { admitted: admitted.get(helper.id) });
      disposed.push(helper.id);
      disposedAgents.push({ projectPath: helperPath, agentId: helper.id });
    } catch (err) {
      // telemetry-exempt: logged and returned in `failed`; the delete flow reports it
      failed.push({ agentId: helper.id, name: helper.name, reason: errorText(err) });
      logFailure('core:agent-config', 'Failed to dispose a helper', err, { agentId: helper.id, parentId: agentId, helperProject: helperPath }, 'error');
    }
  }
  if (failed.length > 0) {
    return {
      ok: false,
      message: `Deleted ${disposed.length} of ${helpers.length} helpers`,
      helperIds: disposed,
      disposedAgents,
      failed,
    };
  }
  return { ok: true, message: `Deleted ${helpers.length} helper(s)`, helperIds: disposed, disposedAgents };
}

/** Save a cropped PNG data URL as the agent's icon. Returns the filename. */
export async function saveAgentIcon(projectPath: string, agentId: string, dataUrl: string): Promise<string> {
  const base64 = dataUrl.replace(/^data:image\/[\w+.-]+;base64,/, '');
  const filename = await writeAgentIconFile(agentId, Buffer.from(base64, 'base64'), 'png');
  await updateDurable(projectPath, agentId, { icon: filename, emoji: null });
  return filename;
}

/** Remove agent icon metadata and file. */
export async function removeAgentIcon(projectPath: string, agentId: string): Promise<void> {
  await updateDurable(projectPath, agentId, { icon: null });
}

export async function updateDurableConfig(projectPath: string, agentId: string, updates: DurableConfigUpdates, beforeCommit?: () => void | Promise<void>, precondition?: ManagedSetupCommitPrecondition, onPersisted?: (snapshot: Readonly<DurableAgentConfig> | null) => void, identity?: DurableSettingsIdentityPatch, writePrecondition?: AgentConfigWritePrecondition): Promise<void> {
  await updateDurableConfigPersisting(projectPath, agentId, updates, beforeCommit, precondition, onPersisted, identity, writePrecondition);
}

/** updateDurableConfig, resolving with how far the save got (#5335). */
function updateDurableConfigPersisting(...[projectPath, agentId, updates, beforeCommit, precondition, onPersisted, identity, writePrecondition]: Parameters<typeof updateDurableConfig>): Promise<DurableConfigPersistence> {
  if (!identity && Object.keys(updates).every((key) => key === 'lastSessionId' || key === 'lastSleep')) return updateDurableConfigInner(projectPath, agentId, updates, beforeCommit, precondition, undefined, onPersisted, undefined, writePrecondition);
  return withAgentActivity(agentId, () => updateDurableConfigInner(projectPath, agentId, updates, beforeCommit, precondition, undefined, onPersisted, identity, writePrecondition));
}

/**
 * `updateDurableConfig` for a caller that branches on the outcome (#5335):
 * it resolves with a typed result instead of throwing. Same write path and
 * the same checks, so it accepts and refuses exactly what that does.
 */
export async function updateDurableConfigResult(projectPath: string, agentId: string, updates: DurableConfigUpdates): Promise<DurableConfigUpdateResult> {
  try {
    return { ok: true, persistence: await updateDurableConfigPersisting(projectPath, agentId, updates) };
  } catch (error) {
    // telemetry-exempt: not swallowed; the failure goes back to the caller as the typed result.
    return durableConfigFailure(error);
  }
}

/** The same change, run as an activity of the agent it is for. */
function asAgentActivity<Args extends [projectPath: string, agentId: string, ...rest: unknown[]], Result>(
  change: (...args: Args) => Promise<Result>,
): (...args: Args) => Promise<Result> {
  return (...args) => withAgentActivity(args[1], () => change(...args));
}

export const updateDurable = asAgentActivity(updateDurableInner);
export const setOrchestrationConfig = asAgentActivity(setOrchestrationConfigInner);
export const setManagedSetup = asAgentActivity(setManagedSetupInner);
export const setClubhouseFeatures = asAgentActivity(setClubhouseFeaturesInner);
export const setHelperStartFields = asAgentActivity(setHelperStartFieldsInner);
export const renameDurable = asAgentActivity(renameDurableGuardedInner);
export const deleteDurable = asAgentActivity(deleteDurableGuardedInner);
export const deleteCommitAndPush = asAgentActivity(deleteCommitAndPushGuardedInner);
export const deleteWithCleanupBranch = asAgentActivity(deleteWithCleanupBranchGuardedInner);
export const deleteSaveAsPatch = asAgentActivity(deleteSaveAsPatchGuardedInner);
export const deleteForce = asAgentActivity(deleteForceGuardedInner);
export const deleteUnregister = asAgentActivity(deleteUnregisterGuardedInner);
export const transferHelperParent = asAgentActivity(transferHelperParentGuardedInner);
