import type { FileEvent } from '../../shared/plugin-types';
import type { RemoteFileWatchIntent } from '../../shared/remote-file-watch';
import { useAnnexClientStore } from '../stores/annexClientStore';

/**
 * Watches files on another computer until disposed, or until the host stops the
 * watch or the connection changes. `permission` comes from the code that holds
 * the right to watch, never from a renderer boolean; without it nothing starts.
 */
export function watchRemoteFiles(
  host: string,
  target: RemoteFileWatchIntent['target'],
  displayRoot: string,
  permission: (() => boolean | void) | undefined,
  glob: string,
  callback: (events: FileEvent[]) => void,
): { dispose(): void } {
  if (!permission || permission() === false) return { dispose() {} };
  const watch = crypto.randomUUID(), original = lifetime(host); let disposed = false;
  const current = () => !disposed && lifetime(host) === original;
  let offEvent = () => {}, offStore = () => {};
  const dispose = () => { if (disposed) return; disposed = true; offEvent(); offStore(); void window.clubhouse.annexClient.fileWatchStop(watch).catch(() => {}); };
  offEvent = window.clubhouse.annexClient.onFileWatchEvent(update => {
    if (update.watch !== watch || disposed) return;
    if (!current()) { dispose(); return; }
    if (update.state === 'reset') { try { callback([{ type: 'modified', path: displayRoot }]); } finally { dispose(); } return; }
    if (update.state === 'closed') { dispose(); return; }
    callback(update.events.map(event => ({ type: event.type, path: `${displayRoot}/${event.path}` })));
  });
  offStore = useAnnexClientStore.subscribe(() => { if (!current()) dispose(); });
  void window.clubhouse.annexClient.fileWatchStart(host, watch, { version: 1, target, glob }).then(() => {
    if (!current()) { dispose(); void window.clubhouse.annexClient.fileWatchStop(watch).catch(() => {}); }
  }).catch(() => { dispose(); });
  return { dispose };
}
function lifetime(host: string): string {
  const s = useAnnexClientStore.getState().satellites.find(s => s.id === host);
  return JSON.stringify([s?.id, s?.fingerprint, s?.state, s?.connectionGeneration, s?.needsPairing === true]);
}
