/** The quick agents other computers and phones see: those started through Annex or Actions, and those started here that the local list still vouches for. */
import { pickFields } from '../../shared/records';
import { agentRegistry } from './agent-registry';
import { noteAgentActivity } from './annex-agent-status';
import { MobileControlError } from './mobile-control';
import * as projectStore from './project-store';
import { knownQuickAgents, type QuickAgentRun, quickRuntimeIsCurrent } from './quick-agent-events';
import type { QuickAgentEntry } from './quick-agent-service';
import { captureReadOnlyProjectWitness } from './read-only-agent-target-witness';

export const trackedQuickAgents = new Map<string, QuickAgentEntry>();
/** Only entries discovered from the local runtime catalog; service starts keep their existing lifecycle. */
export const localQuickRuns = new Map<string, { run: QuickAgentRun; projectId: string; current(): boolean }>();
const localQuickProjectIds = new WeakMap<QuickAgentRun, string>();

export function readLocalQuickProjects(): Promise<Awaited<ReturnType<typeof projectStore.list>>> | undefined {
  if (!localQuickRuns.size && ![...knownQuickAgents().values()].some((run) => run.owner.kind === 'user' && run.finishedAt === undefined)) return undefined;
  return projectStore.peekProjectsChecked({ strict: true }).then((inventory) => inventory.readable ? inventory.projects : []);
}

export function reconcileLocalQuickAgents(projects: Awaited<ReturnType<typeof projectStore.list>>): void {
  const runs = knownQuickAgents();
  const admitted = (run: QuickAgentRun) => run.owner.kind === 'user' && run.finishedAt === undefined
    && projects.some((project) => project.path === run.projectPath)
    && quickRuntimeIsCurrent(run, agentRegistry.get(run.agentId));
  for (const [id, local] of localQuickRuns) {
    if (runs.get(id) !== local.run || !admitted(local.run) || !local.current()
      || !projects.some((project) => project.id === local.projectId && project.path === local.run.projectPath)) {
      untrackQuickAgent(id);
      localQuickRuns.delete(id);
    }
  }
  for (const run of runs.values()) {
    if (trackedQuickAgents.has(run.agentId) || !admitted(run)) continue;
    const project = projects.find((project) => project.path === run.projectPath)!;
    const originalProjectId = localQuickProjectIds.get(run);
    if (originalProjectId !== undefined && originalProjectId !== project.id) continue;
    const entry: QuickAgentEntry = {
      id: run.agentId, name: run.name, kind: 'quick', status: 'running', prompt: '',
      model: run.display?.model ?? null, orchestrator: agentRegistry.get(run.agentId)!.orchestrator,
      freeAgentMode: agentRegistry.get(run.agentId)!.launchAccess?.freeAgentMode ?? false,
      parentAgentId: run.parentAgentId ?? null, projectId: project.id, spawnedAt: run.startedAt,
    };
    // A strict primary-inventory witness fences subsequent awaited lookups, without recovery or writes.
    let witness: ReturnType<typeof captureReadOnlyProjectWitness>;
    try { witness = captureReadOnlyProjectWitness(project); }
    catch { continue; /* telemetry-exempt: uncertain project identity cannot admit a local target. */ }
    localQuickProjectIds.set(run, project.id);
    localQuickRuns.set(run.agentId, { run, projectId: project.id, current: () => run.finishedAt === undefined
      && knownQuickAgents().get(run.agentId) === run && quickRuntimeIsCurrent(run, agentRegistry.get(run.agentId)) && witness.current() });
    setTrackedQuickAgent(run.agentId, entry);
  }
}

export function localQuickTargetCheck(agentId: string): () => void {
  const local = localQuickRuns.get(agentId);
  return () => {
    if (local && (localQuickRuns.get(agentId) !== local || !local.current())) throw new MobileControlError('agent_not_found', 404);
  };
}
/** Pending removals of exited quick agents. Kept out of the entries because those are sent to phones, and a Timeout can't be serialized (#2639). */
export const quickAgentCleanupTimers = new Map<string, ReturnType<typeof setTimeout>>();

/** Quick agents don't inherit a colour: the desktop always draws them gray. */
export const QUICK_AGENT_COLOR = 'gray';

export function cancelQuickAgentCleanup(agentId: string): void {
  clearTimeout(quickAgentCleanupTimers.get(agentId));
  quickAgentCleanupTimers.delete(agentId);
}

export function setTrackedQuickAgent(agentId: string, entry: QuickAgentEntry): void {
  cancelQuickAgentCleanup(agentId);
  trackedQuickAgents.set(agentId, entry);
  noteAgentActivity(agentId, entry.spawnedAt);
}

export function untrackQuickAgent(agentId: string): void {
  cancelQuickAgentCleanup(agentId);
  trackedQuickAgents.delete(agentId);
}

/** What a tracked quick agent sends to controllers. Named, so a field added to the entry stays off the wire until it's listed here. */
export function quickAgentWireFields(qa: QuickAgentEntry) {
  return pickFields(qa, ['id', 'name', 'kind', 'status', 'prompt', 'model', 'orchestrator', 'freeAgentMode', 'parentAgentId',
    'projectId', 'spawnedAt']);
}
