/** Inert ordering tests: real private artifacts and disposable Git; the only effect is a counter. */
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { DeletePatchArtifacts, DELETE_PATCH_LIMITS } from './delete-patch-artifacts';
import { DeletePatchPreparation, DELETE_PATCH_PREPARATION_LIMITS, type RegisteredPatchTarget } from './delete-patch-preparation';
import { parseDeletePatchPackage } from './delete-patch-package';

const execute = promisify(execFile);
const nativeIt = it.skipIf(process.platform === 'win32');
async function git(root: string, ...args: string[]) {
  const env = { ...process.env }; for (const name of Object.keys(env)) if (/^GIT_/i.test(name)) delete env[name];
  Object.assign(env, { GIT_CONFIG_GLOBAL: path.join(temporary, 'empty.gitconfig'), GIT_CONFIG_SYSTEM: path.join(temporary, 'empty.gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0',
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' });
  return (await execute('git', ['-c', `core.hooksPath=${path.join(temporary, 'empty-hooks')}`, ...args], { cwd: root, env })).stdout.trim();
}
let temporary: string, artifactRoot: string, root: string, helper: string, base: string;
let store: DeletePatchArtifacts, preparation: DeletePatchPreparation;
let wall: number, elapsed: number, allowed: boolean;
let registered: Map<string, { root: string; generation: number }>;
let handles: Array<{ dispose(): void }> = [];
const targets = [{ projectId: 'registered-project', agentId: 'root' }, { projectId: 'registered-project', agentId: 'helper' }];
const owner = { host: 'host', requester: 'original-desktop', pairing: 'original-effective-pairing' };
const review = 'a'.repeat(64);
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const current = () => { if (!allowed) throw new Error('original_authority_retired'); };
function intent(id = 'human-intent') { return { owner, epoch: 'original-host-epoch', id, current }; }
async function resolve(target: typeof targets[number]): Promise<RegisteredPatchTarget | undefined> {
  const value = registered.get(target.agentId); if (!value) return undefined;
  const generation = value.generation;
  return { root: value.root, base, registration: sha(JSON.stringify([target, value.root, generation])),
    current: () => { if (registered.get(target.agentId) !== value || value.generation !== generation) throw new Error('registration_retired'); } };
}
beforeEach(async () => {
  handles = [];
  temporary = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'patch-all-targets-')));
  // Git for Windows does not accept Node's \\.\\nul device path as a hooks directory.
  // Use owned empty files/directories so hook and config isolation works on both platforms.
  await fs.mkdir(path.join(temporary, 'empty-hooks')); await fs.writeFile(path.join(temporary, 'empty.gitconfig'), '');
  root = path.join(temporary, 'root'); helper = path.join(temporary, 'helper'); artifactRoot = path.join(temporary, 'artifacts');
  await fs.mkdir(root); await git(root, 'init', '--template=', '-b', 'fixture');
  await fs.writeFile(path.join(root, 'tracked.txt'), 'base\n'); await git(root, 'add', '.'); await git(root, 'commit', '-m', 'base');
  base = await git(root, 'rev-parse', 'HEAD'); await git(root, 'worktree', 'add', '--detach', helper, 'HEAD');
  await fs.writeFile(path.join(root, 'tracked.txt'), 'root draft\n'); await fs.writeFile(path.join(helper, 'tracked.txt'), 'helper draft\n');
  wall = Date.now(); elapsed = 0; allowed = true; handles = [];
  registered = new Map([['root', { root, generation: 1 }], ['helper', { root: helper, generation: 1 }]]);
  store = new DeletePatchArtifacts({ root: artifactRoot, now: () => wall, monotonicNow: () => elapsed });
  preparation = new DeletePatchPreparation({ store, resolve, artifactRoot, monotonicNow: () => elapsed });
});
afterEach(async () => { for (const handle of handles) handle.dispose(); await store?.close(); await fs.rm(temporary, { recursive: true, force: true }); });
async function prepare(id?: string) { const handle = await preparation.prepare(targets, intent(id)); handles.push(handle); return handle; }

nativeIt('retains both outputs for every root/helper durably before admitting the inert first effect', async () => {
  let effects = 0;
  const publish = vi.spyOn(store, 'publish');
  const batch = await prepare(); expect(publish).not.toHaveBeenCalled(); expect(effects).toBe(0);
  const retained = await batch.retain(review); expect(retained.artifacts).toHaveLength(4); expect(publish).toHaveBeenCalledTimes(4);
  expect(new Set(publish.mock.calls.map(([, binding]) => binding.intentId)).size).toBe(4);
  expect(publish.mock.calls.every(([actual, binding]) => JSON.stringify(actual) === JSON.stringify(owner) && binding.reviewedDigest === review && binding.operationEpoch === 'original-host-epoch')).toBe(true);
  for (const item of retained.artifacts) {
    expect(await store.status(owner, item.artifact.id, current)).toEqual({ state: 'available', artifact: item.artifact });
    const part = await store.read(owner, item.artifact.id, 0, DELETE_PATCH_LIMITS.chunkBytes, current);
    if (item.format === 'exact-restore') expect(parseDeletePatchPackage(part.data).files[0].sha256).toBe(sha(`${item.target.agentId} draft\n`));
    else expect(part.data.toString()).toContain(`+${item.target.agentId} draft`);
  }
  await retained.assertBeforeFirstEffect(); retained.assertBeforeFirstEffectSync(); effects++;
  expect(effects).toBe(1);
  await expect(batch.retain(review)).rejects.toThrow('patch_retention_status_only'); expect(publish).toHaveBeenCalledTimes(4);
});
nativeIt('refuses before any retention or inert effect if any helper cannot independently preserve its state', async () => {
  await fs.symlink('tracked.txt', path.join(helper, 'unsupported'));
  const publish = vi.spyOn(store, 'publish'); let effects = 0;
  await expect(prepare().then(() => { effects++; })).rejects.toThrow('patch_file_type_unsupported');
  expect(publish).not.toHaveBeenCalled(); expect(effects).toBe(0);
  expect(await fs.readFile(path.join(root, 'tracked.txt'), 'utf8')).toBe('root draft\n');
});
nativeIt('reports independent prior artifact availability when a later output fails and never admits an effect', async () => {
  const publish = store.publish.bind(store); let publications = 0, effects = 0;
  vi.spyOn(store, 'publish').mockImplementation(async (...args) => { if (++publications === 4) throw new Error('injected final artifact publication failure'); return publish(...args); });
  const batch = await prepare();
  const error = await batch.retain(review).then(() => { effects++; return undefined; }, reason => reason);
  expect(error.message).toBe('injected final artifact publication failure'); expect(error.retained).toHaveLength(3); expect(effects).toBe(0);
  for (const item of error.retained) expect((await store.status(owner, item.artifact.id, current)).state).toBe('available');
  await expect(batch.retain(review)).rejects.toThrow('patch_retention_status_only'); expect(publications).toBe(4);
});
nativeIt.each(['source', 'registration', 'pairing'] as const)('refuses %s retirement during the last publication before the inert effect', async change => {
  const publish = store.publish.bind(store); let publications = 0, effects = 0;
  vi.spyOn(store, 'publish').mockImplementation(async (...args) => {
    const result = await publish(...args);
    if (++publications === 4) {
      if (change === 'source') await fs.writeFile(path.join(root, 'tracked.txt'), 'newer unsent root draft');
      if (change === 'registration') registered.get('root')!.generation++;
      if (change === 'pairing') allowed = false;
    }
    return result;
  });
  const batch = await prepare();
  await expect(batch.retain(review).then(() => { effects++; })).rejects.toThrow(change === 'source' ? 'patch_source_changed' : change === 'registration' ? 'registration_retired' : 'original_authority_retired');
  expect(effects).toBe(0); expect(await fs.readFile(path.join(helper, 'tracked.txt'), 'utf8')).toBe('helper draft\n');
});
nativeIt('rechecks absolute artifact expiry synchronously after the final awaited availability reply', async () => {
  const status = store.status.bind(store); let statuses = 0, effects = 0;
  vi.spyOn(store, 'status').mockImplementation(async (...args) => { const result = await status(...args); if (++statuses === 4) wall += DELETE_PATCH_LIMITS.ttlMs; return result; });
  const batch = await prepare();
  await expect(batch.retain(review).then(() => { effects++; })).rejects.toThrow('artifact_expired');
  expect(effects).toBe(0); expect(await fs.readFile(path.join(root, 'tracked.txt'), 'utf8')).toBe('root draft\n');
});
nativeIt('retained bytes can expire independently before the first inert effect', async () => {
  const retained = await (await prepare()).retain(review);
  wall += DELETE_PATCH_LIMITS.ttlMs;
  expect(() => retained.assertBeforeFirstEffectSync()).toThrow('artifact_expired');
  await expect(retained.assertBeforeFirstEffect()).rejects.toThrow('patch_retained_artifact_unavailable');
});
nativeIt('keeps old intents status-only and old callbacks cannot release a newer active preparation', async () => {
  const first = await prepare('one'); first.dispose();
  await expect(prepare('one')).rejects.toThrow('patch_intent_status_only');
  await expect(preparation.prepare(targets, { ...intent('one'), owner: { pairing: owner.pairing, requester: owner.requester, host: owner.host } })).rejects.toThrow('patch_intent_status_only');
  const second = await prepare('two'); first.dispose();
  await expect(prepare('three')).rejects.toThrow('patch_preparation_busy');
  await expect(first.retain(review)).rejects.toThrow('patch_preparation_expired');
  expect((await second.retain(review)).artifacts).toHaveLength(4);
});
nativeIt('expires waiting preparation without uploading or silently reusing an expired intent', async () => {
  const batch = await prepare('expiring'); const publish = vi.spyOn(store, 'publish');
  elapsed = DELETE_PATCH_PREPARATION_LIMITS.lifetimeMs;
  await expect(batch.retain(review)).rejects.toThrow('patch_preparation_expired'); expect(publish).not.toHaveBeenCalled();
  await expect(prepare('expiring')).rejects.toThrow('patch_intent_status_only');
  expect((await prepare('explicit-new')).summary).toHaveLength(2);
});
nativeIt.each(['same-root', 'storage-in-root'] as const)('refuses %s overlap without publishing any artifacts', async overlap => {
  if (overlap === 'same-root') registered.get('helper')!.root = root;
  else preparation = new DeletePatchPreparation({ store, resolve, artifactRoot: path.join(root, 'retained'), monotonicNow: () => elapsed });
  const publish = vi.spyOn(store, 'publish');
  await expect(prepare()).rejects.toThrow('patch_storage_or_targets_overlap'); expect(publish).not.toHaveBeenCalled();
});

it.runIf(process.platform === 'win32')('keeps unsupported Windows preparation inert with no artifact publication', async () => {
  const publish = vi.spyOn(store, 'publish');
  await expect(prepare()).rejects.toThrow('patch_private_replay_unsupported_on_this_platform');
  expect(publish).not.toHaveBeenCalled();
});

nativeIt('accounts for both outputs against the actual artifact capacity and refuses a partial publish before any inert effect', async () => {
  for (let i = 0; i < DELETE_PATCH_LIMITS.artifacts - 3; i++) await store.publish(owner, { operationEpoch: 'earlier-epoch', intentId: `retained-${i}`, reviewedDigest: review, worktreeVersion: 'b'.repeat(64) }, Buffer.from('earlier retained output'), current);
  const batch = await prepare(); let effects = 0;
  const error = await batch.retain(review).then(() => { effects++; return undefined; }, reason => reason);
  expect(error.message).toBe('artifact_capacity'); expect(error.retained).toHaveLength(3); expect(effects).toBe(0);
  for (const item of error.retained) expect((await store.status(owner, item.artifact.id, current)).state).toBe('available');
});
nativeIt('refuses more targets than the two-output capacity permits before reading any source', async () => {
  const publish = vi.spyOn(store, 'publish');
  const many = Array.from({ length: DELETE_PATCH_PREPARATION_LIMITS.targets + 1 }, (_, i) => ({ projectId: 'registered-project', agentId: `agent-${i}` }));
  await expect(preparation.prepare(many, intent())).rejects.toThrow('patch_plan_invalid'); expect(publish).not.toHaveBeenCalled();
});

nativeIt('defers the fixed preparation timer through active execution without renewing it', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const batch = await prepare('phase-bound'); const retained = await batch.retain(review), release = batch.holdExecution();
    elapsed = 299_000; await vi.advanceTimersByTimeAsync(299_000); batch.beginExecution();
    elapsed = 301_000; await vi.advanceTimersByTimeAsync(2_000); retained.assertBeforeFirstEffectSync(); batch.beginExecution();
    elapsed = 599_000; await vi.advanceTimersByTimeAsync(298_000);
    retained.assertBeforeFirstEffectSync(); // Time cannot interrupt an admitted target's settlement.
    release(); release(); // Exactly one cleanup; repeated admission never moved the original timer.
    expect(() => retained.assertBeforeFirstEffectSync()).toThrow('patch_preparation_expired');
    for (const output of retained.artifacts) expect((await store.status(owner, output.artifact.id, current)).state).toBe('available');
  } finally { vi.useRealTimers(); }
});
