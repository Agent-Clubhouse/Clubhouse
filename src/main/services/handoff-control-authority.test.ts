import { removeTestTempDirSync } from '../../../test/temp-dir';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ dir: '', afterSave: undefined as (() => void) | undefined }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('../telemetry/persist', () => ({ persist: { recovery: vi.fn(), timed: (_area: string, work: () => Promise<void>) => work() } }));
vi.mock('./settings-store', async original => {
  const actual = await original<typeof import('./settings-store')>();
  return { ...actual, createSettingsStore: (...args: Parameters<typeof actual.createSettingsStore>) => {
    const native = actual.createSettingsStore(...args);
    return { ...native, save(value: unknown, guard?: import('./settings-store').SettingsCommitPrecondition) {
      const work = native.save(value, guard); state.afterSave?.(); return work;
    } };
  } };
});
import { HandoffStore } from './handoff-store';
import { HandoffCommandStore } from './handoff-command-store';
import { HandoffService } from './handoff-service';
import { withHandoffControlAuthority, handoffControlPrecondition } from './handoff-control-authority';
const machine = Array(16).fill('aa').join(':');
const actor = { agentId: 'sender', machine };
const offer = { to: { agentId: 'receiver', machine }, task: { title: 'Task', brief: 'Brief' }, mode: 'worktree' as const };
beforeEach(() => { state.afterSave = undefined; state.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-human-')); });
afterEach(() => { removeTestTempDirSync(state.dir); });
describe('optional human control authority at handoff persistence', () => {
  it('keeps existing no-scope offer and cancellation persistence unchanged', async () => {
    const store = new HandoffStore();
    const service = new HandoffService({ machine, store, authorize: async () => true, isDispatcher: () => false });
    const record = await service.offer(offer, actor);
    expect(new HandoffStore().get(record.id)).toEqual(record);
    const pending = { id: record.id, operationId: randomUUID(), from: actor };
    await new HandoffCommandStore().put(pending);
    expect(new HandoffCommandStore().list()).toEqual([pending]);
  });
  it('refuses an offer when authority retires during async authorization before saving', async () => {
    let live = true;
    const store = new HandoffStore();
    const service = new HandoffService({ machine, store, authorize: async () => { await Promise.resolve(); live = false; return true; }, isDispatcher: () => false });
    await expect(withHandoffControlAuthority(() => { if (!live) throw new Error('revoked'); }, () => service.offer(offer, actor))).rejects.toThrow('revoked');
    expect(store.list()).toEqual([]); expect(new HandoffStore().list()).toEqual([]);
  });
  it('rechecks inside the serialized cancellation write rather than at submission only', async () => {
    let live = true;
    const store = new HandoffCommandStore();
    const pending = { id: randomUUID(), operationId: randomUUID(), from: actor };
    const work = withHandoffControlAuthority(() => { if (!live) throw new Error('revoked'); }, () => store.put(pending));
    live = false;
    await expect(work).rejects.toThrow('revoked');
    expect(store.list()).toEqual([]); expect(new HandoffCommandStore().list()).toEqual([]);
    await store.put(pending); expect(store.list()).toEqual([pending]);
  });
});

// Adopted from review2's fsync repros; extended to receiver acceptance and cancellation history.
describe('original controller at native handoff commit boundaries', () => {
  it.each(['offer', 'accept', 'cancel-command', 'cancel-record'] as const)('refuses %s after temp fsync before rename', async kind => {
    let live = true;
    const store = new HandoffStore(), commands = new HandoffCommandStore();
    const service = new HandoffService({ machine, store, authorize: async () => true, isDispatcher: () => false });
    const prior = kind === 'offer' || kind === 'cancel-command' ? undefined : await service.offer(offer, actor);
    const operation = () => kind === 'offer' ? service.offer(offer, actor)
      : kind === 'accept' ? service.respond(prior!.id, offer.to, true, prior!.version)
      : kind === 'cancel-record' ? service.cancelAtReceiver(prior!.id, actor, machine, prior!.version)
      : commands.put({ id: randomUUID(), operationId: randomUUID(), from: actor });
    const nativeOpen = fs.promises.open;
    const open = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args: Parameters<typeof fs.promises.open>) => {
      const handle = await nativeOpen(...args), sync = handle.sync.bind(handle);
      vi.spyOn(handle, 'sync').mockImplementationOnce(async () => { await sync(); live = false; });
      return handle;
    });
    const rename = vi.spyOn(fs.promises, 'rename');
    try {
      await expect(withHandoffControlAuthority(() => { if (!live) throw new Error('revoked'); }, operation)).rejects.toThrow('revoked');
      expect(live).toBe(false); expect(rename).not.toHaveBeenCalled();
      expect(new HandoffStore().list()).toEqual(prior ? [prior] : []);
      expect(store.list()).toEqual(prior ? [prior] : []);
      expect(new HandoffCommandStore().list()).toEqual([]); expect(commands.list()).toEqual([]);
    } finally { open.mockRestore(); rename.mockRestore(); }
  });
  it.each(['offer', 'accept', 'cancel-command', 'cancel-record'] as const)('refuses %s queued by the native settings store after save admission', async kind => {
    let live = true;
    const store = new HandoffStore(), commands = new HandoffCommandStore();
    const service = new HandoffService({ machine, store, authorize: async () => true, isDispatcher: () => false });
    const prior = kind === 'offer' || kind === 'cancel-command' ? undefined : await service.offer(offer, actor);
    state.afterSave = () => { live = false; };
    const operation = () => kind === 'offer' ? service.offer(offer, actor)
      : kind === 'accept' ? service.respond(prior!.id, offer.to, true, prior!.version)
      : kind === 'cancel-record' ? service.cancelAtReceiver(prior!.id, actor, machine, prior!.version)
      : commands.put({ id: randomUUID(), operationId: randomUUID(), from: actor });
    const open = vi.spyOn(fs.promises, 'open'), rename = vi.spyOn(fs.promises, 'rename');
    try {
      await expect(withHandoffControlAuthority(() => { if (!live) throw new Error('revoked'); }, operation)).rejects.toThrow('revoked');
      expect(open).not.toHaveBeenCalled(); expect(rename).not.toHaveBeenCalled();
      expect(new HandoffStore().list()).toEqual(prior ? [prior] : []);
      expect(store.list()).toEqual(prior ? [prior] : []);
      expect(new HandoffCommandStore().list()).toEqual([]); expect(commands.list()).toEqual([]);
    } finally { open.mockRestore(); rename.mockRestore(); }
  });
});

it('retains a captured native commit fence after the original operation scope ends', async () => {
  expect(handoffControlPrecondition()).toBeUndefined();
  let captured: ReturnType<typeof handoffControlPrecondition>;
  await withHandoffControlAuthority(() => {}, async () => { captured = handoffControlPrecondition(); captured!.check(); });
  expect(() => captured!.check()).toThrow('scope is retired');
  await expect(captured!.prepare()).rejects.toThrow('scope is retired');
});
