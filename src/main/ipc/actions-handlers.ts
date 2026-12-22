/**
 * IPC for Settings > Actions (#2918). Everything a window does here, it does
 * as the person: actions it creates are owned by "You".
 */

import { ipcMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import * as actions from '../services/actions';
import { booleanArg, objectArg, stringArg, withHostSender } from './validation';
import { handle } from './handle';

let registered = false;

export function registerActionsHandlers(): void {
  if (registered) return;
  registered = true;

  ipcMain.handle(IPC.ACTIONS.LIST, withHostSender(() => actions.listActions(), IPC.ACTIONS.LIST));
  ipcMain.handle(IPC.ACTIONS.USAGE, withHostSender(() => actions.actionUsage(), IPC.ACTIONS.USAGE));
  handle(IPC.ACTIONS.CREATE,
    [objectArg<Record<string, unknown>>(), stringArg({ minLength: 1, maxLength: 200, optional: true })],
    (input, groupProjectId) => groupProjectId ? actions.createGroupProjectAction(input, groupProjectId) : actions.createAction(input, { kind: 'user' }));
  handle(IPC.ACTIONS.UPDATE,
    [stringArg({ minLength: 1, maxLength: 200 }), objectArg<Record<string, unknown>>()],
    (id, input) => actions.changeActionOnHost(id, () => actions.updateAction(id, input)));
  handle(IPC.ACTIONS.SET_ENABLED,
    [stringArg({ minLength: 1, maxLength: 200 }), booleanArg()],
    (id, enabled) => actions.changeActionOnHost(id, () => actions.setActionEnabled(id, enabled)));
  handle(IPC.ACTIONS.DELETE, [stringArg({ minLength: 1, maxLength: 200 })], (id) => actions.changeActionOnHost(id, () => actions.deleteAction(id)));
  handle(IPC.ACTIONS.RUN_NOW, [stringArg({ minLength: 1, maxLength: 200 })], (id) => actions.changeActionOnHost(id, () => actions.runActionNow(id)));
  handle(IPC.ACTIONS.HISTORY, [stringArg({ minLength: 1, maxLength: 200 })], actions.actionHistory);
}
