import { ipcMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { listProjectImportsForUser, cancelProjectImportForUser } from '../services/project-import/user-operations';
import { stringArg, withValidatedArgs } from './validation';

/** User-only UI surfaces. These expose no approval token or agent creation/start authority. */
export function registerProjectImportHandlers(): void {
  ipcMain.handle(IPC.PROJECT.IMPORT_LIST, () => listProjectImportsForUser());
  ipcMain.handle(IPC.PROJECT.IMPORT_CANCEL, withValidatedArgs([stringArg({ maxLength: 200 }), stringArg({ maxLength: 4096 })],
    (_event, importId, destination) => cancelProjectImportForUser(importId, destination)));
}
