import { expect, it } from 'vitest';
import { validatePayload } from '../main/services/asset-catalog/validation';
import { isManagedSkillChange, isManagedSkillDraft, isLocalManagedSkillChange, isManagedSkillView, isManagedPayloadDescriptor, cleanedManagedSkillDraft } from './remote-managed-payloads';
const target = { projectId: 'project', agentId: 'agent', partId: 'skill' }, stage = { session: '12345678-1234-4000-8000-123456789abc', digest: 'd'.repeat(64) };
const draft = { name: ' Skill ', description: ' Description ', content: { skillName: 'skill', files: [{ path: 'assets/b', content: 'AAH+/w==', encoding: 'base64' as const, executable: false }, { path: 'SKILL.md', content: 'Literal\r\n🙂', encoding: 'utf8' as const }] } };
it('normalizes only native name/description/flags/path order, retaining every literal content string', () => {
  const native = validatePayload('skill', draft.content); expect(native.ok).toBe(true); if (!native.ok) throw new Error('Fixture payload invalid');
  expect(cleanedManagedSkillDraft(draft)).toEqual({ name: 'Skill', description: 'Description', content: native.payload });
});
it('keeps draft payloads on the controller side and admits only exact owner-bound sealed stage references over the wire', () => {
  const local = { target, revision: 'a'.repeat(64), action: 'update', readProof: 'b'.repeat(64), draft };
  expect(isLocalManagedSkillChange(local)).toBe(true); expect(isManagedSkillChange(local)).toBe(false);
  expect(isManagedSkillChange({ target, revision: local.revision, action: 'update', stage })).toBe(true);
  for (const extra of [{ actor: 'agent' }, { path: '/private' }, { nonce: 'caller' }, { owner: 'other' }]) expect(isLocalManagedSkillChange({ ...local, ...extra })).toBe(false);
  expect(isManagedSkillChange({ target, revision: local.revision, action: 'fork', stage })).toBe(false);
  expect(isManagedSkillChange({ target, revision: local.revision, action: 'fork' })).toBe(true);
});
it('bounds file count and full native per-file text bytes before controller serialization', () => {
  const files = Array.from({ length: 500 }, (_, i) => ({ path: i ? `assets/file-${i}` : 'SKILL.md', content: '' }));
  expect(isManagedSkillDraft({ ...draft, content: { ...draft.content, files } })).toBe(true);
  expect(isManagedSkillDraft({ ...draft, content: { ...draft.content, files: [...files, { path: 'extra', content: '' }] } })).toBe(false);
  expect(isManagedSkillDraft({ ...draft, content: { ...draft.content, files: new Array(1) } })).toBe(false);
  const full = 'x'.repeat(5 * 1024 * 1024);
  expect(isManagedSkillDraft({ ...draft, content: { ...draft.content, files: [{ path: 'SKILL.md', content: full }] } })).toBe(true);
  expect(isManagedSkillDraft({ ...draft, content: { ...draft.content, files: [{ path: 'SKILL.md', content: full + '🙂' }] } })).toBe(false);
});
it('refuses extra view identity fields and an oversized or overrun stage descriptor', () => {
  const view = { version: 1, target, revision: 'a'.repeat(64), part: { ...draft, id: 'skill', revision: 1, builtin: false }, selected: true, consumers: [], templates: [] };
  expect(isManagedSkillView(view, target)).toBe(true); expect(isManagedSkillView(view, { ...target, partId: 'other' })).toBe(false);
  expect(isManagedSkillView({ ...view, actor: 'agent' }, target)).toBe(false);
  const descriptor = { ...stage, mode: 'write', state: 'receiving', bytes: 1, offset: 0, expiresInMs: 1 };
  expect(isManagedPayloadDescriptor(descriptor)).toBe(true);
  for (const changed of [{ bytes: Number.MAX_SAFE_INTEGER }, { offset: 2 }, { expiresInMs: Number.MAX_SAFE_INTEGER }, { owner: 'caller' }]) expect(isManagedPayloadDescriptor({ ...descriptor, ...changed })).toBe(false);
});
