import { captureIconCleanup } from './icon-cleanup';
import { asAgentActivity, noteProviderSelection, withAgentActivity } from './agent-transition';
import * as path from 'path';
import { app } from 'electron';
import { DurableAgentConfig, DurableConfigUpdates, OrchestratorId } from '../../shared/types';
import type { DurableWorktreeOptions } from '../../shared/types';
import { type DurableConfigPersistence, type DurableConfigUpdateResult } from '../../shared/durable-config-result';
import { type AccessLevel } from '../../shared/agent-access';
import { resolveOrchestrator } from './agent-system';
import { auditChanges, type AuditKeyFormat } from './settings-audit';
import { contextWindowCheck } from './context-window';
import { setAgentIdleSleep } from './chat-idle-settings';
import { type OrchestrationPolicyConfig } from '../../shared/orchestration-policy';
import { noteManagedSettingsChanged } from './managed-agents/changed-notice';
import { providerDescriptor } from '../../shared/providers/descriptors';
import { AgentNotFoundError, ManagedAgentClubhouseFeaturesError } from './agent-errors';
import { currentCreationGit } from './agent-git';
import { writeAgentIconFile } from './agent-icon-files';
import { inNamedOrder } from '../../shared/named-order';
import {
  type AgentConfigWritePrecondition, agentsBackupPath, agentsConfigPath, baselineOf, cloneAgent, cloneAgents, configCache, durableConfigFailure,
  DurableConfigValidationError, flushAgentConfig, isAgentRecord, noteFailureStage, notifyAgentConfigChanged, readAgents, readAgentsEntry,
  setCreationRecovery, writeAgents,
} from './agent-config-store';
import { getDurableConfig } from './agent-config-queries';
import { beginDurableCreation, type DurableCreationCopyOptions, recoverInterruptedCreations, writeCreationMutation } from './agent-durable-creation';
import { applyIdentity, applyUpdates, assertValidUpdates, type ContextWindowPreflight, type DurableSettingsIdentityPatch, setOrDrop } from './agent-record-update';
import { type ManagedSetupCommitPrecondition, mutateGuardedRecord } from './agent-managed-setup';

export { cancelDurableCreation, cleanupBranchFor, deleteCommitAndPush, deleteDurable, deleteForce, deleteSaveAsPatch, deleteUnregister, deleteWithCleanupBranch } from './agent-deletion';
export { disposeHelper, getDisposeChecks, helperCreationBlock, listHelpers, resolveHelpersForDelete, takeDisposedRows } from './agent-helper-dispose';

export { addSessionEntry, getSessionHistory, quarantineSession, touchSessionEntry, updateSessionName } from './agent-session-history';
export { setClubhouseFeatures, setManagedSetup } from './agent-managed-setup';
export type { ManagedSetupCommitPrecondition } from './agent-managed-setup';
export { setHelperHandoff, setHelperStartFields, transferHelperParent } from './agent-helper-link';
export type { HelperStartFields, HelperStartFieldsGuard, TransferHelperParentParams } from './agent-helper-link';
export type { DurableSettingsIdentityPatch } from './agent-record-update';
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
  CACHED_DURABLE_CONFIGS_MAX_AGENTS, CACHED_DURABLE_CONFIGS_MAX_BYTES, getBackupInfo, getDurableConfig, isLoadedDurableAgentId, listDurable,
  listDurableChecked, peekCachedDurableConfig, peekCachedDurableConfigs, peekDurableConfigs, peekDurableConfigsChecked, peekDurableConfigsComplete,
  readDurableRegistrationLease, restoreFromBackup, type CachedDurableConfigsSnapshot, type DurableRegistrationLease, type DurableSource,
} from './agent-config-queries';
export { setDeletionCleanup } from './agent-ending';
export { deleteAgentBranch, getWorktreeStatus } from './agent-worktree-removal';
export {
  beginDurableCreation, checkDurableCreation, DurableCreationCancelledError, finishImportedCreation, INTERRUPTED_CREATION_REASON,
  isDurableCreationActive, onDurableCreationEvent, preserveImportedCreationFailure, recoverInterruptedCreations, type DurableCreationCopyOptions,
  type DurableCreationHandle, type DurableCreationListener, type DurableCreationRunOptions,
} from './agent-durable-creation';
export { captureSavePatchPreview, prepareSaveAsPatch, withSavePatchPreview } from './agent-patch-delete';
export { AgentNotFoundError, ManagedAgentClubhouseFeaturesError };

setCreationRecovery(recoverInterruptedCreations);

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
  isolateMcps: 'value',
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
  assertValidUpdates(updates);
  if (identity !== undefined && (!precondition || !identity || Array.isArray(identity)
    || Object.keys(identity).some(key => !['name', 'color', 'emoji'].includes(key))
    || identity.name !== undefined && typeof identity.name !== 'string'
    || identity.color !== undefined && typeof identity.color !== 'string'
    || identity.emoji !== undefined && identity.emoji !== null && typeof identity.emoji !== 'string')) throw new DurableConfigValidationError('identity', 'Invalid guarded identity patch');
  if (onPersisted && (!beforeCommit || updates.orchestrator === undefined)) throw new Error('A persistence receipt requires a guided durable commit');
  if (updates.providerTransition !== undefined && !beforeCommit) throw new DurableConfigValidationError('providerTransition', 'providerTransition requires a guided commit');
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
  applyUpdates(agent, updates, { projectPath, preflight, writtenFields });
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
    || updates.isolateMcps !== undefined || updates.effort !== undefined || updates.idleSleep !== undefined || updates.helperTemplateId !== undefined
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

export const updateDurable = asAgentActivity(updateDurableInner);
export const setOrchestrationConfig = asAgentActivity(setOrchestrationConfigInner);
export const renameDurable = asAgentActivity(renameDurableGuardedInner);
