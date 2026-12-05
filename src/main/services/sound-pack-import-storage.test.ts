import { removeTestTempDir } from '../../../test/temp-dir';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { randomUUID } from 'node:crypto';
import type { SoundPackImportInput } from '../../shared/remote-sound-pack-import';
import { SoundPackImports, SoundPackNotPublishedError } from './sound-pack-import-model';
import { SoundPackImportInterrupted, SoundPackImportStorage, withSoundPackWriter } from './sound-pack-import-storage';

let temporary: string, root: string;
const owner = { host: 'fixture-host', requester: 'human', pairing: 'original', generation: 'one' };
const publication = () => ({ operation: randomUUID(), owner: 'a'.repeat(64) });
const input = (value = 'new inert sound'): SoundPackImportInput => ({ packId: 'Fixture pack', metadata: { name: 'Fixture pack', author: 'Human' }, mode: 'create', expectedRevision: null,
  files: [{ event: 'notification', extension: '.wav', data: Buffer.from(value).toString('base64') }] });
const current = () => {};
beforeEach(async () => { temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'sound-import-fixture-')); root = path.join(temporary, 'sounds'); });
afterEach(async () => { await removeTestTempDir(temporary); });
const store = (options: Partial<ConstructorParameters<typeof SoundPackImportStorage>[0]> = {}) => new SoundPackImportStorage({ root, ...options });
async function existing(storage = store()) {
  await storage.publish(input('old inert sound'), current, publication());
  const target = await storage.inspect(input().packId);
  return { ...input(), mode: 'replace' as const, expectedRevision: target.revision };
}
async function sound() { return fs.readFile(path.join(root, input().packId, 'notification.wav'), 'utf8'); }
async function tree(value: string): Promise<unknown> {
  const stat = await fs.lstat(value);
  return { name: path.basename(value), identity: `${stat.dev}:${stat.ino}:${stat.ctimeMs}:${stat.mtimeMs}`,
    content: stat.isDirectory() ? await Promise.all((await fs.readdir(value)).sort().map(name => tree(path.join(value, name)))) : (await fs.readFile(value)).toString('base64') };
}

it.skipIf(!process.getuid)('publishes recognized bytes and metadata with no slot settings or extra copied files', async () => {
  const storage = store();
  await storage.publish(input(), current, publication());
  expect(await sound()).toBe('new inert sound');
  expect(await fs.readdir(path.join(root, input().packId))).toEqual(expect.arrayContaining(['manifest.json', 'notification.wav']));
  expect(await fs.readdir(temporary)).toEqual(['sounds', 'sounds.imports']);
  expect(await storage.recovery()).toEqual([]);
});
it.skipIf(!process.getuid)('replaces only the explicitly reviewed current pack incarnation', async () => {
  const storage = store(), replace = await existing(storage);
  await storage.publish(replace, current, publication());
  expect(await sound()).toBe('new inert sound');
  expect((await storage.inspect(replace.packId)).revision).not.toBe(replace.expectedRevision);
  await expect(storage.publish(replace, current, publication())).rejects.toThrow('sound_pack_target_changed');
  expect(await storage.recovery()).toEqual([]);
});
it.skipIf(!process.getuid)('refuses a same-byte directory replacement after review without touching it', async () => {
  const storage = store(), replace = await existing(storage), target = path.join(root, replace.packId);
  await fs.rename(target, path.join(temporary, 'original'));
  await fs.cp(path.join(temporary, 'original'), target, { recursive: true });
  await expect(storage.publish(replace, current, publication())).rejects.toBeInstanceOf(SoundPackNotPublishedError);
  expect(await sound()).toBe('old inert sound');
});
it.skipIf(!process.getuid)('restores the original when authority retires after retaining it but before publication', async () => {
  const replace = await existing(); let allowed = true;
  const storage = store({ checkpoint: async phase => { if (phase === 'original-moved') allowed = false; } });
  await expect(storage.publish(replace, () => { if (!allowed) throw new Error('retired'); }, publication())).rejects.toBeInstanceOf(SoundPackNotPublishedError);
  expect(await sound()).toBe('old inert sound');
  expect(await storage.recovery()).toEqual([]);
});
it.skipIf(!process.getuid).each(['original-moved', 'replacement-published'] as const)('retains recoverable bytes on interruption at %s; reopen/status never replays or authorizes a create', async phase => {
  const replace = await existing(), identity = publication();
  const storage = store({ checkpoint: async at => { if (at === phase) throw new SoundPackImportInterrupted('inert interrupted process'); } });
  await expect(storage.publish(replace, current, identity)).rejects.toBeInstanceOf(SoundPackImportInterrupted);
  const before = await tree(temporary);
  const reopened = store(), transaction = path.join(`${root}.imports`, identity.operation);
  expect(await fs.readFile(path.join(transaction, 'old', 'notification.wav'), 'utf8')).toBe('old inert sound');
  if (phase === 'original-moved') {
    await expect(sound()).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(path.join(transaction, 'new', 'notification.wav'), 'utf8')).toBe('new inert sound');
  } else expect(await sound()).toBe('new inert sound');
  const expected = [{ operation: identity.operation, packId: input().packId, state: 'unknown', original: 'retained', replacement: phase === 'original-moved' ? 'staged' : 'at-target' }];
  expect(await reopened.recovery()).toEqual(expected);
  expect(await reopened.recovery()).toEqual(expected);
  await expect(reopened.inspect(input().packId)).rejects.toThrow('sound_pack_recovery_required');
  await expect(reopened.publish(input(), current, publication())).rejects.toThrow('sound_pack_recovery_required');
  expect(await tree(temporary)).toEqual(before);
});
it.skipIf(!process.getuid)('reports a post-publication flush failure as unknown, retaining both versions for read-only inspection', async () => {
  const replace = await existing(); let published = false;
  const storage = store({ checkpoint: async phase => { if (phase === 'replacement-published') published = true; }, syncDirectory: async () => {
    if (published) throw new Error('inert directory fsync failure');
  } });
  const model = new SoundPackImports(storage);
  try {
    const review = await model.review(owner, replace, current);
    await model.commit(owner, { operation: review.operation, admission: review.admission }, current);
    await vi.waitFor(() => expect(model.status(owner, review.operation, current)).toMatchObject({ state: 'unknown' }));
    expect(await sound()).toBe('new inert sound');
    expect(await store().recovery()).toMatchObject([{ original: 'retained', replacement: 'at-target', state: 'unknown' }]);
  } finally { model.close(); }
});
it('holds the writer lock only around scheduled filesystem tasks, not an external review/dialog', async () => {
  let release!: () => void; const effects: string[] = [];
  const first = withSoundPackWriter(root, async () => { effects.push('first'); await new Promise<void>(resolve => { release = resolve; }); });
  const second = withSoundPackWriter(root, async () => { effects.push('second'); });
  await vi.waitFor(() => expect(release).toBeTypeOf('function')); expect(effects).toEqual(['first']);
  release(); await first; await second; expect(effects).toEqual(['first', 'second']);
});
