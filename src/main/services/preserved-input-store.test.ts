import { chmodSync, constants, existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentOwnedFile } from './agent-owned-file';
import { PreservedInputStore, preservedInputFiles } from './preserved-input-store';
import * as journalFlush from './windows-journal-flush';

let dir: string;
vi.mock('electron', () => ({ app: { getPath: () => dir } }));
vi.mock('node:fs/promises', async importOriginal => ({ ...await importOriginal<typeof fsp>() }));
vi.mock('./agent-runtime/chat-transcript', () => ({ chatTranscriptRoot: () => dir }));
vi.mock('./agent-config', () => ({}));
vi.mock('./agent-registry', () => ({}));
vi.mock('./agent-system', () => ({}));
vi.mock('./agent-runtime', () => ({}));
vi.mock('./helper-activity', () => ({}));
vi.mock('./helper-index', () => ({}));
vi.mock('./project-store', () => ({}));
vi.mock('./git-service', () => ({}));
vi.mock('./clubhouse-owned-files', () => ({}));

const { chmod, mkdtemp, rm, stat, symlink, writeFile, readFile } = fsp;
const owner = { projectId: 'project', agentId: 'agent', incarnation: 'inc' };
const move = { moveId: 'move', source: 'auto', target: 'provider' } as const;
const row = { messageId: 'first', text: 'hello', queuedAt: 1, source: 'user' } as const;
const stage = { type: 'stage', move, messages: [row] } as const;
const intent = { attemptId: 'attempt', kind: 'fresh', savedIds: ['first'], bootstrapId: 'boot', missionId: 'mission' } as const;
const result = { ...intent, status: 'confirmed', start: 'cancelled' } as const;
const legacy = agentOwnedFile('preserved-queue.json', 'legacy', 32768);
const payload = JSON.stringify({ version: 1, messages: [row] });
let files: ReturnType<typeof preservedInputFiles>;
let store: PreservedInputStore;
const witness: journalFlush.WindowsJournalFlush = (target, expected) => {
  const actual = lstatSync(target, { bigint: true });
  expect([actual.dev, actual.ino]).toEqual([expected.dev, expected.ino]);
};
const injectFlush = (flush: journalFlush.WindowsJournalFlush = witness) =>
  vi.spyOn(journalFlush, 'windowsJournalFlush').mockReturnValue(flush);
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'preserved-test-'));
  // This unit suite uses synthetic Windows witnesses. The packaged Windows job uses real handles.
  if (process.platform === 'win32') {
    vi.spyOn(journalFlush, 'windowsJournalAccess').mockReturnValue(undefined);
    injectFlush();
  }
  files = preservedInputFiles();
  store = new PreservedInputStore(files);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

async function saved() {
  const staged = await store.change(owner, null, stage);
  return store.change(owner, staged.generation, { type: 'promote', moveId: move.moveId });
}
async function attempting() {
  const ready = await saved();
  return store.change(owner, ready.generation, { type: 'attempt', intent });
}
const restart = () => new PreservedInputStore().recover(owner);

async function failDirectoryAfter(phase: string, fault: 'open' | 'witness' | 'sync', atRoot = false) {
  const root = await fsp.realpath(dir);
  const journal = join(root, owner.agentId, 'preserved-input-v2.json');
  const targetDir = atRoot ? root : join(root, owner.agentId);
  const open = fsp.open;
  const error = new Error('Directory unavailable');
  const hit = vi.fn();
  const spy = vi.spyOn(fsp, 'open').mockImplementation(async (target, ...args) => {
    const shouldFail = target === targetDir && (Number(args[0]) & constants.O_DIRECTORY) !== 0
      && JSON.parse(await readFile(journal, 'utf8')).state.phase === phase;
    if (shouldFail) {
      hit();
      if (fault === 'open') throw error;
    }
    const handle = await open(target, ...args);
    if (shouldFail && fault === 'sync') vi.spyOn(handle, 'sync').mockRejectedValueOnce(error);
    if (shouldFail && fault === 'witness') {
      const actual = await handle.stat({ bigint: true });
      vi.spyOn(handle, 'stat').mockResolvedValueOnce(Object.assign(actual, { ino: actual.ino + 1n }));
    }
    return handle;
  });
  return { spy, hit };
}

describe('Windows journal durability with a synthetic adapter', () => {
  it.each(['unavailable', 'flush'])('refuses a %s adapter before creating journal directories', async fault => {
    const adapter = injectFlush(() => { throw new Error(fault); });
    if (fault === 'unavailable') adapter.mockImplementation(() => { throw new Error(fault); });
    await expect(store.change(owner, null, stage)).rejects.toThrow();
    expect(await fsp.readdir(dir)).toEqual([]);
  });

  it('fences a visible attempt after failed publication and flushes its file before recovery', async () => {
    const ready = await saved();
    const journal = join(dir, owner.agentId, 'preserved-input-v2.json');
    const calls: string[] = [];
    const adapter = injectFlush((target, expected) => {
      witness(target, expected);
      calls.push(basename(target));
      if (JSON.parse(readFileSync(journal, 'utf8')).state.phase === 'attempting') throw new Error('flush');
    });
    const attempt = { type: 'attempt', intent } as const;
    await expect(store.change(owner, ready.generation, attempt)).rejects.toThrow();
    const visible = JSON.parse(readFileSync(journal, 'utf8'));
    expect(visible.state.phase).toBe('attempting');
    await expect(store.change(owner, ready.generation, attempt)).rejects.toThrow();
    expect(calls.at(-1)).toBe(basename(journal));
    adapter.mockReturnValue((target, expected) => { witness(target, expected); calls.push(basename(target)); });
    calls.length = 0;
    await expect(restart()).resolves.toMatchObject({ generation: visible.generation, disposition: 'held' });
    expect(calls).toEqual([basename(journal), owner.agentId, basename(dir)]);
    await expect(store.change(owner, ready.generation, attempt)).rejects.toThrow();
    await expect(store.change(owner, visible.generation, { type: 'settle', result })).rejects.toThrow();
  });

  it('re-acknowledges an identical settlement only after confirming its visible publication', async () => {
    const pending = await attempting();
    const journal = join(dir, owner.agentId, 'preserved-input-v2.json');
    const settlement = { type: 'settle', result: { ...result, status: 'unsent' } } as const;
    const adapter = injectFlush((target, expected) => {
      witness(target, expected);
      if (JSON.parse(readFileSync(journal, 'utf8')).state.phase === 'unsent') throw new Error('flush');
    });
    await expect(store.change(owner, pending.generation, settlement)).rejects.toThrow();
    const visible = readFileSync(journal, 'utf8');
    expect(JSON.parse(visible).state.phase).toBe('unsent');
    await expect(store.change(owner, pending.generation, settlement)).rejects.toThrow();

    adapter.mockReturnValue(witness);
    await expect(store.change(owner, pending.generation, settlement)).resolves.toMatchObject({ disposition: 'ready' });
    expect(readFileSync(journal, 'utf8')).toBe(visible);
  });

  it('preserves legacy bytes if the quarantine changes after its durability check', async () => {
    await legacy.write(owner.agentId, payload);
    injectFlush();
    const quarantine = join(dir, owner.agentId, 'preserved-queue.v1.quarantine');
    const remove = files.legacy.remove;
    vi.spyOn(files.legacy, 'remove').mockImplementationOnce(async (...args) => {
      await writeFile(quarantine, '{}');
      return remove(...args);
    });
    await expect(store.importLegacy(owner)).rejects.toThrow();
    await expect(legacy.read(owner.agentId)).resolves.toBe(payload);
  });

  it('keeps the original legacy file when the visible quarantine cannot be confirmed', async () => {
    await legacy.write(owner.agentId, payload);
    injectFlush((target, expected) => {
      witness(target, expected);
      if (basename(target) === 'preserved-queue.v1.quarantine') throw new Error('flush');
    });
    await expect(store.importLegacy(owner)).rejects.toThrow();
    expect(existsSync(join(dir, owner.agentId, 'preserved-queue.v1.quarantine'))).toBe(true);
    await expect(legacy.read(owner.agentId)).resolves.toBe(payload);
    await expect(restart()).rejects.toThrow();
  });
});

describe.skipIf(process.platform === 'win32')('journal directory publication barriers', () => {
  it.each(['open', 'witness', 'sync'] as const)('fences attempt authority after a post-rename directory %s failure', async fault => {
    const ready = await saved();
    const { spy, hit } = await failDirectoryAfter('attempting', fault);
    await expect(store.change(owner, ready.generation, { type: 'attempt', intent })).rejects.toThrow();
    expect(hit).toHaveBeenCalledTimes(1);
    const visible = JSON.parse((await files.current.read(owner.agentId))!);
    expect(visible.state.phase).toBe('attempting');
    await expect(store.change(owner, visible.generation, { type: 'settle', result })).rejects.toThrow();
    await expect(restart()).rejects.toThrow();
    spy.mockRestore();
    expect(await restart()).toMatchObject({ generation: visible.generation, disposition: 'held' });
    await expect(store.change(owner, ready.generation, { type: 'attempt', intent })).rejects.toThrow();
  });

  it('requires the trusted root flush before acknowledging newly created directories', async () => {
    const { spy, hit } = await failDirectoryAfter('staged', 'sync', true);
    await expect(store.change(owner, null, stage)).rejects.toThrow();
    expect(hit).toHaveBeenCalledTimes(1);
    await expect(restart()).rejects.toThrow();
    spy.mockRestore();
    expect(await restart()).toMatchObject({ disposition: 'reconcile', state: { phase: 'staged' } });
  });

  it('acknowledges only the identical pinned result after verifying the visible outcome', async () => {
    const pending = await attempting();
    const settlement = { type: 'settle', result: { ...result, status: 'unsent' } } as const;
    const { spy, hit } = await failDirectoryAfter('unsent', 'sync');
    await expect(store.change(owner, pending.generation, settlement)).rejects.toThrow();
    const visible = await files.current.read(owner.agentId);
    await expect(store.change(owner, pending.generation, settlement)).rejects.toThrow();
    await expect(restart()).rejects.toThrow();
    expect(hit).toHaveBeenCalledTimes(3);
    spy.mockRestore();
    await expect(store.change(owner, pending.generation, { type: 'settle', result })).rejects.toThrow();
    const acknowledged = await store.change(owner, pending.generation, settlement);
    expect(acknowledged).toMatchObject({ disposition: 'ready', state: { outcomeOf: pending.generation } });
    expect(await files.current.read(owner.agentId)).toBe(visible);
    expect(await restart()).toEqual(acknowledged);
  });

  it('confirms a visible projected tombstone on identical retry or recovery', async () => {
    const pending = await attempting();
    const done = await store.change(owner, pending.generation, { type: 'settle', result });
    const projection = { type: 'projected', moveId: move.moveId } as const;
    const { spy, hit } = await failDirectoryAfter('idle', 'sync');
    await expect(store.change(owner, done.generation, projection)).rejects.toThrow();
    await expect(restart()).rejects.toThrow();
    expect(hit).toHaveBeenCalledTimes(2);
    spy.mockRestore();
    const recovered = await restart();
    expect(recovered).toMatchObject({ disposition: 'idle' });
    expect(await store.change(owner, done.generation, projection)).toEqual(recovered);
  });
});

describe('inactive saved input journal', () => {
  it('commits an empty Auto config without inventing a chat attempt', async () => {
    const staged = await store.change(owner, null, { ...stage, messages: [] });
    const ready = await store.change(owner, staged.generation, { type: 'promote', moveId: move.moveId });
    const projected = await store.change(owner, ready.generation, { type: 'projected', moveId: move.moveId });
    expect(ready.state).toMatchObject({ projection: { pending: true, reference: staged.generation } });
    expect(await restart()).toMatchObject({ ...projected, disposition: 'idle' });
  });

  it('preserves independent pending bootstrap intent when empty Auto config commits', async () => {
    const pending = { bootstrapId: 'boot' };
    const staged = await store.change(owner, null, { ...stage, messages: [], pending });
    const ready = await store.change(owner, staged.generation, { type: 'promote', moveId: move.moveId });
    const projected = await store.change(owner, ready.generation, { type: 'projected', moveId: move.moveId });
    expect(await restart()).toMatchObject({ state: { pending, projection: { pending: false }, messages: [] } });
    await expect(store.change(owner, projected.generation, {
      type: 'attempt', intent: { ...intent, savedIds: [], bootstrapId: 'foreign' },
    })).rejects.toThrow();
  });

  it('projects a move independently while the entire batch waits', async () => {
    const ready = await saved();
    const projected = await store.change(owner, ready.generation, { type: 'projected', moveId: move.moveId });
    expect(await store.recover(owner, ready.generation)).toMatchObject({
      disposition: 'ready', state: { projection: { pending: false }, messages: [row] },
    });
    const attempt = await store.change(owner, projected.generation, { type: 'attempt', intent });
    const done = await store.change(owner, attempt.generation, { type: 'settle', result });
    expect(done.state).toMatchObject({ phase: 'confirmed', projection: { pending: true } });
    expect(await store.recover(owner, ready.generation)).toMatchObject(done);
  });

  it.each(['confirmed', 'unsent', 'uncertain'] as const)('recovers %s with a lagging config reference only for reads', async status => {
    const attempt = await attempting();
    const done = await store.change(owner, attempt.generation, { type: 'settle', result: { ...result, status } });
    expect(await new PreservedInputStore().recover(owner, attempt.generation)).toMatchObject(done);
    await expect(store.recover(owner, 'a6ce0e05-cc7b-40de-b772-81c9f0840e04')).rejects.toThrow();
    await expect(store.change(owner, attempt.generation, { type: 'projected', moveId: move.moveId })).rejects.toThrow();
  });

  it('carries unsent identities across promotion and independent partial confirmations', async () => {
    const attempt = await attempting();
    const unsent = await store.change(owner, attempt.generation, { type: 'settle', result: { ...result, status: 'unsent' } });
    const next = { ...move, moveId: 'next' };
    const staged = await store.change(owner, unsent.generation, { ...stage, messages: [], move: next });
    const ready = await store.change(owner, staged.generation, { type: 'promote', moveId: next.moveId });
    expect(await restart()).toMatchObject({ state: { messages: [row], pending: { bootstrapId: 'boot', missionId: 'mission' } } });
    const onlyBatch = { attemptId: 'retry', kind: 'fresh', savedIds: ['first'] } as const;
    const batch = await store.change(owner, ready.generation, { type: 'attempt', intent: onlyBatch });
    const done = await store.change(owner, batch.generation, { type: 'settle', result: { ...onlyBatch, start: 'chat', status: 'confirmed' } });
    await store.change(owner, done.generation, { type: 'projected', moveId: next.moveId });
    expect(await restart()).toMatchObject({ state: { phase: 'saved', messages: [], pending: { bootstrapId: 'boot', missionId: 'mission' } } });
  });

  it.each(['-'.repeat(36), 'a6ce0e05-cc7b-10de-b772-81c9f0840e04', 'a6ce0e05-cc7b-40de-f772-81c9f0840e04'])(
    'rejects a noncanonical generation %s', async generation => {
      await saved();
      const raw = JSON.parse(await files.current.read('agent'));
      await files.current.write('agent', JSON.stringify({ ...raw, generation }));
      await expect(restart()).rejects.toThrow();
    });

  it('keeps empty Auto transfers fenced until proven, even on restart', async () => {
    const record = await store.change(owner, null, { ...stage, messages: [] });
    expect(await restart()).toMatchObject({ disposition: 'reconcile', state: { phase: 'staged', move } });
    await expect(store.change(owner, record.generation, { type: 'attempt', intent })).rejects.toThrow();
    await expect(store.change(owner, record.generation, { type: 'promote', moveId: 'wrong' })).rejects.toThrow();
    await store.change(owner, record.generation, { type: 'promote', moveId: move.moveId });
    expect(await restart()).toMatchObject({ disposition: 'ready', state: { move, messages: [] } });
  });

  it('restores prior ownership only on live proof at commit and rejects stale callbacks', async () => {
    const ready = await saved();
    const next = { ...stage, move: { ...move, moveId: 'next' }, messages: [{ ...row, messageId: 'second' }] };
    const staged = await store.change(owner, ready.generation, next);
    const undo = { type: 'rollback', moveId: 'next', retains: () => false } as const;
    await expect(store.change(owner, staged.generation, undo)).rejects.toThrow();
    expect(await restart()).toMatchObject({ disposition: 'reconcile' });
    await store.change(owner, staged.generation, { ...undo, retains: () => true });
    expect(await restart()).toMatchObject({ state: ready.state });
    await expect(store.change(owner, ready.generation, next)).rejects.toThrow();
    await expect(store.recover({ ...owner, incarnation: 'replacement' })).rejects.toThrow();
    await expect(store.recover({ ...owner, projectId: 'other' })).rejects.toThrow();
  });

  it('refuses missing references, duplicates and overflowing merges before replacement', async () => {
    await expect(store.recover(owner, 'missing')).rejects.toThrow();
    const ready = await saved();
    const move2 = { ...move, moveId: 'next' };
    await expect(store.change(owner, ready.generation, { ...stage, move: move2 })).rejects.toThrow();
    const messages = Array.from({ length: 8 }, (_, i) => ({ ...row, messageId: String(i), text: 'x'.repeat(1000) }));
    await expect(store.change(owner, ready.generation, { ...stage, move: move2, messages })).rejects.toThrow();
    expect(await restart()).toMatchObject(ready);
  });

  it('treats an interrupted attempt as uncertain and requires matching config after acceptance', async () => {
    const pending = await attempting();
    expect(await restart()).toMatchObject({ disposition: 'held', state: { intent } });
    await expect(store.change(owner, pending.generation, { type: 'attempt', intent })).rejects.toThrow();
    const foreign = { ...result, attemptId: 'other', status: 'unsent' } as const;
    await expect(store.change(owner, pending.generation, { type: 'settle', result: foreign })).rejects.toThrow();
    const done = await store.change(owner, pending.generation, { type: 'settle', result });
    expect(await restart()).toMatchObject({ disposition: 'project', state: { phase: 'confirmed', intent } });
    await expect(store.change(owner, done.generation, { type: 'projected', moveId: 'other' })).rejects.toThrow();
    await store.change(owner, done.generation, { type: 'projected', moveId: move.moveId });
    expect(await restart()).toMatchObject({ disposition: 'idle' });
    await expect(store.change(owner, null, stage)).rejects.toThrow();
  });

  it('keeps the batch pending across a bootstrap-only confirmation and an unsent retry', async () => {
    const ready = await saved();
    const bootstrap = { ...intent, savedIds: [] };
    const pending = await store.change(owner, ready.generation, { type: 'attempt', intent: bootstrap });
    const done = await store.change(owner, pending.generation, { type: 'settle', result: { ...result, ...bootstrap } });
    const again = await store.change(owner, done.generation, { type: 'projected', moveId: move.moveId });
    expect(again.state).toMatchObject({ phase: 'saved', messages: [row] });
    const retry = { ...intent, attemptId: 'retry', bootstrapId: undefined, missionId: undefined };
    const batch = await store.change(owner, again.generation, { type: 'attempt', intent: retry });
    await store.change(owner, batch.generation, { type: 'settle', result: { ...result, ...retry, status: 'unsent' } });
    expect(await restart()).toMatchObject({ disposition: 'ready', state: { messages: [row] } });
  });

  it('cannot turn a recovered barrier into an unsent result, even with copied IDs', async () => {
    const pending = await attempting();
    const reopened = new PreservedInputStore();
    await expect(reopened.change(owner, pending.generation, {
      type: 'settle', result: { ...result, status: 'unsent' },
    })).rejects.toThrow();
    expect(await restart()).toMatchObject({ disposition: 'held' });
  });

  it('requires complete ordered IDs and a durable barrier before a retry', async () => {
    const second = { ...row, messageId: 'second' };
    const staged = await store.change(owner, null, { ...stage, messages: [row, second] });
    const ready = await store.change(owner, staged.generation, { type: 'promote', moveId: move.moveId });
    for (const savedIds of [['first'], ['second', 'first'], ['first', 'first']]) {
      await expect(store.change(owner, ready.generation, { type: 'attempt', intent: { ...intent, savedIds } })).rejects.toThrow();
    }
    const full = { ...intent, savedIds: ['first', 'second'] };
    vi.spyOn(files.current, 'write').mockRejectedValueOnce(new Error('disk'));
    await expect(store.change(owner, ready.generation, { type: 'attempt', intent: full })).rejects.toThrow();
    expect(await restart()).toMatchObject(ready);
    const pending = await store.change(owner, ready.generation, { type: 'attempt', intent: full });
    await store.change(owner, pending.generation, { type: 'settle', result: { ...result, ...full, status: 'uncertain' } });
    expect(await restart()).toMatchObject({ disposition: 'held', state: { phase: 'uncertain' } });
  });

  it('preserves both private storage causes and the attempting barrier after double failure', async () => {
    const pending = await attempting();
    const disk = new Error('private details');
    vi.spyOn(files.current, 'write').mockRejectedValue(disk);
    const write = store.change(owner, pending.generation, { type: 'settle', result });
    await expect(write).rejects.toMatchObject({ cause: expect.objectContaining({ errors: [disk, disk] }) });
    await expect(write).rejects.not.toThrow('private details');
    expect(await restart()).toMatchObject({ disposition: 'held', state: { phase: 'attempting' } });
  });

  it('persists uncertainty on first result failure', async () => {
    const pending = await attempting();
    vi.spyOn(files.current, 'write').mockRejectedValueOnce(new Error('disk'));
    await expect(store.change(owner, pending.generation, { type: 'settle', result })).rejects.toThrow();
    expect(await restart()).toMatchObject({ disposition: 'held', state: { phase: 'uncertain' } });
  });

  it('fails competing claims immediately and drains through commit', async () => {
    const first = store.change(owner, null, stage);
    await expect(new PreservedInputStore().change(owner, null, stage)).rejects.toThrow();
    await store.drain();
    expect(await restart()).toMatchObject(await first);
  });
});

describe('legacy custody', () => {
  it('holds a full 32 KiB legacy sidecar even when it cannot fit in a wake', async () => {
    const messages = Array.from({ length: 30 }, (_, i) => ({ ...row, messageId: String(i), text: 'x'.repeat(1000) }));
    const raw = JSON.stringify({ version: 1, messages }).padEnd(32768);
    await legacy.write('agent', raw);
    await store.importLegacy(owner);
    expect(await restart()).toMatchObject({ disposition: 'held', state: { phase: 'legacy', messages } });
    expect(await legacy.read('agent')).toBeNull();
    expect(await files.quarantine.read('agent')).toBe(raw);
    if (process.platform !== 'win32') expect((await stat(join(dir, 'agent', 'preserved-input-v2.json'))).mode & 0o777).toBe(0o600);
  });

  it.each([{ source: 'unknown' }, { messageId: ' padded' }, { messageId: 'first' }, { text: '' }, { extra: true }])(
    'leaves malformed legacy data intact %o', async patch => {
      const raw = JSON.stringify({ version: 1, messages: [row, { ...row, messageId: 'other', ...patch }] });
      await legacy.write('agent', raw);
      await expect(store.importLegacy(owner)).rejects.toThrow();
      expect(await legacy.read('agent')).toBe(raw);
      expect(await files.current.read('agent')).toBeNull();
    });

  it.each(['write', 'verify', 'quarantine', 'remove'])('keeps the original on %s failure', async point => {
    await legacy.write('agent', payload);
    if (point === 'write') vi.spyOn(files.current, 'write').mockRejectedValueOnce(new Error('disk'));
    if (point === 'verify') vi.spyOn(files.current, 'read').mockResolvedValueOnce(null).mockResolvedValueOnce('{}');
    if (point === 'quarantine') vi.spyOn(files.quarantine, 'read').mockResolvedValueOnce(null).mockResolvedValueOnce('{}');
    if (point === 'remove') vi.spyOn(files.legacy, 'remove').mockRejectedValueOnce(new Error('disk'));
    await expect(store.importLegacy(owner)).rejects.toThrow();
    expect(await legacy.read('agent')).toBe(payload);
    await expect(restart()).rejects.toThrow();
    if (point === 'write' || point === 'verify') expect(await files.quarantine.read('agent')).toBeNull();
  });

  it('blocks replay on interrupted quarantine or a later legacy writer', async () => {
    await legacy.write('agent', payload);
    vi.spyOn(files.quarantine, 'write').mockRejectedValueOnce(new Error('disk'));
    await expect(store.importLegacy(owner)).rejects.toThrow();
    expect(await legacy.read('agent')).toBe(payload);
    expect(await files.current.read('agent')).toContain('legacy');
    await expect(restart()).rejects.toThrow();
    await expect(store.importLegacy(owner)).rejects.toThrow();
  });

  it('never lets a new v1 file or a symlink pass as absence', async () => {
    const ready = await saved();
    await legacy.write('agent', payload);
    await expect(restart()).rejects.toThrow();
    await expect(store.change(owner, ready.generation, { type: 'attempt', intent })).rejects.toThrow();
    await legacy.remove('agent');
    const file = join(dir, 'agent', 'preserved-input-v2.json');
    const raw = JSON.parse(await readFile(file, 'utf8'));
    await writeFile(file, JSON.stringify({ ...raw, unknown: true }));
    await expect(restart()).rejects.toThrow();
    await rm(file);
    await symlink('missing', file);
    await expect(restart()).rejects.toThrow();
  });

  it.each(['preserved-queue.json', 'preserved-input-v2.json'])('refuses a dangling %s on filesystems where open would report ENOENT', async name => {
    await saved();
    const leaf = join(dir, 'agent', name);
    await rm(leaf, { force: true });
    await symlink('missing', leaf, 'file');
    const open = fsp.open;
    const spy = vi.spyOn(fsp, 'open').mockImplementation(async (target, ...args) => {
      if (typeof target === 'string' && basename(target) === name) {
        throw Object.assign(new Error('Missing link target'), { code: 'ENOENT' });
      }
      return open(target, ...args);
    });
    try {
      await expect(restart()).rejects.toMatchObject({
        cause: { message: expect.stringContaining('Refusing non-regular') },
      });
    } finally {
      spy.mockRestore();
    }
  });
});

describe('private journal integrity', () => {
  it.each(['legacy', 'current'] as const)('rejects invalid UTF-8 in %s without replacing bytes', async which => {
    if (which === 'legacy') await legacy.write('agent', payload);
    else await saved();
    const path = join(dir, 'agent', which === 'legacy' ? 'preserved-queue.json' : 'preserved-input-v2.json');
    const bytes = await readFile(path);
    bytes[bytes.indexOf('hello')] = 0xff;
    await writeFile(path, bytes);
    await expect(which === 'legacy' ? store.importLegacy(owner) : restart()).rejects.toThrow();
    expect(await readFile(path)).toEqual(bytes);
    expect(await files.quarantine.read('agent')).toBeNull();
  });

  it.each(['legacy', 'current'] as const)('rejects duplicate keys in %s, including escaped names', async which => {
    if (which === 'legacy') await legacy.write('agent', payload);
    else await saved();
    const file = files[which];
    const raw = (await file.read('agent')).replace('"messages":', '"mess\\u0061ges":[],"messages":');
    await file.write('agent', raw);
    await expect(which === 'legacy' ? store.importLegacy(owner) : restart()).rejects.toThrow();
    expect(await file.read('agent')).toBe(raw);
  });

  it('pins the first settlement before a failed read and only allows the same retry', async () => {
    const attempt = await attempting();
    vi.spyOn(files.current, 'read').mockRejectedValueOnce(new Error('disk'));
    const settle = { type: 'settle', result } as const;
    await expect(store.change(owner, attempt.generation, settle)).rejects.toThrow();
    await expect(store.change(owner, attempt.generation, {
      type: 'settle', result: { ...result, status: 'unsent' },
    })).rejects.toThrow();
    expect(await restart()).toMatchObject({ disposition: 'held' });
    await store.change(owner, attempt.generation, settle);
    expect(await restart()).toMatchObject({ disposition: 'project' });
  });

  it('permits only an identical retry after both result writes fail', async () => {
    const attempt = await attempting();
    const write = vi.spyOn(files.current, 'write').mockRejectedValue(new Error('disk'));
    const settle = { type: 'settle', result } as const;
    await expect(store.change(owner, attempt.generation, settle)).rejects.toThrow();
    write.mockRestore();
    await expect(store.change(owner, attempt.generation, {
      type: 'settle', result: { ...result, status: 'unsent' },
    })).rejects.toThrow();
    await store.change(owner, attempt.generation, settle);
    expect(await restart()).toMatchObject({ disposition: 'project' });
  });

  it('preserves a changed v1 file even if lossy decoding would match the imported text', async () => {
    await legacy.write('agent', payload.replace('hello', '\ufffd'));
    const path = join(dir, 'agent', 'preserved-queue.json');
    const changed = Buffer.from(payload.replace('hello', '!'));
    changed[changed.indexOf('!')] = 0xff;
    const remove = files.legacy.remove;
    vi.spyOn(files.legacy, 'remove').mockImplementationOnce(async (...args) => {
      await writeFile(path, changed);
      return remove(...args);
    });
    await expect(store.importLegacy(owner)).rejects.toThrow();
    expect(await readFile(path)).toEqual(changed);
  });

  it('keeps the original quarantine if the current generation changes inside the deletion commit', async () => {
    await legacy.write(owner.agentId, payload);
    const held = await store.importLegacy(owner);
    const current = join(dir, owner.agentId, 'preserved-input-v2.json');
    const quarantine = join(dir, owner.agentId, 'preserved-queue.v1.quarantine');
    const original = await stat(quarantine, { bigint: true });
    const replacement = JSON.parse(await readFile(current, 'utf8'));
    replacement.generation = 'f814a316-df70-4df3-b5c5-07a5e2a42ec8';
    const remove = files.quarantine.remove;
    const replace = vi.fn(() => writeFileSync(current, JSON.stringify(replacement)));
    vi.spyOn(files.quarantine, 'remove').mockImplementationOnce((id, matches, options) =>
      remove(id, matches, {
        ...options,
        commit: apply => {
          replace();
          options?.commit?.(apply);
        },
      }));

    await expect(store.retireLegacy(owner, held.generation)).rejects.toThrow();
    expect(replace).toHaveBeenCalledOnce();
    expect(await readFile(quarantine, 'utf8')).toBe(payload);
    expect((await stat(quarantine, { bigint: true })).ino).toBe(original.ino);
    await expect(restart()).resolves.toMatchObject({ generation: replacement.generation, disposition: 'held' });
  });

  it('imports and retires a valid legacy record with zero queued messages', async () => {
    await legacy.write(owner.agentId, JSON.stringify({ version: 1, messages: [] }));
    const held = await store.importLegacy(owner);
    await store.retireLegacy(owner, held.generation);
    await expect(restart()).resolves.toMatchObject({ disposition: 'idle' });
  });

  it('fences interrupted retirement instead of treating it as an empty queue', async () => {
    await legacy.write('agent', payload);
    const held = await store.importLegacy(owner);
    vi.spyOn(files.current, 'write').mockRejectedValueOnce(new Error('disk'));
    await expect(store.retireLegacy(owner, held.generation)).rejects.toThrow();
    expect(await files.quarantine.read('agent')).toBeNull();
    await expect(restart()).rejects.toThrow();
    await expect(store.change(owner, held.generation, stage)).rejects.toThrow();
  });

  it('blocks ready records alongside unbound quarantine', async () => {
    const ready = await saved();
    await files.quarantine.write('agent', payload);
    await expect(restart()).rejects.toThrow();
    await expect(store.change(owner, ready.generation, { type: 'attempt', intent })).rejects.toThrow();
  });

  it('binds exact quarantine bytes to a held import until explicit retirement', async () => {
    await legacy.write('agent', payload);
    const held = await store.importLegacy(owner);
    await files.quarantine.write('agent', payload + ' ');
    await expect(restart()).rejects.toThrow();
    await expect(store.retireLegacy(owner, held.generation)).rejects.toThrow();
    await files.quarantine.write('agent', payload);
    await expect(store.retireLegacy(owner, 'stale')).rejects.toThrow();
    await store.retireLegacy(owner, held.generation);
    expect(await files.quarantine.read('agent')).toBeNull();
    expect(await restart()).toMatchObject({ disposition: 'idle' });
  });

  it.runIf(process.platform !== 'win32')('refuses public journal permissions', async () => {
    await saved();
    await chmod(join(dir, 'agent', 'preserved-input-v2.json'), 0o666);
    await expect(restart()).rejects.toThrow();
  });

  it.runIf(process.platform !== 'win32')('refuses to stage or retire through a writable journal directory', async () => {
    await legacy.write(owner.agentId, payload);
    const held = await store.importLegacy(owner);
    const agent = join(dir, owner.agentId);
    await chmod(agent, 0o770);
    await expect(files.current.write(owner.agentId, 'replacement')).rejects.toThrow('writable journal directory');
    await expect(store.retireLegacy(owner, held.generation)).rejects.toThrow();
    expect(await fsp.readdir(agent)).toEqual(['preserved-input-v2.json', 'preserved-queue.v1.quarantine']);
    expect(await readFile(join(agent, 'preserved-queue.v1.quarantine'), 'utf8')).toBe(payload);
  });

  it.runIf(process.platform !== 'win32')('rechecks quarantine permissions inside the retirement commit', async () => {
    await legacy.write(owner.agentId, payload);
    const held = await store.importLegacy(owner);
    const quarantine = join(dir, owner.agentId, 'preserved-queue.v1.quarantine');
    await expect(files.quarantine.remove(owner.agentId, raw => raw === payload, {
      commit: apply => {
        chmodSync(quarantine, 0o644);
        apply();
      },
    })).rejects.toThrow();
    expect(await readFile(quarantine, 'utf8')).toBe(payload);
    expect((await stat(quarantine)).mode & 0o777).toBe(0o644);
    await chmod(quarantine, 0o600);
    await expect(restart()).resolves.toEqual(held);
  });

  it('does not overwrite a replacement after loading the expected generation', async () => {
    const ready = await saved();
    const original = files.current.write;
    vi.spyOn(files.current, 'write').mockImplementationOnce(async (...args) => {
      await original('agent', 'replacement');
      return original(...args);
    });
    await expect(store.change(owner, ready.generation, { type: 'attempt', intent })).rejects.toThrow();
    expect(await files.current.read('agent')).toBe('replacement');
  });
});

describe('config reference lifetime', () => {
  const recover = (reference: string) => new PreservedInputStore().recover(owner, reference);
  const replace = (generation: string, moveId: string) =>
    store.change(owner, generation, { ...stage, messages: [], move: { ...move, moveId } });
  const project = (generation: string, moveId: string) => store.change(owner, generation, { type: 'projected', moveId });

  it('refuses an absent or inconsistent committed reference', async () => {
    const first = await saved();
    await expect(recover(null)).rejects.toThrow();
    const committed = await project(first.generation, move.moveId);
    const staged = await replace(committed.generation, 'second');
    const raw = JSON.parse(await files.current.read('agent'));
    for (const value of [null, '-'.repeat(36), staged.generation]) {
      raw.state.projection.committed = value;
      await files.current.write('agent', JSON.stringify(raw));
      await expect(restart()).rejects.toThrow();
    }
  });

  it('keeps a partial confirmation config when the remaining batch moves again', async () => {
    const ready = await saved();
    const bootstrap = { ...intent, savedIds: [] };
    const attempt = await store.change(owner, ready.generation, { type: 'attempt', intent: bootstrap });
    const done = await store.change(owner, attempt.generation, { type: 'settle', result: { ...result, ...bootstrap } });
    const committed = await project(done.generation, move.moveId);
    const staged = await replace(committed.generation, 'second');
    const second = await store.change(owner, staged.generation, { type: 'promote', moveId: 'second' });
    expect(await recover(done.generation)).toMatchObject({ state: { messages: [row], pending: {} } });
    await expect(recover(attempt.generation)).rejects.toThrow();
    await project(second.generation, 'second');
    await expect(recover(done.generation)).rejects.toThrow();
  });

  it('keeps the committed reference until the next config commit, including a failed acknowledgement', async () => {
    const first = await saved();
    const committed = await project(first.generation, move.moveId);
    const staged = await replace(committed.generation, 'second');
    expect(await recover(first.generation)).toMatchObject({ disposition: 'reconcile' });
    const second = await store.change(owner, staged.generation, { type: 'promote', moveId: 'second' });
    expect(await recover(first.generation)).toMatchObject(second);
    await expect(project(first.generation, 'second')).rejects.toThrow();
    vi.spyOn(files.current, 'write').mockRejectedValueOnce(new Error('disk'));
    await expect(project(second.generation, 'second')).rejects.toThrow();
    expect(await recover(first.generation)).toMatchObject(second);
    expect(await recover(second.generation)).toMatchObject(second);
    const projected = await project(second.generation, 'second');
    expect(await recover(second.generation)).toMatchObject(projected);
    await expect(recover(first.generation)).rejects.toThrow();
    await expect(recover(staged.generation)).rejects.toThrow();
  });

  it.each(['unsent', 'confirmed', 'uncertain'] as const)('retains the committed reference through a replacement %s outcome', async status => {
    const first = await saved();
    const committed = await project(first.generation, move.moveId);
    const staged = await replace(committed.generation, 'second');
    const second = await store.change(owner, staged.generation, { type: 'promote', moveId: 'second' });
    const attempt = await store.change(owner, second.generation, { type: 'attempt', intent });
    expect(await recover(first.generation)).toMatchObject({ disposition: 'held' });
    const outcome = await store.change(owner, attempt.generation, { type: 'settle', result: { ...result, status } });
    for (const ref of [first.generation, staged.generation, attempt.generation, outcome.generation]) {
      expect(await recover(ref)).toMatchObject(outcome);
    }
    const projected = await project(outcome.generation, 'second');
    await expect(recover(first.generation)).rejects.toThrow();
    await expect(recover(attempt.generation)).rejects.toThrow();
    if (status === 'confirmed') expect(projected.disposition).toBe('idle');
    else expect(await recover(outcome.generation)).toMatchObject(projected);
  });

  it('preserves the last committed reference across multiple unprojected moves, retries and rollback', async () => {
    const first = await saved();
    const committed = await project(first.generation, move.moveId);
    const staged = await replace(committed.generation, 'second');
    const second = await store.change(owner, staged.generation, { type: 'promote', moveId: 'second' });
    const attempt = await store.change(owner, second.generation, { type: 'attempt', intent });
    const unsent = await store.change(owner, attempt.generation, { type: 'settle', result: { ...result, status: 'unsent' } });
    const third = await replace(unsent.generation, 'third');
    expect(await recover(first.generation)).toMatchObject({ disposition: 'reconcile' });
    const restored = await store.change(owner, third.generation, { type: 'rollback', moveId: 'third', retains: () => true });
    expect(await recover(first.generation)).toMatchObject({ state: unsent.state });
    await expect(recover(third.generation)).rejects.toThrow();
    const retry = await store.change(owner, restored.generation, { type: 'attempt', intent: { ...intent, attemptId: 'retry' } });
    const refused = await store.change(owner, retry.generation, {
      type: 'settle', result: { ...result, attemptId: 'retry', status: 'unsent' },
    });
    const fourth = await replace(refused.generation, 'fourth');
    const ready = await store.change(owner, fourth.generation, { type: 'promote', moveId: 'fourth' });
    expect(await recover(first.generation)).toMatchObject(ready);
    await project(ready.generation, 'fourth');
    await expect(recover(first.generation)).rejects.toThrow();
  });
});
