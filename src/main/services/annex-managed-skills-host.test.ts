import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { createAnnexManagedSkills } from './annex-managed-payload-host';
import type { createManagedSkillSource } from './managed-payload-source';
import { ManagedPayloadStaging } from './managed-payload-staging';
import { HostOperationError } from './annex-host-operations';
import { MANAGED_PAYLOAD_LIMITS, MANAGED_SKILL_LIMITS, type ManagedSkillDraft } from '../../shared/remote-managed-payloads';
const target = { projectId: 'project', agentId: 'durable_agent', partId: 'skill' };
const draft: ManagedSkillDraft = { name: 'Skill', description: 'Human literal', content: { skillName: 'skill', files: [{ path: 'SKILL.md', content: 'Literal\r\n🙂' }] } };
const current = () => {};
const encode = (value: unknown) => Buffer.from(JSON.stringify(value));
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
let version: string, apply: ReturnType<typeof vi.fn>, capture: ReturnType<typeof vi.fn>, staging: ManagedPayloadStaging, host: ReturnType<typeof createAnnexManagedSkills>;
beforeEach(() => {
  version = 'original'; staging = new ManagedPayloadStaging();
  apply = vi.fn(async (_action, _draft, fence) => { fence(); return { applied: true, result: { partId: 'created', complete: true, catalog: 'committed', metadata: 'saved', selection: 'observed' } }; });
  capture = vi.fn(async selection => { const observed = version; return { revision: observed, part: selection.partId ? { ...draft, id: selection.partId, revision: 1, builtin: false } : null,
    consumers: [], templates: [], selected: !!selection.partId, validate: (_action: string, value?: ManagedSkillDraft) => value ?? draft,
    publicationCurrent: () => { if (version !== observed) throw new HostOperationError('managed_skills_stale'); }, close: async () => {}, apply }; });
  host = createAnnexManagedSkills(capture as ReturnType<typeof createManagedSkillSource>, staging);
});
afterEach(() => host.operations.close());
async function read(selection = target) {
  const response = await host.read(selection, 'human', current), chunks: Buffer[] = [];
  if (response.data.payload) {
    let offset = 0;
    do { const chunk = host.chunk(selection, 'human', response.data.payload.session, offset, current); chunks.push(Buffer.from(chunk.data.data, 'base64')); offset = chunk.data.next; } while (offset < response.data.payload.bytes);
    expect(digest(Buffer.concat(chunks))).toBe(response.data.payload.digest);
  }
  return { ...response, bytes: Buffer.concat(chunks) };
}
async function upload(value = draft, selection: { projectId: string; agentId: string; partId?: string } = target, fence = current) {
  const view = await read(selection as typeof target), bytes = encode(value);
  const prepared = await host.begin(selection, 'human', { revision: view.data.revision, bytes: bytes.length, digest: digest(bytes) }, fence);
  for (let offset = 0; offset < bytes.length; offset += MANAGED_PAYLOAD_LIMITS.chunkBytes) host.append(selection, 'human', prepared.data.session, offset, bytes.subarray(offset, offset + MANAGED_PAYLOAD_LIMITS.chunkBytes).toString('base64'), fence);
  const sealed = host.seal(selection, 'human', prepared.data.session, fence);
  return { target: selection, revision: view.data.revision, action: selection.partId ? 'update' as const : 'create' as const, stage: { session: sealed.session, digest: sealed.digest } };
}
async function finish(admission: { operation: string; admission: string }, fence = current) {
  let work: Promise<void> | undefined; await host.operations.submit('human', { operation: admission.operation, admission: admission.admission }, fence, p => { work = p; }); await work;
  return host.operations.status('human', admission.operation, current);
}
it('returns metadata separately, reads complete literal bytes privately and releases completed read bodies', async () => {
  const response = await read(); expect(JSON.parse(response.bytes.toString())).toEqual(draft);
  expect(JSON.stringify(response.data)).not.toContain(draft.content.files[0].content); expect(staging.usage().reservedBytes).toBe(0);
  version = 'changed'; expect(response.assertRecoveryCurrent).toThrow('managed_skills_stale');
});
it('seals owner, target and source before upload and refuses another owner or target accessing staged bytes', async () => {
  const view = await read(), bytes = encode(draft);
  await expect(host.begin(target, 'other', { revision: view.data.revision, bytes: bytes.length, digest: digest(bytes) }, current)).rejects.toThrow('managed_skills_stale');
  const change = await upload();
  expect(() => host.append(target, 'other', change.stage.session, 0, 'eA==', current)).toThrow('stage_unavailable');
  await expect(host.operations.admit('human', { ...change, target: { ...target, partId: 'other' } }, current)).rejects.toThrow('stage_unavailable'); expect(apply).not.toHaveBeenCalled();
});
it('retains ids and the sealed digest through ended upload/review requests, reacquiring the native source under submit authority', async () => {
  let uploading = true, reviewing = true;
  const change = await upload(draft, target, () => { if (!uploading) throw new Error('ended upload'); }); uploading = false;
  const admission = await host.operations.admit('human', change, () => { if (!reviewing) throw new Error('ended review'); }); reviewing = false;
  expect(admission.data.summary).toMatchObject({ stageDigest: change.stage.digest, files: 1 });
  expect(await finish(admission.data)).toMatchObject({ applied: true, result: { complete: true } });
  expect(apply).toHaveBeenCalledOnce(); expect(apply.mock.calls[0][1]).toEqual(draft); expect(staging.usage().reservedBytes).toBe(0);
});
it('requires a sealed native-valid payload before admission; malformed input releases its hold without a native call', async () => {
  const view = await read(), bytes = Buffer.from('{"name":"Private","description":"","content":{"skillName":"skill","files":[[]]}}');
  const stage = (await host.begin(target, 'human', { revision: view.data.revision, bytes: bytes.length, digest: digest(bytes) }, current)).data;
  host.append(target, 'human', stage.session, 0, bytes.toString('base64'), current);
  const change = { target, revision: view.data.revision, action: 'update', stage: { session: stage.session, digest: stage.digest } };
  await expect(host.operations.admit('human', change, current)).rejects.toThrow('stage_not_sealed');
  host.seal(target, 'human', stage.session, current); await expect(host.operations.admit('human', change, current)).rejects.toThrow('invalid_payload');
  expect(staging.usage().reservedBytes).toBe(0); expect(apply).not.toHaveBeenCalled();
});
it('refuses original-source changes or retired authority at submit and never applies from GET recovery', async () => {
  const change = await upload(), admission = (await host.operations.admit('human', change, current)).data; version = 'new';
  expect(await finish(admission)).toMatchObject({ applied: false, error: 'managed_skills_stale' });
  for (let i = 0; i < 3; i++) expect(host.operations.status('human', admission.operation, current).applied).toBe(false);
  expect(apply).not.toHaveBeenCalled(); expect(staging.usage().reservedBytes).toBe(0);
});
it.each(['create', 'fork'] as const)('keeps an uncertain %s original id/outcome, never replaying from recovery or duplicate submits', async action => {
  const change = action === 'create' ? await upload(draft, { projectId: target.projectId, agentId: target.agentId }) : { target, revision: (await read()).data.revision, action };
  apply.mockResolvedValueOnce({ applied: true, result: { partId: 'created', complete: false, catalog: 'committed', metadata: 'unknown', selection: 'unknown' }, error: 'managed_skills_partial_or_unknown' });
  const admission = (await host.operations.admit('human', change, current)).data, result = await finish(admission);
  await finish(admission); expect(result).toMatchObject({ applied: true, result: { partId: 'created', complete: false } });
  for (let i = 0; i < 3; i++) expect(host.operations.status('human', admission.operation, current)).toEqual(result);
  expect(apply).toHaveBeenCalledOnce(); expect(staging.usage().reservedBytes).toBe(0);
});
it('stages, reviews and applies a full native 25 MiB decoded skill beyond a single control frame', async () => {
  const binary = Buffer.alloc(MANAGED_SKILL_LIMITS.fileBytes).toString('base64');
  const value: ManagedSkillDraft = { ...draft, content: { skillName: 'skill', files: [{ path: 'SKILL.md', content: '' }, ...Array.from({ length: 5 }, (_, i) => ({ path: `assets/binary-${i}`, content: binary, encoding: 'base64' as const }))] } };
  const change = await upload(value, { projectId: target.projectId, agentId: target.agentId });
  const admission = (await host.operations.admit('human', change, current)).data;
  expect(admission.summary).toMatchObject({ files: 6, bytes: MANAGED_SKILL_LIMITS.bundleBytes, stageDigest: change.stage.digest });
  expect(await finish(admission)).toMatchObject({ applied: true, result: { complete: true } }); expect(apply.mock.calls[0][1]).toEqual(value);
});
