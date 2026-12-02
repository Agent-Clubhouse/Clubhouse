import { CLUBHOUSE_MCP_PART_ID } from './managed-agents-types';
/** Managed Builder selection/order on the selected host. Part/template editing has separate operations. */
import { isHostOperationAdmission, isHostOperationReceipt, isRevision, type HostOperationAdmission, type HostOperationReceipt } from './remote-host-operation';
export const MANAGED_SETUP_PREFIX = 'managed_setup';
export const MANAGED_SETUP_LIMITS = { encodedBytes: 256 * 1024 } as const;
export interface ManagedSetupTarget { projectId: string; agentId: string }
export interface ManagedSetupSelection { blocks: string[]; skills: string[]; mcps: string[]; templateId?: string }
export interface ManagedSetupPart { id: string; kind: 'block' | 'skill' | 'mcp'; name: string; revision: number; builtin: boolean; skillName?: string }
export interface ManagedSetupView { version: 1; target: ManagedSetupTarget; revision: string; setup: ManagedSetupSelection; parts: ManagedSetupPart[] }
export interface ManagedSetupChange { target: ManagedSetupTarget; revision: string; setup: ManagedSetupSelection }
export interface LocalManagedSetupView extends ManagedSetupView { readProof: string }
export interface LocalManagedSetupChange extends ManagedSetupChange { readProof: string }
export interface ManagedSetupSummary { setup: ManagedSetupSelection; parts: ManagedSetupPart[] }
export interface ManagedSetupResult { saved: true; persistence: 'observed' | 'unknown' | 'conflict' }
export type ManagedSetupAdmission = HostOperationAdmission<ManagedSetupSummary>;
export type ManagedSetupReceipt = HostOperationReceipt<ManagedSetupTarget, ManagedSetupResult>;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const keys = (v: Record<string, unknown>, allowed: string[]) => Object.keys(v).every(k => allowed.includes(k));
const id = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,200}$/.test(v);
export const isManagedSetupTarget = (v: unknown): v is ManagedSetupTarget => object(v) && keys(v, ['projectId', 'agentId']) && id(v.projectId) && id(v.agentId) && v.projectId !== 'dispatcher';
export const sameManagedSetupTarget = (a: ManagedSetupTarget, b: ManagedSetupTarget) => a.projectId === b.projectId && a.agentId === b.agentId;
export const isManagedSetupSelection = (v: unknown): v is ManagedSetupSelection => object(v) && keys(v, ['blocks', 'skills', 'mcps', 'templateId'])
  && ['blocks', 'skills', 'mcps'].every(k => Array.isArray(v[k]) && v[k].every(id)) && (v.templateId === undefined || id(v.templateId));
const part = (v: unknown): v is ManagedSetupPart => object(v) && keys(v, ['id', 'kind', 'name', 'revision', 'builtin', 'skillName']) && id(v.id)
  && ['block', 'skill', 'mcp'].includes(String(v.kind)) && typeof v.name === 'string' && !!v.name && v.name.length <= 2048
  && Number.isSafeInteger(v.revision) && Number(v.revision) > 0 && typeof v.builtin === 'boolean'
  && (v.skillName === undefined || typeof v.skillName === 'string' && !!v.skillName && v.skillName.length <= 2048);
const parts = (v: unknown): v is ManagedSetupPart[] => Array.isArray(v) && v.every(part) && new Set(v.map(p => p.id)).size === v.length;
const fits = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).length <= MANAGED_SETUP_LIMITS.encodedBytes;
export function isManagedSetupView(v: unknown, target: ManagedSetupTarget): v is ManagedSetupView {
  return object(v) && keys(v, ['version', 'target', 'revision', 'setup', 'parts']) && v.version === 1 && isManagedSetupTarget(v.target)
    && sameManagedSetupTarget(v.target, target) && isRevision(v.revision) && isManagedSetupSelection(v.setup) && parts(v.parts) && fits(v);
}
export const isManagedSetupChange = (v: unknown): v is ManagedSetupChange => object(v) && keys(v, ['target', 'revision', 'setup'])
  && isManagedSetupTarget(v.target) && isRevision(v.revision) && isManagedSetupSelection(v.setup) && fits(v);
/** The local checkSetup normalization, for validating the host's reviewed proposal. */
export const normalizedManagedSetup = (value: ManagedSetupSelection): ManagedSetupSelection => ({ blocks: [...new Set(value.blocks)], skills: [...new Set(value.skills)],
  mcps: [...new Set(value.mcps.includes(CLUBHOUSE_MCP_PART_ID) ? value.mcps : [CLUBHOUSE_MCP_PART_ID, ...value.mcps])], ...(value.templateId && { templateId: value.templateId }) });
export const isManagedSetupAdmission = (v: unknown, change: ManagedSetupChange): v is ManagedSetupAdmission => isHostOperationAdmission(v, (s): s is ManagedSetupSummary => object(s)
  && keys(s, ['setup', 'parts']) && isManagedSetupSelection(s.setup) && JSON.stringify(s.setup) === JSON.stringify(normalizedManagedSetup(change.setup)) && parts(s.parts) && fits(s));
export const isManagedSetupReceipt = (v: unknown, target: ManagedSetupTarget, operation: string): v is ManagedSetupReceipt => isHostOperationReceipt(v, operation, MANAGED_SETUP_PREFIX, isManagedSetupTarget,
  (r): r is ManagedSetupResult => object(r) && keys(r, ['saved', 'persistence']) && r.saved === true && ['observed', 'unknown', 'conflict'].includes(String(r.persistence)))
  && sameManagedSetupTarget(v.subject, target) && (v.result === undefined || v.applied === true) && (v.applied !== true || v.result !== undefined);
