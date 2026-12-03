import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { afterEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ root: '', afterRead: undefined as undefined | ((directory: string) => Promise<void>) }));
vi.mock('electron', () => ({ app: { getPath: () => state.root } }));
vi.mock('../../log-service', () => ({ appLog: vi.fn() }));
vi.mock('fs/promises', async (original) => {
  const actual = await original<typeof import('fs/promises')>();
  return {
    ...actual,
    readdir: async (...args: Parameters<typeof actual.readdir>) => {
      const entries = await actual.readdir(...args);
      await state.afterRead?.(String(args[0]));
      return entries;
    },
  };
});
import { cleanupMessageFiles, messageFileStoreRoot, storeMessageFile, MESSAGE_FILE_RETENTION_MS } from './message-file-store';

afterEach(async () => {
  state.afterRead = undefined;
  vi.restoreAllMocks();
  if (state.root) await fs.rm(state.root, { recursive: true, force: true });
});

async function fixture() {
  state.root = await fs.mkdtemp(path.join(os.tmpdir(), 'delivery-containment-'));
  const outside = path.join(state.root, 'outside');
  const delivery = `clubhouse-a2a-${Date.now() - MESSAGE_FILE_RETENTION_MS - 1000}-outside`;
  await fs.mkdir(path.join(outside, delivery), { recursive: true });
  const victim = path.join(outside, delivery, 'deadbeef.md');
  await fs.writeFile(victim, 'must survive');
  return { outside, delivery, victim, root: messageFileStoreRoot() };
}

it('never deletes outside files when the store root is a directory symlink or junction', async () => {
  const { outside, victim, root } = await fixture();
  await fs.symlink(outside, root, process.platform === 'win32' ? 'junction' : 'dir');
  await cleanupMessageFiles().catch(() => {}); // Refusing the unsafe root is also acceptable.
  expect(await fs.readFile(victim, 'utf8')).toBe('must survive');
});

it('never follows a delivery directory replaced after the root directory listing', async () => {
  const { outside, delivery, victim, root } = await fixture();
  const directory = path.join(root, delivery);
  await fs.mkdir(directory, { recursive: true });
  state.afterRead = async (read) => {
    if (read !== root) return;
    state.afterRead = undefined;
    await fs.rmdir(directory);
    await fs.symlink(path.join(outside, delivery), directory, process.platform === 'win32' ? 'junction' : 'dir');
  };
  await cleanupMessageFiles().catch(() => {});
  expect(await fs.readFile(victim, 'utf8')).toBe('must survive');
});

it('ignores a delivery-directory symlink already present at enumeration', async () => {
  const { outside, delivery, victim, root } = await fixture();
  await fs.mkdir(root);
  await fs.symlink(path.join(outside, delivery), path.join(root, delivery), process.platform === 'win32' ? 'junction' : 'dir');
  await cleanupMessageFiles();
  expect(await fs.readFile(victim, 'utf8')).toBe('must survive');
});

it('creates private files and directories and serializes concurrent writes', async () => {
  state.root = await fs.mkdtemp(path.join(os.tmpdir(), 'delivery-containment-'));
  const files = await Promise.all(['first', 'second', 'third'].map(storeMessageFile));
  expect(await Promise.all(files.map((file) => fs.readFile(file, 'utf8')))).toEqual(['first', 'second', 'third']);
  if (process.platform !== 'win32') {
    expect((await fs.stat(messageFileStoreRoot())).mode & 0o777).toBe(0o700);
    for (const file of files) {
      expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
      expect((await fs.stat(path.dirname(file))).mode & 0o777).toBe(0o700);
    }
  }
});

it('leaves legacy timestamp-free temporary deliveries and unrelated files alone', async () => {
  state.root = await fs.mkdtemp(path.join(os.tmpdir(), 'delivery-containment-'));
  const root = messageFileStoreRoot();
  const legacy = path.join(root, 'clubhouse-a2a-legacy');
  await fs.mkdir(legacy, { recursive: true });
  await fs.writeFile(path.join(legacy, 'deadbeef.md'), 'legacy');
  await fs.writeFile(path.join(root, 'ordinary.md'), 'unrelated');
  await cleanupMessageFiles(root, Date.now() + MESSAGE_FILE_RETENTION_MS * 2);
  expect(await fs.readFile(path.join(legacy, 'deadbeef.md'), 'utf8')).toBe('legacy');
  expect(await fs.readFile(path.join(root, 'ordinary.md'), 'utf8')).toBe('unrelated');
});

it('refuses writes through a linked store root', async () => {
  const { outside, root } = await fixture();
  await fs.symlink(outside, root, process.platform === 'win32' ? 'junction' : 'dir');
  await expect(storeMessageFile('private')).rejects.toThrow();
  expect((await fs.readdir(outside)).length).toBe(1);
});
