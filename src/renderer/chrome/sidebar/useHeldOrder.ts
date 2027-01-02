import { useEffect, useMemo, useRef, useState } from 'react';
import type { Agent } from '../../../shared/types';
import { useChromeStore } from '../chromeStore';
import { holdOrder } from './treeModel';
import { stabilizeAgentsByProject } from './useSidebarOrder';

/**
 * Keeps a Recent order still while someone is using a list (#2116): the
 * pointer is over it, or keyboard focus is in it. Focus from a mouse press
 * doesn't count, so the order moves again once the pointer leaves. Spread
 * `handlers` on the list's container.
 */
export function useHeldOrder<P extends { id: string }>(givenProjects: P[], givenAgents: Record<string, Agent[]>) {
  const projectSort = useChromeStore((s) => s.projectSort);
  const agentSort = useChromeStore((s) => s.agentSort);
  const [pointerInside, setPointerInside] = useState(false);
  const [keysInside, setKeysInside] = useState(false);
  const pointerDown = useRef(false);
  const inUse = pointerInside || keysInside;
  const held = useRef<{ projects: string[]; agents: Record<string, string[]> }>({ projects: [], agents: {} });
  const holdProjects = inUse && projectSort === 'recent';
  const holdAgents = inUse && agentSort === 'recent';
  const prevHeldProjects = useRef<P[]>([]);
  const projects = useMemo(() => {
    const next = holdProjects ? holdOrder(givenProjects, held.current.projects) : givenProjects;
    if (next.length !== prevHeldProjects.current.length || !next.every((p, i) => p === prevHeldProjects.current[i])) {
      prevHeldProjects.current = next;
    }
    return prevHeldProjects.current;
  }, [holdProjects, givenProjects]);
  const prevHeldAgents = useRef<Record<string, Agent[]>>({});
  const agentsByProject = useMemo(() => {
    const next = holdAgents
      ? Object.fromEntries(Object.entries(givenAgents).map(([id, list]) => [id, holdOrder(list, held.current.agents[id] ?? [])]))
      : givenAgents;
    const stable = stabilizeAgentsByProject(prevHeldAgents.current, next);
    prevHeldAgents.current = stable;
    return stable;
  }, [holdAgents, givenAgents]);
  useEffect(() => {
    if (!holdProjects) held.current.projects = givenProjects.map((p) => p.id);
    if (!holdAgents) {
      held.current.agents = Object.fromEntries(Object.entries(givenAgents).map(([id, list]) => [id, list.map((a) => a.id)]));
    }
  }, [holdProjects, holdAgents, givenProjects, givenAgents]);

  const release = () => { pointerDown.current = false; };
  const handlers = {
    onPointerEnter: () => setPointerInside(true),
    onPointerLeave: () => { release(); setPointerInside(false); },
    onPointerDown: () => { pointerDown.current = true; },
    onPointerUp: release,
    onPointerCancel: release,
    // Focus that didn't come from a press arrived by keyboard (Tab, or a return from a menu).
    onFocus: () => { if (!pointerDown.current) setKeysInside(true); },
    onKeyDown: () => setKeysInside(true),
    onBlur: (e: React.FocusEvent) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setKeysInside(false); },
  };
  return { projects, agentsByProject, handlers };
}
