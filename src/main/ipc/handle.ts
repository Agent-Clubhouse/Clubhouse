/** Registering what the app's own windows may ask the main process. */
import { BrowserWindow, ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';
import { withHostSender, withHostValidatedArgs, type ArgValidator } from './validation';

type IpcEvent = IpcMainEvent | IpcMainInvokeEvent;
export type Handle = <Args extends unknown[]>(channel: string, args: { [K in keyof Args]: ArgValidator<Args[K]> }, run: (...args: Args) => unknown) => void;

/** Answers `channel` with `run`, once the sender and every argument are checked. */
export const handle: Handle = (channel, args, run) => {
  ipcMain.handle(channel, withHostValidatedArgs(args, (_event, ...checked) => run(...checked), channel));
};

/** `handle`, for a call that takes nothing. */
export const handleNoArgs = (channel: string, run: () => unknown): void => {
  ipcMain.handle(channel, withHostSender(() => run(), channel));
};

/** `handle`, for a call that must know which window asks. */
export const handleWithEvent = <Args extends unknown[]>(
  channel: string, args: { [K in keyof Args]: ArgValidator<Args[K]> }, run: (event: IpcMainInvokeEvent, ...args: Args) => unknown,
): void => {
  ipcMain.handle(channel, withHostValidatedArgs(args, (event, ...checked) => run(event as IpcMainInvokeEvent, ...checked), channel));
};

/** Only a person at a window of this app may ask: refuses frames, panels and anything without a window. */
export function assertHumanWindow(event: IpcEvent, refusal: string): void {
  if (!BrowserWindow.fromWebContents(event.sender) || !event.senderFrame || event.senderFrame !== event.sender.mainFrame) throw new Error(refusal);
}

/** `handle`, for what only a person may ask. */
export const personOnly = (refusal: string): Handle => (channel, args, run) => {
  ipcMain.handle(channel, withHostValidatedArgs(args, async (event, ...checked) => {
    assertHumanWindow(event, refusal);
    return run(...checked);
  }, channel));
};
