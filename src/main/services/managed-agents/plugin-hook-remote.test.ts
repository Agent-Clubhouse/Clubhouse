import { beforeEach, describe, expect, it } from 'vitest';
import { PluginHookRemote, type RemoteHookHost } from './plugin-hook-remote';
import { PluginHookGovernance } from './plugin-hook-governance';
import { hookInput, planHook, twoPluginHookInput, TEST_HOOK_EVIDENCE } from './__fixtures__/plugin-hooks';
import { HOOK_REMOTE_LIMITS, isRemoteHookReply, isHookReview, type RemoteHookRequest } from '../../../shared/remote-managed-hooks';

let clock: number;
let remote: PluginHookRemote;
let host: RemoteHookHost;
let ledger: PluginHookGovernance;
let live: boolean;
let input: ReturnType<typeof hookInput>;
const owner = 'paired-human', target = 'registered:agent';
const current = () => { if (!live) throw new Error('private native authority'); };
beforeEach(() => {
  input = hookInput(); clock = 1000; live = true; remote = new PluginHookRemote(() => clock); ledger = new PluginHookGovernance(TEST_HOOK_EVIDENCE, () => clock);
  host = { status: async () => [ledger.status(input)], action: async request => {
    current();
    if (request.action === 'propose') return { status: ledger.propose(input, owner) };
    if (request.action === 'review') return { review: ledger.review(input, owner, request.reviewId!, request.expectedDigest!) };
    if (request.action === 'approve') return { status: ledger.approve(input, owner, request.reviewId!, request.expectedDigest!) };
    if (request.action === 'deny') return { status: ledger.deny(input, owner, request.reviewId!, request.expectedDigest!) };
    if (request.action === 'cancel') return { status: ledger.cancel(input, owner, request.reviewId!, request.expectedDigest!) };
    return { status: ledger.revoke(input, request.reviewId!) };
  } };
});
async function proposeReview() {
  const proposal = await remote.request(owner, target, { version: 1, action: 'propose', pluginId: input.pluginId, constituentKey: input.constituentKey }, host, current);
  const request: RemoteHookRequest = { version: 1, action: 'review', pluginId: input.pluginId, constituentKey: input.constituentKey,
    reviewId: proposal.status!.reviewId!, expectedDigest: input.digest.sha256 };
  const reviewed = await remote.request(owner, target, request, host, current);
  return { request, inspection: reviewed.inspection! };
}

async function inspectReview(issued: Awaited<ReturnType<typeof proposeReview>>) {
  const chunks: Buffer[] = []; let offset = 0;
  while (offset < issued.inspection.size) {
    const reply = await remote.request(owner, target, { ...issued.request, action: 'chunk', inspectionId: issued.inspection.id, offset }, host, current);
    expect(isRemoteHookReply(reply)).toBe(true);
    chunks.push(Buffer.from(reply.chunk!.data, 'base64')); offset = reply.chunk!.nextOffset;
  }
  const review: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!isHookReview(review)) throw new Error('Missing complete final plan.');
  return review;
}

describe('bounded target-host Annex Needs you parity', () => {
  it('advertises individual gated actions and no portable approval or implicit fallback', async () => {
    const reply = await remote.request(owner, target, { version: 1, action: 'status' }, host, current);
    expect(isRemoteHookReply(reply)).toBe(true);
    expect(reply.capabilities).toMatchObject({ contentInspection: true, approve: 'requires_admitted_tuple', execution: 'requires_admitted_tuple', portableApproval: false, implicitMutationFallback: false,
      path: '/api/v1/projects/{projectId}/agents/{agentId}/managed-hooks', chunkBytes: HOOK_REMOTE_LIMITS.chunkBytes,
      completeContentRequired: true, unsupportedProductionTuples: true });
    expect(JSON.stringify(reply)).not.toMatch(/command|guard.js|snapshot|hostInstance|binding|\/Users\//);
  });
  it('requires complete sequential inspection and consumes the original human content proof only once', async () => {
    const { request, inspection } = await proposeReview();
    expect((await remote.request(owner, target, { ...request, action: 'approve', inspectionId: inspection.id, contentProof: 'forged' }, host, current)).error).toBe('stale');
    let offset = 0, proof: string | undefined;
    const chunks: Buffer[] = [];
    while (offset < inspection.size) {
      const reply = await remote.request(owner, target, { ...request, action: 'chunk', inspectionId: inspection.id, offset }, host, current);
      expect(isRemoteHookReply(reply)).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThanOrEqual(HOOK_REMOTE_LIMITS.replyBytes);
      chunks.push(Buffer.from(reply.chunk!.data, 'base64')); offset = reply.chunk!.nextOffset; proof = reply.chunk!.contentProof;
    }
    expect(Buffer.concat(chunks).toString('utf8')).toContain('support/config.json');
    const approve: RemoteHookRequest = { ...request, action: 'approve', inspectionId: inspection.id, contentProof: proof };
    expect((await remote.request(owner, target, approve, host, current)).status!.state).toBe('approved');
    expect((await remote.request(owner, target, approve, host, current)).error).toBe('stale');
  });
  it('transports the changed complete final plan when a standalone instruction changes', async () => {
    const block = { id: 'standalone', name: 'Instructions', builtin: false, revision: 1, content: 'First instruction' };
    input = planHook(input, [block]);
    const first = await proposeReview();
    const before = await inspectReview(first), priorDigest = input.digest;
    input = planHook(input, [{ ...block, revision: 2, content: 'Changed standalone instruction' }]);
    const next = await proposeReview(), after = await inspectReview(next);
    expect(input.digest).not.toEqual(priorDigest);
    expect(after.finalPlan.projection.instructions.sha256).not.toBe(before.finalPlan.projection.instructions.sha256);
    expect(after.finalPlan.projection.instructions.order[0].revision).toBe(2);
    expect(after.finalPlan.digestContext).toEqual({ previous: priorDigest, proposed: input.digest });
    expect(after.files).toEqual(before.files);
    expect((await remote.request(owner, target, { ...first.request, action: 'chunk', inspectionId: first.inspection.id, offset: first.inspection.size }, host, current)).error).toBe('stale');
    expect(JSON.stringify(next.inspection)).not.toContain('finalPlan');
    expect(JSON.stringify(after.finalPlan)).not.toContain(input.binding.externalBindingsGeneration);
  });
  it('returns changed companion-plugin inventory and semantics and refuses the old inspection', async () => {
    input = twoPluginHookInput('First companion rule');
    const original = input, first = await proposeReview(), before = await inspectReview(first);
    input = twoPluginHookInput('Changed companion rule');
    const next = await proposeReview(), after = await inspectReview(next);
    expect(input.binding).toEqual(original.binding);
    expect(input.target).toEqual(original.target);
    expect(input.hook).toEqual(original.hook);
    expect(input.inventory).toEqual(original.inventory);
    expect(after.files).toEqual(before.files);
    expect(after.finalPlan.selections).toEqual(before.finalPlan.selections);
    expect(after.finalPlan.plugins.map(plugin => plugin.id)).toEqual(['plugin', 'companion']);
    expect(after.finalPlan.plugins[0]).toEqual(before.finalPlan.plugins[0]);
    expect(after.finalPlan.provenance[0]).toEqual(before.finalPlan.provenance[0]);
    expect(input.digest).not.toEqual(original.digest);
    expect(after.status.executionPlanDigest).toEqual(input.digest);
    expect(after.finalPlan.plugins[1].inventory).not.toEqual(before.finalPlan.plugins[1].inventory);
    expect(after.finalPlan.plugins[1].constituents).not.toEqual(before.finalPlan.plugins[1].constituents);
    expect(after.finalPlan.projection.instructions.sha256).not.toBe(before.finalPlan.projection.instructions.sha256);
    expect(after.finalPlan.digestContext).toEqual({ previous: original.digest, proposed: input.digest });
    expect((await remote.request(owner, target, { ...first.request, action: 'chunk', inspectionId: first.inspection.id, offset: first.inspection.size }, host, current)).error).toBe('stale');
  });
  it('isolates owners/targets and checks expiry, cancellation, revocation and live authority', async () => {
    const { request, inspection } = await proposeReview();
    const chunk: RemoteHookRequest = { ...request, action: 'chunk', inspectionId: inspection.id, offset: 0 };
    expect((await remote.request('other-peer', target, chunk, host, current)).error).toBe('stale');
    expect((await remote.request(owner, 'other-target', chunk, host, current)).error).toBe('stale');
    expect((await remote.request(owner, target, { ...chunk, offset: 1 }, host, current)).error).toBe('stale');
    await remote.request(owner, target, { ...request, action: 'cancel' }, host, current);
    expect((await remote.request(owner, target, chunk, host, current)).error).toBe('stale');
    const second = await proposeReview(); clock += HOOK_REMOTE_LIMITS.ttlMs + 1;
    expect((await remote.request(owner, target, { ...second.request, action: 'chunk', inspectionId: second.inspection.id, offset: 0 }, host, current)).error).toBe('stale');
    live = false;
    await expect(remote.request(owner, target, { version: 1, action: 'status' }, host, current)).rejects.toThrow('authority');
  });
  it('checks a durable authority witness rather than retaining the completed HTTP request', async () => {
    const { request, inspection } = await proposeReview();
    ledger.revoke(input, request.reviewId!);
    const reply = await remote.request(owner, target, { ...request, action: 'chunk', inspectionId: inspection.id, offset: 0 }, host, current);
    expect(reply.error).toBe('stale');
  });
});
