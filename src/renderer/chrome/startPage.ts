import { useProjectStore } from '../stores/projectStore';
import { useUIStore } from '../stores/uiStore';
import { useQuickAgentStore } from '../stores/quickAgentStore';
import { useAgentStore } from '../stores/agentStore';
import { useChromeStore, type NewAgentOptions } from './chromeStore';
import { isNewChromeEnabled } from './chromeFlag';
import { useQuickPromptStore } from './quickPromptStore';
import { parseNamespacedId } from '../stores/remoteProjectStore';
import { returnToThisMachine, switchHost } from './hosts';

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

/** Whether the New agent page can open: the new shell with a local project or a selected remote host. */
export function canOpenNewAgentPage(): boolean {
  return isNewChromeEnabled() && (!!useUIStore.getState().activeHostId || useProjectStore.getState().projects.length > 0);
}

/**
 * Open the New agent page (#2031) with `kind` chosen and, optionally, a
 * project. Returns false, doing nothing, where it can't open (the legacy shell,
 * no projects, or a `projectId` that is no longer available);
 * the caller decides what to do instead.
 *
 * `onCreated` gets the new agent's id; `onClosed` fires once when the page goes
 * away, with that id or null. With `stayInView` the view underneath stays put
 * after creating, instead of opening the agent.
 */
export function openNewAgentPage(kind: 'durable' | 'quick', projectId?: string, options: NewAgentOptions = {}): boolean {
  if (!isNewChromeEnabled()) return false;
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

/** The New agent page, or the Quick Agent dialog where the page can't open. For the app's own entry points. */
export function openNewAgentOrDialog(kind: 'durable' | 'quick', projectId?: string): void {
  if (!openNewAgentPage(kind, projectId)) useUIStore.getState().openQuickAgentDialog();
}

/** ⌘⇧N: the New agent page with Durable chosen, like the sidebar's New button (#2031). */
export function openNewAgentFromShortcut(): void {
  openNewAgentOrDialog('durable');
}

/**
 * ⌘N (#2812): the one-line quick agent prompt over the current view, where the
 * New agent page could open. A remote host uses the remote New agent page.
 * The legacy shell and local hosts without projects keep the Quick Agent dialog.
 */
export function openQuickPrompt(): void {
  if (isNewChromeEnabled() && useUIStore.getState().activeHostId) {
    openNewAgentPage('quick');
    return;
  }
  if (!canOpenNewAgentPage()) { useUIStore.getState().openQuickAgentDialog(); return; }
  useQuickPromptStore.getState().openPrompt();
}
