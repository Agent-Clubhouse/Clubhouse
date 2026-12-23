import { IPC } from '../../shared/ipc-channels';
import { listProjectImportsForUser, cancelProjectImportForUser, reviewProjectImportRetirementForUser, retireProjectImportForUser } from '../services/project-import/user-operations';
import { markImportsChanged, onImportsChanged } from '../services/project-import/change-signal';
import { onProjectsChanged } from '../services/project-store';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { handle, handleNoArgs } from './handle';
import { stringArg } from './validation';

/** User-only UI surfaces. These expose no approval token or agent creation/start authority. */
export function registerProjectImportHandlers(): void {
  onImportsChanged(() => broadcastToAllWindows(IPC.PROJECT.IMPORTS_CHANGED));
  // An interrupted import shows the project at its destination, which can be added on its own.
  onProjectsChanged(markImportsChanged);
  const id = stringArg({ maxLength: 200 });
  const destination = stringArg({ maxLength: 4096 });
  handle(IPC.PROJECT.IMPORT_RETIRE_REVIEW, [id, id, destination], reviewProjectImportRetirementForUser);
  handle(IPC.PROJECT.IMPORT_RETIRE, [id], retireProjectImportForUser);
  handleNoArgs(IPC.PROJECT.IMPORT_LIST, listProjectImportsForUser);
  handle(IPC.PROJECT.IMPORT_CANCEL, [id, destination], cancelProjectImportForUser);
}
