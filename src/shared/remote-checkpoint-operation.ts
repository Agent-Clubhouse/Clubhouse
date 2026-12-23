import type { RevertResult } from './chat-checkpoints';
import { HOST_OPERATION_LIMITS, isHostOperationAdmission, isHostOperationReceipt, isRevision, type HostOperationAdmission, type HostOperationReceipt } from './remote-host-operation';
import { hasC0Control } from './ascii-control';
import { closedRecord, isBoolean, listOf, matching, nullable, oneOf, optional, text, whole, type Check, type Checked } from './shapes';

export const CHECKPOINT_ERROR_PREFIX = 'checkpoint';
export const CHECKPOINT_LIMITS = { bodyBytes: 4096, pathChars: 4096, resultBytes: 48 * 1024, responseBytes: HOST_OPERATION_LIMITS.responseBytes } as const;
const id = matching(/^[a-zA-Z0-9_-]{1,240}$/);
const opaque = (v: unknown): v is string => text(1024, 1)(v) && !hasC0Control(v);
export const isCheckpointTarget = closedRecord({ projectId: id, agentId: id });
export type CheckpointTarget = Checked<typeof isCheckpointTarget>;
const isView = closedRecord({
  version: oneOf(1), target: isCheckpointTarget, revision: isRevision,
  turn: nullable(closedRecord({ sessionId: opaque, turnId: opaque, shared: isBoolean, undoable: isBoolean })),
  canRevert: isBoolean, canUndo: isBoolean,
});
export type CheckpointView = Checked<typeof isView>;
const isSummary = closedRecord({ action: oneOf('revert', 'undo'), turnId: opaque, force: isBoolean, shared: isBoolean, files: whole(0, 1000) });
export type CheckpointSummary = Checked<typeof isSummary>;
export interface CheckpointChange { target: CheckpointTarget; revision: string; action: 'revert' | 'undo'; force?: boolean }
export type CheckpointAdmission = HostOperationAdmission<CheckpointSummary>;
export type CheckpointReceipt = HostOperationReceipt<CheckpointTarget, RevertResult>;
export const sameCheckpointTarget = (a: CheckpointTarget, b: CheckpointTarget): boolean => a.projectId === b.projectId && a.agentId === b.agentId;
export const isCheckpointView = (v: unknown, target: CheckpointTarget): v is CheckpointView => isView(v)
  && sameCheckpointTarget(v.target, target) && (v.turn !== null || !v.canRevert && !v.canUndo);
export const isCheckpointSummary = (v: unknown): v is CheckpointSummary => isSummary(v) && (v.action !== 'undo' || !v.force);
export function isCheckpointAdmission(v: unknown, change: CheckpointChange): v is CheckpointAdmission {
  return isHostOperationAdmission(v, isCheckpointSummary) && v.summary.action === change.action && v.summary.force === (change.force === true);
}
const paths = listOf(text(CHECKPOINT_LIMITS.pathChars, 1), 1000);
export const isCheckpointResult: Check<RevertResult> = closedRecord({ reverted: paths, conflicts: paths, skipped: paths, undoable: optional(isBoolean) });
export function isCheckpointReceipt(v: unknown, target: CheckpointTarget, operation: string): v is CheckpointReceipt {
  return isHostOperationReceipt(v, operation, CHECKPOINT_ERROR_PREFIX, isCheckpointTarget, isCheckpointResult)
    && sameCheckpointTarget(v.subject, target) && (v.state !== 'settled' || v.applied !== true || v.result !== undefined);
}
