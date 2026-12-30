import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import type { DurableAgentConfig, WorktreeStatus } from '../../shared/types';

type Review = Awaited<ReturnType<typeof import('./agent-folder-review').reviewPlainAgentFolder>>;

const hooks = vi.hoisted(() => ({
  baseDir: '',
  afterReview: null as null | ((review: unknown) => void),
  lstat: null as null | ((file: string) => Error | undefined),
}));

vi.mock('./base-dir', () => ({ getBaseDirPath: () => hooks.baseDir }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./clubhouse-delivered-files', async original => ({
  ...await original<typeof import('./clubhouse-delivered-files')>(),
  readDeliveredFiles: vi.fn(async () => new Map()),
}));
vi.mock('./agent-folder-review', async original => {
  const actual = await original<typeof import('./agent-folder-review')>();
  return {
    ...actual,
    reviewPlainAgentFolder: async (folder: string) => {
      const review = await actual.reviewPlainAgentFolder(folder);
      hooks.afterReview?.(review);
      return review;
    },
  };
});
vi.mock('node:fs/promises', async original => {
  const actual = await original<typeof import('node:fs/promises')>();
  return {
    ...actual,
    lstat: async (...args: Parameters<typeof actual.lstat>) => {
      const failure = hooks.lstat?.(String(args[0]));
      if (failure) throw failure;
      return actual.lstat(...args);
    },
  };
});

import { readDeliveredFiles, sha256 } from './clubhouse-delivered-files';
import { deleteReviewFingerprint } from './delete-review-state';

const posixIt = it.skipIf(process.platform === 'win32');
const work: WorktreeStatus = { isValid: true, plainFolder: true, branch: '', uncommittedFiles: [], unpushedCommits: [], hasRemote: false };
const refusal = 'The agent folder could not be verified, or changed during the check. Review it again or choose Leave files.';
const past = new Date('2020-01-01T00:00:00.000Z');

let root = '';
let project = '';
let folder = '';
let config: DurableAgentConfig;
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const fingerprint = () => deleteReviewFingerprint(config, work);
const inFolder = (...parts: string[]) => path.join(folder, ...parts);

function deliver(contents: string) {
  vi.mocked(readDeliveredFiles).mockResolvedValue(new Map([['AGENTS.md', { kind: 'exact', sha256: sha256(contents) }]]));
}

function writeDelivery(contents: string) {
  fs.writeFileSync(inFolder('AGENTS.md'), contents);
  fs.utimesSync(inFolder('AGENTS.md'), past, past);
  deliver(contents);
}

/** The refusal is exact: no folder name, native error or private path comes with it. */
async function expectRefused() {
  const error = await fingerprint().then(() => undefined, (reason: Error) => reason);
  expect(error?.message).toBe(refusal);
  expect(error?.cause).toBeUndefined();
}

beforeEach(() => {
  vi.mocked(readDeliveredFiles).mockResolvedValue(new Map());
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'delete-review-plain-')));
  hooks.baseDir = path.join(root, 'profile');
  project = path.join(root, 'project');
  folder = path.join(project, '.clubhouse', 'agents', 'one');
  fs.mkdirSync(folder, { recursive: true });
  config = { id: 'one', name: 'One', createdAt: 'original', color: 'blue', worktreePath: folder };
});

afterEach(() => {
  hooks.afterReview = null;
  hooks.lstat = null;
  removeTestTempDirSync(root);
});

describe('deleteReviewFingerprint for a clean plain folder', () => {
  it('is stable without any Git repository around the folder', async () => {
    expect(() => git(folder, 'rev-parse', 'HEAD')).toThrow();
    fs.mkdirSync(inFolder('empty', 'child'), { recursive: true });
    writeDelivery('delivered');
    const first = await fingerprint();
    expect(first).toMatch(/^[a-f0-9]{64}$/);
    expect(await fingerprint()).toBe(first);
  });

  it('takes nothing from an enclosing repository', async () => {
    git(project, 'init', '-b', 'main');
    const commit = () => git(project, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'next');
    commit();
    const first = await fingerprint();
    commit();
    expect(await fingerprint()).toBe(first);
  });

  it.each(['empty', 'delivered'])('tells an identical looking replacement of an %s folder from the reviewed one, inside a repository', async (contents) => {
    git(project, 'init', '-b', 'main');
    git(project, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'initial');
    if (contents === 'delivered') writeDelivery('delivered');
    const first = await fingerprint();
    // The original stays alive, so its identity cannot be handed to the replacement.
    fs.renameSync(folder, path.join(root, 'original'));
    fs.mkdirSync(folder);
    if (contents === 'delivered') writeDelivery('delivered');
    expect(await fingerprint()).not.toBe(first);
  });

  it('detects a replaced nested empty folder', async () => {
    fs.mkdirSync(inFolder('outer', 'inner'), { recursive: true });
    const first = await fingerprint();
    fs.renameSync(inFolder('outer', 'inner'), path.join(root, 'original'));
    fs.mkdirSync(inFolder('outer', 'inner'));
    expect(await fingerprint()).not.toBe(first);
  });

  it('detects a new delivery of the same size and modification time, and the same bytes in a new file', async () => {
    writeDelivery('delivery-1');
    const first = await fingerprint();
    writeDelivery('delivery-2');
    const second = await fingerprint();
    expect(second).not.toBe(first);
    fs.renameSync(inFolder('AGENTS.md'), path.join(root, 'original'));
    writeDelivery('delivery-2');
    expect(await fingerprint()).not.toBe(second);
  });

  posixIt('detects a mode change on a delivery', async () => {
    writeDelivery('delivered');
    fs.chmodSync(inFolder('AGENTS.md'), 0o644);
    const first = await fingerprint();
    fs.chmodSync(inFolder('AGENTS.md'), 0o600);
    expect(await fingerprint()).not.toBe(first);
  });

  posixIt('pins exact names that are displayed alike', async () => {
    const long = 'n'.repeat(100);
    for (const [before, after] of [['mark-\u0001', 'mark-\u0002'], [`${long}a`, `${long}b`]]) {
      fs.mkdirSync(inFolder(before));
      const first = await fingerprint();
      fs.renameSync(inFolder(before), inFolder(after));
      expect(await fingerprint()).not.toBe(first);
      fs.mkdirSync(inFolder(before));
      expect(await fingerprint()).toMatch(/^[a-f0-9]{64}$/);
    }
  });

  it.each([
    ['an edited delivery', () => { writeDelivery('delivered'); fs.writeFileSync(inFolder('AGENTS.md'), 'edited'); }],
    ['a user file', () => fs.writeFileSync(inFolder('private-notes'), 'contents')],
    ['Git metadata', () => fs.mkdirSync(inFolder('nested', '.git'), { recursive: true })],
    ['a missing folder', () => fs.rmdirSync(folder)],
  ])('refuses %s found since the clean status', async (_label, change) => {
    change();
    await expectRefused();
  });

  posixIt('refuses a symbolic link inside the folder or in place of it', async () => {
    fs.symlinkSync(root, inFolder('link'), 'dir');
    await expectRefused();
    fs.unlinkSync(inFolder('link'));
    fs.renameSync(folder, path.join(root, 'original'));
    fs.symlinkSync(path.join(root, 'original'), folder, 'dir');
    await expectRefused();
  });

  it.each([
    ['an incomplete review', (review: Review) => { review.complete = false; }],
    ['names that decode alike', (review: Review) => { review.entries.push(review.entries[0]); }],
    ['an item added to the folder', () => fs.writeFileSync(inFolder('late'), 'late')],
    ['an item added to a nested folder', () => fs.writeFileSync(inFolder('nested', 'late'), 'late')],
    ['a changed delivery', () => fs.writeFileSync(inFolder('AGENTS.md'), 'changed after the walk')],
    ['a replaced folder', () => { fs.renameSync(folder, path.join(root, 'original')); fs.mkdirSync(folder); }],
  ])('refuses %s during the check', async (_label, change: (review: Review) => void) => {
    fs.mkdirSync(inFolder('nested'));
    writeDelivery('delivered');
    // A later write is then visible even where the filesystem clock is coarse.
    fs.utimesSync(inFolder('nested'), past, past);
    fs.utimesSync(folder, past, past);
    await expect(fingerprint()).resolves.toMatch(/^[a-f0-9]{64}$/);
    hooks.afterReview = (review) => change(review as Review);
    await expectRefused();
  });

  it.each(['during the walk', 'after the walk'])('refuses an access failure %s without repeating the native error', async (moment) => {
    fs.mkdirSync(inFolder('private-folder'));
    const deny = () => {
      hooks.lstat = (file) => file === inFolder('private-folder')
        ? Object.assign(new Error(`EACCES: permission denied, lstat '${file}'`), { code: 'EACCES', path: file })
        : undefined;
    };
    if (moment === 'during the walk') deny();
    else hooks.afterReview = deny;
    await expectRefused();
  });

  it('still fingerprints an unverified folder whose files are being left', async () => {
    fs.writeFileSync(inFolder('private-notes'), 'contents');
    const unverified = { ...work, checkError: 'The agent folder contains items that would be lost.' };
    await expect(deleteReviewFingerprint(config, unverified)).resolves.toMatch(/^[a-f0-9]{64}$/);
  });
});
