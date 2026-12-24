/**
 * Orchestrator ↔ helper wires as a startup binding source (#2225).
 *
 * A helper is a durable agent whose `parentAgentId` names another agent, in the
 * same project (#2224) or, with `parentProjectPath`, in another one (#2513).
 * The agent config is the source of truth for the wire,
 * so nothing else is persisted: at startup, and whenever a project's agents
 * change, the wires are derived from every registered project's agents and
 * applied through {@link rebuildPersistedBindings}, alongside the canvas wires.
 *
 * Each live parent/helper pair gets an agent-to-agent wire in both
 * directions, shaped like a bidirectional canvas wire, so a canvas showing the
 * same pair binds nothing twice. The source prunes: once a helper is disposed,
 * deleted or reparented, the wires it created go, unless a canvas or zone
 * still has them or the user drew them. A project whose agents can't be read
 * keeps its wires as they are for that run.
 */

import * as projectStore from './project-store';
import { listDurable, onAgentConfigChanged, projectKey } from './agent-config';
import { bindingSignature, startingTools, type CollectedBindings, type PersistedBinding, type PersistedBindingSource } from './persisted-bindings';
import { isDisposedAgent } from '../../shared/agent-helpers';
import type { DurableAgentConfig } from '../../shared/types';
import { AUTOMATIC_CONNECTION_SWITCHES } from '../../shared/connection-grants';
import { logFailure } from './log-failure';
import { registeredProjects, STALE, watchWires, WireSignatures } from './wire-watch';

export const HELPER_WIRE_SOURCE_ID = 'helper-wires';

/**
 * Both directions of one parent ↔ helper pair. Each binding is labelled with
 * its target's project, as a canvas wire is. Empty when either is disposed: a
 * disposed helper keeps its link for history, but has no wire. Both
 * directions start like any new connection: send and wake, no clear or
 * compact (#3333).
 */
export function helperPairBindings(
  parent: DurableAgentConfig,
  helper: DurableAgentConfig,
  helperProjectName?: string,
  parentProjectName?: string,
): PersistedBinding[] {
  if (parent.id === helper.id || isDisposedAgent(helper) || isDisposedAgent(parent)) return [];
  return [
    {
      agentId: parent.id, targetId: helper.id, targetKind: 'agent', label: helper.name, agentName: parent.name, targetName: helper.name,
      ...(helperProjectName ? { projectName: helperProjectName } : {}),
      ...startingTools(AUTOMATIC_CONNECTION_SWITCHES.parentToHelper),
    },
    {
      agentId: helper.id, targetId: parent.id, targetKind: 'agent', label: parent.name, agentName: helper.name, targetName: parent.name,
      ...(parentProjectName ? { projectName: parentProjectName } : {}),
      ...startingTools(AUTOMATIC_CONNECTION_SWITCHES.helperToParent),
    },
  ];
}

/** A project's agents, or null when they couldn't be read. */
export interface ProjectAgents {
  path: string;
  name?: string;
  agents: readonly DurableAgentConfig[] | null;
}

/** The wires of the helpers in one project, wherever their parents are. */
export interface ProjectHelperWires {
  bindings: PersistedBinding[];
  /** Helpers whose parent is in a project that couldn't be read: their wires are unknown. */
  unresolved: string[];
}

/**
 * The helper wires of every readable project, keyed by the path of the
 * project holding the helper. One id map covers all the projects, so a helper
 * gets a wire to a parent in another project (#2513). A parent whose project
 * isn't listed has no wire; one whose project couldn't be read is unresolved.
 */
export async function helperWiresAcrossProjects(projects: readonly ProjectAgents[]): Promise<Map<string, ProjectHelperWires>> {
  const keys = new Map<string, Promise<string>>();
  const keyOf = (p: string) => {
    let key = keys.get(p);
    if (!key) {
      key = projectKey(p);
      keys.set(p, key);
    }
    return key;
  };
  const byKey = new Map<string, { project: ProjectAgents; byId: Map<string, DurableAgentConfig> | null }>();
  for (const project of projects) {
    const key = await keyOf(project.path);
    if (byKey.has(key)) continue;
    byKey.set(key, { project, byId: project.agents ? new Map(project.agents.map((a) => [a.id, a])) : null });
  }
  const out = new Map<string, ProjectHelperWires>();
  for (const project of projects) {
    if (!project.agents || out.has(project.path)) continue;
    const wires: ProjectHelperWires = { bindings: [], unresolved: [] };
    out.set(project.path, wires);
    const ownKey = await keyOf(project.path);
    for (const helper of project.agents) {
      if (!helper.parentAgentId) continue;
      const parentKey = helper.parentProjectPath ? await keyOf(helper.parentProjectPath) : ownKey;
      const home = byKey.get(parentKey);
      if (!home) continue;
      if (!home.byId) {
        wires.unresolved.push(helper.id);
        continue;
      }
      const parent = home.byId.get(helper.parentAgentId);
      if (parent) wires.bindings.push(...helperPairBindings(parent, helper, project.name, home.project.name));
    }
  }
  return out;
}

/** Read each project's agents; one that can't be read is null, and logged. */
async function readProjects(projects: ReadonlyArray<{ path: string; name?: string }>, failure: string): Promise<ProjectAgents[]> {
  const out: ProjectAgents[] = [];
  for (const project of projects) {
    let agents: DurableAgentConfig[] | null;
    try {
      agents = await listDurable(project.path);
    } catch (err) {
      // telemetry-exempt: logged; the caller treats the project's wires as unknown
      logFailure('core:mcp', failure, err, { projectPath: project.path });
      agents = null;
    }
    out.push({ ...project, agents });
  }
  return out;
}

/** Stable description of a project's helper wires, to tell a relevant change from any other write. */
function wireSignature(wires: ProjectHelperWires): string {
  if (wires.unresolved.length > 0) return STALE;
  return wires.bindings
    .map(bindingSignature)
    .sort()
    .join(',');
}

/**
 * A project's signature covers the wires of the helpers it holds, so a change
 * to a parent in another project changes it too.
 */
const signatures = new WireSignatures();
/** projectPath → pairs from the last successful read, kept unverified when a read fails. */
const lastPairs = new Map<string, Array<{ agentId: string; targetId: string }>>();

export const helperWireBindingSource: PersistedBindingSource = {
  id: HELPER_WIRE_SOURCE_ID,
  prune: true,
  async collect(): Promise<CollectedBindings> {
    const listed = await registeredProjects();
    // A project that is no longer registered has no wires: pruned like any other change.
    const listedPaths = new Set(listed.map((p) => p.path));
    for (const projectPath of new Set([...signatures.committed.keys(), ...lastPairs.keys()])) {
      if (listedPaths.has(projectPath)) continue;
      signatures.collected.set(projectPath, '');
      lastPairs.delete(projectPath);
    }
    const projects = await readProjects(
      listed,
      'Could not read agents for helper wires; keeping that project\'s wires as they are',
    );
    const wiresByProject = await helperWiresAcrossProjects(projects);
    const bindings: PersistedBinding[] = [];
    const unverified: Array<{ agentId: string; targetId: string }> = [];
    for (const project of projects) {
      const previous = lastPairs.get(project.path) ?? [];
      const wires = wiresByProject.get(project.path);
      if (!wires) {
        // Unreadable (or listed twice): its wires are kept unverified until a read succeeds.
        if (!project.agents) unverified.push(...previous);
        continue;
      }
      // A helper whose parent's project couldn't be read keeps the wires it had.
      const unresolved = new Set(wires.unresolved);
      const kept = previous.filter((p) => unresolved.has(p.agentId) || unresolved.has(p.targetId));
      unverified.push(...kept);
      signatures.collected.set(project.path, wireSignature(wires));
      lastPairs.set(project.path, [...wires.bindings.map((b) => ({ agentId: b.agentId, targetId: b.targetId })), ...kept]);
      bindings.push(...wires.bindings);
    }
    return { bindings, unverified };
  },
  afterRebuild: (complete) => signatures.afterRebuild(complete),
};

/**
 * Call `onWiresChanged` when a project's helper wires change (a helper is
 * created, disposed, deleted or reparented, or a project is removed). Writes that leave the wires as
 * they were are ignored. A change counts as handled only once a rebuild
 * commits it; until then the check is retried a few times, and the next
 * config write retries it again. Returns an unsubscribe function.
 */
export function watchHelperWires(onWiresChanged: () => unknown): () => void {
  const dirtyProjects = new Set<string>();

  const outOfDate = async (): Promise<Map<string, string>> => {
    const paths = [...dirtyProjects];
    dirtyProjects.clear();
    // A parent in one project wires helpers in others (#2513), so every
    // project's signature is checked, not only the ones that changed.
    let listed: Array<{ path: string; name?: string }> = [];
    let listedOk = false;
    try {
      listed = await registeredProjects();
      listedOk = true;
    } catch (err) {
      // telemetry-exempt: logged; the changed projects are still checked
      logFailure('core:mcp', 'Could not list projects after a config change', err);
    }
    const toRead = [...listed, ...paths.filter((p) => !listed.some((l) => l.path === p)).map((p) => ({ path: p }))];
    const wiresByProject = await helperWiresAcrossProjects(await readProjects(toRead, 'Could not read agents after a config change'));
    const wanted = new Map<string, string>();
    const listedPaths = new Set(listed.map((l) => l.path));
    for (const [projectPath, wires] of wiresByProject) {
      // Collect reads only registered projects, so an unregistered one is held to no wires.
      if (listedOk && !listedPaths.has(projectPath)) continue;
      const signature = wireSignature(wires);
      if (signature !== (signatures.committed.get(projectPath) ?? '')) wanted.set(projectPath, signature);
    }
    if (listedOk) {
      for (const [projectPath, signature] of signatures.committed) {
        if (!listedPaths.has(projectPath) && signature !== '') wanted.set(projectPath, '');
      }
    }
    return wanted;
  };

  const { changed, stop } = watchWires({
    signatures,
    outOfDate,
    rebuild: onWiresChanged,
    readAgain: (missed) => { for (const projectPath of missed) dirtyProjects.add(projectPath); },
    rebuildFailed: 'Helper wire rebuild failed',
    gaveUp: 'Helper wires still out of date after retries; the next agent change retries',
    missedMeta: (missed) => ({ projects: missed }),
  });
  const unsubscribers = [
    onAgentConfigChanged((projectPath) => {
      dirtyProjects.add(projectPath);
      changed();
    }),
    // A removed project's wires go; every check already reads every project.
    projectStore.onProjectsChanged(changed),
  ];
  return () => {
    stop();
    for (const unsubscribe of unsubscribers) unsubscribe();
  };
}

/** For testing: forget the signatures seen so far. */
export function _resetHelperWireSourceForTesting(): void {
  signatures.clear();
  lastPairs.clear();
}
