import { isSafeHandoffPath, validateHandoffBounds, type HandoffTransferBounds } from './handoff-manifest';
import { HANDOFF_SECRET_MAX_PATHS, HANDOFF_SECRET_MAX_SETTING_BYTES } from './handoff-secret-settings';

export const HANDOFF_POLICY_FEATURE = 'project-handoff-policy';
export interface HandoffPolicyIntent { epoch: string; id: string }
export interface HandoffPolicyView {
  feature: typeof HANDOFF_POLICY_FEATURE;
  intent: HandoffPolicyIntent; projectId: string; projectName: string;
  bounds: HandoffTransferBounds; notSecretPaths: string[]; historyActionIds: string[];
}
export function parseHandoffPolicyView(raw: unknown): HandoffPolicyView {
  policyKeys(raw, ['feature', 'intent', 'projectId', 'projectName', 'bounds', 'notSecretPaths', 'historyActionIds']);
  if (raw.feature !== HANDOFF_POLICY_FEATURE || typeof raw.projectName !== 'string' || raw.projectName.length > 1024
    || !Array.isArray(raw.historyActionIds) || raw.historyActionIds.length > 20
    || raw.historyActionIds.some(id => typeof id !== 'string' || !id.startsWith('handoff-secret:') || id.length > 256)) throw new Error('invalid_handoff_policy');
  const paths = parseHandoffPolicyChange({ kind: 'not-secret', paths: raw.notSecretPaths });
  return { feature: HANDOFF_POLICY_FEATURE, intent: parseHandoffPolicyIntent(raw.intent), projectId: policyProjectId(raw.projectId), projectName: raw.projectName,
    bounds: validateHandoffBounds(raw.bounds as HandoffTransferBounds), notSecretPaths: paths.kind === 'not-secret' ? paths.paths : [], historyActionIds: [...raw.historyActionIds] as string[] };
}
export type HandoffPolicyChange = { kind: 'bounds'; bounds: HandoffTransferBounds } | { kind: 'not-secret'; paths: string[] };
export type HandoffPolicyOutcome = { state: 'pending' | 'completed' | 'unknown' } | { state: 'refused'; code: string; notDispatched: true };
export function policyObject(raw: unknown): raw is Record<string, unknown> { return !!raw && typeof raw === 'object' && !Array.isArray(raw); }
export function policyKeys(raw: unknown, keys: string[]): asserts raw is Record<string, unknown> {
  if (!policyObject(raw) || Object.keys(raw).length !== keys.length || keys.some(k => !Object.prototype.hasOwnProperty.call(raw, k))) throw new Error('invalid_handoff_policy');
}
export function policyProjectId(raw: unknown): string {
  if (typeof raw !== 'string' || !raw || raw.length > 128 || ['__proto__', 'constructor', 'prototype'].includes(raw)) throw new Error('invalid_handoff_policy');
  return raw;
}
export function parseHandoffPolicyIntent(raw: unknown): HandoffPolicyIntent {
  policyKeys(raw, ['epoch', 'id']);
  if (![raw.epoch, raw.id].every(v => typeof v === 'string' && /^[a-f0-9-]{36}$/.test(v))) throw new Error('invalid_handoff_policy');
  return { epoch: raw.epoch as string, id: raw.id as string };
}
export function parseHandoffPolicyChange(raw: unknown): HandoffPolicyChange {
  if (!policyObject(raw)) throw new Error('invalid_handoff_policy');
  if (raw.kind === 'bounds') {
    policyKeys(raw, ['kind', 'bounds']); return { kind: 'bounds', bounds: validateHandoffBounds(raw.bounds as HandoffTransferBounds) };
  }
  policyKeys(raw, ['kind', 'paths']);
  if (raw.kind !== 'not-secret' || !Array.isArray(raw.paths) || raw.paths.length > HANDOFF_SECRET_MAX_PATHS
    || raw.paths.some(p => !isSafeHandoffPath(p)) || new Set(raw.paths).size !== raw.paths.length
    || new TextEncoder().encode(JSON.stringify(raw.paths)).byteLength > HANDOFF_SECRET_MAX_SETTING_BYTES) throw new Error('invalid_handoff_policy');
  return { kind: 'not-secret', paths: [...raw.paths].sort() as string[] };
}
