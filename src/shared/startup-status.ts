import { isRecord } from './records';
import { closedRecord, isBoolean, matching, nullable, oneOf, type Checked } from './shapes';

const hasStatusFields = closedRecord({
  version: oneOf(1),
  generation: matching(/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/),
  phase: oneOf('starting', 'awaiting-safe-mode-choice', 'ready', 'blocked'),
  decisionRequired: isBoolean,
  safeMode: nullable(isBoolean),
});

/** Informational only: this DTO grants no settings, decision or restart authority. */
export type StartupStatus = Checked<typeof hasStatusFields>;

export function isStartupStatus(value: unknown): value is StartupStatus {
  return isRecord(value) && Object.keys(value).length === 5 && hasStatusFields(value)
    && (value.phase === 'awaiting-safe-mode-choice' ? value.decisionRequired && value.safeMode === null
      : !value.decisionRequired && (value.phase !== 'ready' || value.safeMode !== null));
}
