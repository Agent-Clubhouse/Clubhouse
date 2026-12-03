import { ipcMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { listProjectImportsForUser, cancelProjectImportForUser, reviewProjectImportRetirementForUser, retireProjectImportForUser } from '../services/project-import/user-operations';
import { stringArg, withValidatedArgs } from './validation';

/** User-only UI surfaces. These expose no approval token or agent creation/start authority. */
export function registerProjectImportHandlers(): void {
  ipcMain.handle(IPC.PROJECT.IMPORT_RETIRE_REVIEW, withValidatedArgs([
    stringArg({ maxLength: 200 }), stringArg({ maxLength: 200 }), stringArg({ maxLength: 4096 }),
  ], (_event, agentId, importId, destination) => reviewProjectImportRetirementForUser(agentId, importId, destination)));
  ipcMain.handle(IPC.PROJECT.IMPORT_RETIRE, withValidatedArgs([stringArg({ maxLength: 200 })],
    (_event, reviewId) => retireProjectImportForUser(reviewId)));
  ipcMain.handle(IPC.PROJECT.IMPORT_LIST, () => listProjectImportsForUser());
  ipcMain.handle(IPC.PROJECT.IMPORT_CANCEL, withValidatedArgs([stringArg({ maxLength: 200 }), stringArg({ maxLength: 4096 })],
    (_event, importId, destination) => cancelProjectImportForUser(importId, destination)));
}
