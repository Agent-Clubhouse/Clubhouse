import { useSyncExternalStore } from 'react';
import type { FileEvent } from '../../shared/plugin-types';
import type { RemoteFileWatchIntent } from '../../shared/remote-file-watch';
import { useAnnexClientStore } from '../stores/annexClientStore';
const WATCH = Symbol('permission-bearing-remote-watch');
type Snapshot = { paused: boolean; revision: number };
interface Capability { permission?: () => boolean | void; watch(glob: string, callback: (events: FileEvent[]) => void): { dispose(): void }; subscribe(listener: () => void): () => void; snapshot(): Snapshot; retry(): void }
const empty: Snapshot = { paused: false, revision: 0 };
export function remoteWatchCapability(files: object): Capability | undefined { return (files as { [WATCH]?: Capability })[WATCH]; }
/** Only trusted Files API construction/rebinding forwards this private capability. */
export function copyRemoteWatchCapability<T extends object>(source: object, target: T): T {
  const capability = remoteWatchCapability(source);
  if (capability) Object.defineProperty(target, WATCH, { value: capability, enumerable: false });
  return target;
}
/** The permission closure is created by createFilesAPI, never inferred from a renderer boolean. */
export function attachRemoteWatch(files: object, host: string, target: RemoteFileWatchIntent['target'], displayRoot: string, permission?: () => boolean | void): Capability {
  const listeners = new Set<() => void>(); let state: Snapshot = { paused: false, revision: 0 };
  const notify = () => { for (const listener of listeners) listener(); };
  const pause = () => { if (!state.paused) { state = { ...state, paused: true }; notify(); } };
  const cap: Capability = {
    permission,
    subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); }, snapshot: () => state,
    retry: () => { state = { paused: false, revision: state.revision + 1 }; notify(); },
    watch: (glob, callback) => {
      if (!permission || permission() === false) { pause(); return { dispose() {} }; }
      const watch = crypto.randomUUID(), original = lifetime(host); let disposed = false;
      const current = () => !disposed && lifetime(host) === original;
      let offEvent = () => {}, offStore = () => {};
      const dispose = () => { if (disposed) return; disposed = true; offEvent(); offStore(); void window.clubhouse.annexClient.fileWatchStop(watch).catch(() => {}); };
      const stop = () => { if (disposed) return; pause(); dispose(); };
      offEvent = window.clubhouse.annexClient.onFileWatchEvent(update => {
        if (update.watch !== watch || disposed) return;
        if (!current()) { stop(); return; }
        if (update.state === 'reset') { try { callback([{ type: 'modified', path: displayRoot }]); } finally { stop(); } return; }
        if (update.state === 'closed') { stop(); return; }
        callback(update.events.map(event => ({ type: event.type, path: `${displayRoot}/${event.path}` })));
      });
      offStore = useAnnexClientStore.subscribe(() => { if (!current()) stop(); });
      void window.clubhouse.annexClient.fileWatchStart(host, watch, { version: 1, target, glob }).then(() => {
        if (!current()) { dispose(); void window.clubhouse.annexClient.fileWatchStop(watch).catch(() => {}); }
      }).catch(() => { if (!disposed) stop(); });
      return { dispose };
    },
  };
  Object.defineProperty(files, WATCH, { value: cap, enumerable: false }); return cap;
}
function lifetime(host: string): string {
  const s = useAnnexClientStore.getState().satellites.find(s => s.id === host);
  return JSON.stringify([s?.id, s?.fingerprint, s?.state, s?.connectionGeneration, s?.needsPairing === true]);
}
export function useRemoteWatchStatus(files: object) {
  const cap = remoteWatchCapability(files);
  const state = useSyncExternalStore(cap?.subscribe ?? (() => () => {}), cap?.snapshot ?? (() => empty));
  return { ...state, retry: cap?.retry };
}
