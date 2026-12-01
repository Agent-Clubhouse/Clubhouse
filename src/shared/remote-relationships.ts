import type { ConnectionSourceKind } from './connection-sources';
import { CONNECTION_SWITCHES } from './connection-grants';

/** Human management of ordinary agents on the selected host; never an agent grant. */
export const REMOTE_RELATIONSHIP_CAPABILITY = 'relationship-controls';
export const RELATIONSHIP_LIMITS = { rows: 500, candidates: 500, admissionMs: 5 * 60_000, receiptMs: 15 * 60_000, receipts: 512 } as const;
export interface RelationshipSelection { projectId: string; agentId: string }
export interface RelationshipAgent { id: string; name: string; projectId: string; projectName?: string }
export interface RelationshipDirection {
  fromId: string; toId: string; fromName: string; toName: string;
  sources: ConnectionSourceKind[];
  bound: boolean;
  allow: string[];
  editableTools: boolean;
  editableWake: boolean;
  removable: Array<'card_link' | 'user_link'>;
  note?: string;
}
export interface RelationshipView {
  version: 1; epoch: string; revision: string; readToken: string; selection: RelationshipSelection;
  agentName: string; directions: RelationshipDirection[]; candidates: RelationshipAgent[];
  complete: boolean; unreadable: string[];
}
export type RelationshipAction =
  | { kind: 'connect'; targetId: string; twoWay: boolean; allow: string[]; allowBack: string[] }
  | { kind: 'set-tools'; fromId: string; toId: string; allow: string[] }
  | { kind: 'remove-source'; fromId: string; toId: string; source: 'card_link' | 'user_link' };
export interface RelationshipAdmission { version: 1; epoch: string; id: string; expiresAt: number; token: string }
export type RelationshipOutcome =
  | { state: 'pending' }
  | { state: 'completed'; changed: boolean }
  | { state: 'refused'; code: string; notDispatched: true }
  | { state: 'unknown' };

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const id = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 200 && !v.includes('@') && !v.includes('\0');
const keys = (v: Record<string, unknown>, allowed: string[]) => Object.keys(v).every(k => allowed.includes(k));
const allow = (v: unknown): v is string[] => Array.isArray(v) && v.length <= CONNECTION_SWITCHES.length
  && v.every(t => typeof t === 'string' && CONNECTION_SWITCHES.some(s => s.tool === t)) && new Set(v).size === v.length;

export function parseRelationshipSelection(value: unknown): RelationshipSelection {
  if (!object(value) || !keys(value, ['projectId', 'agentId']) || !id(value.projectId) || !id(value.agentId)) throw new Error('invalid_relationship_selection');
  return { projectId: value.projectId, agentId: value.agentId };
}
export function parseRelationshipAction(value: unknown): RelationshipAction {
  if (!object(value)) throw new Error('invalid_relationship_action');
  if (value.kind === 'connect' && keys(value, ['kind', 'targetId', 'twoWay', 'allow', 'allowBack'])
    && id(value.targetId) && typeof value.twoWay === 'boolean' && allow(value.allow) && allow(value.allowBack)
    && (value.twoWay || value.allowBack.length === 0)) {
    return { kind: 'connect', targetId: value.targetId, twoWay: value.twoWay, allow: [...value.allow], allowBack: [...value.allowBack] };
  }
  if (value.kind === 'set-tools' && keys(value, ['kind', 'fromId', 'toId', 'allow']) && id(value.fromId) && id(value.toId) && allow(value.allow)) {
    return { kind: 'set-tools', fromId: value.fromId, toId: value.toId, allow: [...value.allow] };
  }
  if (value.kind === 'remove-source' && keys(value, ['kind', 'fromId', 'toId', 'source']) && id(value.fromId) && id(value.toId)
    && (value.source === 'card_link' || value.source === 'user_link')) {
    return { kind: 'remove-source', fromId: value.fromId, toId: value.toId, source: value.source };
  }
  throw new Error('invalid_relationship_action');
}
export function parseRelationshipAdmission(value: unknown): RelationshipAdmission {
  if (!object(value) || !keys(value, ['version', 'epoch', 'id', 'expiresAt', 'token']) || value.version !== 1 || !id(value.epoch) || !id(value.id)
    || !Number.isSafeInteger(value.expiresAt) || typeof value.token !== 'string' || !value.token || value.token.length > 8192) throw new Error('invalid_relationship_admission');
  return { version: 1, epoch: value.epoch, id: value.id, expiresAt: value.expiresAt as number, token: value.token };
}

/** Uses host-derived eligibility; source presence is not permission to remove all owners. */
export function relationshipActionRefusal(view: RelationshipView, action: RelationshipAction): string | undefined {
  if (action.kind === 'connect') {
    if (!view.complete || view.unreadable.length) return 'connection_inventory_incomplete';
    if (action.targetId === view.selection.agentId || !view.candidates.some(c => c.id === action.targetId)) return 'target_unavailable';
    if (view.directions.some(d => (d.fromId === view.selection.agentId && d.toId === action.targetId)
      || (d.toId === view.selection.agentId && d.fromId === action.targetId))) return 'already_connected';
    return undefined;
  }
  if (action.fromId !== view.selection.agentId && action.toId !== view.selection.agentId) return 'wrong_selected_agent';
  const row = view.directions.find(d => d.fromId === action.fromId && d.toId === action.toId);
  if (!row) return 'connection_changed';
  if (action.kind === 'remove-source') return row.removable.includes(action.source) && row.sources.includes(action.source) ? undefined : 'source_not_personal';
  if (!row.editableTools) return 'direction_read_only';
  if (!row.editableWake && action.allow.includes('wake_agent') !== row.allow.includes('wake_agent')) return 'wake_owned_by_relationship';
  return undefined;
}
