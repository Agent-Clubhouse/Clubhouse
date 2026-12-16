import { ImportError } from './types';
import type { ImportUserResult } from '../../../shared/project-import';
import { appLog } from '../log-service';

export async function importUserResult<T>(operation: () => Promise<T>): Promise<ImportUserResult<T>> {
  try { return { ok: true, value: await operation() }; }
  catch (error) {
    // telemetry-exempt: refusals and faults arrive mixed and may carry paths; the caller gets a failure, the log only its reason.
    const reason = error instanceof ImportError ? error.reason : 'operation_failed';
    appLog('core:project', 'warn', 'Import user operation failed', { meta: { reason } });
    return { ok: false, reason, message: error instanceof ImportError ? error.message : 'Import status is unavailable. Existing files and projects were preserved; inspect the recorded destination before retrying.' };
  }
}
// Load the import singleton only for import operations, not unrelated Annex routes.
export const listProjectImportsForUser = () => importUserResult(async () => (await import('./service')).projectImportService.listForUser());
export const cancelProjectImportForUser = (importId: string, destination: string) => importUserResult(async () => (await import('./service')).projectImportService.cancelForUser(importId, destination));

export const reviewProjectImportRetirementForUser = (agentId: string, importId: string, destination: string) => importUserResult(async () =>
  (await import('./service')).projectImportService.reviewRetirementForUser(agentId, importId, destination));
export const retireProjectImportForUser = (
  reviewId: string,
  hooks?: { precondition?: () => void; onCommitted?: () => void },
) => importUserResult(async () => {
  const { projectImportService } = await import('./service');
  return hooks
    ? projectImportService.retireForUser(reviewId, hooks)
    : projectImportService.retireForUser(reviewId);
});
