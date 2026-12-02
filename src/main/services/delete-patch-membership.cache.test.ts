/** Actual cache, metadata writer, primary-file and artifact reads; all native removals and lifecycle effects are inert. */
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const m = vi.hoisted(() => ({ root: '', native: vi.fn(() => { throw new Error('No native process permitted'); }) }));
vi.mock('electron', () => ({ app: { getPath: () => m.root, isPackaged: false, on: vi.fn(), once: vi.fn() } }));
vi.mock('fs', async original => ({ ...await original<typeof import('fs')>(), watch: vi.fn(() => ({ on: vi.fn().mockReturnThis(), close: vi.fn() })) }));
vi.mock('child_process', () => ({ exec: m.native, execSync: m.native, execFile: m.native, execFileSync: m.native, spawn: m.native }));
vi.mock('./agent-system', () => ({ resolveOrchestrator: m.native }));
vi.mock('./agent-transition', () => ({ withAgentActivity: (_id: string, work: () => unknown) => work(), noteProviderSelection: vi.fn() }));
vi.mock('./free-agent-settings', () => ({ accessForNewAgent: m.native, agentAccess: m.native, getPermissionMode: m.native }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./settings-audit', () => ({ auditChanged: vi.fn(), auditChanges: vi.fn() }));
vi.mock('./context-window', () => ({ contextWindowCheck: m.native }));
vi.mock('./managed-agents/changed-notice', () => ({ noteManagedSettingsChanged: m.native }));
vi.mock('./managed-agents/delivery-records', () => ({ forgetDelivery: vi.fn() }));
vi.mock('./agent-runtime/chat-media-retention', () => ({ removeAgentChatMedia: vi.fn(async () => {}) }));
vi.mock('./grant-requests', () => ({ dropGrantRequestsFor: vi.fn() }));
vi.mock('./helper-index', () => ({ listHelpersEverywhere: vi.fn(async () => []) }));
vi.mock('./git-service', () => ({ isInsideGitRepo: vi.fn(async () => false) }));
vi.mock('./delete-patch-native-effects', () => ({ patchRemovalEffects: vi.fn(), runPatchBranchDeletion: vi.fn() }));
import { clearAgentConfigCache, commitPatchMembership, deleteDurable, flushAllAgentConfigs, peekCachedDurableConfigs, updateDurableConfig } from './agent-config';
import { DeletePatchArtifacts } from './delete-patch-artifacts';
import { DeletePatchOutcomes, type PatchOutcomeTarget } from './delete-patch-outcomes';
import { createDeletePatchMembershipReader } from './delete-patch-membership';
import { withPatchRemoval } from './delete-patch-removal';
import { patchRemovalEffects } from './delete-patch-native-effects';
import type { DeletePatchOutputSummary, DeletePatchRetainedOutput } from '../../shared/delete-patch-command';
const nativeIt = process.platform === 'win32' ? it.skip : it;
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
let project: string, file: string, present: boolean, allowed: boolean, store: DeletePatchArtifacts, ledger: DeletePatchOutcomes;
let target: PatchOutcomeTarget;
let duringStatus: (() => Promise<void>) | undefined;
const current = () => { if (!allowed) throw new Error('original_authority_retired'); };
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] }); clearAgentConfigCache();
  m.root = await fs.mkdtemp(path.join(os.tmpdir(), 'patch-live-membership-')); project = path.join(m.root, 'project'); file = path.join(project, '.clubhouse/agents.json');
  await fs.mkdir(path.dirname(file), { recursive: true }); present = allowed = true; duringStatus = undefined; m.native.mockClear();
  const root = { id: 'root', name: 'Original', color: 'blue', createdAt: 'original-root', worktreePath: path.join(project, 'inert-worktree') };
  const other = { id: 'unrelated', name: 'Custom', color: 'blue', createdAt: 'original-other' };
  const agents = [root, other]; await fs.writeFile(file, JSON.stringify(agents));
  await updateDurableConfig(project, 'not-present', {}); // Only fixture setup warms the actual cache.
  target = { target: { projectId: 'registered-p', agentId: 'root' }, original: { projectPath: project, agentId: 'root', createdAt: root.createdAt,
    path: root.worktreePath, head: 'a'.repeat(40), registration: 'b'.repeat(64) }, membership: [{ projectPath: project, agentIds: ['root'] }] };
  const membership = createDeletePatchMembershipReader([{ projectPath: project, agents }], [{ target, changes: [{ projectPath: project, agentId: 'root', kind: 'delete' }] }], current);
  store = new DeletePatchArtifacts({ root: path.join(m.root, 'retained') });
  const owner = { host: 'host', requester: 'requester', pairing: 'original-pairing' }, outputs: DeletePatchRetainedOutput[] = [];
  const exact = Buffer.from('inert exact fixture'), plain = Buffer.from('inert plain fixture');
  const summary: DeletePatchOutputSummary = { target: target.target, base: 'c'.repeat(40), head: target.original.head, sourceVersion: 'd'.repeat(64),
    exact: { bytes: exact.length, sha256: sha(exact) }, plain: { bytes: plain.length, sha256: sha(plain), scope: 'base-to-working' } };
  for (const [format, bytes] of [['exact-restore', exact], ['plain-patch', plain]] as const) outputs.push({ target: target.target, format,
    artifact: await store.publish(owner, { operationEpoch: 'epoch', intentId: format, reviewedDigest: 'e'.repeat(64), worktreeVersion: summary.sourceVersion }, bytes, current) });
  const check = () => { for (const output of outputs) store.assertAvailable(owner, output.artifact, current); };
  ledger = await DeletePatchOutcomes.prepare([target], [summary], { artifacts: outputs, assertBeforeFirstEffect: async () => { check(); }, assertBeforeFirstEffectSync: check },
    { owner, epoch: 'epoch', id: 'human-intent', current }, { store: { assertAvailable: store.assertAvailable.bind(store), status: async (...args: Parameters<typeof store.status>) => {
      const result = await store.status(...args); await duringStatus?.(); return result;
    } }, membership });
  vi.mocked(patchRemovalEffects).mockReturnValue({ exists: async () => present, removeFolder: async (_original, beforeEffect) => { check(); beforeEffect(); present = false; } });
});
afterEach(async () => { allowed = true; await flushAllAgentConfigs(); clearAgentConfigCache(); await store?.close(); vi.useRealTimers(); await fs.rm(m.root, { recursive: true, force: true }); });
async function remove() {
  await withPatchRemoval(() => ({ original: target.original, current, beforeEffect: current, observed: current, beforeMembership: current,
    report: ledger.observer(target.target) }), () => deleteDurable(project, 'root'), current);
  ledger.settled();
}
nativeIt('requires actual disk convergence after actual cache acknowledgement, without replaying inert removal', async () => {
  await remove(); expect(present).toBe(false); expect(ledger.observations()[0].membership).toBe('writes_acknowledged');
  expect((await ledger.reconcile()).targets[0].membership).toBe('pending');
  await flushAllAgentConfigs(); const result = await ledger.reconcile();
  expect(result.state).toBe('completed'); expect(result.targets[0]).toMatchObject({ removal: 'observed', membership: 'observed' });
  expect(JSON.parse(await fs.readFile(file, 'utf8')).map((row: { id: string }) => row.id)).toEqual(['unrelated']);
  expect(peekCachedDurableConfigs(project)).toMatchObject({ state: 'loaded', agents: [{ id: 'unrelated' }] });
  expect(m.native).not.toHaveBeenCalled(); expect(patchRemovalEffects).toHaveBeenCalledOnce();
});
nativeIt('keeps idle membership expiry fixed and releases its normal flush barrier', async () => {
  const snapshot = peekCachedDurableConfigs(project); if (snapshot.state !== 'loaded') throw new Error('fixture_cache_missing');
  const writer = commitPatchMembership(project, snapshot.agents, current);
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  expect(() => writer.current()).toThrow(); expect(() => writer.holdTarget()).toThrow(); writer.dispose();
  await updateDurableConfig(project, 'unrelated', { helperTemplateId: 'ordinary-after-idle-expiry' }); await flushAllAgentConfigs();
  expect(JSON.parse(await fs.readFile(file, 'utf8')).find((row: { id: string }) => row.id === 'unrelated').helperTemplateId).toBe('ordinary-after-idle-expiry');
});
nativeIt('uses the actual staged native root commit only after all retained outputs and observes primary/cache without a legacy flush', async () => {
  const before = peekCachedDurableConfigs(project); expect(before.state).toBe('loaded');
  if (before.state !== 'loaded') throw new Error('fixture_cache_missing');
  const writer = commitPatchMembership(project, before.agents, current);
  try {
    await withPatchRemoval(() => ({ original: target.original, current, beforeEffect: () => { current(); writer.current(); }, observed: current,
      beforeMembership: () => { current(); writer.current(); }, report: ledger.observer(target.target),
      commitMembership: async (original, scope, originalRows, next) => {
        expect(original).toEqual(target.original); expect(scope).toEqual(target.membership[0]); expect(originalRows).toEqual(before.agents);
        await writer.commit(next, (held, changed) => { expect(held).toEqual(before.agents); expect(changed).toEqual(before.agents.filter(row => row.id !== 'root')); });
      },
    }), () => deleteDurable(project, 'root'), current);
    ledger.settled(); expect((await ledger.reconcile()).state).toBe('completed');
    expect(writer.observations()).toEqual([{ publication: 'renamed', disk: 'observed', cache: 'accepted', stage: 'removed' }]);
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual(before.agents.filter(row => row.id !== 'root'));
    expect(present).toBe(false); expect(m.native).not.toHaveBeenCalled(); expect(patchRemovalEffects).toHaveBeenCalledOnce();
  } finally { writer.dispose(); }
});
nativeIt('keeps observed deletion partial on unrelated actual cache/disk drift instead of rebasing', async () => {
  await remove(); await flushAllAgentConfigs();
  await updateDurableConfig(project, 'unrelated', { lastSessionId: 'new-unreviewed-state' }); await flushAllAgentConfigs();
  const result = await ledger.reconcile(); expect(result.state).toBe('partial');
  expect(result.targets[0]).toMatchObject({ removal: 'observed', membership: 'conflict' }); expect(patchRemovalEffects).toHaveBeenCalledOnce();
});
nativeIt('does not hide original authority retirement behind a completed cache/disk read', async () => {
  await remove(); await flushAllAgentConfigs(); allowed = false;
  await expect(ledger.reconcile()).rejects.toThrow('original_authority_retired');
  expect(ledger.observations()[0].removal?.state).toBe('observed'); expect(patchRemovalEffects).toHaveBeenCalledOnce();
});
nativeIt('rechecks the actual primary witness after the last artifact await and preserves removal truth', async () => {
  await remove(); await flushAllAgentConfigs();
  duringStatus = async () => { duringStatus = undefined; await fs.writeFile(file, JSON.stringify([{ id: 'unrelated', name: 'Changed after read', color: 'blue', createdAt: 'original-other' }])); };
  const first = await ledger.reconcile(); expect(first.state).toBe('partial');
  expect(first.targets[0]).toMatchObject({ removal: 'observed', membership: 'unknown' });
  const next = await ledger.reconcile(); expect(next.targets[0]).toMatchObject({ removal: 'observed', membership: 'conflict' });
  expect(patchRemovalEffects).toHaveBeenCalledOnce();
});
