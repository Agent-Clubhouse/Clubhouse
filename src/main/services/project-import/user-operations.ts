import { projectImportService } from './service';
import { ImportError } from './types';
import type { ImportUserResult } from '../../../shared/project-import';
import { appLog } from '../log-service';

export async function importUserResult<T>(operation: () => Promise<T>): Promise<ImportUserResult<T>> {
  try { return { ok: true, value: await operation() }; }
  catch (error) {
    const reason = error instanceof ImportError ? error.reason : 'operation_failed';
    appLog('core:project', 'warn', 'Import user operation failed', { meta: { reason } });
    return { ok: false, reason, message: error instanceof ImportError ? error.message : 'Import status is unavailable. Existing files and projects were preserved; inspect the recorded destination before retrying.' };
  }
}
export const listProjectImportsForUser = () => importUserResult(() => projectImportService.listForUser());
export const cancelProjectImportForUser = (importId: string, destination: string) => importUserResult(() => projectImportService.cancelForUser(importId, destination));
