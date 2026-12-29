import { mkdtemp, rm, stat, symlink, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentOwnedFile } from './agent-owned-file';
import { PreservedInputStore, preservedInputFiles } from './preserved-input-store';

let dir: string;
vi.mock('electron', () => ({ app: { getPath: () => dir } }));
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
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'preserved-test-'));
  files = preservedInputFiles();
  store = new PreservedInputStore(files);
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

async function saved() {
  const staged = await store.change(owner, null, stage);
  return store.change(owner, staged.generation, { type: 'promote', moveId: move.moveId });
}
async function attempting() {
  const ready = await saved();
  return store.change(owner, ready.generation, { type: 'attempt', intent });
}
const restart = () => new PreservedInputStore().recover(owner);

describe('inactive saved input journal', () => {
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
});
