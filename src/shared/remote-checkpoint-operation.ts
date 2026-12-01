import type { RevertResult } from './chat-checkpoints';
import { HOST_OPERATION_LIMITS, isHostOperationAdmission, isHostOperationReceipt, isRevision, type HostOperationAdmission, type HostOperationReceipt } from './remote-host-operation';

export const CHECKPOINT_ERROR_PREFIX = 'checkpoint';
export const CHECKPOINT_LIMITS = { bodyBytes: 4096, pathChars: 4096, resultBytes: 48 * 1024, responseBytes: HOST_OPERATION_LIMITS.responseBytes } as const;
export interface CheckpointTarget { projectId: string; agentId: string }
export interface CheckpointView {
  version: 1;
  target: CheckpointTarget;
  revision: string;
  turn: { sessionId: string; turnId: string; shared: boolean; undoable: boolean } | null;
  canRevert: boolean;
  canUndo: boolean;
  reason?: string;
}
export interface CheckpointChange { target: CheckpointTarget; revision: string; action: 'revert' | 'undo'; force?: boolean }
export interface CheckpointSummary { action: 'revert' | 'undo'; turnId: string; force: boolean; shared: boolean; files: number }
export type CheckpointAdmission = HostOperationAdmission<CheckpointSummary>;
export type CheckpointReceipt = HostOperationReceipt<CheckpointTarget, RevertResult>;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const id = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,240}$/.test(v);
const opaque = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 1024 && !Array.from(v).some(c => c.charCodeAt(0) < 32);
export const isCheckpointTarget = (v: unknown): v is CheckpointTarget => object(v)
  && Object.keys(v).every(k => k === 'projectId' || k === 'agentId') && id(v.projectId) && id(v.agentId);
export const sameCheckpointTarget = (a: CheckpointTarget, b: CheckpointTarget): boolean => a.projectId === b.projectId && a.agentId === b.agentId;
const isTurn = (v: unknown): v is NonNullable<CheckpointView['turn']> => object(v) && opaque(v.sessionId) && opaque(v.turnId)
  && typeof v.shared === 'boolean' && typeof v.undoable === 'boolean' && Object.keys(v).every(k => ['sessionId', 'turnId', 'shared', 'undoable'].includes(k));
export function isCheckpointView(v: unknown, target: CheckpointTarget): v is CheckpointView {
  return object(v) && v.version === 1 && isCheckpointTarget(v.target) && sameCheckpointTarget(v.target, target) && isRevision(v.revision)
    && (v.turn === null || isTurn(v.turn)) && typeof v.canRevert === 'boolean' && typeof v.canUndo === 'boolean'
    && (v.turn !== null || !v.canRevert && !v.canUndo) && (v.reason === undefined || typeof v.reason === 'string' && /^[a-z_]{1,64}$/.test(v.reason))
    && Object.keys(v).every(k => ['version', 'target', 'revision', 'turn', 'canRevert', 'canUndo', 'reason'].includes(k));
}
export const isCheckpointSummary = (v: unknown): v is CheckpointSummary => object(v) && (v.action === 'revert' || v.action === 'undo')
  && opaque(v.turnId) && typeof v.force === 'boolean' && (v.action !== 'undo' || !v.force) && typeof v.shared === 'boolean'
  && Number.isSafeInteger(v.files) && (v.files as number) >= 0 && (v.files as number) <= 1000
  && Object.keys(v).every(k => ['action', 'turnId', 'force', 'shared', 'files'].includes(k));
export function isCheckpointAdmission(v: unknown, change: CheckpointChange): v is CheckpointAdmission {
  return isHostOperationAdmission(v, isCheckpointSummary) && v.summary.action === change.action && v.summary.force === (change.force === true);
}
export function isCheckpointResult(v: unknown): v is RevertResult {
  if (!object(v) || !Object.keys(v).every(k => ['reverted', 'conflicts', 'skipped', 'undoable'].includes(k))) return false;
  return ['reverted', 'conflicts', 'skipped'].every(k => Array.isArray(v[k]) && (v[k] as unknown[]).length <= 1000
    && (v[k] as unknown[]).every(p => typeof p === 'string' && p.length > 0 && p.length <= CHECKPOINT_LIMITS.pathChars))
    && (v.undoable === undefined || typeof v.undoable === 'boolean');
}
export function isCheckpointReceipt(v: unknown, target: CheckpointTarget, operation: string): v is CheckpointReceipt {
  return isHostOperationReceipt(v, operation, CHECKPOINT_ERROR_PREFIX, isCheckpointTarget, isCheckpointResult)
    && sameCheckpointTarget(v.subject, target) && (v.state !== 'settled' || v.applied !== true || v.result !== undefined);
}
