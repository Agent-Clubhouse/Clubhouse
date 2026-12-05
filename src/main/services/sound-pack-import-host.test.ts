import { removeTestTempDir } from '../../../test/temp-dir';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
vi.mock('./sound-service', () => ({ getSoundPacksDir: () => { throw new Error('fixture must supply isolated root'); } }));
import { createSoundPackImportHost } from './sound-pack-import-host';
import { SOUND_PACK_IMPORT_LIMITS } from '../../shared/remote-sound-pack-import';
let root: string, parent: string, host: ReturnType<typeof createSoundPackImportHost>;
const owner = { host: 'host', requester: 'human', pairing: 'original', generation: 'one' };
const current = () => {};
const input = { packId: 'Human pack', metadata: { name: 'Human pack' }, mode: 'create', expectedRevision: null,
  files: [{ event: 'notification', extension: '.wav', data: Buffer.from('inert chosen sound').toString('base64') }] };
beforeEach(async () => { parent = await fs.mkdtemp(path.join(os.tmpdir(), 'sound-import-host-')); root = path.join(parent, 'sounds'); host = createSoundPackImportHost(root); });
afterEach(async () => { host.operations.close(); await removeTestTempDir(parent); });
it('bounds concurrent body buffering before review parsing and releases reservations once', () => {
  const release = Array.from({ length: 4 }, () => host.receive());
  expect(() => host.receive()).toThrow('sound_pack_import_busy');
  release[0](); release[0](); const again = host.receive();
  expect(() => host.receive()).toThrow('sound_pack_import_busy');
  again(); release.slice(1).forEach(fn => fn());
});
it.skipIf(!process.getuid)('advertises only a verified app-owned storage path, without creating library or staging', async () => {
  expect(await host.capabilities()).toEqual({ version: 1, supported: true, limits: SOUND_PACK_IMPORT_LIMITS });
  expect(await fs.readdir(parent)).toEqual([]);
  await fs.mkdir(root, { mode: 0o777 }); await fs.chmod(root, 0o777);
  expect((await host.capabilities()).supported).toBe(false);
  await expect(host.requireSupported()).rejects.toThrow('sound_pack_import_unavailable');
});
it.skipIf(!process.getuid)('reviews without publication then publishes once and reconciles only by original-owner GET', async () => {
  const admission = await host.operations.review(owner, input, current);
  expect(await fs.readdir(parent)).toEqual([]);
  const work: Promise<void>[] = [];
  const commit = { operation: admission.operation, admission: admission.admission };
  expect((await host.operations.commit(owner, commit, current, p => work.push(p))).state).toBe('pending');
  await Promise.all(work);
  const filesBefore = await fs.stat(path.join(root, input.packId, 'notification.wav'));
  expect(host.operations.status(owner, admission.operation, current).state).toBe('completed');
  expect((await host.operations.commit(owner, commit, current)).state).toBe('completed');
  expect((await fs.stat(path.join(root, input.packId, 'notification.wav'))).ino).toBe(filesBefore.ino);
  expect(() => host.operations.status({ ...owner, pairing: 'replaced' }, admission.operation, current)).toThrow('sound_pack_outcome_unknown');
  expect(await host.catalog()).toEqual({ packs: [{ packId: input.packId, revision: expect.stringMatching(/^[a-f0-9]{64}$/), replaceable: true }] });
  expect(await fs.readFile(path.join(root, input.packId, 'notification.wav'), 'utf8')).toBe('inert chosen sound');
});
it.skipIf(!process.getuid)('does not fabricate absence for an unsupported existing pack or expose its files', async () => {
  await fs.mkdir(path.join(root, 'Legacy pack'), { recursive: true }); await fs.writeFile(path.join(root, 'Legacy pack', 'private-extra.txt'), 'not exported');
  expect(await host.catalog()).toEqual({ packs: [{ packId: 'Legacy pack', revision: null, replaceable: false }] });
  await expect(host.operations.review(owner, { ...input, packId: 'Legacy pack' }, current)).rejects.toThrow();
  expect(await fs.readFile(path.join(root, 'Legacy pack', 'private-extra.txt'), 'utf8')).toBe('not exported');
});
it.skipIf(!process.getuid)('retiring the original lifetime while queued refuses before the temporary writer effect', async () => {
  let active = true; const check = () => { if (!active) throw new Error('retired'); };
  const admission = await host.operations.review(owner, input, check);
  active = false;
  await expect(host.operations.commit(owner, { operation: admission.operation, admission: admission.admission }, check)).rejects.toThrow('retired');
  expect(await fs.readdir(parent)).toEqual([]);
});

it.skipIf(!!process.getuid)('does not advertise an unverified Windows directory publication executor', async () => {
  expect((await host.capabilities()).supported).toBe(false);
  await expect(host.requireSupported()).rejects.toThrow('sound_pack_import_unavailable');
  expect(await fs.readdir(parent)).toEqual([]);
});
