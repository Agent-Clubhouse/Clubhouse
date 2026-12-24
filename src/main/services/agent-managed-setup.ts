/** Changing which parts a managed agent's setup lists, and whether it gets Clubhouse's own features, guarded against a change it wasn't reviewed for. */
import { CLUBHOUSE_MCP_PART_ID, type ManagedAgentSetup, managedPluginSelections } from '../../shared/managed-agents-types';
import { DurableAgentConfig } from '../../shared/types';
import { cloneAgent, readAgentsEntry, writeAgents } from './agent-config-store';
import { activeCreations, writeCreationMutation } from './agent-durable-creation';
import { AgentNotFoundError, ManagedAgentClubhouseFeaturesError } from './agent-errors';
import { currentCreationGit } from './agent-git';
import { asAgentActivity } from './agent-transition';
import { auditChanges, type AuditKeyFormat } from './settings-audit';
import type { SettingsCommitPrecondition } from './settings-store';

/** Check `precondition` and apply `fn` to an agent's record without yielding in between, then save it. A missing agent throws. */
export async function mutateGuardedRecord(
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
export const setManagedSetup = asAgentActivity(setManagedSetupInner);
export const setClubhouseFeatures = asAgentActivity(setClubhouseFeaturesInner);
