/** Real disposable picker bytes; human documents/destination connection are inert witnesses. */
import { removeTestTempDir } from '../../../test/temp-dir';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
const external = vi.hoisted(() => ({ deny: vi.fn(() => { throw new Error('No external process in artifact picker fixture'); }) }));
vi.mock('child_process', () => ({ exec: external.deny, execFile: external.deny, execSync: external.deny, execFileSync: external.deny, spawn: external.deny }));
vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir(), isPackaged: false, on: vi.fn() } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
import { HandoffArtifactSelections, type ArtifactHumanDocument } from './handoff-artifact-selections';
import { freezeHandoffArtifact, HandoffArtifactError, type FrozenHandoffArtifact } from './handoff-artifact-files';
import { HANDOFF_ARTIFACT_LIMITS } from '../../shared/handoff-artifacts';
let root: string, stagingRoot: string, source: string, now: number, live: boolean, selections: HandoffArtifactSelections, owner: ArtifactHumanDocument;
beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'artifact-picker-'))); stagingRoot = path.join(root, 'staging'); source = path.join(root, 'human.txt');
  await fs.mkdir(stagingRoot, { mode: 0o700 }); await fs.writeFile(source, 'Human-picked bytes'); now = 1000; live = true;
  selections = new HandoffArtifactSelections({ stagingRoot, now: () => now });
  owner = { current() { if (!live) throw new HandoffArtifactError('cancelled'); } };
});
afterEach(async () => { await removeTestTempDir(root); expect(external.deny).not.toHaveBeenCalled(); });
const destination = () => ({ machine: Array(32).fill('ab').join(':'), current: vi.fn() });
const pick = () => selections.pick(owner, async () => source);

it('exposes bounded review metadata and an opaque reference, without a path, actor or bytes', async () => {
  const result = await pick();
  expect(result.reference).toMatch(/^[a-f0-9]{64}$/); expect(result.expiresAt).toBe(now + HANDOFF_ARTIFACT_LIMITS.prepareMs);
  expect(result.manifest.file.name).toBe('human.txt');
  expect(Object.keys(result).sort()).toEqual(['expiresAt', 'manifest', 'reference']);
  expect(JSON.stringify(result)).not.toContain(root); expect(JSON.stringify(result)).not.toContain('Human-picked bytes');
  const held = selections.take(owner, result.reference, destination()); await held.release();
});
it('consumes before publication, keeps the exact frozen bytes and cannot be taken again', async () => {
  const result = await pick(), target = destination(); await fs.writeFile(source, 'Later external edit');
  const held = selections.take(owner, result.reference, target);
  expect(held.machine).toBe(target.machine); expect((await held.artifact.read(0, held.current)).toString()).toBe('Human-picked bytes');
  expect(() => selections.take(owner, result.reference, target)).toThrow('artifact_refused');
  expect(target.current).toHaveBeenCalled(); await held.release(); expect(await fs.readdir(stagingRoot)).toEqual([]);
});
it('does not let a copied reference cross a document/window boundary or consume its owner', async () => {
  const result = await pick();
  expect(() => selections.take({ current() {} }, result.reference, destination())).toThrow('artifact_refused');
  await selections.take(owner, result.reference, destination()).release();
});
it('invalidates cancellation before cleaning the frozen source', async () => {
  const result = await pick(); await selections.cancel(owner, result.reference);
  expect(() => selections.take(owner, result.reference, destination())).toThrow('artifact_refused'); expect(await fs.readdir(stagingRoot)).toEqual([]);
});
it('refuses the reference at its exact TTL and cleans it with a bounded sweep', async () => {
  const result = await pick(); now = result.expiresAt;
  await selections.sweep();
  expect(() => selections.take(owner, result.reference, destination())).toThrow('artifact_refused'); expect(await fs.readdir(stagingRoot)).toEqual([]);
});
it('retires the original document and does not reuse its bytes after navigation', async () => {
  const result = await pick(); await selections.retire(owner);
  expect(() => selections.take(owner, result.reference, destination())).toThrow('artifact_cancelled'); expect(await fs.readdir(stagingRoot)).toEqual([]);
});
it('checks retirement after a native picker await before freezing anything', async () => {
  let complete!: (value: string) => void;
  const pending = selections.pick(owner, () => new Promise<string>(resolve => { complete = resolve; }));
  await vi.waitFor(() => expect(complete).toBeTypeOf('function'));
  await selections.retire(owner); complete(source);
  await expect(pending).rejects.toMatchObject({ code: 'cancelled' }); expect(await fs.readdir(stagingRoot)).toEqual([]);
});
it('carries the original document and captured destination witness through deferred publication', async () => {
  const result = await pick(); let connected = true;
  const held = selections.take(owner, result.reference, { machine: Array(32).fill('ab').join(':'), current() { if (!connected) throw new HandoffArtifactError('refused'); } });
  connected = false; expect(held.current).toThrow('artifact_refused'); connected = true;
  live = false; expect(held.current).toThrow('artifact_cancelled'); await held.release();
});
it('refuses unknown references and malformed destinations without starting a transfer', async () => {
  const result = await pick(), publish = vi.fn();
  expect(() => publish(selections.take(owner, '00'.repeat(32), destination()))).toThrow('artifact_refused');
  expect(() => publish(selections.take(owner, result.reference, { machine: 'unknown', current() {} }))).toThrow('artifact_refused');
  expect(publish).not.toHaveBeenCalled(); await selections.cancel(owner, result.reference);
});
it('limits a document to two live selections, including consumed source leases, and releases after cleanup', async () => {
  const first = await pick(), second = await pick(); const native = vi.fn(async () => source);
  const held = selections.take(owner, first.reference, destination());
  await expect(selections.pick(owner, native)).rejects.toMatchObject({ code: 'busy' }); expect(native).not.toHaveBeenCalled();
  await held.release(); const third = await pick(); await selections.cancel(owner, second.reference); await selections.cancel(owner, third.reference);
});
it('models aggregate 16 GiB admission before freeze copies or transfer calls', async () => {
  const artifacts: FrozenHandoffArtifact[] = [];
  const freeze: typeof freezeHandoffArtifact = vi.fn(async options => {
    options.admit?.(HANDOFF_ARTIFACT_LIMITS.perFileBytes);
    const artifact = { manifest: { file: { size: HANDOFF_ARTIFACT_LIMITS.perFileBytes } }, assertCurrent() {}, cleanup: vi.fn(async () => {}) } as unknown as FrozenHandoffArtifact;
    artifacts.push(artifact); return artifact;
  });
  const bounded = new HandoffArtifactSelections({ stagingRoot, freeze, now: () => now }), picked: Array<{ owner: ArtifactHumanDocument; reference: string }> = [];
  for (let index = 0; index < 2; index++) {
    const document = { current() {} }; const result = await bounded.pick(document, async () => source); picked.push({ owner: document, reference: result.reference });
  }
  await expect(bounded.pick({ current() {} }, async () => source)).rejects.toMatchObject({ code: 'bounds_exceeded' });
  expect(artifacts).toHaveLength(2);
  for (const item of picked) await bounded.cancel(item.owner, item.reference);
});
it('keeps unsafe partial cleanup reserved instead of allowing capacity bypass', async () => {
  const cleanup = vi.fn(async () => { throw new Error('fixture cleanup refused'); });
  const freeze: typeof freezeHandoffArtifact = vi.fn(async () => ({ manifest: { file: { size: 0 } }, assertCurrent() {}, cleanup }) as unknown as FrozenHandoffArtifact);
  const bounded = new HandoffArtifactSelections({ stagingRoot, freeze });
  for (let index = 0; index < 8; index++) {
    const document = { current() {} }, result = await bounded.pick(document, async () => source);
    await expect(bounded.cancel(document, result.reference)).rejects.toMatchObject({ code: 'filesystem_failed', cleanupFailed: true });
  }
  const native = vi.fn(async () => source);
  await expect(bounded.pick({ current() {} }, native)).rejects.toMatchObject({ code: 'busy' }); expect(native).not.toHaveBeenCalled();
});

it('counts received reservations in the same staging budget without reading a large file', async () => {
  const freeze: typeof freezeHandoffArtifact = vi.fn(async options => {
    options.admit?.(1); throw new HandoffArtifactError('cancelled');
  });
  const bounded = new HandoffArtifactSelections({ stagingRoot, freeze, externalResources: () => ({ count: 0, bytes: HANDOFF_ARTIFACT_LIMITS.totalBytes }) });
  await expect(bounded.pick(owner, async () => source)).rejects.toMatchObject({ code: 'bounds_exceeded' });
  expect(bounded.reservedBytes()).toBe(0);
});
