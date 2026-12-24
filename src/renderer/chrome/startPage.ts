import { useProjectStore } from '../stores/projectStore';
import { useUIStore } from '../stores/uiStore';
import { useQuickAgentStore } from '../stores/quickAgentStore';
import { useAgentStore } from '../stores/agentStore';
import { useToastStore } from '../stores/toastStore';
import { useChromeStore, type NewAgentOptions } from './chromeStore';
import { useQuickPromptStore } from './quickPromptStore';
import { parseNamespacedId } from '../stores/remoteProjectStore';
import { returnToThisMachine, switchHost } from './hosts';
import { reportChromeActionFailed } from './telemetry';

/**
 * Open a project's start page: the project header selected with the Agents tab
 * (docs/chrome-redesign-spec.md §2).
 */
export function openStartPage(projectId: string): void {
  const projects = useProjectStore.getState();
  if (projects.activeProjectId !== projectId) projects.setActiveProject(projectId);
  useQuickAgentStore.getState().selectCompleted(null);
  // As a header click: no agent selected, so the project-switch restore keeps the scope.
  useAgentStore.getState().setActiveAgent(null, projectId);
  useChromeStore.getState().setProjectScope(projectId);
  useUIStore.getState().setExplorerTab('agents', projectId);
}

/** Show an agent just made from the New agent page or its template dialogs: the project's start page, then the agent, idle. */
export function openCreatedAgent(projectId: string, agentId: string): void {
  openStartPage(projectId);
  if (useProjectStore.getState().activeProjectId !== projectId) return;
  useChromeStore.getState().setProjectScope(null);
  useUIStore.getState().setExplorerTab('agents', projectId);
  useAgentStore.getState().setActiveAgent(agentId, projectId);
}

/** Whether the New agent page can open: a local project or a selected remote host. */
export function canOpenNewAgentPage(): boolean {
  return !!useUIStore.getState().activeHostId || useProjectStore.getState().projects.length > 0;
}

/**
 * Open the New agent page (#2031) with `kind` chosen and, optionally, a
 * project. Returns false, doing nothing, when there are no projects or the requested project is unavailable;
 * the caller decides what to do instead.
 *
 * `onCreated` gets the new agent's id; `onClosed` fires once when the page goes
 * away, with that id or null. With `stayInView` the view underneath stays put
 * after creating, instead of opening the agent.
 */
export function openNewAgentPage(kind: 'durable' | 'quick', projectId?: string, options: NewAgentOptions = {}): boolean {
  const requestedRemote = projectId ? parseNamespacedId(projectId) : null;
  if (!canOpenNewAgentPage() && !requestedRemote) return false;
  // A project the page can't offer (one since removed) would
  // otherwise quietly start on another project; let the caller fall back.
  const remote = projectId ? parseNamespacedId(projectId) : null;
  if (projectId !== undefined && !remote && !useProjectStore.getState().projects.some((p) => p.id === projectId)) return false;
  if (remote) switchHost(remote.satelliteId);
  else if (projectId) returnToThisMachine(projectId);
  const host = remote?.satelliteId ?? useUIStore.getState().activeHostId;
  const activeProjectId = useProjectStore.getState().activeProjectId;
  const selected = projectId ?? (host && activeProjectId && parseNamespacedId(activeProjectId)?.satelliteId === host ? activeProjectId : undefined);
  useChromeStore.getState().openNewAgent(kind, selected, options);
  return true;
}

function sayAddProjectFirst(): void {
  useToastStore.getState().addToast('Add a project first', 'info', {
    label: 'Add project',
    onClick: () => {
      useProjectStore.getState().pickAndAddProject().catch((err) => reportChromeActionFailed('add_project', err));
    },
  });
}

/**
 * The New agent page, for the app's own entry points. When `projectId` has just
 * been removed the page opens as New does, and with no projects a message says to add one.
 */
export function openNewAgent(kind: 'durable' | 'quick', projectId?: string): void {
  if (!openNewAgentPage(kind, projectId) && !openNewAgentPage(kind)) sayAddProjectFirst();
}

/** ⌘⇧N: the New agent page with Durable chosen, like the sidebar's New button (#2031). */
export function openNewAgentFromShortcut(): void {
  openNewAgent('durable');
}

/**
 * ⌘N (#2812): the one-line quick agent prompt over the current view, where the
 * New agent page could open. A remote host uses the remote New agent page.
 * Without a local project, a message says to add one.
 */
export function openQuickPrompt(): void {
  if (useUIStore.getState().activeHostId) {
    openNewAgentPage('quick');
    return;
  }
  if (!canOpenNewAgentPage()) { sayAddProjectFirst(); return; }
  useQuickPromptStore.getState().openPrompt();
}
