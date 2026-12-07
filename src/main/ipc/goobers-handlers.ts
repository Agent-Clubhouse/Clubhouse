/**
 * IPC handlers for the Goobers instance panel (spec §6.1).
 *
 * Every handler wraps in `withValidatedArgs`. `runId`, `gaggle`, `workflow`,
 * and `stage` are interpolated into upstream URL paths — validated for shape
 * here (§10.2) via `pathSegmentArg`, which also rejects path-injection
 * attempts (`../`, encoded slashes, absolute paths). The renderer is not a
 * trust boundary (§10.4): all validation lives in this file.
 *
 * Read-path and mutating handlers that need the M3 network/daemon internals
 * return a `not-implemented` error envelope for now — see goobers-service.ts.
 *
 * The platform gate (§7.8) wraps *outside* argument validation: on `win32`
 * every handler returns `unsupported-platform` regardless of args, and never
 * throws on bad input it will never act on.
 */
import { ipcMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { goobersService, validateInstanceRoot } from '../services/goobers-service';
import { withHostSender, withValidatedArgs, stringArg, objectArg, ArgValidator } from './validation';
import type { RunListQuery } from '../../shared/goobers-types';

type IpcHandlerFn<Args extends unknown[], Result> = (event: Electron.IpcMainInvokeEvent, ...args: Args) => Result;

/** Runs host-sender guard, then platform gate before anything else, including arg validation. */
function platformGated<Args extends unknown[], Result>(
  handler: IpcHandlerFn<Args, Result>,
  channel: string,
): IpcHandlerFn<Args, Result | ReturnType<typeof goobersService.unsupportedPlatform>> {
  return withHostSender((event, ...args) => {
    if (!goobersService.isSupportedPlatform) {
      return goobersService.unsupportedPlatform();
    }
    return handler(event as Electron.IpcMainInvokeEvent, ...args);
  }, channel) as IpcHandlerFn<Args, Result | ReturnType<typeof goobersService.unsupportedPlatform>>;
}

/** `withValidatedArgs` composed behind the host-sender and platform gates. */
function gatedHandler<Arg, Result>(
  validator: ArgValidator<Arg>,
  handler: IpcHandlerFn<[Arg], Result>,
  channel: string,
) {
  return platformGated(withValidatedArgs<[Arg], Result>([validator], handler), channel);
}

function validateRunListQuery(value: RunListQuery, argName: string): void {
  const allowedKeys = new Set([
    'gaggle', 'workflow', 'stage', 'outcome', 'population', 'phase', 'trigger',
    'since', 'until', 'cursor', 'limit', 'latestPerWorkflow', 'showNoWork', 'orderByActivity',
  ]);
  for (const key of Object.keys(value)) {
    if (!allowedKeys.has(key)) {
      throw new Error(`${argName}.${key} is not a recognized RunListQuery field`);
    }
  }
}

export function registerGoobersHandlers(): void {
  ipcMain.handle(IPC.GOOBERS.GET_STATE, platformGated(() => {
    goobersService.subscribe();
    return goobersService.getState();
  }, IPC.GOOBERS.GET_STATE));

  ipcMain.handle(IPC.GOOBERS.VALIDATE_ROOT, gatedHandler(
    objectArg<{ path: string }>({ validate: (v, argName) => { stringArg()(v.path, `${argName}.path`); } }),
    async (_event, args) => validateInstanceRoot(args.path),
    IPC.GOOBERS.VALIDATE_ROOT,
  ));

  ipcMain.handle(IPC.GOOBERS.CONNECT, platformGated(async () => {
    return goobersService.connect();
  }, IPC.GOOBERS.CONNECT));

  ipcMain.handle(IPC.GOOBERS.DISCONNECT, platformGated(() => {
    return goobersService.disconnect();
  }, IPC.GOOBERS.DISCONNECT));

  ipcMain.handle(IPC.GOOBERS.LIST_RUNS, gatedHandler(
    objectArg<RunListQuery>({ optional: true, validate: validateRunListQuery }),
    async (_event, args) => goobersService.listRuns(args ?? {}),
    IPC.GOOBERS.LIST_RUNS,
  ));

  ipcMain.handle(IPC.GOOBERS.DAEMON_START, platformGated(async () => {
    // Mutating — gated on `manageDaemon` inside daemonStart() itself.
    return goobersService.daemonStart();
  }, IPC.GOOBERS.DAEMON_START));

  ipcMain.handle(IPC.GOOBERS.DAEMON_STOP, platformGated(async () => {
    // Mutating — gated on `manageDaemon` inside daemonStop() itself.
    return goobersService.daemonStop();
  }, IPC.GOOBERS.DAEMON_STOP));
}
