import { useMemo, useRef } from 'react';
import type { Agent } from '../../../shared/types';
import { useChromeStore } from '../chromeStore';
import { sortByRecent, sortProjectsByRecent } from './treeModel';

function sameList<T>(a: readonly T[] | undefined, b: readonly T[]): boolean {
  return a !== undefined && a.length === b.length && a.every((item, i) => item === b[i]);
}

/**
 * Reuses each project's previous `Agent[]` (and the outer map when nothing changed)
 * so memoized `ProjectGroup` instances skip re-rendering on activity ticks or
 * unrelated agent updates.
 */
export function stabilizeAgentsByProject(
  prev: Record<string, Agent[]>,
  next: Record<string, Agent[]>,
): Record<string, Agent[]> {
  let changed = Object.keys(prev).length !== Object.keys(next).length;
  const out: Record<string, Agent[]> = {};
  for (const [id, list] of Object.entries(next)) {
    const prevList = prev[id];
    if (sameList(prevList, list)) {
      out[id] = prevList;
    } else {
      out[id] = list;
      changed = true;
    }
  }
  return changed ? out : prev;
}

/**
 * Projects and their agents in the order the sidebar shows them (#2116):
 * as given (the saved, manual order), or most recent activity first for
 * whichever of the two is set to Recent. The tree and the filter results both
 * use this, so they agree. In Recent, a project row counts its linked copies
 * (`members`) and its running agents on any machine (#3542).
 */
export function useSidebarOrder<P extends { id: string }>(
  projects: P[],
  agentsByProject: Record<string, Agent[]>,
  members?: Readonly<Record<string, readonly string[]>>,
): { projects: P[]; agentsByProject: Record<string, Agent[]> } {
  const projectSort = useChromeStore((s) => s.projectSort);
  const agentSort = useChromeStore((s) => s.agentSort);
  const projectActivity = useChromeStore((s) => s.projectActivity);
  const agentActivity = useChromeStore((s) => s.agentActivity);
  // Agent status events give agentsByProject a new identity without moving
  // any row; the same rows in the same order keep the same array.
  const previous = useRef<P[]>([]);
  const sortedProjects = useMemo(() => {
    const next = projectSort === 'recent' ? sortProjectsByRecent(projects, { projectActivity, members, agentsByProject, agentActivity }) : projects;
    if (!sameList(previous.current, next)) previous.current = next;
    return previous.current;
  }, [projectSort, projects, projectActivity, members, agentsByProject, agentActivity]);
  const previousAgents = useRef<Record<string, Agent[]>>({});
  const sortedAgents = useMemo(() => {
    const next = agentSort === 'recent'
      ? Object.fromEntries(Object.entries(agentsByProject).map(([id, list]) => [id, sortByRecent(list, agentActivity)]))
      : agentsByProject;
    const stable = stabilizeAgentsByProject(previousAgents.current, next);
    previousAgents.current = stable;
    return stable;
  }, [agentSort, agentsByProject, agentActivity]);
  return { projects: sortedProjects, agentsByProject: sortedAgents };
}
