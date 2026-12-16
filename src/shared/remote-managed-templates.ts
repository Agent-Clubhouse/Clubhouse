/** Human app-library templates. No agent-addressed route or caller-supplied host path. */
import type { ManagedTemplateSettings } from './managed-agents-types';
import { isManagedSetupTarget, isManagedSetupSelection, type ManagedSetupTarget, type ManagedSetupPart } from './remote-managed-setup';
import { isRevision, isHostOperationAdmission, isHostOperationReceipt, type HostOperationAdmission, type HostOperationReceipt } from './remote-host-operation';
export const MANAGED_TEMPLATES_PREFIX = 'managed_templates';
export const MANAGED_TEMPLATES_BYTES = 8 * 1024 * 1024 - 64 * 1024;
export interface TemplateTarget { templateId?: string }
export interface TemplateDraft { name: string; description: string; setup: { blocks: string[]; skills: string[]; mcps: string[] }; settings: ManagedTemplateSettings }
export interface HostTemplate extends TemplateDraft { id: string; builtin: boolean }
export interface TemplateConsumer extends ManagedSetupTarget { name: string; project: string }
export interface TemplateView { version: 1; target: TemplateTarget; revision: string; template: HostTemplate | null; templateRevision: string | null; templates: Array<{ id: string; name: string; builtin: boolean }>; parts: ManagedSetupPart[]; consumers: TemplateConsumer[] | null }
export interface LocalTemplateView extends TemplateView { readProof: string }
export interface TemplateChange { target: TemplateTarget; revision: string; action: 'create' | 'save' | 'copy' | 'push'; draft: TemplateDraft; consumers?: ManagedSetupTarget[]; connectionReadVersion?: 1 }
export interface LocalTemplateChange extends TemplateChange { readProof: string }
export interface TemplateSummary { action: TemplateChange['action']; draft: TemplateDraft; consumers: TemplateConsumer[]; changes: string[]; requiredAccess: Array<{ projectId: string; agentId: string; access: string }> }
export interface TemplateResult { templateId?: string; templateRevision?: string; template: 'saved' | 'unknown'; complete: boolean; consumers: Array<ManagedSetupTarget & { setup: 'saved' | 'unknown' | 'not_changed'; settings: 'saved' | 'unknown' | 'not_changed'; persistence: 'observed' | 'unknown' | 'conflict' }> }
export type TemplateAdmission = HostOperationAdmission<TemplateSummary>;
export type TemplateReceipt = HostOperationReceipt<TemplateTarget, TemplateResult>;
export const templateObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const keys = (v: Record<string, unknown>, names: string[]) => Object.keys(v).every(k => names.includes(k));
const id = (v: unknown): v is string => typeof v === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(v);
export const templateFits = (v: unknown): boolean => new TextEncoder().encode(JSON.stringify({ body: JSON.stringify(v) })).length <= MANAGED_TEMPLATES_BYTES;
export const isTemplateTarget = (v: unknown): v is TemplateTarget => templateObject(v) && keys(v, ['templateId']) && (v.templateId === undefined || id(v.templateId));
export const sameTemplateTarget = (a: TemplateTarget, b: TemplateTarget) => a.templateId === b.templateId;
export const isTemplateDraft = (v: unknown): v is TemplateDraft => templateObject(v) && keys(v, ['name', 'description', 'setup', 'settings'])
  && typeof v.name === 'string' && v.name.length <= 200 && typeof v.description === 'string'
  && isManagedSetupSelection(v.setup) && !('templateId' in v.setup) && templateObject(v.settings) && templateFits(v);
const hostTemplate = (v: unknown): v is HostTemplate => templateObject(v) && keys(v, ['id', 'builtin', 'name', 'description', 'setup', 'settings'])
  && id(v.id) && typeof v.builtin === 'boolean' && isTemplateDraft({ name: v.name, description: v.description, setup: v.setup, settings: v.settings });
const consumer = (v: unknown): v is TemplateConsumer => templateObject(v) && keys(v, ['projectId', 'agentId', 'name', 'project'])
  && isManagedSetupTarget({ projectId: v.projectId, agentId: v.agentId }) && typeof v.name === 'string' && typeof v.project === 'string';
export const isTemplateView = (v: unknown, target: TemplateTarget): v is TemplateView => templateObject(v) && keys(v, ['version', 'target', 'revision', 'template', 'templateRevision', 'templates', 'parts', 'consumers'])
  && v.version === 1 && isTemplateTarget(v.target) && sameTemplateTarget(v.target, target) && isRevision(v.revision)
  && (target.templateId ? hostTemplate(v.template) && v.template.id === target.templateId : v.template === null)
  && (target.templateId ? isRevision(v.templateRevision) : v.templateRevision === null) && Array.isArray(v.templates) && v.templates.every(t => templateObject(t) && keys(t, ['id', 'name', 'builtin']) && id(t.id) && typeof t.name === 'string' && typeof t.builtin === 'boolean')
  && Array.isArray(v.parts) && v.parts.every(p => templateObject(p) && keys(p, ['id', 'name', 'kind', 'revision', 'builtin', 'skillName']) && id(p.id) && typeof p.name === 'string' && ['block', 'skill', 'mcp'].includes(String(p.kind)) && Number.isSafeInteger(p.revision) && Number(p.revision) > 0 && typeof p.builtin === 'boolean' && (p.skillName === undefined || typeof p.skillName === 'string'))
  && (v.consumers === null || Array.isArray(v.consumers) && v.consumers.every(consumer)) && templateFits(v);
export const isTemplateChange = (v: unknown): v is TemplateChange => templateObject(v) && keys(v, ['target', 'revision', 'action', 'draft', 'consumers', 'connectionReadVersion']) && (v.connectionReadVersion === undefined || v.connectionReadVersion === 1) && isTemplateTarget(v.target) && isRevision(v.revision) && isTemplateDraft(v.draft)
  && (v.action === 'create' && !v.target.templateId && v.consumers === undefined || (v.action === 'save' || v.action === 'copy') && !!v.target.templateId && v.consumers === undefined
    || v.action === 'push' && !!v.target.templateId && Array.isArray(v.consumers) && v.consumers.every(isManagedSetupTarget) && new Set(v.consumers.map(c => JSON.stringify([c.projectId, c.agentId]))).size === v.consumers.length) && templateFits(v);
export const isTemplateAdmission = (v: unknown, change: TemplateChange): v is TemplateAdmission => isHostOperationAdmission(v, (s): s is TemplateSummary => templateObject(s) && keys(s, ['action', 'draft', 'consumers', 'changes', 'requiredAccess'])
  && s.action === change.action && isTemplateDraft(s.draft) && JSON.stringify(s.draft) === JSON.stringify(change.draft) && Array.isArray(s.consumers) && s.consumers.every(consumer) && JSON.stringify(s.consumers.map(c => [c.projectId, c.agentId])) === JSON.stringify((change.consumers ?? []).map(c => [c.projectId, c.agentId])) && Array.isArray(s.changes) && s.changes.every(x => typeof x === 'string')
  && Array.isArray(s.requiredAccess) && s.requiredAccess.every(x => templateObject(x) && keys(x, ['projectId', 'agentId', 'access']) && isManagedSetupTarget({ projectId: x.projectId, agentId: x.agentId }) && ['plan', 'ask', 'auto_edit', 'auto', 'full_access'].includes(String(x.access))) && templateFits(s));
export const isTemplateReceipt = (v: unknown, target: TemplateTarget, operation: string): v is TemplateReceipt => isHostOperationReceipt(v, operation, MANAGED_TEMPLATES_PREFIX, isTemplateTarget,
  (r): r is TemplateResult => templateObject(r) && keys(r, ['templateId', 'templateRevision', 'template', 'complete', 'consumers']) && (r.templateId === undefined || id(r.templateId)) && (r.templateRevision === undefined || isRevision(r.templateRevision)) && ['saved', 'unknown'].includes(String(r.template)) && typeof r.complete === 'boolean'
    && Array.isArray(r.consumers) && r.consumers.every(c => templateObject(c) && keys(c, ['projectId', 'agentId', 'setup', 'settings', 'persistence']) && isManagedSetupTarget({ projectId: c.projectId, agentId: c.agentId }) && ['saved', 'unknown', 'not_changed'].includes(String(c.setup)) && ['saved', 'unknown', 'not_changed'].includes(String(c.settings)) && ['observed', 'unknown', 'conflict'].includes(String(c.persistence)))
    && (!r.complete || !!r.templateId && isRevision(r.templateRevision) && r.template === 'saved' && r.consumers.every(c => c.setup !== 'unknown' && c.settings !== 'unknown' && c.persistence === 'observed')))
  && sameTemplateTarget(v.subject, target) && (v.applied !== true || v.result !== undefined) && (v.applied !== false || v.result === undefined);
