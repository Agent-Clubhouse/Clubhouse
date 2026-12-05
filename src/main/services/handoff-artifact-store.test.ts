/** Actual disposable atomic journal; original authority and failure timing are inert callbacks. */
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { createHash, randomUUID } from 'crypto';
const fixture = vi.hoisted(() => ({ root: '', deny: vi.fn(() => { throw new Error('No external process in artifact journal fixture'); }) }));
vi.mock('child_process', () => ({ exec: fixture.deny, execFile: fixture.deny, execSync: fixture.deny, execFileSync: fixture.deny, spawn: fixture.deny }));
vi.mock('electron', () => ({ app: { getPath: () => fixture.root } }));
vi.mock('../telemetry/persist', () => ({ persist: { recovery: vi.fn(), timed: (_area: string, work: () => Promise<void>) => work() } }));
import { HandoffArtifactStore, type StoredHandoffArtifact } from './handoff-artifact-store';
import { sealArtifactManifest } from './handoff-artifact-files';
import { HandoffArtifactError } from './handoff-artifact-errors';

let store: HandoffArtifactStore;
beforeEach(() => { fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-journal-')); store = new HandoffArtifactStore(); });
afterEach(() => { vi.restoreAllMocks(); removeTestTempDirSync(fixture.root); expect(fixture.deny).not.toHaveBeenCalled(); });
const primary = () => path.join(fixture.root, 'artifact-handoffs.json');
const current = () => {};
function offer(): StoredHandoffArtifact {
  return { direction: 'received', owner: 'PRIVATE_ORIGINAL_PAIRING_OWNER', offer: {
    v: 1, kind: 'artifact', id: randomUUID(), createdAt: 1000, expiresAt: 2000,
    from: { machine: Array(32).fill('aa').join(':'), actor: 'human', name: 'Sender computer' }, to: { machine: Array(32).fill('bb').join(':') }, state: 'offered',
    manifest: sealArtifactManifest({ v: 1, kind: 'artifact', file: { name: 'notes.txt', size: 5, sha256: createHash('sha256').update('hello').digest('hex') }, inspection: { detected: 'text', archive: false, coverage: 'raw-text' } }),
  } };
}
async function seed() { const value = offer(); await store.transact(value.offer.id, current, () => value); return value; }
function barrier() { let release!: () => void; const promise = new Promise<void>(resolve => { release = resolve; }); return { promise, release }; }

it('round-trips immutable human metadata and private owner in the actual atomic store', async () => {
  const value = await seed(); expect(store.get(value.offer.id)).toEqual(value); expect(new HandoffArtifactStore().get(value.offer.id)).toEqual(value);
  expect(fs.readdirSync(fixture.root)).toEqual(['artifact-handoffs.json']);
  if (process.platform !== 'win32') expect(fs.statSync(primary()).mode & 0o777).toBe(0o600);
  const projected = store.list().map(item => item.offer);
  expect(JSON.stringify(projected)).not.toContain('PRIVATE_ORIGINAL_PAIRING_OWNER'); expect(projected[0].from.actor).toBe('human');
});
it('does not expose a speculative journal row while its actual atomic rename is pending', async () => {
  const value = offer(), entered = barrier(), held = barrier(), rename = fs.promises.rename;
  vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => { entered.release(); await held.promise; await rename(from, to); });
  const work = store.transact(value.offer.id, current, () => value);
  try { await entered.promise; expect(store.get(value.offer.id)).toBeUndefined(); held.release(); expect(await work).toEqual(value); }
  finally { held.release(); await Promise.allSettled([work]); }
});
it('rejects original authority retired behind an earlier serialized journal operation', async () => {
  const first = offer(), second = offer(), entered = barrier(), held = barrier();
  const older = store.transact(first.offer.id, current, async () => { entered.release(); await held.promise; return first; });
  await entered.promise; let live = true;
  const later = store.transact(second.offer.id, () => { if (!live) throw new HandoffArtifactError('cancelled'); }, () => second);
  const refused = expect(later).rejects.toMatchObject({ code: 'cancelled' }); live = false; held.release(); await older; await refused;
  expect(new HandoffArtifactStore().get(second.offer.id)).toBeUndefined(); expect(store.list()).toEqual([first]);
});
it('rechecks original authority after actual staged write/sync and before primary rename', async () => {
  const value = await seed(), before = fs.readFileSync(primary()), entered = barrier(), held = barrier(), open = fs.promises.open;
  vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
    const handle = await open(...args);
    if (String(args[0]).includes('artifact-handoffs.json.tmp-')) {
      const sync = handle.sync.bind(handle); handle.sync = async () => { await sync(); entered.release(); await held.promise; };
    }
    return handle;
  });
  let live = true;
  const work = store.transact(value.offer.id, () => { if (!live) throw new HandoffArtifactError('cancelled'); }, old => ({ ...old!, offer: { ...old!.offer, state: 'transferring' } }));
  const refused = expect(work).rejects.toMatchObject({ code: 'cancelled' });
  try { await entered.promise; live = false; held.release(); await refused; expect(fs.readFileSync(primary())).toEqual(before); expect(store.get(value.offer.id)).toEqual(value); }
  finally { held.release(); await Promise.allSettled([work]); }
});
it.each(['before-rename', 'after-real-rename'] as const)('keeps %s disk failure unknown and blocks speculative retries until reopen', async phase => {
  const value = await seed(), rename = fs.promises.rename;
  vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => { if (phase === 'after-real-rename') await rename(from, to); throw new Error('fixture disk failure'); });
  await expect(store.transact(value.offer.id, current, old => ({ ...old!, offer: { ...old!.offer, state: 'transferring' } }))).rejects.toMatchObject({ code: 'outcome_unknown' });
  expect(store.get(value.offer.id)).toEqual(value);
  await expect(store.transact(value.offer.id, current, old => old!)).rejects.toMatchObject({ code: 'outcome_unknown' });
  expect(new HandoffArtifactStore().get(value.offer.id)?.offer.state).toBe(phase === 'before-rename' ? 'offered' : 'transferring');
});
it('reopens a prior saving intent as unknown, without claiming saved or replaying any effect', async () => {
  const value = await seed(); await store.transact(value.offer.id, current, old => ({ ...old!, offer: { ...old!.offer, state: 'saving' } }));
  expect(store.get(value.offer.id)?.offer.state).toBe('saving');
  expect(new HandoffArtifactStore().get(value.offer.id)?.offer.state).toBe('unknown');
});
it.each(['owner', 'manifest', 'recipient'] as const)('refuses replacing immutable %s under the same ID', async field => {
  const value = await seed(), before = fs.readFileSync(primary());
  await expect(store.transact(value.offer.id, current, old => {
    if (field === 'owner') old!.owner = 'REPLACEMENT_PRIVATE_OWNER';
    if (field === 'recipient') old!.offer.to.machine = Array(32).fill('cc').join(':');
    if (field === 'manifest') {
      const { manifest_sha256: _digest, ...draft } = old!.offer.manifest;
      draft.file.name = 'changed.txt'; old!.offer.manifest = sealArtifactManifest(draft);
    }
    return old!;
  })).rejects.toMatchObject({ code: 'changed' });
  expect(fs.readFileSync(primary())).toEqual(before); expect(store.get(value.offer.id)).toEqual(value);
});
it('refuses an externally changed primary instead of merging or overwriting it', async () => {
  const value = await seed(), external = offer(); fs.writeFileSync(primary(), JSON.stringify({ v: 1, records: [external] }));
  const before = fs.readFileSync(primary());
  await expect(store.transact(value.offer.id, current, old => ({ ...old!, offer: { ...old!.offer, state: 'transferring' } }))).rejects.toMatchObject({ code: 'changed' });
  expect(fs.readFileSync(primary())).toEqual(before); expect(new HandoffArtifactStore().list()).toEqual([external]);
});
it.each(['{broken', '{}', '{"v":2,"records":[]}', '{"v":1,"records":[{}]}'])('blocks corrupt primary without rewriting it: %s', raw => {
  fs.writeFileSync(primary(), raw); const logs = vi.spyOn(console, 'warn'); expect(() => store.list()).toThrow('artifact_refused');
  expect(fs.readFileSync(primary(), 'utf8')).toBe(raw); expect(logs).not.toHaveBeenCalled();
});
it('bounds primary reads and refuses oversized input before parsing', () => {
  fs.writeFileSync(primary(), Buffer.alloc(1024 * 1024 + 1, 0x20)); expect(() => store.list()).toThrow('artifact_refused');
});
it('refuses a full journal before writing another record', async () => {
  const records = Array.from({ length: 128 }, offer); fs.writeFileSync(primary(), JSON.stringify({ v: 1, records }));
  const before = fs.readFileSync(primary()), next = offer();
  await expect(store.transact(next.offer.id, current, () => next)).rejects.toMatchObject({ code: 'busy' });
  expect(fs.readFileSync(primary())).toEqual(before);
});
it('prunes only expired records outside active work, retaining the current operation', async () => {
  const first = await seed(), second = offer(); await store.transact(second.offer.id, current, () => second);
  await store.prune(2000, new Set([second.offer.id]), current);
  expect(store.get(first.offer.id)).toBeUndefined(); expect(new HandoffArtifactStore().list()).toEqual([second]);
});
