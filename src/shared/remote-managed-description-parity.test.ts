import { expect, it } from 'vitest';
import * as mcp from './remote-managed-mcps';
import * as skill from './remote-managed-payloads';
import * as block from './remote-managed-parts';
import * as template from './remote-managed-templates';

const description = 'd'.repeat(2001), revision = 'a'.repeat(64);
const target = { projectId: 'project', agentId: 'agent', partId: 'part' };
const admission = (summary: unknown) => ({ operation: 'a'.repeat(36), admission: revision, summary });

it.each([
  { kind: 'MCP', draft: { name: 'MCP', description, content: { serverKey: 'mcp', transport: 'stdio', command: 'node' } },
    draftGuard: mcp.isManagedMcpDraft, headerGuard: mcp.isManagedMcpHeader, viewGuard: mcp.isManagedMcpView, admissionGuard: mcp.isManagedMcpAdmission,
    summary: { serverKey: 'mcp', transport: 'stdio' } },
  { kind: 'skill', draft: { name: 'Skill', description, content: { skillName: 'skill', files: [{ path: 'SKILL.md', content: 'Literal' }] } },
    draftGuard: skill.isManagedSkillDraft, headerGuard: skill.isManagedSkillHeader, viewGuard: skill.isManagedSkillView, admissionGuard: skill.isManagedSkillAdmission,
    summary: { skillName: 'skill', files: 1, bytes: 7 } },
])('keeps native-valid $kind descriptions in drafts, private headers/views and fork review summaries', fixture => {
  const part = { ...fixture.draft, id: target.partId, revision: 1, builtin: false };
  const view = { version: 1, target, revision, part, selected: false, consumers: [], templates: [] };
  const { content: _content, ...metadata } = part;
  const payload = { session: 'a'.repeat(36), mode: 'read', state: 'sealed', bytes: 1, offset: 1, digest: revision, expiresInMs: 1000 };
  expect(fixture.draftGuard(fixture.draft)).toBe(true);
  expect(fixture.draftGuard({ ...fixture.draft, description: 2001 })).toBe(false);
  expect(fixture.viewGuard(view, target)).toBe(true);
  expect(fixture.headerGuard({ ...view, part: metadata, payload }, target)).toBe(true);
  expect(fixture.admissionGuard(admission({ action: 'fork', name: fixture.draft.name, description, ...fixture.summary, payloadHash: revision, shared: false }),
    { target, revision, action: 'fork' })).toBe(true);
});

it('keeps native-valid instruction-block descriptions in drafts, views and review summaries', () => {
  const draft = { name: 'Block', description, content: 'Literal' };
  const change = { target, revision, action: 'update' as const, draft };
  expect(block.isManagedBlockDraft(draft)).toBe(true);
  expect(block.isManagedBlockDraft({ ...draft, description: 2001 })).toBe(false);
  expect(block.isManagedPartView({ version: 1, target, revision, part: { ...draft, id: target.partId, revision: 1, builtin: false }, selected: false, consumers: [], templates: [] }, target)).toBe(true);
  expect(block.isManagedPartAdmission(admission({ action: 'update', draft, shared: true }), change)).toBe(true);
});

it('keeps native-valid template descriptions in drafts, views and review summaries', () => {
  const draft = { name: 'Template', description, setup: { blocks: [], skills: [], mcps: [] }, settings: {} };
  const target = { templateId: 'template' }, change = { target, revision, action: 'save' as const, draft };
  expect(template.isTemplateDraft(draft)).toBe(true);
  expect(template.isTemplateDraft({ ...draft, description: 2001 })).toBe(false);
  expect(template.isTemplateView({ version: 1, target, revision, templateRevision: revision, template: { ...draft, id: target.templateId, builtin: false }, templates: [], parts: [], consumers: [] }, target)).toBe(true);
  expect(template.isTemplateAdmission(admission({ action: 'save', draft, consumers: [], changes: [], requiredAccess: [] }), change)).toBe(true);
});
