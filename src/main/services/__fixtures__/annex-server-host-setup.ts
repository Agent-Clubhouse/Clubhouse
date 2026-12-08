/**
 * Setup for the selected-host operation route fakes and received artifact
 * previews, shared by annex-server.test.ts and
 * annex-server-host-operations.test.ts (#4519). Import after
 * annex-server-parent-mocks, which declares the fakes.
 */
import { vi } from 'vitest';
import { agentHelperTemplateFixture, hostPickFixture, humanArtifactFixture } from './annex-server-parent-mocks';
import * as annexSettings from '../annex-settings';

export function setupAgentHelperTemplateFixture() {
  agentHelperTemplateFixture.read.mockResolvedValue({ version: 1, target: { projectId: 'project', agentId: 'agent' }, value: null, templates: [] });
  agentHelperTemplateFixture.admit.mockImplementation(async (_owner, _raw, current) => { current(); return { operation: 'fixture', admission: 'inert' }; });
  agentHelperTemplateFixture.submit.mockImplementation(async (_owner, _raw, current) => { current(); return { operation: 'fixture', state: 'pending', applied: null, persistence: 'not_observed' }; });
  agentHelperTemplateFixture.status.mockImplementation((_owner, _raw, current) => { current(); return { operation: 'fixture', state: 'settled', applied: true, persistence: 'unknown' }; });
}

export const artifactPreviewId = '12345678-1234-4000-8000-123456789abc';
export const artifactPreviewRoute = `/api/v1/mobile/artifacts/${artifactPreviewId}/content`;
export function setupArtifactPreviewFixture() {
  vi.mocked(annexSettings.getSettings).mockReturnValue({ ...annexSettings.getSettings(), enableServer: true, networkEnabled: true, acceptHandoffs: true });
  humanArtifactFixture.readPreview.mockReset().mockImplementation(async (_id, current) => { current(); return { kind: 'text', name: 'preview.txt', size: 7, mimeType: 'text/plain', text: 'PRIVATE', reportedType: 'text' }; });
  humanArtifactFixture.listPreviews.mockReset().mockImplementation(async current => { current(); return { version: 1, artifacts: [] }; });
  humanArtifactFixture.previewPublicationCurrent.mockReset().mockImplementation((_id, current) => current);
  humanArtifactFixture.inboxPublicationCurrent.mockReset().mockImplementation((_view, current) => current);
}

export function setupHostPickFixture() {
  for (const f of [hostPickFixture.managedSkills, hostPickFixture.managedMcps, hostPickFixture.managedTemplates, hostPickFixture.managedParts, hostPickFixture.managedSetup, hostPickFixture.icon, hostPickFixture.folder, hostPickFixture.checkpoint, hostPickFixture.instructions, hostPickFixture.providerSkills, hostPickFixture.providerMcp, hostPickFixture.permissions, hostPickFixture.board, hostPickFixture.scopeApply, hostPickFixture.groupDelete]) {
    f.read.mockReset(); f.operations.admit.mockReset(); f.operations.submit.mockReset(); f.operations.status.mockReset();
    f.read.mockResolvedValue({ version: 1 });
    f.operations.admit.mockImplementation(async (_owner, _raw, current) => { current(); return { operation: 'fixture', admission: 'inert', summary: {} }; });
    f.operations.submit.mockImplementation(async (_owner, _raw, current) => { current(); return { operation: 'fixture', state: 'pending', applied: null, subject: {} }; });
    f.operations.status.mockImplementation((_owner, _id, current) => { current(); return { operation: 'fixture', state: 'settled', applied: true, subject: {} }; });
  }
  hostPickFixture.managedTemplates.read.mockImplementation(async (target, _owner, current) => {
    current(); return { data: { version: 1, target, revision: 'a'.repeat(64), template: target.templateId ? { id: target.templateId, name: 'INERT_PRIVATE_TEMPLATE', builtin: false } : null }, assertRecoveryCurrent: current };
  });
  hostPickFixture.managedTemplates.operations.admit.mockImplementation(async (_owner, raw, current) => {
    current(); return { data: { operation: 'fixture', admission: 'inert', summary: { action: raw.action, draft: raw.draft, consumers: raw.consumers ?? [] } }, assertRecoveryCurrent: current };
  });
  hostPickFixture.managedSkills.read.mockImplementation(async (target, _owner, current) => {
    current(); return { data: { version: 1, target, revision: 'a'.repeat(64), part: target.partId ? { id: target.partId, name: 'INERT_PRIVATE_MANAGED_SKILL' } : null }, assertRecoveryCurrent: current };
  });
  hostPickFixture.managedSkills.operations.admit.mockImplementation(async (_owner, raw, current) => {
    current(); return { data: { operation: 'fixture', admission: 'inert', summary: { action: raw.action, stageDigest: raw.stage?.digest } }, assertRecoveryCurrent: current };
  });
  const stage = { session: '12345678-1234-4000-8000-123456789abc', mode: 'write', state: 'receiving', bytes: 3, offset: 0, digest: 'd'.repeat(64), expiresInMs: 30_000 };
  hostPickFixture.managedSkills.begin.mockReset().mockImplementation(async (_target, _owner, _raw, current) => { current(); return { data: stage, assertRecoveryCurrent: current }; });
  hostPickFixture.managedSkills.chunk.mockReset().mockImplementation((_target, _owner, _session, _offset, current) => { current(); return { data: { offset: 0, next: 3, total: 3, data: 'YWJj', digest: stage.digest }, assertRecoveryCurrent: current }; });
  hostPickFixture.managedSkills.append.mockReset().mockImplementation((_target, _owner, _session, _offset, _data, current) => { current(); return stage; });
  for (const action of ['seal', 'status', 'discard'] as const) hostPickFixture.managedSkills[action].mockReset().mockImplementation((_target, _owner, _session, current) => { current(); return stage; });
  hostPickFixture.managedSkills.assertStageCurrent.mockReset().mockImplementation((_target, _owner, _session, current) => current());
  hostPickFixture.managedMcps.read.mockImplementation(async (target, _owner, current) => {
    current(); return { data: { version: 1, target, revision: 'a'.repeat(64), part: target.partId ? { id: target.partId, name: 'INERT_PRIVATE_MANAGED_MCP' } : null }, assertRecoveryCurrent: current };
  });
  hostPickFixture.managedMcps.operations.admit.mockImplementation(async (_owner, raw, current) => {
    current(); return { data: { operation: 'fixture', admission: 'inert', summary: { action: raw.action, stageDigest: raw.stage?.digest } }, assertRecoveryCurrent: current };
  });
  const mcpStage = { session: '12345678-1234-4000-8000-123456789abc', mode: 'write', state: 'receiving', bytes: 3, offset: 0, digest: 'd'.repeat(64), expiresInMs: 30_000 };
  hostPickFixture.managedMcps.begin.mockReset().mockImplementation(async (_target, _owner, _raw, current) => { current(); return { data: mcpStage, assertRecoveryCurrent: current }; });
  hostPickFixture.managedMcps.chunk.mockReset().mockImplementation((_target, _owner, _session, _offset, current) => { current(); return { data: { offset: 0, next: 3, total: 3, data: 'YWJj', digest: mcpStage.digest }, assertRecoveryCurrent: current }; });
  hostPickFixture.managedMcps.append.mockReset().mockImplementation((_target, _owner, _session, _offset, _data, current) => { current(); return mcpStage; });
  for (const action of ['seal', 'status', 'discard'] as const) hostPickFixture.managedMcps[action].mockReset().mockImplementation((_target, _owner, _session, current) => { current(); return mcpStage; });
  hostPickFixture.managedMcps.assertStageCurrent.mockReset().mockImplementation((_target, _owner, _session, current) => current());
  hostPickFixture.managedParts.read.mockImplementation(async (target, _owner, current) => {
    current(); return { data: { version: 1, target, revision: 'a'.repeat(64), part: target.partId ? { id: target.partId, revision: 1, builtin: false, name: 'Block', description: '', content: 'INERT_PRIVATE_BLOCK' } : null, selected: !!target.partId, consumers: [], templates: [] }, assertRecoveryCurrent: current };
  });
  hostPickFixture.managedParts.operations.admit.mockImplementation(async (_owner, raw, current) => {
    current(); return { data: { operation: 'fixture', admission: 'inert', summary: { action: raw.action, draft: raw.draft, shared: raw.action === 'update' } }, assertRecoveryCurrent: current };
  });
  hostPickFixture.managedSetup.read.mockImplementation(async (target, _owner, current) => {
    current(); return { data: { version: 1, target, revision: 'a'.repeat(64), setup: { blocks: ['INERT_PRIVATE_SETUP'], skills: [], mcps: [] }, parts: [] }, assertRecoveryCurrent: current };
  });
  hostPickFixture.managedSetup.operations.admit.mockImplementation(async (_owner, raw, current) => {
    current(); return { data: { operation: 'fixture', admission: 'inert', summary: { setup: raw.setup, parts: [] } }, assertRecoveryCurrent: current };
  });
  hostPickFixture.instructions.read.mockImplementation(async (target, _owner, current) => {
    current(); return { data: { version: 1, target, revision: 'a'.repeat(64), provider: 'codex-cli', relative: 'AGENTS.md', scope: 'agent-worktree', content: 'INERT_PRIVATE_INSTRUCTIONS', editable: true }, assertRecoveryCurrent: current };
  });
  hostPickFixture.instructions.operations.admit.mockImplementation(async (_owner, _raw, current) => {
    current(); return { data: { operation: 'fixture', admission: 'inert', summary: { content: 'INERT_PRIVATE_PROPOSAL' } }, assertRecoveryCurrent: current };
  });  hostPickFixture.providerSkills.read.mockImplementation(async (target, _owner, current) => {
    current(); return { data: { version: 1, target, revision: 'a'.repeat(64), provider: 'codex-cli', relative: '.agents/skills/review/SKILL.md', scope: 'agent-worktree', content: 'INERT_PRIVATE_SKILL', editable: true }, assertRecoveryCurrent: current };
  });
  hostPickFixture.providerSkills.operations.admit.mockImplementation(async (_owner, _raw, current) => {
    current(); return { data: { operation: 'fixture', admission: 'inert', summary: { content: 'INERT_PRIVATE_SKILL_PROPOSAL' } }, assertRecoveryCurrent: current };
  });
  hostPickFixture.providerMcp.read.mockImplementation(async (target, _owner, current) => {
    current(); return { data: { version: 1, target, revision: 'a'.repeat(64), provider: 'copilot-cli', relative: '.github/mcp.json', scope: 'agent-worktree', missing: false, content: 'INERT_PRIVATE_MCP', editable: true }, assertRecoveryCurrent: current };
  });
  hostPickFixture.providerMcp.operations.admit.mockImplementation(async (_owner, _raw, current) => {
    current(); return { data: { operation: 'fixture', admission: 'inert', summary: { content: 'INERT_PRIVATE_MCP_PROPOSAL' } }, assertRecoveryCurrent: current };
  });
  hostPickFixture.permissions.read.mockImplementation(async (target, _owner, current) => {
    current(); return { data: { version: 1, target, revision: 'a'.repeat(64), provider: 'copilot-cli', relative: '.github/mcp.json', scope: 'agent-worktree', missing: false, content: 'INERT_PRIVATE_PERMISSIONS', editable: true }, assertRecoveryCurrent: current };
  });
  hostPickFixture.permissions.operations.admit.mockImplementation(async (_owner, _raw, current) => {
    current(); return { data: { operation: 'fixture', admission: 'inert', summary: { content: 'INERT_PRIVATE_PERMISSIONS_PROPOSAL' } }, assertRecoveryCurrent: current };
  });
  hostPickFixture.providerSkills.inventory.mockReset();
  hostPickFixture.providerSkills.inventory.mockImplementation(async (target, _owner, current) => { current(); return { data: { version: 1, target, provider: 'codex-cli', relative: '.agents/skills', scope: 'agent-worktree', rows: [{ name: 'review', managed: false }], total: 1, omitted: 0 }, assertRecoveryCurrent: current }; });
  hostPickFixture.board.read.mockImplementation(async (target, _owner, current) => {
    current(); return { data: { version: 1, target, revision: 'a'.repeat(64), maxPerTopic: 500, maxTotal: 2500, messageCount: 3, topicCount: 1 }, assertRecoveryCurrent: current };
  });
  hostPickFixture.board.operations.admit.mockImplementation(async (_owner, _raw, current) => {
    current(); return { data: { operation: 'fixture', admission: 'inert', summary: { action: 'clear', remove: 3, topics: [{ topic: 'INERT_PRIVATE_TOPIC', remove: 3, remain: 0 }] } }, assertRecoveryCurrent: current };
  });
  hostPickFixture.groupDelete.read.mockImplementation(async (target, _owner, _asker, current) => {
    current(); return { data: { target, private: 'PRIVATE_GROUP_DELETE' }, assertRecoveryCurrent: current };
  });
  hostPickFixture.groupDelete.operations.admit.mockImplementation(async (_owner, _raw, current) => {
    current(); return { data: { operation: 'fixture', admission: 'inert', summary: { private: 'PRIVATE_DELETE_REVIEW' } }, assertRecoveryCurrent: current };
  });
  hostPickFixture.scopeApply.read.mockImplementation(async (target, scope, _owner, _asker, current) => {
    current(); return { data: { version: 1, target, scope, revision: 'a'.repeat(64), leaving: [{ address: 'a', name: 'PRIVATE_SCOPE_APPLY' }], returning: [] }, assertRecoveryCurrent: current };
  });
  hostPickFixture.scopeApply.operations.admit.mockImplementation(async (_owner, raw, current) => {
    current(); return { data: { operation: 'fixture', admission: 'inert', summary: { scope: raw.scope, leaving: [{ name: 'PRIVATE_SCOPE_REVIEW' }] } }, assertRecoveryCurrent: current };
  });
  hostPickFixture.scope.read.mockReset();
  hostPickFixture.scope.read.mockImplementation(async (target, scope, _owner, _asker, current) => {
    current(); return { data: { version: 1, target, scope, leaving: [{ address: 'a@host', name: 'INERT_PRIVATE_MEMBER' }], returning: [] }, assertRecoveryCurrent: current };
  });
}
