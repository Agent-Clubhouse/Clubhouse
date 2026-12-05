/** Real disposable artifact retention; native effects and membership observations are inert. */
import { removeTestTempDir } from '../../../test/temp-dir';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DeletePatchArtifacts, DELETE_PATCH_LIMITS } from './delete-patch-artifacts';
import { DeletePatchOutcomes, type PatchOutcomeTarget } from './delete-patch-outcomes';
import { PatchRemovalProgress, type PatchRemovalProgressReceipt } from './delete-patch-removal';
import type { DeletePatchOutputSummary, DeletePatchRetainedOutput } from '../../shared/delete-patch-command';
import type { PatchScopedPublication } from './delete-patch-native-metadata';
const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const owner = { host: 'original-host', requester: 'desktop', pairing: 'effective-original' };
const ref = (index: number) => ({ projectId: index ? 'foreign-project' : 'root-project', agentId: index ? 'helper' : 'root' });
const target = (index: number): PatchOutcomeTarget => ({ target: ref(index), original: {
  projectPath: path.join(os.tmpdir(), `inert-project-${index}`), path: path.join(os.tmpdir(), `inert-worktree-${index}`),
  agentId: ref(index).agentId, createdAt: `original-${index}`, head: 'a'.repeat(40), registration: String(index).repeat(64),
  ...(index === 0 && { branch: 'owned/original' }),
}, membership: [{ projectPath: path.join(os.tmpdir(), `inert-project-${index}`), agentIds: [ref(index).agentId] }] });
let root: string, store: DeletePatchArtifacts, allowed: boolean, wall: number, elapsed: number;
let targets: PatchOutcomeTarget[], outputs: DeletePatchRetainedOutput[], summary: DeletePatchOutputSummary[];
let membership: ReturnType<typeof vi.fn>, before: ReturnType<typeof vi.fn>, beforeSync: ReturnType<typeof vi.fn>;
let versions: number[];
const current = () => { if (!allowed) throw new Error('original_authority_retired'); };
const caller = () => ({ owner: { ...owner }, epoch: 'original-epoch', id: 'original-command', current });
const retained = () => ({ artifacts: outputs, assertBeforeFirstEffect: before, assertBeforeFirstEffectSync: beforeSync });
const ports = () => ({ store, membership });
async function prepare() { return DeletePatchOutcomes.prepare(targets, summary, retained(), caller(), ports()); }
function report(index: number, state: 'observed' | 'refused' | 'already_absent' | 'partial' = 'observed'): PatchRemovalProgressReceipt {
  return { original: { ...targets[index].original }, removal: { state, gone: state === 'observed' || state === 'already_absent' ? true : state === 'refused' ? false : null,
    effects: state === 'observed' || state === 'partial' ? ['git'] : [] }, membership: 'pending', acknowledged: [] };
}
function finish(ledger: DeletePatchOutcomes, index: number, branch = true) {
  const options = { original: targets[index].original, current, beforeEffect: vi.fn(), observed: vi.fn(), report: ledger.observer(ref(index)) };
  const progress = new PatchRemovalProgress(options);
  progress.removed(report(index).removal!);
  for (const scope of targets[index].membership) progress.acknowledged(scope);
  if (index === 0 && branch) progress.branch({ status: 'kept', reason: 'it has moved since the agent was created' });
  progress.finished();
  return progress;
}
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'patch-outcome-retention-'));
  allowed = true; wall = Date.now(); elapsed = 0; versions = [0, 0]; targets = [target(0), target(1)]; outputs = []; summary = [];
  store = new DeletePatchArtifacts({ root: path.join(root, 'retained'), now: () => wall, monotonicNow: () => elapsed,
    ...(process.platform === 'win32' && { inspectDirectory: async () => {}, syncDirectory: async () => {} }) });
  for (let index = 0; index < 2; index++) {
    const exact = Buffer.from(`inert exact output ${index}`), plain = Buffer.from(`inert plain output ${index}`);
    summary.push({ target: ref(index), sourceVersion: sha(`source-${index}`), base: 'b'.repeat(40), head: 'a'.repeat(40),
      exact: { bytes: exact.length, sha256: sha(exact) }, plain: { bytes: plain.length, sha256: sha(plain), scope: 'base-to-working' } });
    for (const [format, bytes] of [['exact-restore', exact], ['plain-patch', plain]] as const) {
      const artifact = await store.publish(owner, { operationEpoch: 'original-epoch', intentId: `${index}-${format}`, reviewedDigest: 'c'.repeat(64),
        worktreeVersion: summary[index].sourceVersion, output: { format, target: ref(index) } }, bytes, current);
      outputs.push({ format, target: ref(index), artifact });
    }
  }
  before = vi.fn(async () => { for (const item of outputs) expect((await store.status(owner, item.artifact.id, current)).state).toBe('available'); });
  beforeSync = vi.fn(() => { for (const item of outputs) store.assertAvailable(owner, item.artifact, current); });
  membership = vi.fn(async (value: PatchOutcomeTarget) => {
    const index = value.target.agentId === 'root' ? 0 : 1, version = versions[index];
    return { state: 'observed' as const, check: () => { if (versions[index] !== version) throw new Error('membership_changed'); } };
  });
});
afterEach(async () => { await store.close(); await removeTestTempDir(root); });

it('requires all dual outputs/guards before returning a main-private observation sink', async () => {
  const ledger = await prepare(); expect(before).toHaveBeenCalledOnce(); expect(beforeSync).toHaveBeenCalledOnce();
  expect(ledger.observations()).toEqual([]); expect(membership).not.toHaveBeenCalled();
  const incomplete = outputs.slice(0, 3);
  await expect(DeletePatchOutcomes.prepare(targets, summary, { ...retained(), artifacts: incomplete }, caller(), ports())).rejects.toThrow('plan_mismatch');
  expect(before).toHaveBeenCalledOnce();
});
it.each(['async', 'sync', 'authority'] as const)('returns no sink when the %s retention/original-authority guard refuses', async reason => {
  if (reason === 'async') before.mockRejectedValueOnce(new Error('unavailable'));
  if (reason === 'sync') beforeSync.mockImplementationOnce(() => { throw new Error('expired'); });
  if (reason === 'authority') before.mockImplementationOnce(async () => { allowed = false; });
  await expect(prepare()).rejects.toThrow(); expect(membership).not.toHaveBeenCalled();
});
it('requires native settlement and observed persisted/live membership, preserving an ordinary kept branch reason', async () => {
  const ledger = await prepare(); finish(ledger, 1); finish(ledger, 0);
  expect((await ledger.reconcile()).state).toBe('partial');
  ledger.settled(); const result = await ledger.reconcile();
  expect(result.state).toBe('completed'); expect(result.targets[0].branch).toEqual({ status: 'kept', reason: 'it has moved since the agent was created' });
  expect(result.artifacts.every(a => a.availability === 'available')).toBe(true);
  expect(result).not.toHaveProperty('saved');
});
it.each(['pending', 'conflict', 'unknown'] as const)('does not turn cache acknowledgements into completion when membership is %s', async state => {
  const ledger = await prepare(); finish(ledger, 0); finish(ledger, 1); ledger.settled();
  membership.mockResolvedValue({ state, check: vi.fn() });
  const result = await ledger.reconcile(); expect(result.state).toBe('partial'); expect(result.targets.every(t => t.removal === 'observed' && t.membership === state)).toBe(true);
});
it('preserves an observed helper removal as partial when the root refuses; a legacy success cannot fill missing observations', async () => {
  const ledger = await prepare(); finish(ledger, 1); ledger.observer(ref(0))(report(0, 'refused')); ledger.settled();
  const result = await ledger.reconcile(); expect(result.state).toBe('partial'); expect(result.targets.map(t => t.removal)).toEqual(['refused', 'observed']);
  const empty = await prepare(); empty.settled(); expect((await empty.reconcile()).state).toBe('unknown');
});
it.each(['refused', 'already_absent'] as const)('keeps all-%s separate from removals caused by the intent', async state => {
  const ledger = await prepare(); ledger.observer(ref(0))(report(0, state)); ledger.observer(ref(1))(report(1, state)); ledger.settled();
  const result = await ledger.reconcile(); expect(result.state).toBe('refused'); expect(membership).not.toHaveBeenCalled();
});
it('keeps a dispatched but unobserved native result unknown and does not invoke another effect', async () => {
  const ledger = await prepare(); ledger.observer(ref(0))(report(0, 'partial')); ledger.settled();
  expect((await ledger.reconcile()).state).toBe('unknown'); expect((await ledger.reconcile()).state).toBe('unknown');
  expect(ledger.observations()[0].removal?.effects).toEqual(['git']); expect(membership).not.toHaveBeenCalled();
});
it('does not complete a removed target while its original branch disposition is pending', async () => {
  const ledger = await prepare(); finish(ledger, 0, false); finish(ledger, 1); ledger.settled();
  expect((await ledger.reconcile()).state).toBe('partial');
});
it.each(['original', 'scope', 'regression', 'wrong-order', 'unobserved-write'] as const)('rejects a %s report without replacing prior native truth', async reason => {
  const ledger = await prepare(), initial = report(0); ledger.observer(ref(0))(initial); const changed = structuredClone(initial);
  if (reason === 'original') changed.original.createdAt = 'replacement';
  if (reason === 'scope') changed.acknowledged = [{ projectPath: path.join(os.tmpdir(), 'wrong-parent'), agentIds: ['root'] }];
  if (reason === 'regression') changed.removal = { state: 'refused', gone: false, effects: [] };
  if (reason === 'wrong-order') changed.removal!.effects = ['folder', 'git'];
  if (reason === 'unobserved-write') { changed.removal = undefined; changed.membership = 'writes_acknowledged'; }
  expect(() => ledger.observer(ref(0))(changed)).toThrow('plan_mismatch'); expect(ledger.observations()).toEqual([initial]);
});
it('does not reclassify completed removal when retained artifacts later expire', async () => {
  const ledger = await prepare(); finish(ledger, 0); finish(ledger, 1); ledger.settled();
  expect((await ledger.reconcile()).state).toBe('completed'); wall += DELETE_PATCH_LIMITS.ttlMs; elapsed += DELETE_PATCH_LIMITS.ttlMs;
  const result = await ledger.reconcile(); expect(result.state).toBe('completed'); expect(result.artifacts.every(a => a.availability === 'expired')).toBe(true);
});
it('rechecks earlier available artifacts after a later awaited status crosses expiry', async () => {
  const ledger = await prepare(); const status = store.status.bind(store); let calls = 0, reading = false;
  // Prepare captures the original port, so inject the crossing in a separately prepared reader.
  const custom = { store: { assertAvailable: store.assertAvailable.bind(store), status: async (...args: Parameters<typeof store.status>) => {
    if (reading && ++calls === 4) { wall += DELETE_PATCH_LIMITS.ttlMs; elapsed += DELETE_PATCH_LIMITS.ttlMs; }
    return status(...args);
  } }, membership };
  const crossing = await DeletePatchOutcomes.prepare(targets, summary, retained(), caller(), custom);
  reading = true;
  const result = await crossing.reconcile(); expect(result.artifacts.every(a => a.availability !== 'available')).toBe(true); expect(ledger.observations()).toEqual([]);
});
it('rechecks membership facts after the final awaited artifact lookup', async () => {
  const status = store.status.bind(store); let reads = 0, reading = false;
  const ledger = await DeletePatchOutcomes.prepare(targets, summary, retained(), caller(), { membership, store: {
    assertAvailable: store.assertAvailable.bind(store), status: async (...args: Parameters<typeof store.status>) => { const result = await status(...args); if (reading && ++reads === 4) versions[0]++; return result; },
  } });
  reading = true;
  finish(ledger, 0); finish(ledger, 1); ledger.settled();
  const result = await ledger.reconcile(); expect(result.state).toBe('partial'); expect(result.targets[0].membership).toBe('unknown');
});
it.each(['membership', 'artifact'] as const)('withholds results after original authority retires during %s I/O but retains private observed removal', async step => {
  const originalStatus = store.status.bind(store); let reading = false;
  const ledger = await DeletePatchOutcomes.prepare(targets, summary, retained(), caller(), { membership: async (...args) => {
    const result = await membership(...args); if (step === 'membership') allowed = false; return result;
  }, store: { assertAvailable: store.assertAvailable.bind(store), status: async (...args) => { const result = await originalStatus(...args); if (reading && step === 'artifact') allowed = false; return result; } } });
  reading = true;
  finish(ledger, 0); finish(ledger, 1); ledger.settled();
  await expect(ledger.reconcile()).rejects.toThrow('original_authority_retired');
  expect(ledger.observations().every(r => r.removal?.state === 'observed')).toBe(true);
});
it('refuses a stale combined read when a late native observation arrives during an await', async () => {
  let ledger!: DeletePatchOutcomes, changed = false, reading = false;
  const status = store.status.bind(store);
  ledger = await DeletePatchOutcomes.prepare(targets, summary, retained(), caller(), { membership, store: {
    assertAvailable: store.assertAvailable.bind(store), status: async (...args) => { const result = await status(...args); if (reading && !changed) { changed = true; finish(ledger, 0); } return result; },
  } });
  reading = true;
  ledger.settled(); await expect(ledger.reconcile()).rejects.toThrow('observation_changed');
  expect((await ledger.reconcile()).state).toBe('partial'); expect(ledger.observations()[0].removal?.state).toBe('observed');
});
it('pins original owner, target and read ports before awaited guards, and sanitizes private native reasons', async () => {
  const original = caller(), plan = structuredClone(targets), input = ports(); let release!: () => void;
  before.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
  const pending = DeletePatchOutcomes.prepare(plan, summary, retained(), original, input);
  original.owner.pairing = 'replacement'; plan[0].original.path = path.join(os.tmpdir(), 'replacement'); input.membership = vi.fn(() => { throw new Error('must-not-adopt'); });
  release(); const ledger = await pending; finish(ledger, 0); finish(ledger, 1); ledger.settled();
  const result = await ledger.reconcile(); expect(result.state).toBe('completed'); expect(input.membership).not.toHaveBeenCalled();
  const privateLedger = await prepare(), row = report(0); row.membership = 'writes_acknowledged'; row.branch = { status: 'kept', reason: 'PRIVATE_NATIVE_PATH_OR_SECRET' };
  privateLedger.observer(ref(0))(row); privateLedger.settled();
  const sanitized = await privateLedger.reconcile(); expect(sanitized.targets[0].branch?.reason).toBe('host_kept_branch'); expect(JSON.stringify(sanitized)).not.toContain('PRIVATE_NATIVE_PATH_OR_SECRET');
});
it('does not adopt a replacement current callback after the original retires during preparation', async () => {
  const original = caller(); let release!: () => void;
  before.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
  const pending = DeletePatchOutcomes.prepare(targets, summary, retained(), original, ports());
  allowed = false; original.current = () => {}; release();
  await expect(pending).rejects.toThrow('original_authority_retired');
});
it('refuses a Promise masquerading as a final synchronous preparation check', async () => {
  beforeSync.mockImplementationOnce(async () => {});
  await expect(prepare()).rejects.toThrow('async_check_refused');
});
it('does not accept an asynchronous final membership witness as observed completion', async () => {
  const ledger = await prepare(); finish(ledger, 0); finish(ledger, 1); ledger.settled();
  membership.mockResolvedValue({ state: 'observed', check: async () => {} });
  const result = await ledger.reconcile(); expect(result.state).toBe('partial'); expect(result.targets.every(t => t.membership === 'unknown')).toBe(true);
});
it('does not let a retained batch belonging to a different original owner create a sink', async () => {
  const replacement = caller(); replacement.owner.pairing = 'replacement';
  await expect(DeletePatchOutcomes.prepare(targets, summary, retained(), replacement, ports())).rejects.toThrow('plan_mismatch');
});
it('does not adopt a replacement final retention check across awaited preparation', async () => {
  const batch = retained(); let release!: () => void;
  before.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
  beforeSync.mockImplementationOnce(() => { throw new Error('original_retention_refused'); });
  const pending = DeletePatchOutcomes.prepare(targets, summary, batch, caller(), ports());
  batch.assertBeforeFirstEffectSync = () => {}; release();
  await expect(pending).rejects.toThrow('original_retention_refused');
});
it('projects original publication evidence without private fields and requires it in addition to membership', async () => {
  const values: PatchScopedPublication[][] = [[{ scope: 0, publication: 'renamed', disk: 'observed', cache: 'accepted', stage: 'removed' }], []];
  const ledger = await DeletePatchOutcomes.prepare(targets, summary, retained(), caller(), { ...ports(), publications: target => values[target.target.agentId === 'root' ? 0 : 1].map(value => ({ ...value, privatePath: '/must/not/be/projected' })) });
  finish(ledger, 0); finish(ledger, 1); ledger.settled();
  const missing = await ledger.reconcile(); expect(missing.state).toBe('partial'); expect(JSON.stringify(missing)).not.toContain('privatePath');
  values[1] = [{ scope: 0, publication: 'renamed', disk: 'observed', cache: 'accepted', stage: 'removed' }];
  expect((await ledger.reconcile()).state).toBe('completed');
  expect((await ledger.reconcile()).targets[0].metadata).toEqual(values[0]);
});
it.each(['publication', 'disk', 'cache', 'stage', 'scope'] as const)('does not infer completion with uncertain or invalid metadata %s evidence', async kind => {
  const value: PatchScopedPublication = { scope: 0, publication: 'renamed', disk: 'observed', cache: 'accepted', stage: 'removed' };
  if (kind === 'publication') value.publication = 'unknown'; if (kind === 'disk') value.disk = 'unknown';
  if (kind === 'cache') value.cache = 'not_accepted'; if (kind === 'stage') value.stage = 'retained'; if (kind === 'scope') value.scope = 999;
  const ledger = await DeletePatchOutcomes.prepare(targets, summary, retained(), caller(), { ...ports(), publications: () => [value] });
  finish(ledger, 0); finish(ledger, 1); ledger.settled();
  const observed = await ledger.reconcile(); expect(observed.state).toBe('partial'); expect(observed.targets.every(target => target.removal === 'observed')).toBe(true);
  if (kind !== 'scope') expect(observed.targets[0].metadata).toEqual([value]); else expect(observed.targets[0].metadata).toEqual([]);
});
it('rechecks publication history after the final awaited artifact read, then reconciles by read only', async () => {
  const values: PatchScopedPublication[] = [{ scope: 0, publication: 'renamed', disk: 'observed', cache: 'accepted', stage: 'removed' }];
  let reading = false; const status = store.status.bind(store);
  const ledger = await DeletePatchOutcomes.prepare(targets, summary, retained(), caller(), { membership, publications: () => structuredClone(values),
    store: { assertAvailable: store.assertAvailable.bind(store), status: async (...args) => { const result = await status(...args); if (reading) values[0].cache = 'unknown'; return result; } } });
  finish(ledger, 0); finish(ledger, 1); ledger.settled(); reading = true;
  await expect(ledger.reconcile()).rejects.toThrow('publication_changed');
  expect((await ledger.reconcile()).state).toBe('partial'); expect(ledger.observations()).toHaveLength(2);
});
