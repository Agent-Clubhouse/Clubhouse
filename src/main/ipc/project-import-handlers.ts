import { ipcMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { listProjectImportsForUser, cancelProjectImportForUser, reviewProjectImportRetirementForUser, retireProjectImportForUser } from '../services/project-import/user-operations';
import { markImportsChanged, onImportsChanged } from '../services/project-import/change-signal';
import { onProjectsChanged } from '../services/project-store';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { stringArg, withHostSender, withHostValidatedArgs } from './validation';

/** User-only UI surfaces. These expose no approval token or agent creation/start authority. */
export function registerProjectImportHandlers(): void {
  onImportsChanged(() => broadcastToAllWindows(IPC.PROJECT.IMPORTS_CHANGED));
  // An interrupted import shows the project at its destination, which can be added on its own.
  onProjectsChanged(markImportsChanged);
  ipcMain.handle(IPC.PROJECT.IMPORT_RETIRE_REVIEW, withHostValidatedArgs([
    stringArg({ maxLength: 200 }), stringArg({ maxLength: 200 }), stringArg({ maxLength: 4096 }),
  ], (_event, agentId, importId, destination) => reviewProjectImportRetirementForUser(agentId, importId, destination), IPC.PROJECT.IMPORT_RETIRE_REVIEW));
  ipcMain.handle(IPC.PROJECT.IMPORT_RETIRE, withHostValidatedArgs([stringArg({ maxLength: 200 })],
    (_event, reviewId) => retireProjectImportForUser(reviewId), IPC.PROJECT.IMPORT_RETIRE));
  ipcMain.handle(IPC.PROJECT.IMPORT_LIST, withHostSender(() => listProjectImportsForUser(), IPC.PROJECT.IMPORT_LIST));
  ipcMain.handle(IPC.PROJECT.IMPORT_CANCEL, withHostValidatedArgs([stringArg({ maxLength: 200 }), stringArg({ maxLength: 4096 })],
    (_event, importId, destination) => cancelProjectImportForUser(importId, destination), IPC.PROJECT.IMPORT_CANCEL));
}
