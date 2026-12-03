import { expect, it } from 'vitest';
import { parseManagedSkillDraft, parseManagedSkillRevision } from './managed-skill-payload';
import { MAX_SKILL_FILE_BYTES, MAX_SKILL_BUNDLE_BYTES, MAX_SKILL_FILES } from './asset-catalog/validation';
const original = { name: 'Skill', description: 'Literal description', content: { skillName: 'skill', files: [{ path: 'SKILL.md', content: 'Literal\r\n🙂' }, { path: 'assets/icon.bin', content: 'AAH+/w==', encoding: 'base64', executable: true }] } };
const encode = (value: unknown) => Buffer.from(JSON.stringify(value));
it('bounds the saved revision envelope before parsing, retaining the literal native payload', () => {
  const revision = { assetId: 'skill', kind: 'skill', revision: 1, contentHash: '0'.repeat(64), payload: original.content };
  expect(parseManagedSkillRevision(encode(revision))).toEqual({ assetId: 'skill', revision: 1, payload: original.content });
  for (const changed of [{ ...revision, revision: null }, { ...revision, payload: { skillName: 'skill', files: [[[]]] } }, { ...revision, payload: { ...original.content, files: [{ path: 'SKILL.md', content: {} }] } }]) expect(() => parseManagedSkillRevision(encode(changed))).toThrow('invalid_payload');
});
it('keeps literal text, binary bytes, relative paths and executable metadata under native validation', () => {
  expect(parseManagedSkillDraft(encode(original))).toEqual(original);
  const spaced = { ...original, name: ' Skill ', description: ' Description ' };
  expect(parseManagedSkillDraft(encode(spaced))).toMatchObject({ name: 'Skill', description: 'Description' });
  expect(parseManagedSkillDraft(encode(spaced), { preserve: true })).toEqual(spaced);
});
it.each([
  '{"name":"Skill","name":"Other","description":"","content":{"skillName":"skill","files":[]}}',
  '{"name":"Skill","description":"","content":{"skillName":"skill","files":[[]]}}',
  '{"name":"Skill","description":"","content":{"skillName":"skill","files":[{"content":{"deep":[]}}]}}',
  '{"name":"Skill","description":"","content":{"skillName":"skill","files":[]},"actor":"human"}',
  '{/* comment */"name":"Skill","description":"","content":{}}',
  '{"name":"Skill","description":"","content":{},}',
])('rejects malformed or unsupported staged structure without a native effect: %s', text => expect(() => parseManagedSkillDraft(Buffer.from(text))).toThrow('managed_skills_invalid_payload'));
it('refuses invalid UTF-8, unknown members and native credential/path rules', () => {
  expect(() => parseManagedSkillDraft(Buffer.from([0xff]))).toThrow('invalid_payload');
  for (const path of ['../outside', '/absolute', '.env', 'scripts/key.pem', 'NUL.txt']) expect(() => parseManagedSkillDraft(encode({ ...original, content: { ...original.content, files: [{ path, content: '' }, original.content.files[0]] } }))).toThrow('invalid_payload');
});
it('accepts exactly the native file-count cap and refuses one extra record', () => {
  const files = [original.content.files[0], ...Array.from({ length: MAX_SKILL_FILES - 1 }, (_, i) => ({ path: 'assets/file-' + i, content: '' }))];
  expect(parseManagedSkillDraft(encode({ ...original, content: { ...original.content, files } })).content.files).toHaveLength(MAX_SKILL_FILES);
  expect(() => parseManagedSkillDraft(encode({ ...original, content: { ...original.content, files: [...files, { path: 'extra', content: '' }] } }))).toThrow('invalid_payload');
});
it('accepts a whole native 25 MiB decoded binary bundle and rejects one decoded byte over the per-file limit', () => {
  const content = Buffer.alloc(MAX_SKILL_FILE_BYTES).toString('base64');
  const files = [{ path: 'SKILL.md', content: '' }, ...Array.from({ length: MAX_SKILL_BUNDLE_BYTES / MAX_SKILL_FILE_BYTES }, (_, i) => ({ path: 'assets/file-' + i, content, encoding: 'base64' }))];
  const draft = { ...original, content: { ...original.content, files } };
  expect(parseManagedSkillDraft(encode(draft)).content.files).toHaveLength(6);
  expect(() => parseManagedSkillDraft(encode({ ...original, content: { ...original.content, files: [{ path: 'SKILL.md', content: 'x'.repeat(MAX_SKILL_FILE_BYTES + 1) }] } }))).toThrow('invalid_payload');
});
it('refuses a decoded bundle byte over its native total even when every member fits', () => {
  const content = Buffer.alloc(MAX_SKILL_FILE_BYTES).toString('base64');
  const files = [{ path: 'SKILL.md', content: 'x' }, ...Array.from({ length: 5 }, (_, i) => ({ path: 'assets/file-' + i, content, encoding: 'base64' }))];
  expect(() => parseManagedSkillDraft(encode({ ...original, content: { ...original.content, files } }))).toThrow('invalid_payload');
});
