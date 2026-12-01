/** Actual original-frame capture and registry; host commands, native writes and dialogs remain inert. */
import { EventEmitter } from 'node:events';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { DeletePatchControllerRegistry } from './delete-patch-controller-registry';
import { deletePatchPreviewFixture, deletePatchOutcomeFixture } from '../../shared/__test-utils__/delete-patch-fixture';
const f = vi.hoisted(() => ({ window: { isDestroyed: vi.fn(() => false) } }));
vi.mock('electron', () => ({ BrowserWindow: { fromWebContents: vi.fn(), getFocusedWindow: vi.fn() }, dialog: { showSaveDialog: vi.fn() } }));
function event() { const sender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: vi.fn(() => false) }); return { sender, senderFrame: sender.mainFrame } as unknown as IpcMainInvokeEvent; }
function deferred<T>() { let resolve!: (value: T) => void; return { promise: new Promise<T>(done => { resolve = done; }), resolve: (v: T) => resolve(v) }; }
const cleanups: Array<() => void> = [];
function setup() {
  let now = 100; const made: Array<{ submit: ReturnType<typeof vi.fn>; status: ReturnType<typeof vi.fn>; read: ReturnType<typeof vi.fn>; save: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn>; preview: ReturnType<typeof deletePatchPreviewFixture> }> = [];
  const prepare = vi.fn(async (_event, host, _selection, id, human) => {
    const preview = deletePatchPreviewFixture(id), outcome = deletePatchOutcomeFixture(preview); let live = true;
    const current = () => { human.current(); if (!live) throw new Error('retired controller'); };
    const controller = { host, preview, assertCurrent: current, assertPrepared: current, assertPublication: current, reference: vi.fn(ref => { current(); const held = outcome.artifacts.find(item => JSON.stringify(item.artifact) === JSON.stringify(ref)); if (!held) throw new Error('ref changed'); return held; }),
      submit: vi.fn(async () => { current(); return outcome; }), status: vi.fn(async () => { current(); return outcome; }),
      read: vi.fn(async () => { current(); return { artifact: outcome.artifacts[0].artifact, data: 'YWFh', offset: 0, eof: true }; }),
      save: vi.fn(async () => { current(); return { state: 'saved' as const }; }), dispose: vi.fn(() => { live = false; }) };
    made.push(controller); return controller;
  });
  const registry = new DeletePatchControllerRegistry({ prepare, now: () => now }); cleanups.push(() => registry.dispose());
  return { registry, prepare, made, advance: (ms: number) => { now += ms; } };
}
beforeEach(() => { vi.clearAllMocks(); f.window.isDestroyed.mockReturnValue(false); vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(f.window as never); vi.mocked(BrowserWindow.getFocusedWindow).mockReturnValue(f.window as never); });
afterEach(() => { for (const clean of cleanups.splice(0)) clean(); });
const selection = () => deletePatchPreviewFixture().selection;
it('does not accept a renderer-created preview: all calls resolve the original held host/id and ref', async () => {
  const { registry, made, prepare } = setup(), e = event(); const preview = await registry.prepare(e, 'host-a', selection(), 'one');
  preview!.selection.agentId = 'replacement'; expect((await registry.submit(e, 'host-a', 'one')).state).toBe('completed'); expect(made[0].submit).toHaveBeenCalledExactlyOnceWith();
  await expect(registry.submit(e, 'host-a', 'one')).rejects.toThrow(); await expect(registry.submit(e, 'host-b', 'one')).rejects.toThrow();
  const reference = deletePatchOutcomeFixture(made[0].preview).artifacts[0].artifact; await registry.read(e, 'host-a', 'one', reference, 0, 3); expect(made[0].read).toHaveBeenCalledOnce();
  await expect(registry.save(e, 'host-a', 'one', { ...reference, sha256: 'f'.repeat(64) })).rejects.toThrow('ref changed'); expect(made[0].save).not.toHaveBeenCalled(); expect(prepare).toHaveBeenCalledOnce();
});
it('reserves admission before preparation and mutation awaits; duplicates can only check status', async () => {
  const { registry, prepare, made } = setup(), e = event(), gate = deferred<Awaited<ReturnType<typeof prepare>>>(), create = prepare.getMockImplementation()!;
  prepare.mockImplementationOnce(async (...args) => { const held = await create(...args); return gate.promise.then(() => held); });
  const pending = registry.prepare(e, 'host', selection(), 'one'); await expect(registry.prepare(e, 'host', selection(), 'one')).rejects.toThrow(); gate.resolve(undefined as never); await pending;
  const reply = deferred<ReturnType<typeof deletePatchOutcomeFixture>>(); made[0].submit.mockReturnValueOnce(reply.promise);
  const submitted = registry.submit(e, 'host', 'one'); await expect(registry.submit(e, 'host', 'one')).rejects.toThrow(); expect(made[0].submit).toHaveBeenCalledOnce();
  expect((await registry.status(e, 'host', 'one')).state).toBe('completed'); reply.resolve(deletePatchOutcomeFixture(made[0].preview)); await submitted; expect(prepare).toHaveBeenCalledOnce();
});
it('a failed preparation consumes its own ID without admitting any implicit second try', async () => {
  const { registry, prepare } = setup(), e = event(); prepare.mockRejectedValueOnce(new Error('/private/failure'));
  await expect(registry.prepare(e, 'host', selection(), 'one')).rejects.toThrow('controller_unavailable'); await expect(registry.prepare(e, 'host', selection(), 'one')).rejects.toThrow();
  expect((await registry.status(e, 'host', 'one')).state).toBe('unknown'); await registry.prepare(e, 'host', selection(), 'two'); expect(prepare).toHaveBeenCalledTimes(2);
});
it.each(['other-window', 'subframe'] as const)('cannot use an original receipt from %s', async kind => {
  const { registry, made } = setup(), original = event(); await registry.prepare(original, 'host', selection(), 'one');
  const caller = kind === 'other-window' ? event() : { ...original, senderFrame: {} } as IpcMainInvokeEvent;
  await expect(registry.submit(caller, 'host', 'one')).rejects.toThrow(); expect(made[0].submit).not.toHaveBeenCalled();
  expect((await registry.status(original, 'host', 'one')).state).toBe('completed');
});
it.each(['destroyed', 'render-process-gone', 'navigation'] as const)('late preparation after %s cannot repopulate a new scope', async kind => {
  const { registry, prepare, made } = setup(), e = event(), gate = deferred<Awaited<ReturnType<typeof prepare>>>(), create = prepare.getMockImplementation()!;
  prepare.mockImplementationOnce(async (...args) => { const value = await create(...args); return gate.promise.then(() => value); });
  const late = registry.prepare(e, 'host', selection(), 'old');
  if (kind === 'navigation') e.sender.emit('did-start-navigation', {}, 'app:other', false, true); else e.sender.emit(kind);
  const next = await registry.prepare(e, 'host', selection(), 'new'); expect(next!.commandId).toBe('new'); gate.resolve(undefined as never); await expect(late).rejects.toThrow(); expect(made[0].dispose).toHaveBeenCalledOnce();
  expect((await registry.status(e, 'host', 'old')).state).toBe('unknown'); expect((await registry.submit(e, 'host', 'new')).state).toBe('completed'); expect(made[0].submit).not.toHaveBeenCalled();
});
it('a late old-intent result cannot retire a newer admission or replay its mutation', async () => {
  const { registry, made } = setup(), e = event(); await registry.prepare(e, 'host', selection(), 'old'); const reply = deferred<ReturnType<typeof deletePatchOutcomeFixture>>(); made[0].submit.mockReturnValueOnce(reply.promise);
  const late = registry.submit(e, 'host', 'old'); e.sender.emit('did-start-navigation', {}, 'app:B', false, true); await registry.prepare(e, 'host', selection(), 'new');
  const lost = deferred<ReturnType<typeof deletePatchOutcomeFixture>>(); made[1].submit.mockReturnValueOnce(lost.promise); const newer = registry.submit(e, 'host', 'new');
  reply.resolve(deletePatchOutcomeFixture(made[0].preview)); await expect(late).rejects.toThrow(); await expect(registry.submit(e, 'host', 'new')).rejects.toThrow(); expect(made[1].submit).toHaveBeenCalledOnce();
  expect((await registry.status(e, 'host', 'new')).state).toBe('completed'); expect(made[1].status).toHaveBeenCalledOnce(); lost.resolve(deletePatchOutcomeFixture(made[1].preview)); await newer;
});
it('expires fixed leases at exactly 24 hours; status/duplicate reads never extend them', async () => {
  const { registry, advance, made } = setup(), e = event(); await registry.prepare(e, 'host', selection(), 'one');
  advance(24 * 60 * 60_000 - 1); expect((await registry.status(e, 'host', 'one')).state).toBe('completed'); advance(1);
  expect(await registry.status(e, 'host', 'one')).toEqual({ state: 'unknown', artifacts: [], reason: 'delete_patch_review_unknown_or_expired' }); expect(made[0].dispose).toHaveBeenCalledOnce();
  await expect(registry.submit(e, 'host', 'one')).rejects.toThrow(); expect(made[0].submit).not.toHaveBeenCalled(); expect(e.sender.eventNames()).toEqual([]);
});
it('expires late returned reads and treats an already dispatched Save as unknown', async () => {
  const { registry, advance, made } = setup(), e = event(); await registry.prepare(e, 'host', selection(), 'one'); const reference = deletePatchOutcomeFixture(made[0].preview).artifacts[0].artifact;
  const read = deferred<unknown>(); made[0].read.mockReturnValueOnce(read.promise); const reading = registry.read(e, 'host', 'one', reference, 0, 3);
  const saved = deferred<{ state: 'saved' }>(); made[0].save.mockReturnValueOnce(saved.promise); const saving = registry.save(e, 'host', 'one', reference);
  advance(24 * 60 * 60_000); await registry.status(e, 'host', 'one'); read.resolve({ data: 'private fixture' }); saved.resolve({ state: 'saved' });
  await expect(reading).rejects.toThrow(); expect(await saving).toEqual({ state: 'unknown', reason: 'delete_patch_original_window_retired' });
});
it.each(['window', 'aggregate'] as const)('enforces %s bounds including pending admissions, with constant window listener count', async kind => {
  const { registry, prepare } = setup(); const windows = Array.from({ length: kind === 'window' ? 1 : 4 }, event);
  for (const e of windows) for (let i = 0; i < 32; i++) await registry.prepare(e, 'host', selection(), String(i));
  for (const e of windows) { expect(e.sender.listenerCount('did-start-navigation')).toBe(2); expect(e.sender.listenerCount('destroyed')).toBe(2); }
  const extra = kind === 'window' ? windows[0] : event(); await expect(registry.prepare(extra, 'other-host', selection(), 'extra')).rejects.toThrow(); expect(prepare).toHaveBeenCalledTimes(windows.length * 32);
  if (kind === 'aggregate') expect(extra.sender.eventNames()).toEqual([]);
  registry.dispose(); for (const e of windows) expect(e.sender.eventNames()).toEqual([]);
});
