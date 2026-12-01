import { openRemoteFileWatch, type NativeWatchFactory, type WatchAuthority } from './remote-file-watch-source';
import type { RemoteWatchTarget, RemoteWatchSource } from './remote-file-watches';
/** The scope is the landed host WS witness, never a second token registry. */
export function fileWatchTarget(root: string, glob: string, current: WatchAuthority, onRetired: (listener: () => void) => () => void, createWatcher?: NativeWatchFactory): RemoteWatchTarget {
  return { current: current.check, async open(sink) {
    let source: RemoteWatchSource | undefined, retired = false;
    const off = onRetired(() => { retired = true; source?.close(); sink.error('watch_transport_retired'); });
    try {
      source = await openRemoteFileWatch(root, glob, current, sink, createWatcher); current.check();
      if (retired) throw new Error('watch_transport_retired');
      return { close() { off(); source?.close(); } };
    } catch (error) { off(); source?.close(); throw error; }
  } };
}
