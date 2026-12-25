/** Why a change to an agent's record failed, in a form the window can explain. */
import { DURABLE_CONFIG_LOCK_CODES, type DurableConfigFailureStage, type DurableConfigUpdateFailure } from '../../shared/durable-config-result';

/** A durable-config update refused for one field's value (#5335). Keeps the plain Error name, so messages read as before. */
export class DurableConfigValidationError extends Error {
  readonly telemetryName = 'DurableConfigValidationError';
  constructor(readonly field: string, message: string) { super(message); }
}

export function validatingField(field: string, check: () => void): void {
  try { check(); } catch (error) {
    throw new DurableConfigValidationError(field, error instanceof Error ? error.message : String(error));
  }
}

/** Where a write failed, recorded by the write path itself. The first record wins. */
const failureStages = new WeakMap<object, DurableConfigFailureStage>();

export function noteFailureStage(error: unknown, stage: DurableConfigFailureStage): unknown {
  if (error !== null && typeof error === 'object' && !failureStages.has(error)) failureStages.set(error, stage);
  return error;
}

/**
 * The typed failure for an error from the durable-config write path (#5335).
 * Only the write path's own signals count: a field refusal, a filesystem
 * error code, and the stage the write path recorded. Anything else is
 * `unclassified`, never a guess.
 */
export function durableConfigFailure(error: unknown): DurableConfigUpdateFailure {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof DurableConfigValidationError) return { ok: false, kind: 'validation', field: error.field, message };
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (typeof code === 'string' && /^E[A-Z0-9]+$/.test(code)) {
    const stage = (error !== null && typeof error === 'object' && failureStages.get(error)) || 'unknown';
    return { ok: false, kind: 'operational', cause: DURABLE_CONFIG_LOCK_CODES.has(code) ? 'lock' : 'io', code, stage, message };
  }
  return { ok: false, kind: 'unclassified', message };
}
