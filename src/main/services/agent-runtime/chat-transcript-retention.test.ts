import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { gunzipSync } from 'zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../../test/temp-dir';

const m = vi.hoisted(() => ({ root: '', running: new Set<string>(), corrupt: false }));
vi.mock('electron', () => ({ app: { getPath: () => m.root } }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../agent-registry', () => ({ agentRegistry: { get: (id: string) => (m.running.has(id) ? {} : undefined) } }));
vi.mock('zlib', async (original) => {
  const real = await original<typeof import('zlib')>();
  return { ...real, createGunzip: () => {
    if (m.corrupt) throw new Error('bad gzip');
    return real.createGunzip();
  } };
});

import { chatTranscriptRoot, readChatTranscript, resetTranscriptCache, transcriptPath } from './chat-transcript';
import { chatArchiveRoot, COMPRESS_AFTER_MS, DELETE_AFTER_MS, retainArchivedChats } from './chat-transcript-retention';

const NOW = Date.parse('2027-06-01T00:00:00.000Z');
const DAY = 24 * 60 * 60_000;
const HELPER = 'durable_1_helper';
const OTHER = 'durable_2_other';
const folder = (id: string) => path.join(chatTranscriptRoot(), id);
const text = (id: string) => `{"agent":"${id}"}\n`.repeat(500);

/** A chat with a session, its index, an image and a legacy log, last changed `age` before now. */
function seed(id: string, age = 40 * DAY): void {
  fs.mkdirSync(path.join(folder(id), 'media'), { recursive: true });
  const files: Array<[string, string | Buffer]> = [
    [path.join(folder(id), 's1.jsonl'), text(id)], [path.join(folder(id), 'index.json'), '{}'],
    [path.join(folder(id), 'media', 'a.png'), Buffer.from([0, 255, 1, 254])], [transcriptPath(id), 'legacy\n'],
  ];
  for (const [file, body] of files) {
    fs.writeFileSync(file, body);
    fs.utimesSync(file, new Date(NOW - age), new Date(NOW - age));
  }
}
const present = (id: string) => [fs.existsSync(folder(id)), fs.existsSync(transcriptPath(id)), fs.existsSync(path.join(chatArchiveRoot(), id))];
const run = (ages: Record<string, number>) => retainArchivedChats(new Map(Object.entries(ages).map(([id, age]) => [id, NOW - age])), NOW, 0);
const unpacked = (id: string, name: string) => gunzipSync(fs.readFileSync(path.join(chatArchiveRoot(), id, `${name}.gz`)));

beforeEach(() => {
  m.root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'chat-retention-')));
  m.running.clear();
  m.corrupt = false;
});
afterEach(() => {
  resetTranscriptCache();
  removeTestTempDirSync(m.root);
});

describe('the chats of archived helpers', () => {
  it('are compressed 30 days after the helper was deleted, every file whole, and no other agent’s', async () => {
    seed(HELPER);
    seed(OTHER);
    expect(await run({ [HELPER]: COMPRESS_AFTER_MS })).toMatchObject({ compressed: 1, deleted: 0, failed: 0 });
    expect(present(HELPER)).toEqual([false, false, true]);
    expect(unpacked(HELPER, 's1.jsonl').toString()).toBe(text(HELPER));
    expect([...unpacked(HELPER, path.join('media', 'a.png'))]).toEqual([0, 255, 1, 254]);
    expect(unpacked(HELPER, 'legacy-log.jsonl').toString()).toBe('legacy\n');
    expect(fs.readdirSync(path.join(chatArchiveRoot(), HELPER)).sort()).toEqual(['index.json.gz', 'legacy-log.jsonl.gz', 'media', 's1.jsonl.gz']);
    expect(fs.readdirSync(chatArchiveRoot())).toEqual([HELPER]);
    expect(present(OTHER)).toEqual([true, true, false]);
    // Nothing is left to do.
    expect(await run({ [HELPER]: COMPRESS_AFTER_MS })).toMatchObject({ compressed: 0, deleted: 0, failed: 0 });
    expect(present(HELPER)).toEqual([false, false, true]);
  });

  it('are left alone before that, with a file changed within 30 days, or without a usable date', async () => {
    seed(HELPER);
    seed(OTHER, 40 * DAY);
    fs.utimesSync(path.join(folder(OTHER), 'index.json'), new Date(NOW - 29 * DAY), new Date(NOW - 29 * DAY));
    seed('durable_3_undated');
    expect(await run({ [HELPER]: COMPRESS_AFTER_MS - 1, [OTHER]: 200 * DAY, durable_3_undated: NaN })).toMatchObject({ compressed: 0, deleted: 0, failed: 0 });
    for (const id of [HELPER, OTHER, 'durable_3_undated']) expect(present(id)).toEqual([true, true, false]);
  });

  it('are deleted 90 days after, compressed before or not', async () => {
    seed(HELPER);
    seed(OTHER, 100 * DAY);
    await run({ [HELPER]: 40 * DAY });
    expect(await run({ [HELPER]: DELETE_AFTER_MS - 1, [OTHER]: DELETE_AFTER_MS })).toMatchObject({ deleted: 1 });
    expect(present(HELPER)).toEqual([false, false, true]);
    expect(present(OTHER)).toEqual([false, false, false]);
    expect(await run({ [HELPER]: DELETE_AFTER_MS })).toMatchObject({ deleted: 1 });
    expect(present(HELPER)).toEqual([false, false, false]);
  });

  it('are left alone while the agent runs, once this run has read them, and for anything that isn’t a helper’s name', async () => {
    for (const id of [HELPER, OTHER, 'quick_4_run', 'notes']) seed(id, 100 * DAY);
    m.running.add(HELPER);
    await readChatTranscript(OTHER, { sessionId: 's1' });
    expect(await run({ [HELPER]: 100 * DAY, [OTHER]: 100 * DAY, quick_4_run: 100 * DAY, notes: 100 * DAY, '..': 100 * DAY })).toMatchObject({ compressed: 0, deleted: 0 });
    for (const id of [HELPER, OTHER, 'quick_4_run', 'notes']) expect(fs.existsSync(folder(id))).toBe(true);
  });

  it('stay as they are when the compressed copy can’t be read back, and go the next time', async () => {
    seed(HELPER);
    seed(OTHER);
    m.corrupt = true;
    expect(await run({ [HELPER]: 40 * DAY, [OTHER]: 40 * DAY })).toMatchObject({ compressed: 0, failed: 2 });
    expect(present(HELPER)).toEqual([true, true, false]);
    expect(fs.readFileSync(path.join(folder(HELPER), 's1.jsonl'), 'utf-8')).toBe(text(HELPER));
    m.corrupt = false;
    expect(await run({ [HELPER]: 40 * DAY, [OTHER]: 40 * DAY })).toMatchObject({ compressed: 2, failed: 0 });
    expect(fs.readdirSync(chatArchiveRoot()).sort()).toEqual([HELPER, OTHER]);
  });

  it('are compressed again over what a run that was cut short left', async () => {
    seed(HELPER);
    for (const name of [HELPER, `${HELPER}.partial`]) {
      fs.mkdirSync(path.join(chatArchiveRoot(), name), { recursive: true });
      fs.writeFileSync(path.join(chatArchiveRoot(), name, 's1.jsonl.gz'), 'half');
    }
    expect(await run({ [HELPER]: 40 * DAY })).toMatchObject({ compressed: 1 });
    expect(unpacked(HELPER, 's1.jsonl').toString()).toBe(text(HELPER));
    expect(fs.readdirSync(chatArchiveRoot())).toEqual([HELPER]);
  });

  it('are left alone when the folder is a link or holds one', async () => {
    seed(OTHER);
    seed(HELPER);
    const outside = path.join(m.root, 'outside');
    fs.renameSync(folder(OTHER), outside);
    // A junction needs no privilege on Windows.
    fs.symlinkSync(outside, folder(OTHER), 'junction');
    fs.symlinkSync(outside, path.join(folder(HELPER), 'linked'), 'junction');
    expect(await run({ [HELPER]: 100 * DAY, [OTHER]: 100 * DAY })).toMatchObject({ compressed: 0, deleted: 0, failed: 0 });
    expect(fs.existsSync(path.join(outside, 's1.jsonl'))).toBe(true);
    expect(present(HELPER)).toEqual([true, true, false]);
  });
});
