/**
 * Feeds the app event bus (#2950) from facts the main process already has:
 * chat events, agent exits, and agent config changes (created, deleted, and
 * which agents are helpers). Agent starts, terminal hooks and project changes
 * publish where they happen (agent-system, hook-server, project-store).
 */

import { isDisposedAgent } from '../../shared/agent-helpers';
import type { AccessLevel } from '../../shared/agent-access';
import { resolveOrchestrationPolicy, type OrchestrationControl } from '../../shared/orchestration-policy';
import { agentAccess } from './free-agent-settings';
import type { DurableAgentConfig } from '../../shared/types';
import { listDurableChecked, onAgentConfigChanged } from './agent-config';
import { onAgentExit } from './agent-exit-broadcast';
import { onChatEvent } from './agent-runtime/chat-event-bus';
import { forgetHookTurn, onAppEvent, publishAppEvent, publishFromChatEvent } from './app-event-bus';
import { appLog } from './log-service';
import { pathExists } from './fs-utils';
import * as projectStore from './project-store';
import { getDispatcherHelpersPath, isDispatcherHelpersPath } from './dispatcher/dispatcher-paths';
import { clearQuickAgentRuns, finishQuickAgentExit, knownQuickAgents, peekQuickAgentName, noteQuickAgentTurn } from './quick-agent-events';

export interface KnownAgent {
  projectPath: string;
  name?: string;
  parentAgentId?: string;
  worktreePath?: string;
  /** True for Dispatcher controller helpers stored in `<baseDir>/dispatcher-helpers/` (#4749). */
  controllerHelper?: true;
  /** True for observe-only Scribe pass helpers (#4750/#4755). */
  scribe?: true;
  /** Registered target project path for a project-targeted controller helper (#4749). */
  targetProjectPath?: string;
  /** Its saved "Let this agent orchestrate" switch. */
  orchestrates?: boolean;
  /** Its saved Access level (#2761). */
  access?: AccessLevel;
  /** While it orchestrates: its saved cross-project helpers switch and approval setting, as its permissions read them (#2960). */
  crossProject?: boolean;
  control?: OrchestrationControl;
  quick?: boolean;
}

/** Agents that exist (created, not disposed), per project, from the last read. */
const projectAgents = new Map<string, Map<string, KnownAgent>>();
/** Every known agent by id, for helper lookups. */
const agents = new Map<string, KnownAgent>();
/** Projects known only from an incomplete read; their first complete one is the baseline. */
const provisional = new Set<string>();
/** Projects already logged as not completely readable, until they are again. */
const unreadable = new Set<string>();
/** Replaced when a project is let go, so a read already under way for it is dropped (#4649). */
const generations = new Map<string, symbol>();
/** Queued diffs not yet finished. */
const queued = new Set<Promise<void>>();

function generationOf(projectPath: string): symbol {
  let generation = generations.get(projectPath);
  if (!generation) generations.set(projectPath, generation = Symbol());
  return generation;
}

function exists(config: DurableAgentConfig): boolean {
  const state = config.creation?.state;
  return state !== 'creating' && state !== 'failed' && !isDisposedAgent(config);
}

function snapshot(projectPath: string, configs: DurableAgentConfig[]): Map<string, KnownAgent> {
  const out = new Map<string, KnownAgent>();
  const isControllerStore = isDispatcherHelpersPath(projectPath);
  for (const c of configs) {
    if (!exists(c)) continue;
    const policy = resolveOrchestrationPolicy(c.orchestration, { helper: !!c.parentAgentId });
    out.set(c.id, {
      projectPath,
      ...(c.name && { name: c.name }),
      ...(c.parentAgentId && { parentAgentId: c.parentAgentId }),
      ...(c.worktreePath && { worktreePath: c.worktreePath }),
      ...((isControllerStore || c.controllerHelper === true) && { controllerHelper: true as const }),
      ...(c.scribe === true && { scribe: true as const }),
      ...(c.targetProjectPath && { targetProjectPath: c.targetProjectPath }),
      ...(c.orchestration?.orchestrate === true && { orchestrates: true }),
      // As launch and Preview read it: a record from before #2761 with its project's old mode.
      access: agentAccess(c, projectPath),
      ...(policy.orchestrate && { crossProject: policy.crossProjectHelpers, control: policy.control }),
    });
  }
  return out;
}

function remember(projectPath: string, next: Map<string, KnownAgent>): void {
  const prev = projectAgents.get(projectPath);
  if (prev) for (const id of prev.keys()) if (!next.has(id)) agents.delete(id);
  for (const [id, a] of next) agents.set(id, a);
  projectAgents.set(projectPath, next);
}

/**
 * Compare a project's agents with the last read and publish created and deleted.
 * Only a complete read can say an agent is gone (#4350): a folder or agents.json
 * that can't be read right now keeps the last known agents until a later change.
 */
export async function diffProjectAgents(projectPath: string): Promise<void> {
  const generation = generationOf(projectPath);
  const letGo = () => generations.get(projectPath) !== generation;
  // The controller-helper store is created on demand: before any controller helper exists,
  // an absent directory is a clean empty baseline, not an unreadable project (#4749).
  if (isDispatcherHelpersPath(projectPath) && !projectAgents.get(projectPath)?.size && !(await pathExists(projectPath))) {
    if (letGo()) return;
    unreadable.delete(projectPath);
    remember(projectPath, new Map());
    return;
  }
  let read: Awaited<ReturnType<typeof listDurableChecked>>;
  try {
    read = await listDurableChecked(projectPath);
  } catch (err) {
    if (letGo()) return;
    // telemetry-exempt: logged; the next change reads again
    appLog('core:app-events', 'warn', 'Could not read agents for created and deleted events', {
      meta: { projectPath, error: err instanceof Error ? err.message : String(err) },
    });
    return;
  }
  if (letGo()) return;
  const prev = projectAgents.get(projectPath);
  // No agents file at all is an empty project only if no agents were known.
  const complete = read.source === 'cache' || read.source === 'primary' || (read.source === 'none' && !prev?.size);
  if (!complete) {
    if (!unreadable.has(projectPath)) {
      unreadable.add(projectPath);
      appLog('core:app-events', 'warn', 'Could not read all of a project’s agents; keeping the last known ones', {
        meta: { projectPath, source: read.source },
      });
    }
    // With nothing known yet, what could be read (the backup) still names agents.
    if (!prev && read.agents.length > 0) {
      remember(projectPath, snapshot(projectPath, [...read.agents]));
      provisional.add(projectPath);
    }
    return;
  }
  unreadable.delete(projectPath);
  const next = snapshot(projectPath, [...read.agents]);
  remember(projectPath, next);
  // The first complete read of a project is the baseline, not a burst of changes.
  if (provisional.delete(projectPath) || !prev) return;
  const fields = (a: KnownAgent) => ({ ...(a.name && { name: a.name }), ...(a.parentAgentId && { parentAgentId: a.parentAgentId }) });
  for (const [id, a] of next) {
    if (!prev.has(id)) publishAppEvent({ type: 'agent.created', agentId: id, projectPath, ...fields(a) });
  }
  for (const [id, a] of prev) {
    if (!next.has(id)) publishAppEvent({ type: 'agent.deleted', agentId: id, projectPath, ...fields(a) });
  }
}

/** Forget a removed project's agents without publishing deletions. */
function forgetProject(projectPath: string): void {
  const prev = projectAgents.get(projectPath);
  if (prev) for (const id of prev.keys()) agents.delete(id);
  projectAgents.delete(projectPath);
  provisional.delete(projectPath);
  unreadable.delete(projectPath);
  generations.delete(projectPath);
}

/** Display lookup from existing maps only, without quick-run expiry side effects. */
export function peekKnownAgentName(agentId: string): string | undefined {
  return agents.get(agentId)?.name ?? peekQuickAgentName(agentId);
}

/** Durable agents, plus quick-run identities retained for delayed event delivery. */
export function knownAgent(agentId: string): KnownAgent | undefined {
  const quick = knownQuickAgents().get(agentId);
  return agents.get(agentId) ?? (quick ? { ...quick, quick: true } : undefined);
}

/** All readable event sources, including quick agents and recent finishes. */
export function knownAgents(): ReadonlyMap<string, KnownAgent> {
  const all = new Map(agents);
  for (const [id, quick] of knownQuickAgents()) all.set(id, { ...quick, quick: true });
  return all;
}

/** The parent of a helper, from the last read of its project. */
export function knownHelperParent(agentId: string): { parentAgentId: string; projectPath: string } | undefined {
  const a = agents.get(agentId);
  return a?.parentAgentId ? { parentAgentId: a.parentAgentId, projectPath: a.projectPath } : undefined;
}

/** True when `agentId` is a known Dispatcher controller helper (#4749). */
export function isKnownControllerHelper(agentId: string | undefined | null): boolean {
  if (!agentId) return false;
  return agents.get(agentId)?.controllerHelper === true;
}

/** True when `agentId` is a known observe-only Scribe pass helper (#4755). */
export function isKnownScribeAgent(agentId: string | undefined | null): boolean {
  if (!agentId) return false;
  return agents.get(agentId)?.scribe === true;
}

let stop: (() => void) | null = null;

/** Start feeding the bus. Reads every project once for the created and deleted baseline. */
export async function startAppEventSources(): Promise<void> {
  if (stop) return;
  // Serialized per project, so two quick writes can't publish the same creation twice.
  const pending = new Map<string, Promise<void>>();
  const queueDiff = (projectPath: string) => {
    const prev = pending.get(projectPath) ?? Promise.resolve();
    const next = prev.then(() => diffProjectAgents(projectPath));
    pending.set(projectPath, next);
    queued.add(next);
    void next.finally(() => {
      queued.delete(next);
      if (pending.get(projectPath) === next) pending.delete(projectPath);
    });
  };
  const unsubs = [
    onChatEvent(publishFromChatEvent),
    onAgentExit((agentId, exitCode, quickRun) => {
      if (quickRun && knownQuickAgents().get(agentId) !== quickRun) return;
      // Quick runs retain their ended state alongside their identity so a
      // late CLI hook cannot end the same run again.
      if (!knownQuickAgents().has(agentId)) forgetHookTurn(agentId);
      publishAppEvent({ type: 'agent.asleep', agentId, exitCode });
      finishQuickAgentExit(agentId, exitCode);
    }),
    onAgentConfigChanged(queueDiff),
    onAppEvent((event) => {
      if (event.type === 'turn.ended') noteQuickAgentTurn(event.agentId, event.outcome);
      if (event.type === 'turn.started') noteQuickAgentTurn(event.agentId);
      // A project added later needs its own baseline, or its first agent goes unreported.
      if (event.type === 'project.added') { queueDiff(event.projectPath); return; }
      if (event.type === 'project.removed') { forgetProject(event.projectPath); return; }
      // A helper's finished turn is its parent's "helper finished".
      if (event.type !== 'turn.ended' || event.outcome !== 'completed') return;
      const parent = knownHelperParent(event.agentId);
      if (parent) publishAppEvent({ type: 'helper.finished', agentId: event.agentId, ...parent, ...(event.chain && { chain: event.chain }) });
    }),
  ];
  stop = () => { for (const u of unsubs) u(); };
  let controllerStore: string | null = null;
  try {
    controllerStore = getDispatcherHelpersPath();
  } catch {
    // telemetry-exempt: baseDir unavailable in isolated test environments without electron mock
  }
  if (controllerStore) queueDiff(controllerStore);
  try {
    const projects = await projectStore.list();
    // Through the queue, so a change read during startup can't be compared with an older baseline.
    for (const p of projects) queueDiff(p.path);
    await Promise.all([
      ...(controllerStore ? [pending.get(controllerStore)] : []),
      ...projects.map((p) => pending.get(p.path)),
    ]);
  } catch (err) {
    // telemetry-exempt: logged; created and deleted events start with the next change
    appLog('core:app-events', 'warn', 'Could not read projects for the agent baseline', {
      meta: { error: err instanceof Error ? err.message : String(err) },
    });
    if (controllerStore) await pending.get(controllerStore);
  }
}

/** Publish "Clubhouse started", once its subscribers are listening. */
export function publishAppStarted(): void {
  publishAppEvent({ type: 'app.started' });
}

/** Test hook: resolves once no queued diff is still reading. */
export async function settleAgentDiffsForTests(): Promise<void> {
  while (queued.size > 0) await Promise.allSettled([...queued]);
}

/** For tests. */
export function stopAppEventSources(): void {
  stop?.();
  stop = null;
  projectAgents.clear();
  agents.clear();
  provisional.clear();
  unreadable.clear();
  generations.clear();
  clearQuickAgentRuns();
}
