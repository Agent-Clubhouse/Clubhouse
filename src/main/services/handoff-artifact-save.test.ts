/** Disposable files and inert native-prompt callbacks only; no real dialog or transfer. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { randomUUID, createHash } from 'crypto';
const processes = vi.hoisted(() => ({ deny: vi.fn(() => { throw new Error('No external process in artifact fixture'); }) }));
vi.mock('child_process', () => ({ exec: processes.deny, execFile: processes.deny, execSync: processes.deny, execFileSync: processes.deny, spawn: processes.deny }));
vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir(), isPackaged: false, on: vi.fn() } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('fs', async original => {
  const actual = await original<typeof import('fs')>();
  return { ...actual, linkSync: vi.fn(actual.linkSync), renameSync: vi.fn(actual.renameSync) };
});
import { freezeHandoffArtifact, HandoffArtifactError, type FrozenHandoffArtifact } from './handoff-artifact-files';
import { numberedFileName, reviewArtifactDestination, safeReceivedFileName, saveHandoffArtifact, unattendedArtifactDestination, RECEIVED_FILE_NAME_MAX, type ArtifactDestinationReview } from './handoff-artifact-save';
import { handoffArtifactZip } from '../../../test/fixtures/handoff-artifact-zip';

let root: string, folder: string, staging: string, source: string, live: boolean, artifact: FrozenHandoffArtifact;
beforeEach(async () => {
  root = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'artifact-save-')));
  folder = path.join(root, 'destination'); staging = path.join(root, 'received'); source = path.join(root, 'sample.zip');
  await fsp.mkdir(folder); await fsp.mkdir(staging, { mode: 0o700 }); live = true;
  await fsp.writeFile(source, handoffArtifactZip());
  artifact = await freezeHandoffArtifact({ source, stagingRoot: staging, id: randomUUID(), authorize: async () => {}, current });
});
afterEach(async () => { vi.restoreAllMocks(); await fsp.rm(root, { recursive: true, force: true }); expect(processes.deny).not.toHaveBeenCalled(); });
const current = () => { if (!live) throw new HandoffArtifactError('cancelled'); };
const authority = { authorize: async () => current(), current };
const prompts = (overwrite = false) => ({ chooseFolder: vi.fn(async () => folder), confirmOverwrite: vi.fn(async () => overwrite) });
const target = () => path.join(folder, 'sample.zip');
const save = (destination: ArtifactDestinationReview, beforeCommit = async () => {}) => saveHandoffArtifact({ artifact, destination, ...authority, beforeCommit });
const staged = () => path.join(folder, fs.readdirSync(folder).find(name => name.startsWith('.clubhouse-artifact-'))!, 'payload');

it('saves a verified 2 MiB ZIP in the locally picked folder without extraction or Git', async () => {
  const native = prompts(); const destination = await reviewArtifactDestination(artifact, authority, native);
  const intent = vi.fn(async () => {}); const result = await save(destination, intent);
  expect(native.chooseFolder).toHaveBeenCalledOnce(); expect(native.confirmOverwrite).not.toHaveBeenCalled(); expect(intent).toHaveBeenCalledOnce();
  expect(result).toMatchObject({ cleanupFailed: false, receipt: { disposition: 'created', size: 2 * 1024 ** 2, sha256: artifact.manifest.file.sha256 } });
  expect(createHash('sha256').update(await fsp.readFile(target())).digest('hex')).toBe(artifact.manifest.file.sha256);
  expect(await fsp.readdir(folder)).toEqual(['sample.zip']); expect(fs.lstatSync(target()).nlink).toBe(1);
});
it('cancels native folder selection without creating destination files', async () => {
  await expect(reviewArtifactDestination(artifact, authority, { ...prompts(), chooseFolder: async () => undefined })).rejects.toMatchObject({ code: 'cancelled' });
  expect(await fsp.readdir(folder)).toEqual([]);
});
it('requires explicit native confirmation before replacing the exact existing file', async () => {
  await fsp.writeFile(target(), 'old'); const native = prompts(true);
  const destination = await reviewArtifactDestination(artifact, authority, native);
  expect(native.confirmOverwrite).toHaveBeenCalledExactlyOnceWith('sample.zip');
  expect((await save(destination)).receipt.disposition).toBe('overwritten');
  expect(createHash('sha256').update(await fsp.readFile(target())).digest('hex')).toBe(artifact.manifest.file.sha256);
});
it('preserves existing bytes when overwrite is declined', async () => {
  await fsp.writeFile(target(), 'old');
  await expect(reviewArtifactDestination(artifact, authority, prompts(false))).rejects.toMatchObject({ code: 'cancelled' });
  expect(await fsp.readFile(target(), 'utf8')).toBe('old'); expect(await fsp.readdir(folder)).toEqual(['sample.zip']);
});
it('refuses a file changed while the human overwrite prompt was pending', async () => {
  await fsp.writeFile(target(), 'old');
  const native = { ...prompts(), confirmOverwrite: async () => { await fsp.writeFile(target(), 'changed during prompt'); return true; } };
  await expect(reviewArtifactDestination(artifact, authority, native)).rejects.toMatchObject({ code: 'changed' });
  expect(await fsp.readFile(target(), 'utf8')).toBe('changed during prompt');
});
it('refuses stale destination bytes at the last effect fence and consumes the review', async () => {
  await fsp.writeFile(target(), 'old'); const destination = await reviewArtifactDestination(artifact, authority, prompts(true));
  await expect(save(destination, async () => { await fsp.writeFile(target(), 'new external bytes'); })).rejects.toMatchObject({ code: 'changed', cleanupFailed: false });
  expect(await fsp.readFile(target(), 'utf8')).toBe('new external bytes');
  await expect(save(destination)).rejects.toMatchObject({ code: 'invalid' });
  expect(await fsp.readdir(folder)).toEqual(['sample.zip']);
});
it('does not publish after original human authority retires during intent persistence', async () => {
  const destination = await reviewArtifactDestination(artifact, authority, prompts());
  await expect(save(destination, async () => { live = false; })).rejects.toMatchObject({ code: 'cancelled', cleanupFailed: false });
  expect(await fsp.readdir(folder)).toEqual([]);
});
it('cleans its own empty staging directory if authority retires during destination mkdir', async () => {
  const destination = await reviewArtifactDestination(artifact, authority, prompts()), mkdir = fs.promises.mkdir;
  vi.spyOn(fs.promises, 'mkdir').mockImplementation(async (...args) => {
    const result = await mkdir(...args);
    if (path.basename(String(args[0])).startsWith('.clubhouse-artifact-')) live = false;
    return result;
  });
  await expect(save(destination)).rejects.toMatchObject({ code: 'cancelled', cleanupFailed: false });
  expect(await fsp.readdir(folder)).toEqual([]);
});
it('atomically refuses a new file appearing at no-overwrite publication', async () => {
  const destination = await reviewArtifactDestination(artifact, authority, prompts()), link = (await vi.importActual<typeof import('fs')>('fs')).linkSync;
  vi.mocked(fs.linkSync).mockImplementation((from, to) => { fs.writeFileSync(to, 'intervening human file'); link(from, to); });
  await expect(save(destination)).rejects.toMatchObject({ code: 'changed' });
  expect(await fsp.readFile(target(), 'utf8')).toBe('intervening human file'); expect(await fsp.readdir(folder)).toEqual(['sample.zip']);
});
it('retains unknown after an actual replacement followed by an ambiguous syscall error', async () => {
  await fsp.writeFile(target(), 'old'); const destination = await reviewArtifactDestination(artifact, authority, prompts(true)), rename = (await vi.importActual<typeof import('fs')>('fs')).renameSync;
  const effect = vi.mocked(fs.renameSync).mockImplementation((from, to) => { rename(from, to); throw Object.assign(new Error('ambiguous fixture'), { code: 'EIO' }); });
  await expect(save(destination)).rejects.toMatchObject({ code: 'outcome_unknown' });
  expect(createHash('sha256').update(await fsp.readFile(target())).digest('hex')).toBe(artifact.manifest.file.sha256);
  await expect(save(destination)).rejects.toMatchObject({ code: 'invalid' }); expect(effect).toHaveBeenCalledOnce();
});
it('refuses staged-file drift before primary mutation', async () => {
  await fsp.writeFile(target(), 'old'); const destination = await reviewArtifactDestination(artifact, authority, prompts(true));
  await expect(save(destination, async () => { await fsp.writeFile(staged(), 'corrupted staged file'); })).rejects.toMatchObject({ code: 'changed' });
  expect(await fsp.readFile(target(), 'utf8')).toBe('old'); expect(await fsp.readdir(folder)).toEqual(['sample.zip']);
});
it.skipIf(process.platform === 'win32')('refuses a target symlink without following it or prompting overwrite', async () => {
  const outside = path.join(root, 'outside'); await fsp.writeFile(outside, 'private'); await fsp.symlink(outside, target()); const native = prompts(true);
  await expect(reviewArtifactDestination(artifact, authority, native)).rejects.toMatchObject({ code: 'unsafe_entry' });
  expect(native.confirmOverwrite).not.toHaveBeenCalled(); expect(await fsp.readFile(outside, 'utf8')).toBe('private');
});
it.skipIf(process.platform === 'win32')('refuses ancestor replacement and reports withheld cleanup without following it', async () => {
  await fsp.writeFile(target(), 'old'); const destination = await reviewArtifactDestination(artifact, authority, prompts(true));
  const moved = `${folder}-moved`, outside = path.join(root, 'outside'); await fsp.mkdir(outside); await fsp.writeFile(path.join(outside, 'sample.zip'), 'outside');
  await expect(save(destination, async () => { await fsp.rename(folder, moved); await fsp.symlink(outside, folder); })).rejects.toMatchObject({ code: 'changed', cleanupFailed: true });
  expect(await fsp.readFile(path.join(outside, 'sample.zip'), 'utf8')).toBe('outside'); expect(await fsp.readFile(path.join(moved, 'sample.zip'), 'utf8')).toBe('old');
});
it('does not accept a copied or forged native review object', async () => {
  const destination = await reviewArtifactDestination(artifact, authority, prompts());
  await expect(save({ ...destination })).rejects.toMatchObject({ code: 'invalid' }); expect(await fsp.readdir(folder)).toEqual([]);
});
it('does not reuse a native review for another artifact manifest', async () => {
  const destination = await reviewArtifactDestination(artifact, authority, prompts()); await fsp.writeFile(source, 'different');
  artifact = await freezeHandoffArtifact({ source, stagingRoot: staging, id: randomUUID(), ...authority });
  await expect(save(destination)).rejects.toMatchObject({ code: 'invalid' }); expect(await fsp.readdir(folder)).toEqual([]);
});
it('refuses a staged hard link without changing its external link or the destination', async () => {
  const destination = await reviewArtifactDestination(artifact, authority, prompts()), outside = path.join(root, 'outside');
  await expect(save(destination, async () => { await fsp.link(staged(), outside); })).rejects.toMatchObject({ code: 'changed' });
  expect(fs.existsSync(target())).toBe(false); expect(fs.lstatSync(outside).nlink).toBe(1);
});

// #5167: a paired device's Accept saves into a main-chosen folder without a prompt, never replacing a file.
it('reduces a sender file name to one safe basename', () => {
  expect(safeReceivedFileName('../x')).toBe('x');
  expect(safeReceivedFileName('a/b')).toBe('b');
  expect(safeReceivedFileName('C:\\x')).toBe('x');
  expect(safeReceivedFileName('')).toBe('received-file');
  expect(safeReceivedFileName('..')).toBe('received-file');
  expect(safeReceivedFileName('...hidden')).toBe('hidden');
  expect(safeReceivedFileName('a..b.txt')).toBe('a.b.txt');
  expect(safeReceivedFileName('re\u0000po\u001frt\u007f.pdf')).toBe('report.pdf');
  expect(safeReceivedFileName('x/..\\..')).toBe('received-file');
  expect(safeReceivedFileName('CON.txt')).toBe('_CON.txt');
  expect(safeReceivedFileName('console.txt')).toBe('console.txt');
  expect(safeReceivedFileName('nul .txt')).toBe('_nul .txt');
  // Superscript-digit ports are reserved too.
  expect(safeReceivedFileName('COM\u00b9.txt')).toBe('_COM\u00b9.txt');
  expect(safeReceivedFileName('lpt\u00b3')).toBe('_lpt\u00b3');
  // Truncation and trimming can't bring a reserved name back.
  expect(safeReceivedFileName(`nul${' '.repeat(200)}.txt`)).toBe('_nul.txt');
  expect(safeReceivedFileName(`com1${' '.repeat(300)}.pdf`)).toBe('_com1.pdf');
  expect(safeReceivedFileName(`aux${'.'.repeat(250)}`)).toBe('_aux');
  const reservedLong = safeReceivedFileName(`con.${'x'.repeat(400)}`);
  expect(reservedLong.startsWith('_con.')).toBe(true); expect(Buffer.byteLength(reservedLong)).toBeLessThanOrEqual(RECEIVED_FILE_NAME_MAX);
  expect(safeReceivedFileName('a:b?.txt')).toBe('a_b_.txt');
  const long = safeReceivedFileName(`${'n'.repeat(500)}.tar.gz`);
  expect(long.length).toBeLessThanOrEqual(RECEIVED_FILE_NAME_MAX); expect(long.endsWith('.gz')).toBe(true);
  const wide = safeReceivedFileName(`${'\u6587'.repeat(200)}.pdf`);
  expect(Buffer.byteLength(wide)).toBeLessThanOrEqual(RECEIVED_FILE_NAME_MAX); expect(wide.endsWith('.pdf')).toBe(true);
  // Bidi overrides and zero-width characters can't disguise an extension.
  expect(safeReceivedFileName('photo\u202egnp.exe')).toBe('photognp.exe');
  expect(safeReceivedFileName('a\u200bb.txt')).toBe('ab.txt');
  expect(safeReceivedFileName('x\ud800y.txt')).toBe('xy.txt');
  for (const raw of ['../x', 'a/b', 'C:\\x', '', '..', '/', '\\\\server\\share\\f']) {
    const name = safeReceivedFileName(raw);
    expect(name).not.toMatch(/[\\/]/); expect(name.startsWith('.')).toBe(false); expect(path.basename(name)).toBe(name); expect(name).not.toBe('');
  }
});
it('numbers names like a browser', () => {
  expect(numberedFileName('report.pdf', 0)).toBe('report.pdf');
  expect(numberedFileName('report.pdf', 1)).toBe('report (1).pdf');
  expect(numberedFileName('archive.tar.gz', 2)).toBe('archive (2).tar.gz');
  expect(numberedFileName('photo.png', 1)).toBe('photo (1).png');
  expect(numberedFileName('README', 3)).toBe('README (3)');
});
it('saves unattended under the first free name and never replaces an existing file', async () => {
  await fsp.writeFile(target(), 'old'); await fsp.writeFile(path.join(folder, 'sample (1).zip'), 'older');
  const destination = await unattendedArtifactDestination(artifact, authority, folder);
  expect(destination.overwrite).toBe(false);
  const result = await save(destination);
  expect(result).toMatchObject({ savedAs: 'sample (2).zip', receipt: { disposition: 'created' } });
  expect(await fsp.readFile(target(), 'utf8')).toBe('old');
  expect(await fsp.readFile(path.join(folder, 'sample (1).zip'), 'utf8')).toBe('older');
  expect(createHash('sha256').update(await fsp.readFile(path.join(folder, 'sample (2).zip'))).digest('hex')).toBe(artifact.manifest.file.sha256);
  expect((await fsp.readdir(folder)).sort()).toEqual(['sample (1).zip', 'sample (2).zip', 'sample.zip']);
});
it('moves to the next number when a file appears under the chosen name during publication', async () => {
  const destination = await unattendedArtifactDestination(artifact, authority, folder);
  // The exclusive link loses the race and keeps the racing file intact.
  const result = await save(destination, async () => { await fsp.writeFile(target(), 'raced'); });
  expect(result.savedAs).toBe('sample (1).zip');
  expect(await fsp.readFile(target(), 'utf8')).toBe('raced');
});
it('refuses a relative unattended folder', async () => {
  await expect(unattendedArtifactDestination(artifact, authority, 'destination')).rejects.toMatchObject({ code: 'invalid' });
  expect(await fsp.readdir(folder)).toEqual([]);
});

// #5357: the Downloads default may itself be a link. Directory junctions need no privilege on Windows.
const linkFolder = (to: string, link: string) => fsp.symlink(to, link, process.platform === 'win32' ? 'junction' : 'dir');
/** File links need a privilege on some Windows hosts; skip the case only there. */
const linkFile = async (to: string, link: string, skip: () => void) => {
  try { await fsp.symlink(to, link, 'file'); }
  catch (error) { if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') skip(); throw error; }
};
const digest = async (name: string) => createHash('sha256').update(await fsp.readFile(name)).digest('hex');

it('saves unattended into the real folder behind a linked Downloads folder', async () => {
  const downloads = path.join(root, 'Downloads'); await linkFolder(folder, downloads);
  const result = await save(await unattendedArtifactDestination(artifact, authority, downloads));
  expect(result).toMatchObject({ savedAs: 'sample.zip', cleanupFailed: false, receipt: { disposition: 'created' } });
  expect(await digest(target())).toBe(artifact.manifest.file.sha256);
  expect(await fsp.readdir(folder)).toEqual(['sample.zip']); expect(fs.lstatSync(downloads).isSymbolicLink()).toBe(true);
});
it('keeps the folder resolved at review when the Downloads link is repointed before publication', async () => {
  const downloads = path.join(root, 'Downloads'), other = path.join(root, 'other'); await fsp.mkdir(other); await linkFolder(folder, downloads);
  const destination = await unattendedArtifactDestination(artifact, authority, downloads);
  await save(destination, async () => { await fsp.unlink(downloads); await linkFolder(other, downloads); });
  expect(await fsp.readdir(folder)).toEqual(['sample.zip']); expect(await fsp.readdir(other)).toEqual([]);
});
it('refuses publication when the folder behind a linked Downloads folder is replaced', async () => {
  const downloads = path.join(root, 'Downloads'), other = path.join(root, 'other'), moved = path.join(root, 'moved');
  await fsp.mkdir(other); await linkFolder(folder, downloads);
  const destination = await unattendedArtifactDestination(artifact, authority, downloads);
  await expect(save(destination, async () => { await fsp.rename(folder, moved); await linkFolder(other, folder); })).rejects.toMatchObject({ code: 'changed', cleanupFailed: true });
  expect(await fsp.readdir(other)).toEqual([]); expect(fs.existsSync(path.join(moved, 'sample.zip'))).toBe(false);
});
it('never follows or replaces a linked file inside a linked Downloads folder', async context => {
  const downloads = path.join(root, 'Downloads'), outside = path.join(root, 'outside'), missing = path.join(root, 'missing');
  await fsp.writeFile(outside, 'private'); await linkFolder(folder, downloads);
  await linkFile(outside, target(), () => context.skip()); await linkFile(missing, path.join(folder, 'sample (1).zip'), () => context.skip());
  const result = await save(await unattendedArtifactDestination(artifact, authority, downloads));
  expect(result.savedAs).toBe('sample (2).zip');
  expect(await fsp.readFile(outside, 'utf8')).toBe('private'); expect(fs.existsSync(missing)).toBe(false);
  expect(fs.lstatSync(target()).isSymbolicLink()).toBe(true); expect(fs.lstatSync(path.join(folder, 'sample (1).zip')).isSymbolicLink()).toBe(true);
});
it('refuses a missing Downloads folder, or a link to one', async () => {
  const missing = path.join(root, 'missing'), downloads = path.join(root, 'Downloads');
  await expect(unattendedArtifactDestination(artifact, authority, missing)).rejects.toMatchObject({ code: 'ENOENT' });
  await linkFolder(missing, downloads);
  await expect(unattendedArtifactDestination(artifact, authority, downloads)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(fs.existsSync(missing)).toBe(false);
});
it('refuses a Downloads path that is a file', async () => {
  await expect(unattendedArtifactDestination(artifact, authority, source)).rejects.toMatchObject({ code: 'unsafe_entry' });
});
it('refuses a Downloads link that resolves to a file', async context => {
  const downloads = path.join(root, 'Downloads'); await linkFile(source, downloads, () => context.skip());
  await expect(unattendedArtifactDestination(artifact, authority, downloads)).rejects.toMatchObject({ code: 'unsafe_entry' });
});
it('still refuses a linked folder chosen on the desktop', async () => {
  const link = path.join(root, 'linked'); await linkFolder(folder, link);
  await expect(reviewArtifactDestination(artifact, authority, { ...prompts(), chooseFolder: async () => link })).rejects.toMatchObject({ code: 'unsafe_entry' });
  expect(await fsp.readdir(folder)).toEqual([]);
});
