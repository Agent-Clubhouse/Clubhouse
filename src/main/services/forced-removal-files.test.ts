/** Disposable synthetic files under the OS temp folder. No Git process and no real agent storage. */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDir } from '../../../test/temp-dir';
import { FolderInspectionRefusal } from './agent-errors';
import { WORKTREE_CHANGED } from './agent-folder-review';
import { captureForcedRemovalFiles } from './forced-removal-files';

const OLD = new Date('2000-01-01T00:00:00Z');
const LIMIT = 64 * 1024 * 1024;
const LISTED = ['tracked.txt', 'src/deep/file.ts', 'loose'];

let base: string;
let root: string;
let admin: string;
let index: string;

const at = (name: string) => path.join(root, ...name.split('/'));
function write(name: string, content = 'before'): void {
  fs.mkdirSync(path.dirname(at(name)), { recursive: true });
  fs.writeFileSync(at(name), content);
}
/** Coarse file clocks can repeat a time, so fixtures start visibly old. */
function age(target = base): void {
  const info = fs.lstatSync(target);
  if (info.isSymbolicLink()) return;
  if (info.isDirectory()) for (const name of fs.readdirSync(target)) age(path.join(target, name));
  fs.utimesSync(target, OLD, OLD);
}
const capture = (paths: readonly string[] = LISTED, cwd = root) => captureForcedRemovalFiles(cwd, index, paths);
function refused(action: () => void): void {
  let thrown: unknown;
  try { action(); } catch (error) { thrown = error; }
  expect(thrown).toBeInstanceOf(FolderInspectionRefusal);
  expect((thrown as Error).message).toBe(WORKTREE_CHANGED);
  expect((thrown as Error).cause).toBeUndefined();
}
async function refusedCapture(pending: Promise<unknown>): Promise<void> {
  const error = await pending.then(() => undefined, (thrown: unknown) => thrown);
  expect(error).toBeInstanceOf(FolderInspectionRefusal);
  expect((error as Error).message).toBe(WORKTREE_CHANGED);
  expect((error as Error).cause).toBeUndefined();
}

beforeEach(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-forced-removal-')));
  root = path.join(base, 'checkout');
  admin = path.join(base, 'admin');
  index = path.join(admin, 'index');
  fs.mkdirSync(admin);
  fs.writeFileSync(index, 'staged-one');
  write('tracked.txt');
  write('src/deep/file.ts');
  write('loose/item');
  fs.mkdirSync(at('loose/empty'));
  age();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await removeTestTempDir(base);
});

describe('forced removal file witness', () => {
  it('holds an unchanged checkout across repeated assertions without writing to it', async () => {
    const witness = await capture([...LISTED, 'never/created']);
    witness.sampled('tracked.txt', Buffer.from('before'));
    witness.sampled('tracked.txt', Buffer.from('before'));
    witness.sampled('never/created', null);
    witness.assertCurrent();
    witness.assertCurrent();
    expect(fs.readdirSync(root).sort()).toEqual(['loose', 'src', 'tracked.txt']);
    expect(fs.readdirSync(admin)).toEqual(['index']);
  });

  it('accepts an alias for the selected root and refuses once it leads elsewhere', async () => {
    const alias = path.join(base, 'alias');
    fs.symlinkSync(root, alias, 'junction');
    const witness = await capture(LISTED, alias);
    witness.assertCurrent();
    fs.mkdirSync(path.join(base, 'other'));
    fs.unlinkSync(alias);
    fs.symlinkSync(path.join(base, 'other'), alias, 'junction');
    refused(() => witness.assertCurrent());
  });

  it.each<[string, () => void]>([
    ['a same-length edit', () => fs.writeFileSync(at('tracked.txt'), 'edited')],
    ['a deleted file', () => fs.unlinkSync(at('src/deep/file.ts'))],
    ['a replaced file', () => { fs.writeFileSync(at('next'), 'before'); fs.renameSync(at('next'), at('tracked.txt')); }],
    ['an added hard link', () => fs.linkSync(at('tracked.txt'), path.join(base, 'second'))],
    ['a new path at the root', () => write('added')],
    ['a new path beside a listed file', () => write('src/deep/added')],
    ['a new path in a listed directory', () => write('loose/added')],
    ['a new path in an empty folder of a listed directory', () => write('loose/empty/added')],
    ['an edit under a listed directory', () => fs.writeFileSync(at('loose/item'), 'edited')],
    ['a replaced ancestor', () => { fs.renameSync(at('src'), path.join(base, 'moved')); write('src/deep/file.ts'); }],
    ['a replaced root', () => { fs.renameSync(root, path.join(base, 'moved')); write('tracked.txt'); }],
    ['a same-length index edit', () => fs.writeFileSync(index, 'staged-two')],
    ['a replaced index', () => { fs.writeFileSync(`${index}.next`, 'staged-one'); fs.renameSync(`${index}.next`, index); }],
    ['a removed index', () => fs.unlinkSync(index)],
    ['a new index lock', () => fs.writeFileSync(`${index}.lock`, '')],
  ])('refuses %s', async (_name, change) => {
    const witness = await capture();
    witness.assertCurrent();
    change();
    refused(() => witness.assertCurrent());
  });

  it('proves a missing parent absent and refuses once it appears', async () => {
    const witness = await capture(['gone/deep/file']);
    witness.sampled('gone/deep/file', null);
    witness.assertCurrent();
    fs.mkdirSync(at('gone'));
    refused(() => witness.assertCurrent());
  });

  it('refuses an absent leaf that is created later', async () => {
    const witness = await capture(['src/deep/later']);
    write('src/deep/later');
    refused(() => witness.assertCurrent());
  });

  it('holds a leaf link without following it', async () => {
    const outside = path.join(base, 'outside');
    fs.writeFileSync(outside, 'first');
    fs.symlinkSync(outside, at('link'), 'file');
    const witness = await capture(['link']);
    witness.sampled('link', fs.readlinkSync(at('link')));
    fs.writeFileSync(outside, 'second, and longer');
    witness.assertCurrent();
    fs.unlinkSync(at('link'));
    fs.symlinkSync(path.join(base, 'elsewhere'), at('link'), 'file');
    refused(() => witness.assertCurrent());
  });

  it('refuses a listed name reached through a link, at capture and afterwards', async () => {
    const witness = await capture(['src/deep/file.ts']);
    fs.renameSync(at('src'), path.join(base, 'moved'));
    fs.symlinkSync(path.join(base, 'moved'), at('src'), 'junction');
    refused(() => witness.assertCurrent());
    await refusedCapture(capture(['src/deep/file.ts']));
  });

  it('refuses a file where a parent directory was listed', async () => {
    await refusedCapture(capture(['tracked.txt/child']));
  });

  it.each(['', '.', '..', '/tracked.txt', 'src/', 'src//deep', 'src/../tracked.txt', './tracked.txt', 'src\\deep', 'a\0b',
    'bad\uFFFDname', 'bad\uD800name', '.git', 'src/.GIT/config', 'a'.repeat(4097)])('refuses the malformed name %j', async name => {
    await refusedCapture(capture([name]));
  });

  it.skipIf(process.platform === 'win32')('refuses something that is not a file, listed or inside a listed directory', async () => {
    execFileSync('mkfifo', [at('loose/empty/pipe')]);
    await refusedCapture(capture(['loose/empty/pipe']));
    await refusedCapture(capture(['loose']));
  });

  it('refuses a missing, linked or locked index and relative inputs', async () => {
    fs.writeFileSync(`${index}.lock`, '');
    await refusedCapture(capture());
    fs.unlinkSync(`${index}.lock`);
    fs.renameSync(index, `${index}.real`);
    await refusedCapture(capture());
    fs.symlinkSync(`${index}.real`, index, 'file');
    await refusedCapture(capture());
    await refusedCapture(captureForcedRemovalFiles('checkout', index, []));
    await refusedCapture(captureForcedRemovalFiles(root, 'index', []));
  });

  it.each<[string, string, Buffer | string | null]>([
    ['an unlisted name', 'unlisted', Buffer.from('before')],
    ['an unlisted missing name', 'unlisted', null],
    ['a present file reported missing', 'tracked.txt', null],
    ['a file reported as a link', 'tracked.txt', 'target'],
    ['another size', 'tracked.txt', Buffer.from('longer than before')],
    ['directory contents', 'loose', Buffer.from('before')],
  ])('refuses a sample of %s, and stays refused', async (_name, relative, content) => {
    const witness = await capture();
    refused(() => witness.sampled(relative, content));
    refused(() => witness.assertCurrent());
    refused(() => witness.sampled('tracked.txt', Buffer.from('before')));
  });

  it('refuses a sampled file edited at the same length with its modification time restored', async () => {
    const witness = await capture();
    witness.sampled('tracked.txt', Buffer.from('before'));
    witness.assertCurrent();
    fs.writeFileSync(at('tracked.txt'), 'edited');
    fs.utimesSync(at('tracked.txt'), OLD, OLD);
    refused(() => witness.assertCurrent());
  });

  it('rechecks sampled bytes even when every file fact still matches', async () => {
    const witness = await capture();
    // As if the reader saw other bytes of the same length than the file now holds.
    witness.sampled('tracked.txt', Buffer.from('others'));
    refused(() => witness.assertCurrent());
  });

  it('refuses two different samples of one file', async () => {
    const witness = await capture();
    witness.sampled('tracked.txt', Buffer.from('before'));
    refused(() => witness.sampled('tracked.txt', Buffer.from('others')));
  });

  it('refuses more names than it can hold', async () => {
    await refusedCapture(capture(Array.from({ length: 32_769 }, () => 'tracked.txt')));
    await refusedCapture(capture(Array.from({ length: 32_768 }, (_, n) => `absent-${n}`)));
  });

  it('bounds the index and the sampled bytes together', async () => {
    write('first', '');
    write('second', '');
    fs.truncateSync(at('first'), 40 * 1024 * 1024);
    fs.truncateSync(at('second'), 40 * 1024 * 1024);
    const witness = await capture(['first', 'second']);
    const content = Buffer.alloc(40 * 1024 * 1024);
    witness.sampled('first', content);
    refused(() => witness.sampled('second', content));
    fs.truncateSync(index, LIMIT + 1);
    await refusedCapture(capture([]));
  });

  it('refuses a capture or an assertion that runs out of time', async () => {
    const witness = await capture();
    let now = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => (now += 60_000));
    refused(() => witness.assertCurrent());
    await refusedCapture(capture());
    clock.mockRestore();
  });
});
