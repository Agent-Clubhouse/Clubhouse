import { randomUUID } from 'crypto';
import { ipcMain, type IpcMainEvent, type WebContents } from 'electron';
import { withHostListener } from '../ipc/host-sender';

interface AskWindowOptions<T> {
  requestId?: string;
  makeRequestId?: () => string;
  timeoutMs: number;
  unavailable: () => T;
  send: (requestId: string) => void;
  reply?: {
    channel: (requestId: string) => string;
    receive: (event: IpcMainEvent, args: unknown[], requestId: string) => { value: T } | undefined;
  };
  /** Adapt an existing authority-checked dispatcher without adding an IPC route. */
  subscribe?: (requestId: string, resolve: (value: T) => void, fail: () => void) => () => void;
  unref?: boolean;
}

/** LB-IPC-001: own the exact on/removeListener pair and every request resource. */
export function askWindow<T>(contents: WebContents, options: AskWindowOptions<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const id = options.requestId ?? options.makeRequestId?.() ?? randomUUID();
    let settled = false;
    let unsubscribe: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      clearTimeout(timer);
      unsubscribe?.();
      contents.removeListener('destroyed', fail);
    };
    const finish = (value: T) => {
      if (settled) return;
      settled = true; cleanup(); resolve(value);
    };
    const fail = () => {
      if (settled) return;
      settled = true; cleanup();
      try { resolve(options.unavailable()); }
      catch (error) {
        // telemetry-exempt: caller-provided structured refusal propagates to the requester
        reject(error);
      }
    };
    if (contents.isDestroyed()) { fail(); return; }
    if (options.reply) {
      const reply = options.reply;
      const channel = reply.channel(id);
      const listener = withHostListener((event, ...args: unknown[]) => {
        const result = reply.receive(event as IpcMainEvent, args, id);
        if (result) finish(result.value);
      }, channel);
      ipcMain.on(channel, listener);
      unsubscribe = () => { ipcMain.removeListener(channel, listener); };
    } else if (options.subscribe) {
      unsubscribe = options.subscribe(id, finish, fail);
    }
    timer = setTimeout(fail, options.timeoutMs);
    if (options.unref) timer.unref?.();
    contents.once('destroyed', fail);
    try { options.send(id); }
    catch {
      // telemetry-exempt: a closed renderer is reported through the caller's unavailable result
      fail();
    }
  });
}
