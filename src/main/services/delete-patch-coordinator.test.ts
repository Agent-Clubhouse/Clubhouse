/** Actual disposable retention/ledger; lifecycle, source and metadata-write effects are inert main-owned ports. */
import { removeTestTempDir } from '../../../test/temp-dir';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DeletePatchArtifacts, DELETE_PATCH_LIMITS } from './delete-patch-artifacts';
import { prepareDeletePatchCoordinator } from './delete-patch-coordinator';
import { PatchRemovalProgress, removeOriginalPatchWorktree, selectedPatchRemoval, type PatchRemovalOptions } from './delete-patch-removal';
import type { PatchOutcomeTarget } from './delete-patch-outcomes';
import type { DeletePatchOutputSummary, DeletePatchRetainedOutput } from '../../shared/delete-patch-command';

const owner = { host: 'original-host', requester: 'requester', pairing: 'original-effective-pairing' };
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
let root: string, store: DeletePatchArtifacts, allowed: boolean, admitted: boolean, elapsed: number;
let targets: PatchOutcomeTarget[], summaries: DeletePatchOutputSummary[], artifacts: DeletePatchRetainedOutput[];
let events: string[], present: Set<string>, durable: Set<string>, metadata: Set<string>;
let lateOptions: PatchRemovalOptions[], duringRun: ((id: string) => Promise<void>) | undefined;
const current = () => { if (!allowed) throw new Error('original_owner_retired'); };
const mutation = () => { current(); if (!admitted) throw new Error('original_mutation_retired'); };
const intent = () => ({ owner, epoch: 'original-epoch', id: 'original-intent', current });
const target = (id: string): PatchOutcomeTarget => ({ target: { projectId: 'project', agentId: id }, original: { projectPath: path.join(root, 'project'),
  path: path.join(root, `inert-${id}`), agentId: id, createdAt: `original-${id}`, head: 'a'.repeat(40), registration: 'b'.repeat(64), branch: id },
membership: [{ projectPath: path.join(root, 'project'), agentIds: [id] }] });
let beforeFirst: ReturnType<typeof vi.fn>, beforeFirstSync: ReturnType<typeof vi.fn>;
let source: { assertBeforeEffect: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn> };
let plan: Parameters<typeof prepareDeletePatchCoordinator>[0], ports: Parameters<typeof prepareDeletePatchCoordinator>[4]
  & { metadata: Extract<Parameters<typeof prepareDeletePatchCoordinator>[4]['metadata'], { beforeEffect: unknown }> };
const prepare = () => prepareDeletePatchCoordinator(plan, summaries, { artifacts, assertBeforeFirstEffect: beforeFirst, assertBeforeFirstEffectSync: beforeFirstSync }, intent(), ports);

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'patch-coordinator-')); allowed = admitted = true; elapsed = 0;
  events = []; targets = [target('root'), target('helper')]; artifacts = []; summaries = []; present = new Set(['root', 'helper']); durable = new Set(); metadata = new Set(); lateOptions = []; duringRun = undefined;
  store = new DeletePatchArtifacts({ root: path.join(root, 'retained'), now: () => 1_000 + elapsed, monotonicNow: () => elapsed,
    ...(process.platform === 'win32' && { inspectDirectory: async () => {}, syncDirectory: async () => {} }) });
  for (const target of targets) {
    const exact = Buffer.from(`inert exact ${target.target.agentId}`), plain = Buffer.from(`inert plain ${target.target.agentId}`);
    const summary = { target: target.target, head: target.original.head, base: 'c'.repeat(40), sourceVersion: 'd'.repeat(64),
      exact: { bytes: exact.length, sha256: hash(exact) }, plain: { bytes: plain.length, sha256: hash(plain), scope: 'base-to-working' as const } };
    summaries.push(summary);
    for (const [format, bytes] of [['exact-restore', exact], ['plain-patch', plain]] as const) artifacts.push({ format, target: target.target,
      artifact: await store.publish(owner, { operationEpoch: 'original-epoch', intentId: `${target.target.agentId}-${format}`, reviewedDigest: 'e'.repeat(64),
        worktreeVersion: summary.sourceVersion, output: { format, target: target.target } }, bytes, current) });
  }
  beforeFirst = vi.fn(async () => { mutation(); events.push('first-await'); });
  beforeFirstSync = vi.fn(() => { mutation(); events.push('first-sync'); });
  source = { assertBeforeEffect: vi.fn(original => { mutation(); events.push(`source:${original.agentId}`); }), dispose: vi.fn() };
  plan = {
    removalOrder: [targets[1].target, targets[0].target], bindPreparedOutputs: () => targets,
    createMembershipReader: () => async target => { const wasDurable = durable.has(target.target.agentId); return { state: wasDurable ? 'observed' : 'pending',
      check: () => { current(); if (!durable.has(target.target.agentId)) throw new Error('persisted_membership_changed'); } }; },
    captureSourceSequence: vi.fn(async (_summary, observations) => { expect(observations()).toEqual([]); events.push('capture'); return source; }),
  };
  ports = { current: mutation, store,
    metadata: {
      beforeEffect: vi.fn(target => { events.push(`metadata-effect:${target.target.agentId}`); }),
      beforeMembership: vi.fn(target => { events.push(`metadata-write:${target.target.agentId}`); }),
      commit: vi.fn(async () => { throw new Error('This fixture models metadata writes explicitly'); }),
      settle: vi.fn(async target => { events.push(`settle:${target.target.agentId}`); durable.add(target.target.agentId); }),
    },
    run: vi.fn(async target => {
      const id = target.target.agentId; events.push(`run:${id}`);
      const options = selectedPatchRemoval(target.original.projectPath, { id, name: id, color: 'blue', createdAt: target.original.createdAt,
        worktreePath: target.original.path, branch: target.original.branch })!;
      lateOptions.push(options);
      const progress = new PatchRemovalProgress(options);
      const outcome = await removeOriginalPatchWorktree(options, { exists: async () => present.has(id),
        gitRemove: async (_original, before) => {
          await duringRun?.(id); before();
          for (const output of artifacts) expect((await store.status(owner, output.artifact.id, current)).state).toBe('available');
          events.push(`effect:${id}`); present.delete(id);
        }, removeFolder: async () => { throw new Error('unexpected_fallback'); } });
      progress.removed(outcome);
      if (outcome.state !== 'observed') return { ok: false };
      progress.branch({ status: 'kept', reason: 'it has moved since the agent was created' });
      const scope = target.membership[0], still = progress.stillCurrent(scope); still();
      metadata.add(id); events.push(`write:${id}`); progress.acknowledged(scope); still(); progress.finished();
      return { ok: true };
    }),
  };
});
afterEach(async () => { await store.close(); await removeTestTempDir(root); });

it('retains every dual output before the first inert effect and settles helper membership before root dispatch', async () => {
  const coordinator = await prepare(); expect(ports.run).not.toHaveBeenCalled(); expect(source.assertBeforeEffect).not.toHaveBeenCalled();
  const outcome = await coordinator.execute(); expect(outcome.state).toBe('completed');
  expect(events.indexOf('capture')).toBeLessThan(events.indexOf('effect:helper'));
  expect(events.indexOf('metadata-effect:helper')).toBeLessThan(events.indexOf('effect:helper'));
  expect(events.indexOf('metadata-write:helper')).toBeLessThan(events.indexOf('write:helper'));
  expect(events.indexOf('settle:helper')).toBeLessThan(events.indexOf('run:root'));
  expect(ports.run).toHaveBeenCalledTimes(2); expect(beforeFirstSync).toHaveBeenCalledTimes(2);
  expect(source.dispose).toHaveBeenCalledOnce(); expect(outcome.artifacts).toHaveLength(4);
  expect(outcome.artifacts.every(value => value.availability === 'available')).toBe(true); expect(outcome).not.toHaveProperty('saved');
  expect((await coordinator.reconcile()).state).toBe('completed'); expect(ports.run).toHaveBeenCalledTimes(2);
  await expect(coordinator.execute()).rejects.toThrow('admission_refused');
});
it('checks final first-removal admission after asynchronous target entry', async () => {
  ports.beforeFirstEffect = vi.fn(() => { if (elapsed >= 300_000) throw new Error('original_review_expired'); });
  duringRun = async () => { elapsed = 300_000; };
  const coordinator = await prepare(), result = await coordinator.execute();
  expect(result.state).toBe('unknown'); expect(ports.beforeFirstEffect).toHaveBeenCalledOnce();
  expect(events.filter(value => value.startsWith('effect:'))).toEqual([]); expect(metadata.size).toBe(0); expect(present.size).toBe(2);
});
it('rechecks the later target deadline after asynchronous entry while preserving the settled helper', async () => {
  ports.beforeTargetEffect = vi.fn(() => { if (elapsed >= 599_000) throw new Error('fixed_transaction_expired'); });
  duringRun = async id => { if (id === 'root') elapsed = 599_000; };
  const coordinator = await prepare(), result = await coordinator.execute();
  expect(result.state).toBe('partial'); expect(events.filter(value => value.startsWith('effect:'))).toEqual(['effect:helper']);
  expect(result.targets.find(value => value.target.agentId === 'helper')).toMatchObject({ removal: 'observed', membership: 'observed', branch: { status: 'kept' } });
  expect(ports.beforeTargetEffect).toHaveBeenCalledTimes(2); expect(present.has('root')).toBe(true); expect(durable.has('helper')).toBe(true);
});
it.each(['pending', 'conflict', 'unknown'] as const)('does not advance after %s persisted membership, despite an ordinary lifecycle success', async state => {
  plan.createMembershipReader = () => async () => ({ state, check: () => {} });
  const coordinator = await prepare(), outcome = await coordinator.execute();
  expect(outcome.state).toBe('partial'); expect(ports.run).toHaveBeenCalledOnce(); expect(present.has('root')).toBe(true);
  expect(outcome.targets.find(value => value.target.agentId === 'helper')).toMatchObject({ removal: 'observed', membership: state });
  await coordinator.reconcile(); expect(ports.run).toHaveBeenCalledOnce();
});
it.each(['settle', 'source', 'membership', 'effect'] as const)('keeps prior truth and stops on a %s fence failure without replay', async kind => {
  if (kind === 'settle') ports.metadata.settle = vi.fn(async () => { throw new Error('private-persistence-error'); });
  if (kind === 'source') source.assertBeforeEffect.mockImplementationOnce(() => { throw new Error('private-original-source-drift'); });
  if (kind === 'membership') ports.metadata.beforeMembership = vi.fn(() => { throw new Error('private-metadata-drift'); });
  if (kind === 'effect') ports.metadata.beforeEffect = vi.fn(() => { throw new Error('private-metadata-drift'); });
  const coordinator = await prepare(), outcome = await coordinator.execute();
  expect(ports.run).toHaveBeenCalledOnce(); expect(present.has('root')).toBe(true);
  expect(outcome.state).toBe(kind === 'source' || kind === 'effect' ? 'unknown' : 'partial');
  expect(outcome.targets.find(value => value.target.agentId === 'helper')?.removal).toBe(kind === 'source' || kind === 'effect' ? 'refused' : 'observed');
  expect(JSON.stringify(outcome)).not.toContain('private-'); await coordinator.reconcile(); expect(ports.run).toHaveBeenCalledOnce();
});
it('keeps a thrown/lost native reply unknown and makes later calls status-only', async () => {
  ports.run = vi.fn(async () => { throw new Error('private-lost-reply'); });
  const coordinator = await prepare(); expect((await coordinator.execute()).state).toBe('unknown');
  expect((await coordinator.reconcile()).state).toBe('unknown'); await expect(coordinator.execute()).rejects.toThrow(); expect(ports.run).toHaveBeenCalledOnce();
});
it.each(['source', 'retention', 'order'] as const)('returns no coordinator after %s preparation refusal', async step => {
  if (step === 'source') plan.captureSourceSequence = vi.fn(async () => { throw new Error('original-source-retired'); });
  if (step === 'retention') artifacts.pop();
  if (step === 'order') plan.removalOrder = [targets[1].target, targets[1].target];
  await expect(prepare()).rejects.toThrow(); expect(ports.run).not.toHaveBeenCalled();
});
it.each(['owner', 'task', 'expiry'] as const)('checks %s again immediately before publication of an inert native effect', async reason => {
  const coordinator = await prepare();
  duringRun = async () => { if (reason === 'owner') allowed = false; if (reason === 'task') admitted = false; if (reason === 'expiry') elapsed += DELETE_PATCH_LIMITS.ttlMs; };
  if (reason === 'owner') await expect(coordinator.execute()).rejects.toThrow('original_owner_retired');
  else {
    const outcome = await coordinator.execute(); expect(outcome.state).toBe('unknown');
    expect(outcome.targets.find(value => value.target.agentId === 'helper')?.removal).toBe('refused');
  }
  expect(events.filter(value => value.startsWith('effect:'))).toEqual([]); expect(present.size).toBe(2);
  await expect(coordinator.execute()).rejects.toThrow(); expect(ports.run).toHaveBeenCalledOnce();
});
it('withholds a retired owner result after settlement while retaining already observed private truth', async () => {
  ports.metadata.settle = vi.fn(async target => { durable.add(target.target.agentId); allowed = false; });
  const coordinator = await prepare(); await expect(coordinator.execute()).rejects.toThrow('original_owner_retired');
  expect(present.has('helper')).toBe(false); expect(present.has('root')).toBe(true);
  await expect(coordinator.reconcile()).rejects.toThrow('original_owner_retired'); expect(ports.run).toHaveBeenCalledOnce();
});
it('rejects concurrent execute and retires captured native callbacks when each scoped target returns', async () => {
  const coordinator = await prepare(); let release!: () => void;
  const paused = new Promise<void>(resolve => { release = resolve; }); duringRun = async id => { if (id === 'helper') await paused; };
  const first = coordinator.execute(); await expect(coordinator.execute()).rejects.toThrow(); release();
  expect((await first).state).toBe('completed');
  for (const options of lateOptions) expect(() => options.current()).toThrow('retired_or_missing');
  expect(ports.run).toHaveBeenCalledTimes(2);
});
it('does not authorize an unreviewed membership scope or a different original row', async () => {
  ports.run = vi.fn(async target => {
    const row = { id: target.original.agentId, name: 'row', color: 'blue', createdAt: target.original.createdAt, worktreePath: target.original.path, branch: target.original.branch };
    expect(() => selectedPatchRemoval(target.original.projectPath, { ...row, createdAt: 'replacement' })).toThrow();
    const options = selectedPatchRemoval(target.original.projectPath, row)!;
    expect(() => options.beforeMembership!(options.original, { projectPath: root, agentIds: ['unrelated'] })).toThrow();
    expect(() => options.beforeMembership!(options.original, target.membership[0])).toThrow(); // No original observed removal yet.
  });
  const coordinator = await prepare(); expect((await coordinator.execute()).state).toBe('unknown'); expect(metadata.size).toBe(0); expect(ports.run).toHaveBeenCalledOnce();
});
it('retires an earlier target\'s effect and membership callbacks while the next target is still active', async () => {
  duringRun = async id => {
    if (id !== 'root') return;
    const old = lateOptions[0]; expect(old.original.agentId).toBe('helper');
    expect(() => old.beforeEffect(old.original)).toThrow();
    expect(() => old.beforeMembership!(old.original, targets[1].membership[0])).toThrow();
    expect(() => old.observed(old.original)).toThrow();
    await expect(old.commitMembership!(old.original, targets[1].membership[0], [], [])).rejects.toThrow();
  };
  const coordinator = await prepare(); expect((await coordinator.execute()).state).toBe('completed');
  expect(ports.metadata.beforeEffect).toHaveBeenCalledTimes(2);
  expect(ports.metadata.beforeMembership).toHaveBeenCalledTimes(4); // Before and after each actual inert metadata write.
  expect(ports.metadata.commit).not.toHaveBeenCalled();
});
it('does not turn an already absent target into a completed removal or advance to the root', async () => {
  const coordinator = await prepare(); present.delete('helper');
  const outcome = await coordinator.execute(); expect(outcome.state).toBe('unknown'); expect(ports.run).toHaveBeenCalledOnce();
  expect(outcome.targets.find(value => value.target.agentId === 'helper')?.removal).toBe('already_absent'); expect(metadata.size).toBe(0);
});
it('copies the original order, scopes, summaries and ports before capture awaits', async () => {
  const capture = plan.captureSourceSequence; plan.captureSourceSequence = async (...args) => {
    const result = await capture(...args); plan.removalOrder = []; targets[1].original.createdAt = 'replacement'; ports.run = vi.fn(async () => {}); return result;
  };
  const coordinator = await prepare(); expect((await coordinator.execute()).state).toBe('completed');
  expect(ports.run).not.toHaveBeenCalled(); expect(events.filter(value => value.startsWith('effect:'))).toEqual(['effect:helper', 'effect:root']);
});
it('does not infer observed removal or metadata durability from an ordinary successful return', async () => {
  ports.run = vi.fn(async () => ({ ok: true })); const coordinator = await prepare();
  const outcome = await coordinator.execute(); expect(outcome.state).toBe('unknown'); expect(outcome.targets.every(value => value.removal === 'not_observed')).toBe(true);
  expect(ports.metadata.settle).not.toHaveBeenCalled(); expect(ports.run).toHaveBeenCalledOnce();
});
it.each(['source', 'metadata'] as const)('refuses an accidentally async %s final effect predicate before any effect', async which => {
  if (which === 'source') source.assertBeforeEffect.mockImplementation(async () => {});
  else ports.metadata.beforeEffect = async () => {};
  const coordinator = await prepare(), outcome = await coordinator.execute();
  expect(outcome.targets.find(value => value.target.agentId === 'helper')?.removal).toBe('refused');
  expect(events.some(value => value.startsWith('effect:'))).toBe(false); expect(ports.run).toHaveBeenCalledOnce();
});
it('keeps an original observed helper as partial if mutation admission retires during persistence', async () => {
  ports.metadata.settle = vi.fn(async () => { admitted = false; });
  const coordinator = await prepare(), outcome = await coordinator.execute(); expect(outcome.state).toBe('partial');
  expect(outcome.targets.find(value => value.target.agentId === 'helper')).toMatchObject({ removal: 'observed', membership: 'pending' });
  expect(ports.run).toHaveBeenCalledOnce(); expect(present.has('root')).toBe(true);
});
it('does not advance if the earlier target loses persisted convergence during the final artifact read', async () => {
  const status = store.status.bind(store); let late = false;
  ports.metadata.settle = vi.fn(async target => { durable.add(target.target.agentId); late = true; });
  ports.store = { assertAvailable: store.assertAvailable.bind(store), status: async (...args) => { const result = await status(...args); if (late) durable.delete('helper'); return result; } };
  const coordinator = await prepare(), outcome = await coordinator.execute(); expect(outcome.state).toBe('partial');
  expect(ports.run).toHaveBeenCalledOnce(); expect(present.has('root')).toBe(true);
});
it('does not advance while an original branch has no explicit kept/removed disposition', async () => {
  ports.run = vi.fn(async target => {
    const progress = new PatchRemovalProgress(selectedPatchRemoval(target.original.projectPath, { id: target.original.agentId, name: 'original', color: 'blue',
      createdAt: target.original.createdAt, worktreePath: target.original.path, branch: target.original.branch })!);
    progress.removed({ state: 'observed', effects: ['git'], gone: true });
    progress.acknowledged(target.membership[0]); progress.finished();
  });
  const coordinator = await prepare(), outcome = await coordinator.execute(); expect(outcome.state).toBe('partial');
  expect(ports.run).toHaveBeenCalledOnce(); expect(ports.metadata.settle).not.toHaveBeenCalled();
});
it('retains artifacts and makes no lifecycle call when an unsubmitted coordinator is disposed', async () => {
  const coordinator = await prepare(); coordinator.dispose();
  await expect(coordinator.execute()).rejects.toThrow('admission_refused'); expect(ports.run).not.toHaveBeenCalled();
  expect((await coordinator.reconcile()).artifacts.every(output => output.availability === 'available')).toBe(true);
});
it('creates original metadata predicates only after retained outputs and source capture, disposing them before status-only reads', async () => {
  const dispose = vi.fn(); let created = false;
  const coordinator = await prepareDeletePatchCoordinator(plan, summaries, { artifacts, assertBeforeFirstEffect: beforeFirst, assertBeforeFirstEffectSync: beforeFirstSync }, intent(), {
    ...ports, metadata: originalCurrent => {
      originalCurrent(); expect(events).toContain('capture'); expect(beforeFirst).toHaveBeenCalledOnce(); expect(ports.run).not.toHaveBeenCalled(); created = true;
      return { ...ports.metadata, dispose, publications: target => metadata.has(target.target.agentId) ? [{ scope: 0, publication: 'renamed', disk: 'observed', cache: 'accepted', stage: 'removed' }] : [] };
    },
  });
  expect(created).toBe(true); expect((await coordinator.execute()).state).toBe('completed'); expect(dispose).toHaveBeenCalledOnce();
  expect((await coordinator.reconcile()).targets.every(target => target.metadata?.length === 1)).toBe(true); expect(ports.run).toHaveBeenCalledTimes(2);
});
it('disposes the original source capture and starts no lifecycle operation if metadata admission refuses', async () => {
  await expect(prepareDeletePatchCoordinator(plan, summaries, { artifacts, assertBeforeFirstEffect: beforeFirst, assertBeforeFirstEffectSync: beforeFirstSync }, intent(), {
    ...ports, metadata: () => { throw new Error('pristine_cache_required'); },
  })).rejects.toThrow('pristine_cache_required');
  expect(ports.run).not.toHaveBeenCalled(); expect(source.dispose).toHaveBeenCalledOnce();
});
it('carries the same remaining-source and original metadata predicates to branch cleanup after observed removal', async () => {
  const remaining = vi.fn(); Object.assign(source, { assertRemaining: remaining }); ports.metadata.beforeBranch = vi.fn();
  let captured: PatchRemovalOptions | undefined;
  ports.run = vi.fn(async target => {
    captured = selectedPatchRemoval(target.original.projectPath, { id: target.original.agentId, name: 'original', color: 'blue', createdAt: target.original.createdAt,
      branch: target.original.branch, worktreePath: target.original.path })!;
    new PatchRemovalProgress(captured).removed({ state: 'observed', gone: true, effects: ['git'] });
    captured.beforeBranch!(captured.original); throw new Error('inert branch-port stop');
  });
  const coordinator = await prepare(); expect((await coordinator.execute()).state).toBe('partial');
  expect(remaining).toHaveBeenCalledOnce(); expect(ports.metadata.beforeBranch).toHaveBeenCalledOnce();
  expect(() => captured!.beforeBranch!(captured!.original)).toThrow(); expect(ports.run).toHaveBeenCalledOnce();
});
it('requires original retained bytes, remaining source and pristine metadata synchronously before runtime effects, releasing a refused admission', async () => {
  const remaining = vi.fn(); Object.assign(source, { assertRemaining: remaining });
  let pristine = true; const cache = vi.fn(() => { if (!pristine) throw new Error('original cache changed'); }); ports.metadata.current = cache;
  const coordinator = await prepare(); coordinator.checkBeforeRuntime();
  expect(remaining).toHaveBeenCalledOnce(); expect(cache).toHaveBeenCalledOnce(); expect(ports.run).not.toHaveBeenCalled();
  pristine = false; expect(() => coordinator.checkBeforeRuntime()).toThrow('original cache changed'); expect(ports.run).not.toHaveBeenCalled();
  coordinator.dispose(); expect(() => coordinator.checkBeforeRuntime()).toThrow('admission_refused');
});
