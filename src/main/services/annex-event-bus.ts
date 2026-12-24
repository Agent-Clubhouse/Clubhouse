import type { AgentHookEvent } from '../../shared/types';
import type { GroupProject, BulletinMessage } from '../../shared/group-project-types';

let active = false;
const clears: Array<() => void> = [];

/** One kind of event. It reaches its listeners only while the bus is active. */
function channel<Args extends unknown[]>() {
  const listeners = new Set<(...args: Args) => void>();
  clears.push(() => listeners.clear());
  return {
    emit(...args: Args): void {
      if (!active) return;
      for (const fn of listeners) fn(...args);
    },
    on(fn: (...args: Args) => void): () => void {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
  };
}

/** `seq` is the PTY's output seq at the end of `data` (see pty-manager). */
export const { emit: emitPtyData, on: onPtyData } = channel<[agentId: string, data: string, seq?: number]>();
export const { emit: emitHookEvent, on: onHookEvent } = channel<[agentId: string, event: AgentHookEvent]>();
export const { emit: emitPtyExit, on: onPtyExit } = channel<[agentId: string, exitCode: number]>();
export const { emit: emitGroupProjectChanged, on: onGroupProjectChanged } = channel<[action: 'created' | 'updated' | 'deleted', project: GroupProject]>();
export const { emit: emitBulletinMessage, on: onBulletinMessage } = channel<[projectId: string, message: BulletinMessage]>();

type ActiveChangeListener = (active: boolean) => void;
const activeChangeListeners = new Set<ActiveChangeListener>();

export function setActive(flag: boolean): void {
  if (active === flag) return;
  active = flag;
  for (const fn of activeChangeListeners) fn(flag);
}

export function isActive(): boolean {
  return active;
}

export function onActiveChange(fn: ActiveChangeListener): () => void {
  activeChangeListeners.add(fn);
  fn(active);
  return () => { activeChangeListeners.delete(fn); };
}

/** Remove all listeners. Used during shutdown. */
export function removeAllListeners(): void {
  for (const clear of clears) clear();
  activeChangeListeners.clear();
}
