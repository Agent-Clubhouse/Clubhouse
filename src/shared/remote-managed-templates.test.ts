import { expect, it } from 'vitest';
import { isTemplateTarget, isTemplateView, isTemplateChange, isTemplateAdmission, isTemplateReceipt, type TemplateChange } from './remote-managed-templates';
const target = { templateId: 'human-template' }, revision = 'a'.repeat(64), operation = 'a'.repeat(36);
const draft = { name: 'Literal template', description: 'Human description\r\n🙂', setup: { blocks: ['block'], skills: [], mcps: [] }, settings: { model: 'Host model', sandbox: 'read-only' as const } };
const change: TemplateChange = { target, revision, action: 'push', draft, consumers: [{ projectId: 'one', agentId: 'same' }, { projectId: 'two', agentId: 'same' }] };
const consumers = change.consumers!.map(c => ({ ...c, name: c.agentId, project: c.projectId }));
it.each([{ agentId: 'agent' }, { projectId: 'project' }, { path: '/host/template' }, { templateId: '../escape' }, { templateId: 'template', actor: 'human' }])('rejects non-app or caller-controlled target %j', value => expect(isTemplateTarget(value)).toBe(false));
it('binds new/existing actions and qualified consumers without confusing duplicate names across projects', () => {
  expect(isTemplateChange(change)).toBe(true);
  expect(isTemplateChange({ ...change, connectionReadVersion: 1 })).toBe(true);
  for (const connectionReadVersion of [null, 0, 2, '1', true]) expect(isTemplateChange({ ...change, connectionReadVersion })).toBe(false);
  expect(isTemplateChange({ ...change, consumers: [change.consumers![0], change.consumers![0]] })).toBe(false);
  expect(isTemplateChange({ ...change, target: {}, action: 'create', consumers: undefined })).toBe(true);
  expect(isTemplateChange({ ...change, action: 'create' })).toBe(false);
  expect(isTemplateChange({ ...change, actor: 'human' })).toBe(false);
  expect(isTemplateChange({ ...change, draft: { ...draft, setup: { ...draft.setup, templateId: 'other' } } })).toBe(false);
});
it('requires a complete canonical view and exact literal review with the selected consumer identities', () => {
  const view = { version: 1, target, revision, template: { ...draft, id: target.templateId, builtin: false }, templateRevision: revision, templates: [], parts: [], consumers };
  expect(isTemplateView(view, target)).toBe(true); expect(isTemplateView(view, {})).toBe(false);
  expect(isTemplateView({ ...view, template: { ...view.template, privatePath: '/host' } }, target)).toBe(false);
  const summary = { action: 'push', draft, consumers, changes: ['Literal change'], requiredAccess: consumers.map(c => ({ projectId: c.projectId, agentId: c.agentId, access: 'full_access' })) };
  expect(isTemplateAdmission({ operation, admission: revision, summary }, change)).toBe(true);
  expect(isTemplateAdmission({ operation, admission: revision, summary: { ...summary, draft: { ...draft, name: 'Other' } } }, change)).toBe(false);
  expect(isTemplateAdmission({ operation, admission: revision, summary: { ...summary, consumers: [...consumers].reverse() } }, change)).toBe(false);
});
it('retains honest native partial stages and refuses completion with an unknown consumer, target or content revision', () => {
  const result = { templateId: target.templateId, template: 'saved', complete: false, consumers: [{ projectId: 'one', agentId: 'same', setup: 'saved', settings: 'unknown', persistence: 'unknown' }] };
  const receipt = { operation, subject: target, state: 'settled', applied: true, result };
  expect(isTemplateReceipt(receipt, target, operation)).toBe(true);
  expect(isTemplateReceipt({ ...receipt, result: { ...result, complete: true } }, target, operation)).toBe(false);
  expect(isTemplateReceipt(receipt, {}, operation)).toBe(false);
  expect(isTemplateReceipt({ ...receipt, applied: false }, target, operation)).toBe(false);
  expect(isTemplateReceipt({ ...receipt, result: { ...result, complete: true, templateRevision: revision, consumers: [] } }, target, operation)).toBe(true);
});
