import type { AgentHookEvent } from '../../shared/types';
import type { GroupProject, BulletinMessage } from '../../shared/group-project-types';
import { listenerSet } from '../util/listener-set';

let active = false;
const clears: Array<() => void> = [];

/** One kind of event. It reaches its listeners only while the bus is active. */
function channel<Args extends unknown[]>() {
  const listeners = listenerSet<Args>();
  clears.push(listeners.clear);
  return {
    emit(...args: Args): void {
      if (!active) return;
      listeners.emit(...args);
    },
    on: listeners.on,
  };
}

/** `seq` is the PTY's output seq at the end of `data` (see pty-manager). */
export const { emit: emitPtyData, on: onPtyData } = channel<[agentId: string, data: string, seq?: number]>();
export const { emit: emitHookEvent, on: onHookEvent } = channel<[agentId: string, event: AgentHookEvent]>();
export const { emit: emitPtyExit, on: onPtyExit } = channel<[agentId: string, exitCode: number]>();
export const { emit: emitGroupProjectChanged, on: onGroupProjectChanged } = channel<[action: 'created' | 'updated' | 'deleted', project: GroupProject]>();
export const { emit: emitBulletinMessage, on: onBulletinMessage } = channel<[projectId: string, message: BulletinMessage]>();

type ActiveChangeListener = (active: boolean) => void;
const activeChangeListeners = listenerSet<[active: boolean]>();

export function setActive(flag: boolean): void {
  if (active === flag) return;
  active = flag;
  activeChangeListeners.emit(flag);
}

export function isActive(): boolean {
  return active;
}

export function onActiveChange(fn: ActiveChangeListener): () => void {
  const off = activeChangeListeners.on(fn);
  fn(active);
  return off;
}

/** Remove all listeners. Used during shutdown. */
export function removeAllListeners(): void {
  for (const clear of clears) clear();
  activeChangeListeners.clear();
}
