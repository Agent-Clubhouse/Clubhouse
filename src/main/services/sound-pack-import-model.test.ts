import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ALL_SOUND_EVENTS, SUPPORTED_SOUND_EXTENSIONS } from '../../shared/types';
import { SOUND_PACK_IMPORT_LIMITS as LIMIT, type SoundPackImportInput } from '../../shared/remote-sound-pack-import';
import { parseSoundPackImport, SoundPackImportError, SoundPackImports, SoundPackNotPublishedError, type SoundPackImportHost } from './sound-pack-import-model';

const owner = { host: 'selected-host', requester: 'human-desktop', pairing: 'original-effective-session', generation: 'host-process-1' };
const input = (): SoundPackImportInput => ({ packId: 'Human pack', metadata: { name: 'Human pack' }, mode: 'create', expectedRevision: null,
  files: [{ event: 'notification', extension: '.wav', data: Buffer.from('inert bytes, never decoded or played').toString('base64') }] });
let host: SoundPackImportHost, model: SoundPackImports, clock: number, elapsed: number, allowed: boolean;
const current = () => { if (!allowed) throw new SoundPackImportError('sound_pack_authority_retired'); };
beforeEach(() => {
  clock = 1000; elapsed = 0; allowed = true;
  host = { inspect: vi.fn(async packId => ({ packId, revision: null, replaceable: true })), publish: vi.fn(async (_input, check) => { check(); }) };
  model = new SoundPackImports(host, () => clock, () => elapsed);
});
afterEach(() => model.close());
const settled = async (operation: string) => {
  await vi.waitFor(() => expect(model.status(owner, operation, current).state).not.toBe('pending'));
  return model.status(owner, operation, current);
};

it('derives only local recognized event filenames/extensions and canonicalizes their order', () => {
  for (const extension of SUPPORTED_SOUND_EXTENSIONS) {
    const raw = input(); raw.files = ALL_SOUND_EVENTS.map(event => ({ event, extension, data: Buffer.from(event).toString('base64') })).reverse();
    const parsed = parseSoundPackImport(raw);
    expect(parsed.summary.files.map(file => file.event)).toEqual(ALL_SOUND_EVENTS);
    expect(parsed.summary.bytes).toBe(ALL_SOUND_EVENTS.reduce((sum, event) => sum + Buffer.byteLength(event), 0));
    expect(parsed.summary.digest).toBe(parseSoundPackImport({ ...raw, files: [...raw.files].reverse() }).summary.digest);
  }
});
it.each([
  { packId: '../outside' }, { packId: 'plugin:installed' }, { packId: 'CON' }, { destination: '/host/private' },
  { source: '/controller/folder' }, { metadata: { script: 'run-me' } }, { metadata: { name: 'x'.repeat(201) } },
  { files: [] }, { files: [{ event: 'notification', extension: '.exe', data: 'YWJj' }] },
  { files: [{ event: 'notification', extension: '.wav', data: 'YWJj', path: '/host/file' }] },
  { files: [{ event: 'notification', extension: '.wav', data: 'YWJ=' }] },
  { files: [input().files[0], input().files[0]] },
  { mode: 'replace', expectedRevision: null }, { mode: 'create', expectedRevision: 'a'.repeat(64) },
])('rejects paths, unknown fields, nonrecognized files and unreviewed replacement: %j', changed => {
  expect(() => parseSoundPackImport({ ...input(), ...changed })).toThrow(SoundPackImportError);
  expect(host.publish).not.toHaveBeenCalled();
});
it('enforces byte limits before review admission or any host effect', async () => {
  const raw = input(); raw.files[0].data = Buffer.alloc(LIMIT.fileBytes + 1).toString('base64');
  await expect(model.review(owner, raw, current)).rejects.toThrow('invalid_sound_pack_file');
  raw.files = ['notification', 'error', 'permission'].map(event => ({ event, extension: '.ogg', data: Buffer.alloc(LIMIT.fileBytes).toString('base64') })) as SoundPackImportInput['files'];
  await expect(model.review(owner, raw, current)).rejects.toThrow('sound_pack_too_large');
  expect(host.inspect).not.toHaveBeenCalled(); expect(host.publish).not.toHaveBeenCalled();
});
it('pins copied bytes and metadata before inspection, and review/status do not import', async () => {
  let release!: () => void;
  vi.mocked(host.inspect).mockImplementationOnce(async packId => { await new Promise<void>(resolve => { release = resolve; }); return { packId, revision: null, replaceable: true }; });
  const raw = input(), review = model.review(owner, raw, current);
  raw.metadata.name = 'late edited draft'; raw.files[0].data = 'eA=='; release();
  const admission = await review;
  expect(admission.summary.metadata.name).toBe('Human pack');
  expect(() => model.status(owner, admission.operation, current)).toThrow('sound_pack_outcome_unknown');
  expect(host.publish).not.toHaveBeenCalled();
  await model.commit(owner, { operation: admission.operation, admission: admission.admission }, current); await settled(admission.operation);
  expect(host.publish).toHaveBeenCalledWith(input(), expect.any(Function), { operation: admission.operation, owner: expect.stringMatching(/^[a-f0-9]{64}$/) });
});
it('keeps pending and completed original receipts read-only with one publication despite repeated submissions', async () => {
  let release!: () => void;
  vi.mocked(host.publish).mockImplementation(async (_raw, check) => { await new Promise<void>(resolve => { release = resolve; }); check(); });
  const a = await model.review(owner, input(), current), commit = { operation: a.operation, admission: a.admission };
  expect(await model.commit(owner, commit, current)).toMatchObject({ state: 'pending' });
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  for (let i = 0; i < 3; i++) { expect(model.status(owner, a.operation, current).state).toBe('pending'); await model.commit(owner, commit, current); }
  release(); expect(await settled(a.operation)).toMatchObject({ state: 'completed' });
  expect(model.status(owner, a.operation, current)).toMatchObject({ state: 'completed' });
  await model.commit(owner, commit, current); expect(host.publish).toHaveBeenCalledOnce();
});
it('binds explicit Replace to the exact current pack incarnation and retains a changed target as refused', async () => {
  const raw = { ...input(), mode: 'replace' as const, expectedRevision: 'a'.repeat(64) };
  vi.mocked(host.inspect).mockResolvedValue({ packId: raw.packId, revision: raw.expectedRevision, replaceable: true });
  const a = await model.review(owner, raw, current);
  vi.mocked(host.inspect).mockResolvedValue({ packId: raw.packId, revision: 'b'.repeat(64), replaceable: true });
  await model.commit(owner, { operation: a.operation, admission: a.admission }, current);
  expect(await settled(a.operation)).toMatchObject({ state: 'refused', error: 'sound_pack_target_changed' });
  expect(host.publish).not.toHaveBeenCalled();
});
it.each(['requester', 'host', 'pairing', 'generation'] as const)('does not consume or reveal another original %s admission', async field => {
  const a = await model.review(owner, input(), current), other = { ...owner, [field]: 'replacement' };
  await expect(model.commit(other, { operation: a.operation, admission: a.admission }, current)).rejects.toThrow('invalid_sound_pack_admission');
  expect(() => model.status(other, a.operation, current)).toThrow('sound_pack_outcome_unknown');
  expect(host.publish).not.toHaveBeenCalled();
});
it('rechecks original authority inside a deferred publication boundary', async () => {
  const effect = vi.fn(); let release!: () => void;
  let checked!: () => void;
  const reached = new Promise<void>(resolve => { checked = resolve; });
  vi.mocked(host.publish).mockImplementation(async (_raw, check) => {
    await new Promise<void>(resolve => { release = resolve; });
    try { check(); } catch { checked(); throw new SoundPackNotPublishedError('sound_pack_authority_retired'); }
    effect();
  });
  const a = await model.review(owner, input(), current);
  await model.commit(owner, { operation: a.operation, admission: a.admission }, current);
  await vi.waitFor(() => expect(release).toBeTypeOf('function')); allowed = false; release();
  await reached; allowed = true;
  expect(await settled(a.operation)).toMatchObject({ state: 'refused' });
  expect(effect).not.toHaveBeenCalled();
});
it.each(['not-published', 'lost-after-publication'] as const)('distinguishes %s without retrying the storage effect', async failure => {
  const effect = vi.fn();
  vi.mocked(host.publish).mockImplementation(async () => {
    if (failure === 'not-published') throw new SoundPackNotPublishedError('sound_pack_storage_refused');
    effect(); throw new Error('lost result after publication');
  });
  const a = await model.review(owner, input(), current), commit = { operation: a.operation, admission: a.admission };
  await model.commit(owner, commit, current);
  expect(await settled(a.operation)).toMatchObject({ state: failure === 'not-published' ? 'refused' : 'unknown' });
  await model.commit(owner, commit, current); model.status(owner, a.operation, current);
  expect(host.publish).toHaveBeenCalledOnce(); expect(effect).toHaveBeenCalledTimes(failure === 'not-published' ? 0 : 1);
});
it('keeps review memory reserved across concurrent inspections even after their expiry', async () => {
  const releases: Array<() => void> = [];
  vi.mocked(host.inspect).mockImplementation(async packId => {
    await new Promise<void>(resolve => { releases.push(resolve); }); return { packId, revision: null, replaceable: true };
  });
  const reviews = Array.from({ length: LIMIT.reviews }, () => model.review(owner, input(), current));
  const observed = Promise.allSettled(reviews);
  await expect(model.review(owner, input(), current)).rejects.toThrow('sound_pack_import_busy');
  clock += LIMIT.reviewMs;
  await expect(model.review(owner, input(), current)).rejects.toThrow('sound_pack_import_busy');
  releases.forEach(release => release());
  expect((await observed).every(result => result.status === 'rejected')).toBe(true);
  expect(host.publish).not.toHaveBeenCalled();
});
it('expires unused admissions after forward-then-backward clock correction and never remints forgotten IDs', async () => {
  clock += 3600000; const a = await model.review(owner, input(), current);
  clock -= 3600000; elapsed += LIMIT.reviewMs;
  await expect(model.commit(owner, { operation: a.operation, admission: a.admission }, current)).rejects.toThrow('invalid_sound_pack_admission');
  const fresh = await model.review(owner, input(), current);
  expect(fresh.operation).not.toBe(a.operation);
  await model.commit(owner, { operation: fresh.operation, admission: fresh.admission }, current); await settled(fresh.operation);
  elapsed += LIMIT.receiptMs;
  expect(() => model.status(owner, fresh.operation, current)).toThrow('sound_pack_outcome_unknown');
  await expect(model.commit(owner, { operation: fresh.operation, admission: fresh.admission }, current)).rejects.toThrow('invalid_sound_pack_admission');
  expect(host.publish).toHaveBeenCalledOnce();
});
