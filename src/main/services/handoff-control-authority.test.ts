import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('../telemetry/persist', () => ({ persist: { recovery: vi.fn(), timed: (_area: string, work: () => Promise<void>) => work() } }));
import { HandoffStore } from './handoff-store';
import { HandoffCommandStore } from './handoff-command-store';
import { HandoffService } from './handoff-service';
import { withHandoffControlAuthority } from './handoff-control-authority';
const machine = Array(16).fill('aa').join(':');
const actor = { agentId: 'sender', machine };
const offer = { to: { agentId: 'receiver', machine }, task: { title: 'Task', brief: 'Brief' }, mode: 'worktree' as const };
beforeEach(() => { state.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-human-')); });
afterEach(() => { fs.rmSync(state.dir, { recursive: true, force: true }); });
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
