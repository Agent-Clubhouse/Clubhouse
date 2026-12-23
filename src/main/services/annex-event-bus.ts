import type { AgentHookEvent } from '../../shared/types';
import type { GroupProject, BulletinMessage } from '../../shared/group-project-types';

/** `seq` is the PTY's output seq at the end of `data` (see pty-manager). */
type PtyDataListener = (agentId: string, data: string, seq?: number) => void;
type HookEventListener = (agentId: string, event: AgentHookEvent) => void;
type PtyExitListener = (agentId: string, exitCode: number) => void;
type GroupProjectChangedListener = (action: 'created' | 'updated' | 'deleted', project: GroupProject) => void;
type BulletinMessageListener = (projectId: string, message: BulletinMessage) => void;
type ActiveChangeListener = (active: boolean) => void;

let active = false;

const ptyDataListeners = new Set<PtyDataListener>();
const hookEventListeners = new Set<HookEventListener>();
const ptyExitListeners = new Set<PtyExitListener>();
const groupProjectChangedListeners = new Set<GroupProjectChangedListener>();
const bulletinMessageListeners = new Set<BulletinMessageListener>();
const activeChangeListeners = new Set<ActiveChangeListener>();

export function setActive(flag: boolean): void {
  if (active === flag) return;
  active = flag;
  for (const fn of activeChangeListeners) fn(flag);
}

export function isActive(): boolean {
  return active;
}

export function emitPtyData(agentId: string, data: string, seq?: number): void {
  if (!active) return;
  for (const fn of ptyDataListeners) fn(agentId, data, seq);
}

export function emitHookEvent(agentId: string, event: AgentHookEvent): void {
  if (!active) return;
  for (const fn of hookEventListeners) fn(agentId, event);
}

export function emitPtyExit(agentId: string, exitCode: number): void {
  if (!active) return;
  for (const fn of ptyExitListeners) fn(agentId, exitCode);
}

export function emitGroupProjectChanged(action: 'created' | 'updated' | 'deleted', project: GroupProject): void {
  if (!active) return;
  for (const fn of groupProjectChangedListeners) fn(action, project);
}

export function emitBulletinMessage(projectId: string, message: BulletinMessage): void {
  if (!active) return;
  for (const fn of bulletinMessageListeners) fn(projectId, message);
}

export function onPtyData(fn: PtyDataListener): () => void {
  ptyDataListeners.add(fn);
  return () => { ptyDataListeners.delete(fn); };
}

export function onHookEvent(fn: HookEventListener): () => void {
  hookEventListeners.add(fn);
  return () => { hookEventListeners.delete(fn); };
}

export function onPtyExit(fn: PtyExitListener): () => void {
  ptyExitListeners.add(fn);
  return () => { ptyExitListeners.delete(fn); };
}

export function onGroupProjectChanged(fn: GroupProjectChangedListener): () => void {
  groupProjectChangedListeners.add(fn);
  return () => { groupProjectChangedListeners.delete(fn); };
}

export function onBulletinMessage(fn: BulletinMessageListener): () => void {
  bulletinMessageListeners.add(fn);
  return () => { bulletinMessageListeners.delete(fn); };
}

export function onActiveChange(fn: ActiveChangeListener): () => void {
  activeChangeListeners.add(fn);
  fn(active);
  return () => { activeChangeListeners.delete(fn); };
}

/** Remove all listeners. Used during shutdown. */
export function removeAllListeners(): void {
  ptyDataListeners.clear();
  hookEventListeners.clear();
  ptyExitListeners.clear();
  groupProjectChangedListeners.clear();
  bulletinMessageListeners.clear();
  activeChangeListeners.clear();
}
