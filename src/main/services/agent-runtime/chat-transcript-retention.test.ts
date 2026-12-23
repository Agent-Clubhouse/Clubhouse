import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Transform } from 'stream';
import { gunzipSync } from 'zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../../test/temp-dir';

const m = vi.hoisted(() => ({
  root: '', running: new Set<string>(),
  /** What reading a compressed file gives instead: an error, or other bytes and none. */
  unzip: undefined as 'error' | 'other bytes' | undefined,
  /** Runs once, while a chat is being compressed. */
  meanwhile: undefined as (() => void) | undefined,
  /** A folder that can't be removed. */
  locked: undefined as string | undefined,
}));
vi.mock('fs/promises', async (original) => {
  const real = await original<typeof import('fs/promises')>();
  return { ...real, rm: async (...args: Parameters<typeof real.rm>) => {
    if (m.locked && String(args[0]).endsWith(m.locked)) throw new Error('EBUSY');
    return real.rm(...args);
  } };
});
vi.mock('electron', () => ({ app: { getPath: () => m.root } }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../agent-config', () => ({ peekDurableConfigs: vi.fn() }));
vi.mock('../project-store', () => ({ peekProjectsChecked: vi.fn() }));
vi.mock('../agent-registry', () => ({ agentRegistry: { get: (id: string) => (m.running.has(id) ? {} : undefined) } }));
vi.mock('zlib', async (original) => {
  const real = await original<typeof import('zlib')>();
  return { ...real, createGunzip: () => {
    m.meanwhile?.();
    m.meanwhile = undefined;
    if (m.unzip === 'error') throw new Error('bad gzip');
    if (!m.unzip) return real.createGunzip();
    return new Transform({ transform: (_chunk, _encoding, done) => { done(null, 'other bytes'); } });
  } };
});

import { chatTranscriptRoot, readChatTranscript, resetTranscriptCache, transcriptPath } from './chat-transcript';
import { chatArchiveRoot, COMPRESS_AFTER_MS, DELETE_AFTER_MS, retainArchivedChats } from './chat-transcript-retention';

const NOW = Date.parse('2027-06-01T00:00:00.000Z');
const DAY = 24 * 60 * 60_000;
const HELPER = 'durable_1_helper';
const OTHER = 'durable_2_other';
const project = () => path.join(m.root, 'project');
const folder = (id: string) => path.join(chatTranscriptRoot(), id);
const archive = (id: string) => path.join(chatArchiveRoot(), id);
const started = (cwd: string) => `${JSON.stringify({ type: 'session_started', data: { cwd } })}\n`;
const text = (id: string) => started(path.join(project(), '.clubhouse', 'agents', id)) + `{"agent":"${id}"}\n`.repeat(500);

/** What a folder's agents.json lists. */
function list(at: string, ids: string[]): void {
  fs.mkdirSync(path.join(at, '.clubhouse'), { recursive: true });
  fs.writeFileSync(path.join(at, '.clubhouse', 'agents.json'), JSON.stringify(ids.map((id) => ({ id }))));
}
function write(file: string, body: string | Buffer, age = 40 * DAY): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  fs.utimesSync(file, new Date(NOW - age), new Date(NOW - age));
}
/** A chat with a session, its index, an image and a legacy log, last changed `age` before now. */
function seed(id: string, age = 40 * DAY): void {
  write(path.join(folder(id), 's1.jsonl'), text(id), age);
  write(path.join(folder(id), 'index.json'), '{}', age);
  write(path.join(folder(id), 'media', 'a.png'), Buffer.from([0, 255, 1, 254]), age);
  write(transcriptPath(id), started(project()), age);
}
const FILES = ['index.json.gz', 'legacy-log.jsonl.gz', 'media', 's1.jsonl.gz'];
const present = (id: string) => [fs.existsSync(folder(id)), fs.existsSync(transcriptPath(id)), fs.existsSync(archive(id))];
const isUnlisted = vi.fn(async (_id: string) => true);
const run = (ages: Record<string, number>) => retainArchivedChats(new Map(Object.entries(ages).map(([id, age]) => [id, NOW - age])), isUnlisted, NOW, 0);
const unpacked = (id: string, name: string) => gunzipSync(fs.readFileSync(path.join(archive(id), `${name}.gz`)));
const NOTHING = { compressed: 0, deleted: 0, failed: 0 };

beforeEach(() => {
  m.root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'chat-retention-')));
  m.running.clear();
  m.unzip = undefined;
  m.meanwhile = undefined;
  m.locked = undefined;
  isUnlisted.mockReset().mockResolvedValue(true);
  list(project(), ['durable_9_lead']);
  // Where the helpers' records went. Being in there doesn't make one listed.
  write(path.join(project(), '.clubhouse', '.local', 'deleted-helpers.jsonl'),
    [HELPER, OTHER].map((id) => `${JSON.stringify({ archivedAt: '', agent: { id } })}\n`).join(''));
});
afterEach(() => {
  vi.restoreAllMocks();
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
    expect(unpacked(HELPER, 'legacy-log.jsonl').toString()).toBe(started(project()));
    expect(fs.readdirSync(archive(HELPER)).sort()).toEqual(FILES);
    expect(fs.readdirSync(chatArchiveRoot())).toEqual([HELPER]);
    expect(present(OTHER)).toEqual([true, true, false]);
    // Nothing is left to do.
    expect(await run({ [HELPER]: COMPRESS_AFTER_MS })).toMatchObject(NOTHING);
    expect(present(HELPER)).toEqual([false, false, true]);
  });

  it('are left alone before that, with a file changed within 30 days, or without a usable date', async () => {
    seed(HELPER);
    seed(OTHER);
    write(path.join(folder(OTHER), 'index.json'), '{}', 29 * DAY);
    seed('durable_3_undated');
    expect(await run({ [HELPER]: COMPRESS_AFTER_MS - 1, [OTHER]: 200 * DAY, durable_3_undated: NaN })).toMatchObject(NOTHING);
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
    expect(fs.readdirSync(chatArchiveRoot())).toEqual([]);
  });

  it('are left alone while the agent runs, once this run has read them, and for anything that isn’t a helper’s name', async () => {
    for (const id of [HELPER, OTHER, 'quick_4_run', 'notes']) seed(id, 100 * DAY);
    m.running.add(HELPER);
    await readChatTranscript(OTHER, { sessionId: 's1' });
    expect(await run({ [HELPER]: 100 * DAY, [OTHER]: 100 * DAY, quick_4_run: 100 * DAY, notes: 100 * DAY, '..': 100 * DAY })).toMatchObject(NOTHING);
    for (const id of [HELPER, OTHER, 'quick_4_run', 'notes']) expect(fs.existsSync(folder(id))).toBe(true);
  });

  it('are left alone when the folder is a link or holds one', async () => {
    seed(OTHER);
    seed(HELPER);
    const outside = path.join(m.root, 'outside');
    fs.renameSync(folder(OTHER), outside);
    // A junction needs no privilege on Windows.
    fs.symlinkSync(outside, folder(OTHER), 'junction');
    fs.symlinkSync(outside, path.join(folder(HELPER), 'linked'), 'junction');
    expect(await run({ [HELPER]: 100 * DAY, [OTHER]: 100 * DAY })).toMatchObject(NOTHING);
    expect(fs.existsSync(path.join(outside, 's1.jsonl'))).toBe(true);
    expect(present(HELPER)).toEqual([true, true, false]);
  });

  it.each(['error', 'other bytes'] as const)('stay as they are when reading the compressed copy gives %s, and go the next time', async (unzip) => {
    seed(HELPER);
    seed(OTHER);
    m.unzip = unzip;
    expect(await run({ [HELPER]: 40 * DAY, [OTHER]: 40 * DAY })).toMatchObject({ compressed: 0, failed: 2 });
    expect(present(HELPER)).toEqual([true, true, false]);
    expect(fs.readFileSync(path.join(folder(HELPER), 's1.jsonl'), 'utf-8')).toBe(text(HELPER));
    m.unzip = undefined;
    expect(await run({ [HELPER]: 40 * DAY, [OTHER]: 40 * DAY })).toMatchObject({ compressed: 2, failed: 0 });
    expect(fs.readdirSync(chatArchiveRoot()).sort()).toEqual([HELPER, OTHER]);
  });
});

describe('an archived chat', () => {
  const archived = async () => { seed(HELPER); await run({ [HELPER]: 40 * DAY }); expect(present(HELPER)).toEqual([false, false, true]); };

  it.each([
    ['the legacy log', () => { write(transcriptPath(HELPER), started(project())); }],
    ['an image', () => { write(path.join(folder(HELPER), 'media', 'a.png'), Buffer.from([0, 255, 1, 254])); }],
    ['a session, which was read since,', () => { write(path.join(folder(HELPER), 's1.jsonl'), text(HELPER)); write(path.join(folder(HELPER), 'index.json'), '{"new":1}'); }],
  ])('stays whole when a run stopped with %s still to remove', async (_what, left) => {
    await archived();
    left();
    expect(await run({ [HELPER]: 40 * DAY })).toMatchObject(NOTHING);
    expect(present(HELPER)).toEqual([false, false, true]);
    expect(fs.readdirSync(archive(HELPER)).sort()).toEqual(FILES);
    expect(unpacked(HELPER, 's1.jsonl').toString()).toBe(text(HELPER));
  });

  it('stays whole when reading the chat later left an empty one', async () => {
    await archived();
    // Nothing comes back while this run lasts.
    await readChatTranscript(HELPER, {});
    expect(present(HELPER)).toEqual([false, false, true]);
    resetTranscriptCache();
    await readChatTranscript(HELPER, {});
    resetTranscriptCache();
    expect(fs.readdirSync(folder(HELPER))).toEqual(['index.json']);
    write(path.join(folder(HELPER), 'index.json'), fs.readFileSync(path.join(folder(HELPER), 'index.json')));
    expect(await run({ [HELPER]: 40 * DAY })).toMatchObject(NOTHING);
    expect(present(HELPER)).toEqual([false, false, true]);
    expect(fs.readdirSync(archive(HELPER)).sort()).toEqual(FILES);
  });

  it.each([
    ['differs', () => write(path.join(folder(HELPER), 's1.jsonl'), `${text(HELPER)}more\n`)],
    ['is not in it', () => write(path.join(folder(HELPER), 's2.jsonl'), text(HELPER))],
  ])('stays, and so does an original that %s, also after 90 days', async (_what, left) => {
    await archived();
    left();
    expect(await run({ [HELPER]: 100 * DAY })).toMatchObject(NOTHING);
    expect(present(HELPER)).toEqual([true, false, true]);
    expect(fs.readdirSync(archive(HELPER)).sort()).toEqual(FILES);
  });

  it('never appears from what a stopped run left, which goes after a day', async () => {
    seed(HELPER);
    const id = '00000000-0000-4000-8000-000000000000';
    for (const [name, age] of [[`${HELPER}.partial-${id}`, 2 * DAY], [`${OTHER}.partial-${id}`, 0], [`${OTHER}.removed-${id}`, 2 * DAY]] as const) {
      write(path.join(chatArchiveRoot(), name, 's1.jsonl.gz'), 'half');
      fs.utimesSync(path.join(chatArchiveRoot(), name), new Date(NOW - age), new Date(NOW - age));
    }
    expect(await run({ [HELPER]: 40 * DAY })).toMatchObject({ compressed: 1 });
    expect(unpacked(HELPER, 's1.jsonl').toString()).toBe(text(HELPER));
    expect(fs.readdirSync(chatArchiveRoot()).sort()).toEqual([HELPER, `${OTHER}.partial-${id}`]);
  });
});

it('goes on when something an earlier run left can’t be removed', async () => {
  seed(HELPER);
  m.locked = `${OTHER}.removed-00000000-0000-4000-8000-000000000000`;
  const left = path.join(chatArchiveRoot(), m.locked);
  write(path.join(left, 's1.jsonl.gz'), 'half');
  fs.utimesSync(left, new Date(NOW - 2 * DAY), new Date(NOW - 2 * DAY));
  expect(await run({ [HELPER]: 40 * DAY })).toMatchObject({ compressed: 1, failed: 0 });
  expect(fs.existsSync(left)).toBe(true);
});

describe('a chat of an agent that may not be gone', () => {
  it('stays while a project lists it, also when it holds nothing yet', async () => {
    write(path.join(folder(HELPER), 'index.json'), '{}');
    isUnlisted.mockResolvedValue(false);
    expect(await run({ [HELPER]: 100 * DAY })).toMatchObject(NOTHING);
    expect(fs.readdirSync(folder(HELPER))).toEqual(['index.json']);
  });

  it.each([
    ['a folder it ran in lists it, though no registered project does', () => list(project(), [HELPER])],
    ['a folder it ran in can’t be read', () => fs.rmSync(project(), { recursive: true })],
    ['a session doesn’t say where it ran', () => write(path.join(folder(HELPER), 's2.jsonl'), '{"type":"message"}\n')],
  ])('isn’t compressed when %s', async (_why, change) => {
    seed(HELPER);
    change();
    expect(await run({ [HELPER]: 100 * DAY })).toMatchObject(NOTHING);
    expect(present(HELPER)).toEqual([true, true, false]);
  });

  it.each([
    ['a folder it ran in lists it again', () => list(project(), [HELPER])],
    ['a project lists it again', () => { isUnlisted.mockResolvedValue(false); }],
    ['it runs', () => { m.running.add(HELPER); }],
  ])('isn’t deleted when %s', async (_why, change) => {
    seed(HELPER);
    await run({ [HELPER]: 40 * DAY });
    change();
    expect(await run({ [HELPER]: 100 * DAY })).toMatchObject(NOTHING);
    expect(present(HELPER)).toEqual([false, false, true]);
  });

  it.each([
    ['a project lists it', () => { isUnlisted.mockResolvedValue(false); }],
    ['it runs', () => { m.running.add(HELPER); }],
    ['another Clubhouse adds to it', () => { fs.appendFileSync(path.join(folder(HELPER), 's1.jsonl'), '{"type":"message"}\n'); }],
  ])('stays when, while it is compressed, %s', async (_why, change) => {
    seed(HELPER);
    m.meanwhile = change;
    expect(await run({ [HELPER]: 40 * DAY })).toMatchObject(NOTHING);
    expect(m.meanwhile).toBeUndefined();
    expect(present(HELPER)).toEqual([true, true, false]);
    expect(fs.readdirSync(chatArchiveRoot())).toEqual([]);
  });
});
