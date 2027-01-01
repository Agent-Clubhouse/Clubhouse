/**
 * Actions in the renderer (#2953): the list from main, kept fresh by its
 * change broadcast, and names for agents and projects from the stores.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { create } from 'zustand';
import { describeStep, type ActionInput, type ActionNames, type ActionOwner, type ActionView } from '../../../shared/actions';
import { reportChromeActionFailed, type ChromeAction } from '../../chrome/telemetry';
import { useBusy } from '../../hooks/useSaving';
import { addressFromNamespacedId, formatAgentAddress } from '../../../shared/agent-address';
import { useRemoteProjectStore } from '../../stores/remoteProjectStore';
import { DISPATCHER_PROJECT_ID } from '../../../shared/dispatcher-types';
import { useAgentStore } from '../../stores/agentStore';
import { useProjectStore } from '../../stores/projectStore';
import { openSettingsPage } from '../../stores/openSettingsPage';
import { ipcErrorMessage } from '../../utils/ipc-error';
import { closeDispatcher } from '../dispatcher/dispatcherNav';
import { useDispatcherStore } from '../dispatcher/dispatcherStore';
import { useAnnexStore } from '../../stores/annexStore';
import { useGroupProjectStore } from '../../stores/groupProjectStore';
import { useActionsApi, useActionsHost, type ActionsApi } from './ActionsSurface';

/** What the Actions of the computer shown answer, asked again whenever they change. */
export function useActionsRead<T>(read: (api: ActionsApi) => Promise<T>): { value: T | null; error: string | null; reload: () => void } {
  const api = useActionsApi();
  const [value, setValue] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(() => {
    read(api).then((next) => {
      setValue(next);
      setError(null);
    }).catch((err: unknown) => {
      // telemetry-exempt: shown on the page, which offers a retry
      setError(ipcErrorMessage(err));
    });
  }, [api]);
  useEffect(() => {
    reload();
    return api.onChanged(reload);
  }, [reload, api]);
  return { value, error, reload };
}

export function useActionsList(): { actions: ActionView[] | null; error: string | null; reload: () => void } {
  const { value: actions, ...rest } = useActionsRead((api) => api.list());
  return { actions, ...rest };
}

/** One change to an action: whether it is running, and why the last one failed. A failure is reported as `action`, or not when null. */
export function useActionChange() {
  const { run, ...state } = useBusy();
  const change = (action: ChromeAction | null, work: () => Promise<unknown>) => run(work, (err) => {
    if (action) reportChromeActionFailed(action, err);
    return ipcErrorMessage(err);
  });
  return { ...state, change };
}

export interface AgentOption {
  id: string;
  name: string;
  projectId: string;
  worktreePath?: string;
  parentAgentId?: string;
  quick?: boolean;
  remote?: boolean;
}

export interface ProjectOption {
  id: string;
  name: string;
}

/** Agents and projects for trigger pickers and plain-words lines. */
export function useActionNames(): { names: ActionNames; agents: AgentOption[]; projects: ProjectOption[] } {
  const host = useActionsHost();
  const remoteAgents = useRemoteProjectStore((s) => s.remoteAgents);
  const agentMap = useAgentStore((s) => s.agents);
  const projectList = useProjectStore((s) => s.projects);
  const devices = useAnnexStore((s) => s.devices);
  const groupProjects = useGroupProjectStore((s) => s.projects);
  // The Dispatcher by the name the user gave it (#3184).
  const dispatcherName = useDispatcherStore((s) => s.state?.config?.name?.trim() || undefined);
  return useMemo(() => {
    if (host) {
      const options = host.options;
      return { agents: options?.agents ?? [], projects: options?.projects ?? [], names: {
        agent: (id: string) => options?.agents.find(a => a.id === id)?.name,
        project: (id: string) => options?.projects.find(p => p.id === id)?.name,
        groupProject: (id: string) => options?.groupProjects.find(p => p.id === id)?.name,
        device: (id: string) => options?.devices.find(d => d.fingerprint === id)?.alias,
        dispatcher: () => options?.dispatcherName,
      } };
    }
    const projects: ProjectOption[] = projectList.map((p) => ({ id: p.id, name: p.displayName || p.name }));
    const agents: AgentOption[] = Object.values(agentMap)
      .filter((a) => a.kind === 'durable' || a.kind === 'quick')
      .map((a) => ({
        id: a.id, name: a.name, projectId: a.projectId,
        ...(a.worktreePath && { worktreePath: a.worktreePath }),
        ...(a.parentAgentId && { parentAgentId: a.parentAgentId }),
        ...(a.kind === 'quick' && { quick: true }),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const agent of Object.values(remoteAgents)) {
      const address = addressFromNamespacedId(agent.id);
      const device = devices.find((d) => d.fingerprint.toLowerCase() === address?.machine);
      if (!address || !device || device.role !== 'member' || device.kind === 'phone' || device.state !== 'connected' || agent.kind !== 'durable' || agent.projectId.endsWith(`||${DISPATCHER_PROJECT_ID}`)) continue;
      agents.push({ id: formatAgentAddress(address), name: `${agent.name} on ${device.alias || address.machine}`, projectId: agent.projectId, remote: true });
    }
    const projectNames = new Map(projects.map((p) => [p.id, p.name]));
    const agentNames = new Map(agents.map((a) => [a.id, a.name]));
    return {
      names: {
        agent: (id) => agentNames.get(id), project: (id) => projectNames.get(id), dispatcher: () => dispatcherName,
        device: (id) => devices.find((d) => d.fingerprint.toLowerCase() === id.toLowerCase())?.alias || undefined,
        groupProject: (id) => groupProjects.find((p) => p.id === id)?.name,
      },
      agents,
      projects,
    };
  }, [host, agentMap, remoteAgents, projectList, dispatcherName, devices, groupProjects]);
}

const REQUEST_ID = /\breq_[A-Za-z0-9_-]+\b/;

/** An action's name without a raw request ID; the card's Details keep the full name. */
export function actionTitle(action: { name: string; steps?: ActionView['steps'] }, names: ActionNames): string {
  if (!REQUEST_ID.test(action.name)) return action.name;
  const rest = action.name.replace(new RegExp(REQUEST_ID, 'g'), '').replace(/^[\s:·,()[\]-]+|[\s:·,()[\]-]+$/g, '');
  if (rest && !/^(request|action)$/i.test(rest)) return rest;
  return action.steps?.length ? describeStep(action.steps[0], names) : 'Request follow-up';
}

/** "You", the Dispatcher's name, or the agent's name. */
export function ownerLabel(owner: ActionOwner, names: ActionNames): string {
  if (owner.kind === 'user') return 'You';
  if (owner.kind === 'dispatcher') return names.dispatcher?.() || 'Dispatcher';
  if (owner.kind === 'agent') return names.agent(owner.agentId) ?? 'An agent';
  if (owner.kind === 'group_project') return names.groupProject?.(owner.groupProjectId) ?? 'A group project';
  return 'Clubhouse';
}

/** The project an action belongs with in the list: its trigger's, else its first step's. */
export function actionProjectId(a: Pick<ActionView, 'trigger' | 'steps'>, agentProject: (agentId: string) => string | undefined): string | undefined {
  const t = a.trigger;
  if (t.kind === 'event') {
    if (t.source.kind === 'project') return t.source.projectId;
    if (t.source.kind === 'agent') return agentProject(t.source.agentId);
  }
  for (const s of a.steps) {
    if (s.kind === 'quick') return s.projectId;
    const target = s.kind === 'failover_provider' && s.target.kind === 'agent' ? s.target.agentId : 'agentId' in s ? s.agentId : undefined;
    if (target) {
      const p = agentProject(target);
      if (p) return p;
    }
  }
  return undefined;
}

// ── Opening the page and the form from elsewhere ────────────────────────────

interface ActionsNavState {
  /** A form to open when the page shows: a new action pre-filled, or an action to edit. */
  pending: { draft?: Partial<ActionInput>; editId?: string; cardId?: string; groupProjectId?: string } | null;
  setPending: (p: ActionsNavState['pending']) => void;
}

export const useActionsNav = create<ActionsNavState>((set) => ({
  pending: null,
  setPending: (pending) => set({ pending }),
}));

/** Settings > Actions, optionally opening a pre-filled form or an action's card. */
export function openActionsSettings(pending?: ActionsNavState['pending']): void {
  if (pending) useActionsNav.getState().setPending(pending);
  closeDispatcher();
  openSettingsPage('actions');
}
