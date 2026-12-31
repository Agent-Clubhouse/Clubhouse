/**
 * What saving an agent's settings does to its record, apart from reading and writing the file.
 * `agent-config.ts` does the save.
 */
import { accessForLegacyToggle, isAccessLevel, legacyFreeAgentMode } from '../../shared/agent-access';
import { validateDurableAgentAutoRouting } from '../../shared/agent-auto-routing';
import { isEffortValue } from '../../shared/agent-helpers';
import { validateExecutionPolicy } from '../../shared/execution-policy';
import { normalizeIdleSleep } from '../../shared/idle-sleep';
import { helperRequestedAccessFor } from '../../shared/orchestration-policy';
import { DurableAgentConfig, DurableConfigUpdates, OrchestratorId } from '../../shared/types';
import { DurableConfigValidationError, validatingField } from './agent-config-store';
import { agentAccess, getPermissionMode } from './free-agent-settings';

/** What the catalog said about a saved context choice, checked before an update touches the agent. */
export interface ContextWindowPreflight {
  /** The project's CLI, for an agent with none of its own. */
  projectCli?: string;
  /** A kept choice the update's model doesn't offer. */
  refused?: { value: string; message: string };
}

/** Main-only non-image identity patch for one guarded mixed settings acceptance. */
export interface DurableSettingsIdentityPatch { name?: string; color?: string; emoji?: string | null }

/** Set an optional field, or drop it when there is nothing to keep. */
export function setOrDrop<K extends keyof DurableAgentConfig>(agent: DurableAgentConfig, key: K, value: DurableAgentConfig[K] | null | false | ''): void {
  if (value) Object.assign(agent, { [key]: value });
  else Reflect.deleteProperty(agent, key);
}

/** An emoji and an image icon are mutually exclusive, so an emoji drops the image. */
export function applyIdentity(agent: DurableAgentConfig, identity: DurableSettingsIdentityPatch): void {
  if (identity.name !== undefined) agent.name = identity.name;
  if (identity.color !== undefined) agent.color = identity.color;
  if (identity.emoji === undefined) return;
  setOrDrop(agent, 'emoji', identity.emoji);
  if (identity.emoji) delete agent.icon;
}

/** Another CLI can't resume this one's session or use its context choice (#2593). `previous` is where the saved sessions came from. */
export function forgetCliState(agent: DurableAgentConfig, previous: OrchestratorId | undefined, keepContextWindow = false): void {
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

/** Refuses a value no agent can be saved with. Called before anything changes, so a bad one never half-applies. */
export function assertValidUpdates(updates: DurableConfigUpdates): void {
  // Each refusal names its field, for the typed result (#5335).
  if (updates.isolateMcps !== undefined && typeof updates.isolateMcps !== 'boolean') {
    throw new DurableConfigValidationError('isolateMcps', 'Isolate MCPs must be true or false.');
  }
  validatingField('sandbox', () => validateExecutionPolicy({ sandbox: updates.sandbox }));
  validatingField('approvalPolicy', () => validateExecutionPolicy({ approvalPolicy: updates.approvalPolicy }));
  if (updates.autoRouting !== undefined && updates.autoRouting !== null) {
    validatingField('autoRouting', () => validateDurableAgentAutoRouting(updates.autoRouting));
  }
  if (updates.effort !== undefined && updates.effort !== null && !isEffortValue(updates.effort)) {
    throw new DurableConfigValidationError('effort', 'effort must be an effort level such as low, medium or high');
  }
  if (updates.helperTemplateId !== undefined && updates.helperTemplateId !== null
    && (typeof updates.helperTemplateId !== 'string' || updates.helperTemplateId.length > 128)) {
    throw new DurableConfigValidationError('helperTemplateId', 'helperTemplateId must be a template id');
  }
}

/**
 * Changes `agent` to what `updates` asks for, with what follows from it: a new CLI or model clears what was chosen
 * for the old one. Every field cleared or set as a result is added to `writtenFields`, so a failed save undoes just
 * those and an edit made elsewhere at the same time is kept. The CLI that older sessions are marked with is not one of them.
 */
export function applyUpdates(agent: DurableAgentConfig, updates: DurableConfigUpdates, { projectPath, preflight, writtenFields }: {
  projectPath: string; preflight: ContextWindowPreflight; writtenFields: Set<string>;
}): void {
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
  if (agent.managed && updates.isolateMcps !== undefined) agent.isolateMcps = updates.isolateMcps;
  if (updates.idleSleep !== undefined) {
    const idleSleep = normalizeIdleSleep(updates.idleSleep);
    if (idleSleep === 'inherit') delete agent.idleSleep;
    else agent.idleSleep = idleSleep;
  }
}
