import { ipcRenderer } from 'electron';

/** An event from main: call it with a callback, and call what it returns to stop listening. */
export function subscription<Args extends unknown[] = []>(channel: string) {
  return (callback: (...args: Args) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, ...args: unknown[]) => callback(...(args as Args));
    ipcRenderer.on(channel, listener);
    return () => { ipcRenderer.removeListener(channel, listener); };
  };
}

/** The same for a payload `read` checks first: what it returns is passed on, and undefined drops the event. */
export function checkedSubscription<T>(channel: string, read: (payload: unknown) => T | undefined) {
  return (callback: (value: T) => void): (() => void) => subscription<[payload: unknown]>(channel)((payload) => {
    const value = read(payload);
    if (value !== undefined) callback(value);
  });
}
