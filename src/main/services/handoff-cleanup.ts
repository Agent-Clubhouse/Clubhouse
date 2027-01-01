import { appLog } from './log-service';

export type HandoffTemporary = 'quarantine' | 'apply_hooks' | 'recovery_hooks' | 'staging';

/**
 * Removes a handoff's temporary directory from a `finally` block. A throw there would
 * replace the step's result or error, so a failed removal is only logged, as a closed
 * class: never paths or error text.
 *
 * Whatever must fail a step, including a replaced quarantine, is checked before the
 * result is returned. A mismatch first met during removal leaves the directory in place.
 */
export async function removeHandoffTemporary(temporary: HandoffTemporary, remove: () => Promise<void>, warned?: Set<string>): Promise<void> {
  try { await remove(); }
  catch (error) {
    // telemetry-exempt: best-effort temporary cleanup; logged once per failure class
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    const failure = code === 'EBUSY' ? 'busy' : code === 'EACCES' || code === 'EPERM' ? 'permission' : code === 'ENOTEMPTY' ? 'not_empty' : 'other';
    if (warned?.has(failure)) return;
    warned?.add(failure);
    appLog('core:handoff', 'warn', 'Handoff temporary cleanup failed', { meta: { temporary, failure } });
  }
}
