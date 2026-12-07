/**
 * IPC for Settings > Actions (#2918). Everything a window does here, it does
 * as the person: actions it creates are owned by "You".
 */

import { ipcMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import * as actions from '../services/actions';
import { booleanArg, objectArg, stringArg, withHostSender, withHostValidatedArgs } from './validation';

let registered = false;

export function registerActionsHandlers(): void {
  if (registered) return;
  registered = true;

  ipcMain.handle(IPC.ACTIONS.LIST, withHostSender(() => actions.listActions(), IPC.ACTIONS.LIST));
  ipcMain.handle(IPC.ACTIONS.USAGE, withHostSender(() => actions.actionUsage(), IPC.ACTIONS.USAGE));
  ipcMain.handle(IPC.ACTIONS.CREATE, withHostValidatedArgs(
    [objectArg<Record<string, unknown>>(), stringArg({ minLength: 1, maxLength: 200, optional: true })],
    (_event, input, groupProjectId) => groupProjectId ? actions.createGroupProjectAction(input, groupProjectId) : actions.createAction(input, { kind: 'user' }),
    IPC.ACTIONS.CREATE,
  ));
  ipcMain.handle(IPC.ACTIONS.UPDATE, withHostValidatedArgs(
    [stringArg({ minLength: 1, maxLength: 200 }), objectArg<Record<string, unknown>>()],
    (_event, id, input) => actions.changeActionOnHost(id, () => actions.updateAction(id, input)),
    IPC.ACTIONS.UPDATE,
  ));
  ipcMain.handle(IPC.ACTIONS.SET_ENABLED, withHostValidatedArgs(
    [stringArg({ minLength: 1, maxLength: 200 }), booleanArg()],
    (_event, id, enabled) => actions.changeActionOnHost(id, () => actions.setActionEnabled(id, enabled)),
    IPC.ACTIONS.SET_ENABLED,
  ));
  ipcMain.handle(IPC.ACTIONS.DELETE, withHostValidatedArgs(
    [stringArg({ minLength: 1, maxLength: 200 })],
    (_event, id) => actions.changeActionOnHost(id, () => actions.deleteAction(id)),
    IPC.ACTIONS.DELETE,
  ));
  ipcMain.handle(IPC.ACTIONS.RUN_NOW, withHostValidatedArgs(
    [stringArg({ minLength: 1, maxLength: 200 })],
    (_event, id) => actions.changeActionOnHost(id, () => actions.runActionNow(id)),
    IPC.ACTIONS.RUN_NOW,
  ));
  ipcMain.handle(IPC.ACTIONS.HISTORY, withHostValidatedArgs(
    [stringArg({ minLength: 1, maxLength: 200 })],
    (_event, id) => actions.actionHistory(id),
    IPC.ACTIONS.HISTORY,
  ));
}

/** For tests. */
export function _resetActionsHandlersForTesting(): void {
  registered = false;
}
