import { removeTestTempDir } from '../../../test/temp-dir';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { SEEN_TTL_MS } from './annex-control';
import { TERMINAL_FILE_DROP_LIMITS as LIMIT } from '../../shared/terminal-file-drop';
import { createTerminalDropHost } from './annex-terminal-file-drops';

let parent: string, root: string;
beforeEach(async () => { parent = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'terminal-drop-ready-'))); root = path.join(parent, 'terminal-file-drops'); });
afterEach(async () => { vi.restoreAllMocks(); await removeTestTempDir(parent); });

const aged = async (target: string, ageMs: number) => { const t = new Date(Date.now() - ageMs); await fsp.utimes(target, t, t); };
async function orphan(family: 'staging' | 'retained', ageMs: number, withFile: boolean): Promise<string> {
  const dir = path.join(root, family, randomUUID());
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  if (withFile) await fsp.writeFile(path.join(dir, 'file-1.txt'), 'crash leftover', { mode: 0o600 });
  await aged(dir, ageMs);
  return dir;
}
const exists = (p: string) => fsp.stat(p).then(() => true, () => false);

it('reclaims crash-orphaned staging and retained entries past their expiry, from a fresh host with no Annex', async () => {
  for (const family of ['staging', 'retained']) await fsp.mkdir(path.join(root, family), { recursive: true, mode: 0o700 });
  const expired = [await orphan('staging', SEEN_TTL_MS + 60_000, true), await orphan('staging', SEEN_TTL_MS + 60_000, false),
    await orphan('retained', LIMIT.retainedMs + 60_000, true), await orphan('retained', LIMIT.retainedMs + 60_000, false)];
  // Empty, not with files: a young interrupted entry with files and no manifest makes the store's sweep refuse, by design.
  const recent = [await orphan('staging', 1_000, false), await orphan('retained', 1_000, false)];
  const host = createTerminalDropHost(root, 'posix', SEEN_TTL_MS);
  try {
    await host.startExisting();
    for (const dir of expired) expect(await exists(dir)).toBe(false);
    // Bounded: nothing inside its window is touched.
    for (const dir of recent) expect(await exists(dir)).toBe(true);
  } finally { host.dispose(); }
});

it('does nothing, and creates nothing, when the storage directory does not exist yet', async () => {
  const host = createTerminalDropHost(root, 'posix', SEEN_TTL_MS);
  try { await host.startExisting(); expect(await exists(root)).toBe(false); } finally { host.dispose(); }
});

it('is run from the app-ready handler, before the first window, and not only when Annex starts', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'index.ts'), 'utf8');
  const ready = source.indexOf("app.on('ready'");
  const reclaim = source.indexOf('annexServer.reclaimTerminalDropStorage();', ready);
  const firstWindow = source.indexOf('createWindow();', ready);
  expect(ready).toBeGreaterThan(-1);
  expect(reclaim).toBeGreaterThan(ready);
  expect(firstWindow).toBeGreaterThan(reclaim);
});

it('annex-server runs the same reclaim from startServer, so Annex start still cleans up', () => {
  const source = fs.readFileSync(path.join(__dirname, 'annex-server.ts'), 'utf8');
  const start = source.indexOf('function startServer(');
  expect(start).toBeGreaterThan(-1);
  expect(source.indexOf('reclaimTerminalDropStorage();', start)).toBeGreaterThan(start);
  expect(source).toContain('export function reclaimTerminalDropStorage');
});
