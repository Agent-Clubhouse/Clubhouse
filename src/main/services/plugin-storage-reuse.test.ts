import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { deleteKey, readKey, writeKey } from './plugin-storage';

vi.mock('./log-service', () => ({ appLog: vi.fn() }));

// Real files: what makes a kept value safe is what the file system says about them.
let projectPath: string;
const where = () => ({ pluginId: 'notes', scope: 'project' as const, projectPath, key: 'board' });
const read = () => readKey(where(), { reuseUnchanged: true });

beforeEach(() => { projectPath = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-reuse-'))); });
afterEach(() => { fs.rmSync(projectPath, { recursive: true, force: true }); });

it('gives back the same value until the file changes', async () => {
  await writeKey({ ...where(), value: { n: 1 } });
  const first = await read();
  expect(first).toEqual({ n: 1 });
  expect(await read()).toBe(first);
  await writeKey({ ...where(), value: { n: 2 } });
  expect(await read()).toEqual({ n: 2 });
});

it('sees a write made outside the app, though the size is the same', async () => {
  await writeKey({ ...where(), value: { n: 1 } });
  await read();
  const file = path.join(projectPath, '.clubhouse', 'plugin-data', 'notes', 'kv', 'board.json');
  const replacement = `${file}.new`;
  fs.writeFileSync(replacement, fs.readFileSync(file, 'utf8').replace('1', '7'));
  fs.renameSync(replacement, file);
  expect(await read()).toEqual({ n: 7 });
});

it('reads afresh for a caller that did not ask to share, so it may change what it gets', async () => {
  await writeKey({ ...where(), value: { n: 1 } });
  const shared = await read();
  const own = await readKey(where()) as { n: number };
  expect(own).not.toBe(shared);
  own.n = 99;
  expect(await read()).toEqual({ n: 1 });
});

it('does not outlive a deleted key', async () => {
  await writeKey({ ...where(), value: { n: 1 } });
  await read();
  await deleteKey(where());
  expect(await read()).toBeUndefined();
});
