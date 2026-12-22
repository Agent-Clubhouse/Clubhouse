/**
 * #5017: directory and content identities read 64-bit file IDs exactly. Every object under the
 * artifact root gets a mocked file ID in [2^60, 2^60 + 128), so all of them share one Number
 * identity, the way nearby NTFS IDs above 2^53 do. Content witnesses also get one fixed
 * mtime/ctime so they collide after Number conversion too. Number stat calls see the rounded
 * values, so the pre-fix code sees exactly what a real Windows host would show it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { DeletePatchArtifacts, type PatchArtifactOwner } from './delete-patch-artifacts';
import { exactStats } from './exact-stats';

const ids = vi.hoisted(() => {
  const base = 2n ** 60n;
  const fixedNs = 1_765_000_000_123_456_789n;
  const state = { prefix: '', next: 0n, byIno: new Map<bigint, bigint>() };
  const fixedMs = Number(fixedNs / 1_000_000_000n) * 1e3 + Number(fixedNs % 1_000_000_000n) / 1e6;
  /**
   * Bigint calls see the exact mocked ID; Number calls see it rounded, as on a real host.
   * Only names under the prefix are mocked, and only exact IDs are remembered: a real NTFS
   * ID rounded to a Number can equal another object's exact ID, such as the parent's.
   */
  const override = <T extends { ino: bigint | number }>(s: T, name?: string): T => {
    if (!state.prefix || name === undefined || !String(name).startsWith(state.prefix)) return s;
    const real = s.ino;
    let values;
    if (typeof real === 'bigint') {
      let fake = state.byIno.get(real);
      if (fake === undefined) {
        fake = base + state.next++;
        state.byIno.set(real, fake);
      }
      values = { ino: fake, birthtimeNs: fixedNs, mtimeNs: fixedNs, ctimeNs: fixedNs };
    } else {
      // Every mocked ID rounds to the same Number.
      values = { ino: Number(base), birthtimeMs: fixedMs, mtimeMs: fixedMs, ctimeMs: fixedMs };
    }
    return Object.assign(Object.create(Object.getPrototypeOf(s)), s, values);
  };
  return { base, state, override };
});
vi.mock('node:fs/promises', async original => {
  const actual = await original<typeof import('node:fs/promises')>();
  return {
    ...actual,
    lstat: async (name: string, options?: unknown) => {
      return ids.override(await actual.lstat(name, options as never), name);
    },
    open: async (name: string, ...rest: unknown[]) => {
      const handle = await (actual.open as (...args: unknown[]) => Promise<import('node:fs/promises').FileHandle>)(name, ...rest);
      return new Proxy(handle, { get(target, key) {
        if (key === 'stat') return async (options?: unknown) => {
          return ids.override(await target.stat(options as never), name);
        };
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      } });
    },
  };
});
vi.mock('node:fs', async original => {
  const actual = await original<typeof import('node:fs')>();
  return {
    ...actual,
    lstatSync: (name: string, options?: unknown) => ids.override(actual.lstatSync(name, options as never), name),
  };
});

const owner: PatchArtifactOwner = { host: 'original-host', requester: 'desktop', pairing: 'effective-session-pairing-1' };
const binding = { operationEpoch: 'original-host-epoch', intentId: 'original-intent', reviewedDigest: 'a'.repeat(64), worktreeVersion: 'b'.repeat(64) };
const patch = Buffer.from('diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+new\n');
let temporary: string; let root: string; let clock: number; let services: DeletePatchArtifacts[];
const current = () => {};
const fixtureInspection = process.getuid ? undefined : async (directory: string) => {
  const s = await fs.lstat(directory);
  if (!s.isDirectory() || s.isSymbolicLink()) throw new Error('unsafe fixture directory');
};
function store() {
  const s = new DeletePatchArtifacts({ root, now: () => clock, monotonicNow: () => 0, inspectDirectory: fixtureInspection,
    ...(process.platform === 'win32' && { syncDirectory: async () => {} }) });
  services.push(s); return s;
}
const stats = async (name: string) => exactStats(await fs.lstat(name, { bigint: true }));
const legacyDirectory = async (name: string) => { const s = await stats(name); return `${s.dev}:${s.ino}:${s.birthtimeMs}`; };
const legacyWitness = async (name: string) => { const s = await stats(name); return `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`; };
const manifestOf = (id: string) => path.join(root, id, 'manifest.json');
const readManifest = async (id: string) => JSON.parse(await fs.readFile(manifestOf(id), 'utf8'));
/** Replaces only the artifact directory: its members move into a new, Number-colliding directory. */
async function replaceDirectory(id: string) {
  const directory = path.join(root, id);
  const held = path.join(temporary, `held-${id}`);
  await fs.rename(directory, held);
  await fs.mkdir(directory, { mode: 0o700 });
  for (const name of await fs.readdir(held)) await fs.rename(path.join(held, name), path.join(directory, name));
  return held;
}

beforeEach(async () => {
  temporary = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'delete-patch-identity-')));
  root = path.join(temporary, 'artifacts');
  ids.state.prefix = root; ids.state.next = 0n; ids.state.byIno.clear();
  clock = Date.now(); services = [];
});
afterEach(async () => {
  for (const service of services) await service.close();
  ids.state.prefix = ''; ids.state.byIno.clear();
  await fs.rm(temporary, { recursive: true, force: true });
});

describe('delete-patch artifact identities with 64-bit file IDs (#5017)', () => {
  it('records exact, marked identities and tells a colliding replacement directory apart', async () => {
    const s = store(); const a = await s.publish(owner, binding, patch, current);
    const record = await readManifest(a.id);
    expect(record.directoryIdentity).toMatch(/^bigint:\d+:\d+:\d+$/);
    expect(record.identity).toMatch(/^bigint:\d+:\d+:\d+:\d+:\d+$/);
    const before = await legacyDirectory(path.join(root, a.id));
    await replaceDirectory(a.id);
    // Number formatting can no longer tell the two directories apart.
    expect(await legacyDirectory(path.join(root, a.id))).toBe(before);
    await expect(s.status(owner, a.id, current)).rejects.toMatchObject({ code: 'artifact_storage_needs_attention' });
    await s.close();
    await expect(store().status(owner, a.id, current)).rejects.toMatchObject({ code: 'artifact_storage_needs_attention' });
  });
  it('tells colliding replacement content apart through its exact witness', async () => {
    const s = store(); const a = await s.publish(owner, binding, patch, current);
    const content = path.join(root, a.id, 'content');
    const before = await legacyWitness(content);
    await fs.rename(content, path.join(temporary, 'held-content'));
    await fs.writeFile(content, patch, { mode: 0o600 });
    expect(await legacyWitness(content)).toBe(before);
    await expect(s.status(owner, a.id, current)).rejects.toMatchObject({ code: 'artifact_content_changed' });
  });
  it('refuses a colliding replacement root', async () => {
    const s = store(); const a = await s.publish(owner, binding, patch, current);
    const before = await legacyDirectory(root);
    await fs.rename(root, path.join(temporary, 'held-root'));
    await fs.mkdir(root, { mode: 0o700 });
    expect(await legacyDirectory(root)).toBe(before);
    await expect(s.status(owner, a.id, current)).rejects.toMatchObject({ code: 'artifact_storage_needs_attention' });
  });
  it('keeps legacy unmarked records on their Number comparison, without rewriting them', async () => {
    let s = store(); const a = await s.publish(owner, binding, patch, current);
    await s.close();
    const legacy = { ...await readManifest(a.id), directoryIdentity: await legacyDirectory(path.join(root, a.id)), identity: await legacyWitness(path.join(root, a.id, 'content')) };
    const bytes = JSON.stringify(legacy);
    await fs.writeFile(manifestOf(a.id), bytes);
    s = store();
    expect(await s.status(owner, a.id, current)).toEqual({ state: 'available', artifact: a });
    expect((await s.read(owner, a.id, 0, patch.length, current)).data).toEqual(patch);
    expect(await fs.readFile(manifestOf(a.id), 'utf8')).toBe(bytes);
    // Unchanged legacy limit: a Number-colliding replacement is indistinguishable, as before.
    await s.close();
    await replaceDirectory(a.id);
    s = store();
    expect(await s.status(owner, a.id, current)).toEqual({ state: 'available', artifact: a });
    expect(await fs.readFile(manifestOf(a.id), 'utf8')).toBe(bytes);
  });
  it('refuses a legacy record whose Number identity differs', async () => {
    let s = store(); const a = await s.publish(owner, binding, patch, current);
    await s.close();
    const [dev, ino, birth] = (await legacyDirectory(path.join(root, a.id))).split(':');
    await fs.writeFile(manifestOf(a.id), JSON.stringify({ ...await readManifest(a.id), directoryIdentity: `${dev}:${Number(ino) + 512}:${birth}` }));
    s = store();
    await expect(s.status(owner, a.id, current)).rejects.toMatchObject({ code: 'artifact_storage_needs_attention' });
  });
  it('refuses a legacy witness whose Number formatting differs', async () => {
    let s = store(); const a = await s.publish(owner, binding, patch, current);
    await s.close();
    const witness = (await legacyWitness(path.join(root, a.id, 'content'))).replace(/:(\d+):/, (_, ino) => `:${Number(ino) + 512}:`);
    await fs.writeFile(manifestOf(a.id), JSON.stringify({ ...await readManifest(a.id), identity: witness }));
    s = store();
    await expect(s.status(owner, a.id, current)).rejects.toMatchObject({ code: 'artifact_content_changed' });
  });
  it.each([
    ['marker on Number formatting', async (id: string) => `bigint:${await legacyDirectory(path.join(root, id))}`],
    ['malformed marked value', async () => 'bigint:not-an-id'],
    ['bare marker', async () => 'bigint:'],
    ['empty', async () => ''],
    ['non-string', async () => 7],
  ])('fails closed on a recorded directory identity with %s', async (_label, value) => {
    let s = store(); const a = await s.publish(owner, binding, patch, current);
    await s.close();
    await fs.writeFile(manifestOf(a.id), JSON.stringify({ ...await readManifest(a.id), directoryIdentity: await value(a.id) }));
    s = store();
    await expect(s.status(owner, a.id, current)).rejects.toMatchObject({ code: 'artifact_storage_needs_attention' });
  });
  it.each([
    ['marker on Number formatting', async (id: string) => `bigint:${await legacyWitness(path.join(root, id, 'content'))}`],
    ['malformed marked value', async () => 'bigint:1:2'],
    ['missing', async () => undefined],
  ])('fails closed on a recorded content witness with %s', async (_label, value) => {
    let s = store(); const a = await s.publish(owner, binding, patch, current);
    await s.close();
    await fs.writeFile(manifestOf(a.id), JSON.stringify({ ...await readManifest(a.id), identity: await value(a.id) }));
    s = store();
    await expect(s.status(owner, a.id, current)).rejects.toMatchObject({ code: 'artifact_content_changed' });
  });
});
