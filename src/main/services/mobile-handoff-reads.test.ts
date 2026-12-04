import { beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { HandoffService } from './handoff-service';
import type { HandoffStorage } from './handoff-store';
import type { Handoff } from '../../shared/handoffs';
import { listMobileHandoffs, mobileHandoffTargets } from './mobile-handoff-reads';

const w = vi.hoisted(() => ({ records: [] as Handoff[], pending: [] as Array<{ id: string }>, service: null as HandoffService | null,
  targetRead: vi.fn(), policyRead: vi.fn(), secretRead: vi.fn() }));
const machine = Array(16).fill('ab').join(':'), remote = Array(16).fill('cd').join(':');
vi.mock('./handoff-host', () => ({
  readHandoffState: () => ({ commands: { list: () => w.pending }, service: w.service! }),
  localHandoffAgent: (agentId: string) => ({ agentId, machine: Array(16).fill('ab').join(':') }),
  readHandoffTargets: (...args: unknown[]) => w.targetRead(...args),
}));
vi.mock('./handoff-transfer-settings', () => ({ inspectHandoffTransferBounds: (...args: unknown[]) => w.policyRead(...args) }));
vi.mock('./handoff-secret-settings', () => ({ inspectHandoffSecretExceptionCount: (...args: unknown[]) => w.secretRead(...args) }));
const actor = { agentId: 'selected', machine };
function record(from = actor, to = { agentId: 'other', machine: remote }): Handoff {
  return { schemaVersion: 1, id: randomUUID(), createdAt: 100, updatedAt: 100, version: 1, from, to,
    task: { title: 'Continue task', brief: 'Remaining work and checks.' }, mode: 'worktree', state: 'offered', history: [] };
}
beforeEach(() => {
  vi.clearAllMocks(); w.records = []; w.pending = [];
  w.service = new HandoffService({ machine, store: { list: () => structuredClone(w.records), get: id => structuredClone(w.records.find(r => r.id === id)) } as HandoffStorage,
    authorize: async () => true, isDispatcher: agent => agent.agentId === 'dispatcher' });
  w.policyRead.mockReturnValue({ totalBytes: 1024, perFileBytes: 512, maxFiles: 10, privateKey: 'never-return' });
  w.secretRead.mockReturnValue(1);
  w.targetRead.mockResolvedValue({ offers: [{ value: 'other', label: 'Other', available: false, requiresApproval: false, reason: 'connection_required' }] });
});

describe('phone handoff read projections', () => {
  it('uses real participant filtering, direction and queued cancellation, with an exact field allowlist', async () => {
    const sent = record(), received = record({ agentId: 'sender', machine: remote }, actor), unrelated = record({ agentId: 'stranger', machine }, { agentId: 'other', machine });
    Object.assign(sent, { manifest: { sha256: 'private-hash', fileCount: 2, totalBytes: 50 }, checkpoint: { worktree: '/private/checkpoint' }, result: { branch: 'private-branch' },
      failure: { code: 'raw failure' }, history: [{ reason: 'private-history' }], injected: 'secret' });
    w.records = [sent, received, unrelated]; w.pending = [{ id: sent.id }];
    const data = await listMobileHandoffs('selected', 'project', new URLSearchParams(), () => {});
    expect(data.handoffs).toHaveLength(2);
    expect(data.handoffs.find(h => h.id === sent.id)).toEqual({ id: sent.id, direction: 'outgoing', from: actor, to: sent.to, counterpart: sent.to,
      task: sent.task, mode: 'worktree', state: 'offered', cancellation_pending: true, transfer: { fileCount: 2, totalBytes: 50 }, blockers: [], createdAt: 100, updatedAt: 100 });
    expect(data.handoffs.find(h => h.id === received.id)).toMatchObject({ direction: 'incoming', counterpart: received.from, cancellation_pending: false });
    expect(data.review).toEqual({ limits: { totalBytes: 1024, perFileBytes: 512, maxFiles: 10 }, secretExceptions: { count: 1, reviewOnDesktop: true } });
    expect(JSON.stringify(data)).not.toMatch(/private-|private\/|injected|history|manifest|checkpoint|failure/);
  });
  it('redacts secret-bearing task metadata without reflecting findings', async () => {
    const sent = record(); sent.task.brief = `ghp_${'a'.repeat(36)}`; w.records = [sent];
    const data = await listMobileHandoffs('selected', undefined, new URLSearchParams(), () => {});
    expect(data.handoffs[0].task.brief).toBe('[redacted]');
  });
  it('reports human-owned size blockers without snapshot hashes or secret paths', async () => {
    const sent = record(); sent.manifest = { fileCount: 11, totalBytes: 1025, sha256: 'a'.repeat(64) }; w.records = [sent];
    const data = await listMobileHandoffs('selected', 'project', new URLSearchParams(), () => {});
    expect(data.handoffs[0]).toMatchObject({ blockers: ['size_limit'], transfer: { fileCount: 11, totalBytes: 1025 } });
    expect(JSON.stringify(data)).not.toContain('sha256');
  });
  it('paginates and rejects stale cursors when another client changes state or cancellation', async () => {
    w.records = Array.from({ length: 51 }, () => record());
    const first = await listMobileHandoffs('selected', undefined, new URLSearchParams(), () => {});
    expect(first.handoffs).toHaveLength(50);
    const second = await listMobileHandoffs('selected', undefined, new URLSearchParams({ cursor: first.nextCursor! }), () => {});
    expect(second.handoffs).toHaveLength(1); expect(second.revision).toBe(first.revision);
    w.pending = [{ id: w.records[0].id }];
    await expect(listMobileHandoffs('selected', undefined, new URLSearchParams({ cursor: first.nextCursor! }), () => {})).rejects.toThrow('handoffs_changed');
    const refreshed = await listMobileHandoffs('selected', undefined, new URLSearchParams(), () => {});
    expect(refreshed.revision).not.toBe(first.revision);
    w.records[0].state = 'declined';
    expect((await listMobileHandoffs('selected', undefined, new URLSearchParams(), () => {})).revision).not.toBe(refreshed.revision);
  });
  it.each(['bad=1', 'cursor=x', 'cursor=', 'cursor=x&cursor=y'])('rejects invalid list query %s', async query => {
    await expect(listMobileHandoffs('selected', undefined, new URLSearchParams(query), () => {})).rejects.toThrow('invalid_query');
  });
  it('checks participant identity before reading response targets', async () => {
    const other = record({ agentId: 'stranger', machine }); w.records = [other];
    await expect(mobileHandoffTargets('selected', new URLSearchParams({ id: other.id }), () => {})).rejects.toThrow('handoff_not_found');
    expect(w.targetRead).not.toHaveBeenCalled();
  });
  it('retains the read authority after asynchronous policy reads', async () => {
    let active = true; w.secretRead.mockImplementation(() => { active = false; return 0; });
    await expect(listMobileHandoffs('selected', 'project', new URLSearchParams(), () => { if (!active) throw new Error('revoked'); })).rejects.toThrow('revoked');
  });
  it.each(['id=bad', 'id=x&id=y', 'host=other'])('rejects invalid target query %s', async query => {
    await expect(mobileHandoffTargets('selected', new URLSearchParams(query), () => {})).rejects.toThrow('invalid_query');
    expect(w.targetRead).not.toHaveBeenCalled();
  });
});
