import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ManagedMcpDraft } from '../../shared/remote-managed-mcps';
import type { ManagedPartAction, ManagedPartTarget } from '../../shared/remote-managed-parts';
import type { ManagedSkillDraft } from '../../shared/remote-managed-payloads';
import { HostOperationError } from './annex-host-operations';
import { createAnnexManagedMcps, createAnnexManagedSkills } from './annex-managed-payload-host';
import { ManagedPayloadStaging } from './managed-payload-staging';
import type { PayloadDraft } from './managed-payload-kind';

// Isolate native catalog access. Use the real staging, draft codecs, validation,
// revision seals, admission engine and receipts across both payload kinds.
vi.mock('./managed-payload-source', () => ({}));
vi.mock('./managed-agents/service', () => ({}));

const owner = 'phone';
const current = () => {};
const selection = { projectId: 'project', agentId: 'durable_agent' };
const target = { ...selection, partId: 'example' };
const skill: ManagedSkillDraft = {
  name: 'Guide', description: 'A skill',
  content: { skillName: 'guide', files: [{ path: 'SKILL.md', content: 'private 🦉' }] },
};
const mcp: ManagedMcpDraft = {
  name: 'Server', description: 'Local',
  content: { serverKey: 'tool', transport: 'stdio', command: 'node', args: ['x'.repeat(256)] },
};
const body = Buffer.from(JSON.stringify(skill));
const digest = createHash('sha256').update(body).digest('hex');
let revision: string, now: number;
const close = vi.fn(async () => {});
const checkPolicy = vi.fn<() => void>();
const stale = (): never => { throw new HostOperationError('source_changed'); };
const apply = vi.fn(async (_action: ManagedPartAction, _draft: PayloadDraft | undefined, fence: () => void) => {
  fence();
  return { applied: true, result: {
    partId: target.partId, complete: true, catalog: 'committed', metadata: 'saved', selection: 'not_requested',
  } } as const;
});
function snapshot<D extends PayloadDraft>(draft: D, { partId }: ManagedPartTarget) {
  const observed = revision;
  return {
    revision: observed, selected: !!partId,
    part: partId ? { ...draft, id: partId, revision: 2, builtin: false, forkedFrom: 'original' } : null,
    templates: ['Builder'], consumers: [{ name: 'Other', project: 'Repo', running: false }],
    publicationCurrent: () => { if (revision !== observed) return stale(); },
    validate(_action: ManagedPartAction, next?: D) {
      checkPolicy();
      return next ?? draft;
    },
    apply, close,
  };
}
const capture = vi.fn(async (request: ManagedPartTarget) => snapshot(skill, request));
const captureMcp = vi.fn(async (request: ManagedPartTarget) => snapshot(mcp, request));
let staging: ManagedPayloadStaging;
let skills: ReturnType<typeof createAnnexManagedSkills>, mcps: ReturnType<typeof createAnnexManagedMcps>;
beforeEach(() => {
  now = 0;
  revision = 'initial';
  staging = new ManagedPayloadStaging({ limits: { payloadBytes: 256, chunkBytes: 96, ttlMs: 1000 }, clock: () => now });
  skills = createAnnexManagedSkills(capture, staging);
  mcps = createAnnexManagedMcps(captureMcp, staging);
});
afterEach(() => {
  skills.operations.close();
  mcps.operations.close();
});

async function stageUpdate() {
  const { data } = await skills.read(target, owner, current);
  skills.discard(target, owner, data.payload!.session, current);
  const request = { revision: data.revision, bytes: body.length, digest };
  const { data: { session } } = await skills.begin(target, owner, request, current);
  for (let offset = 0; offset < body.length; offset += staging.limits.chunkBytes) {
    const chunk = body.subarray(offset, offset + staging.limits.chunkBytes);
    skills.append(target, owner, session, offset, chunk.toString('base64'), current);
  }
  skills.seal(target, owner, session, current);
  return { target: { ...target }, revision: data.revision, action: 'update', stage: { session, digest } };
}
async function submit({ operation, admission }: { operation: string; admission: string }) {
  let work: Promise<void> | undefined;
  await skills.operations.submit(owner, { operation, admission }, current, task => { work = task; });
  await work;
  return skills.operations.status(owner, operation, current);
}

it('rejects missing owners, malformed targets and extra change fields before opening a source', async () => {
  await expect(skills.read(selection, '', current)).rejects.toThrow('managed_skills_invalid');
  await expect(skills.read({ ...selection, partId: '../part' }, owner, current)).rejects.toThrow('managed_skills_invalid');
  await expect(skills.operations.admit(owner, {
    action: 'fork', target, revision: digest, owner: 'other',
  }, current)).rejects.toThrow('managed_skills_invalid');
  expect(capture).not.toHaveBeenCalled();
});

it('publishes metadata separately and releases the private bytes on the last chunk', async () => {
  const { data, assertRecoveryCurrent } = await skills.read(target, owner, current);
  expect(close).toHaveBeenCalledOnce();
  expect(data.part).toEqual({
    id: 'example', name: 'Guide', description: 'A skill', revision: 2, builtin: false, forkedFrom: 'original',
  });
  expect(data.payload).toMatchObject({ bytes: body.length, digest, mode: 'read', state: 'sealed' });
  const session = data.payload!.session;
  const first = skills.chunk(target, owner, session, 0, current).data;
  const last = skills.chunk(target, owner, session, first.next, current).data;
  expect(Buffer.concat([first, last].map(chunk => Buffer.from(chunk.data, 'base64')))).toEqual(body);
  expect(staging.usage().reservedBytes).toBe(0);
  revision = 'updated';
  expect(assertRecoveryCurrent).toThrow('source_changed');
});

it.each([
  { requested: selection, returned: target, error: 'managed_skills_unavailable' },
  { requested: target, returned: selection, error: 'managed_skills_target_unavailable' },
  { requested: target, returned: { ...target, partId: 'other' }, error: 'managed_skills_unavailable' },
])('rejects inconsistent headers ($requested → $returned) and releases any reservation', async ({ requested, returned, error }) => {
  capture.mockResolvedValueOnce(snapshot(skill, returned));
  await expect(skills.read(requested, owner, current)).rejects.toThrow(error);
  expect(close).toHaveBeenCalledOnce();
  expect(staging.usage()).toEqual({ reservedBytes: 0, sessions: 0 });
});

it('binds an upload to the owner and every target field, including its payload kind', async () => {
  const { stage: { session } } = await stageUpdate();
  expect(skills.status(target, owner, session, current).state).toBe('sealed');
  expect(() => mcps.status(target, owner, session, current)).toThrow('managed_mcps_stage_unavailable');
  expect(() => skills.status(target, 'other', session, current)).toThrow('managed_skills_stage_unavailable');
  for (const changed of [{ projectId: 'other' }, { agentId: 'durable_other' }, { partId: 'other' }]) {
    expect(() => skills.status({ ...target, ...changed }, owner, session, current)).toThrow('managed_skills_stage_unavailable');
  }
});

it('enforces the MCP byte limit and maps oversized read failures without retaining a reservation', async () => {
  const { data } = await mcps.read(selection, owner, current);
  expect(data.payload).toBeNull();
  const request = { revision: data.revision, bytes: 257, digest };
  await expect(mcps.begin(selection, owner, request, current)).rejects.toThrow('managed_mcps_staging_busy');
  expect(captureMcp).toHaveBeenCalledOnce();
  await expect(mcps.read(target, owner, current)).rejects.toThrow('managed_mcps_staging_busy');
  expect(staging.usage()).toEqual({ reservedBytes: 0, sessions: 0 });
  const exact = await mcps.begin(selection, owner, { ...request, bytes: 256 }, current);
  expect(exact.data).toMatchObject({ bytes: 256, state: 'receiving' });
});

it('preserves unrelated exceptions when translating shared staging errors for MCP', async () => {
  for (const failure of [new Error('interrupted'), new HostOperationError('controller_retired')]) {
    captureMcp.mockRejectedValueOnce(failure);
    await expect(mcps.read(target, owner, current)).rejects.toBe(failure);
    expect(staging.usage().reservedBytes).toBe(0);
  }
});

it('rejects a stale revision at begin and invalidates recovery after discard', async () => {
  const requestTarget = { ...selection };
  const { data } = await skills.read(requestTarget, owner, current);
  requestTarget.projectId = 'different';
  expect(data.target).toEqual(selection);
  const request = { revision: data.revision, bytes: body.length, digest };
  await expect(skills.begin(selection, 'other', request, current)).rejects.toThrow('managed_skills_stale');
  const upload = await skills.begin(selection, owner, request, current);
  const { session } = upload.data;
  skills.assertStageCurrent(selection, owner, session, current);
  skills.discard(selection, owner, session, current);
  expect(upload.assertRecoveryCurrent).toThrow('managed_skills_stage_expired');
  expect(() => skills.assertStageCurrent(selection, owner, session, current)).toThrow('managed_skills_stage_expired');
  expect(close).toHaveBeenCalledTimes(3);
});

it('releases a sealed stage when review rejects the revision', async () => {
  const change = await stageUpdate();
  await expect(skills.operations.admit(owner, { ...change, revision: digest }, current)).rejects.toThrow('managed_skills_stale');
  expect(staging.usage().reservedBytes).toBe(0);
  expect(apply).not.toHaveBeenCalled();
});

it('binds a reviewed digest to one operation and applies the original payload once', async () => {
  const change = await stageUpdate();
  const { data } = await skills.operations.admit(owner, change, current);
  const canonicalContent = { files: [{ content: 'private 🦉', path: 'SKILL.md' }], skillName: 'guide' };
  expect(data.summary).toEqual({
    action: 'update', name: 'Guide', description: 'A skill', shared: true, files: 1, bytes: 12, skillName: 'guide',
    stageDigest: digest, payloadHash: createHash('sha256').update(JSON.stringify(canonicalContent)).digest('hex'),
  });
  const { session } = change.stage;
  expect(skills.status(target, owner, session, current)).toMatchObject({ state: 'reviewed', operation: data.operation });
  change.target.partId = 'different';
  change.stage.digest = '0'.repeat(64);
  const receipt = await submit(data);
  expect(receipt).toMatchObject({ subject: target, applied: true, state: 'settled' });
  expect(await submit(data)).toEqual(receipt);
  expect(apply).toHaveBeenCalledOnce();
  expect(apply).toHaveBeenCalledWith('update', skill, expect.any(Function));
  expect(capture).toHaveBeenCalledTimes(4);
  expect(close).toHaveBeenCalledTimes(4);
  expect(staging.usage().reservedBytes).toBe(0);
});

it('checks native content before offering a fork without a staged draft', async () => {
  const { data } = await skills.read(target, owner, current);
  const invalid: ManagedSkillDraft = { ...skill, content: { skillName: 'guide', files: [] } };
  capture.mockResolvedValueOnce(snapshot(invalid, target));
  await expect(skills.operations.admit(owner, { target, action: 'fork', revision: data.revision }, current))
    .rejects.toThrow('managed_skills_invalid_payload');
  expect(apply).not.toHaveBeenCalled();
});

it.each(['policy_changed', 'stage_expired'])('refuses %s during submit validation and releases the claim', async reason => {
  const change = await stageUpdate();
  const { data } = await skills.operations.admit(owner, change, current);
  checkPolicy.mockImplementationOnce(() => {
    if (reason === 'policy_changed') throw new HostOperationError('managed_skills_policy_changed');
    now += staging.limits.ttlMs;
  });
  expect(await submit(data)).toMatchObject({ applied: false, error: 'managed_skills_' + reason });
  expect(apply).not.toHaveBeenCalled();
  expect(staging.usage().reservedBytes).toBe(0);
});

it('retires both outstanding transfers and the review engine when the host closes', async () => {
  const { data } = await skills.read(target, owner, current);
  expect(staging.usage().reservedBytes).toBeGreaterThan(0);
  skills.operations.close();
  expect(staging.usage()).toEqual({ reservedBytes: 0, sessions: 0 });
  await expect(skills.operations.admit(owner, { target, action: 'fork', revision: data.revision }, current))
    .rejects.toThrow('managed_skills_unavailable');
});

it('refuses changes between review and submit without applying', async () => {
  const { data } = await skills.read(target, owner, current);
  const review = await skills.operations.admit(owner, { target, action: 'fork', revision: data.revision }, current);
  revision = 'changed';
  expect(await submit(review.data)).toMatchObject({ applied: false, error: 'managed_skills_stale' });
  expect(apply).not.toHaveBeenCalled();
});
