import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const h = vi.hoisted(() => ({ dir: '', holdNextRead: null as Promise<void> | null, onRead: () => {} }));
vi.mock('fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs/promises')>();
  return {
    ...real,
    readFile: async (name: string, encoding: 'utf-8') => {
      const hold = h.holdNextRead;
      h.holdNextRead = null;
      try { return await real.readFile(name, encoding); } finally { h.onRead(); await hold; }
    },
  };
});
vi.mock('./group-project-paths', () => ({ hostStatePath: (id: string) => path.join(h.dir, `${id}.json`) }));

import { deliveryHold } from '../../shared/group-project-identity';
import { GroupHostStates, mintBoardIncarnation } from './group-project-host-state';

const BOARD = 'a'.repeat(32);
const write = (value: unknown) => fs.writeFileSync(path.join(h.dir, 'g1.json'), JSON.stringify(value));

beforeEach(() => { h.onRead = () => {}; h.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'group-host-state-')); });
afterEach(() => { fs.rmSync(h.dir, { recursive: true, force: true }); });

describe('GroupHostStates', () => {
  it('starts a new group project at zero, and finds what was saved after a restart', async () => {
    const states = new GroupHostStates();
    expect(await states.read('g1')).toEqual({ version: 1, seq: 0 });
    const board = mintBoardIncarnation();
    await states.save('g1', { version: 1, seq: 4, boardIncarnation: board });
    expect(await new GroupHostStates().read('g1')).toEqual({ version: 1, seq: 4, boardIncarnation: board });
  });

  it('keeps the earlier state when a save is refused', async () => {
    const states = new GroupHostStates();
    await states.save('g1', { version: 1, seq: 4 });
    const refuse = () => { throw new Error('stale'); };
    await expect(states.save('g1', { version: 1, seq: 5 }, { prepare: async () => {}, check: refuse })).rejects.toThrow('stale');
    expect((await states.read('g1')).seq).toBe(4);
    expect((await new GroupHostStates().read('g1')).seq).toBe(4);
  });

  it('never goes back to an older number when a first read finishes after a save', async () => {
    write({ version: 1, seq: 4 });
    const states = new GroupHostStates();
    let finish!: () => void;
    h.holdNextRead = new Promise((resolve) => { finish = resolve; });
    const slow = states.read('g1');
    await states.save('g1', { version: 1, seq: 5 });
    finish();
    expect((await slow).seq).toBe(5);
    expect((await states.read('g1')).seq).toBe(5);
  });

  it('does not bring back what was forgotten during a read', async () => {
    write({ version: 1, seq: 4 });
    const states = new GroupHostStates();
    let finish!: () => void;
    h.holdNextRead = new Promise((resolve) => { finish = resolve; });
    const found = new Promise<void>((resolve) => { h.onRead = resolve; });
    const slow = states.read('g1');
    await found;
    states.forget('g1');
    fs.rmSync(path.join(h.dir, 'g1.json'));
    finish();
    expect((await slow).seq).toBe(0);
  });

  it.each([
    ['another version', { version: 2, seq: 1 }],
    ['a negative number', { version: 1, seq: -1 }],
    ['a wrong board identity', { version: 1, seq: 1, boardIncarnation: 'x' }],
    ['a wrong mismatch', { version: 1, seq: 1, incarnationMismatch: { expected: BOARD } }],
  ])('refuses a file with %s', async (_what, value) => {
    write(value);
    await expect(new GroupHostStates().read('g1')).rejects.toThrow('Group project host state');
  });

  it('holds delivery on a copy for the most serious reason, until the host’s board is known', () => {
    const states = new GroupHostStates();
    const known = { version: 1 as const, seq: 1, boardIncarnation: BOARD };
    expect(states.copyHold('g1', { version: 1, seq: 1 })?.code).toBe('missing_incarnation');
    expect(states.copyHold('g1', known)).toBeNull();
    states.rollbackHolds.set('g1', deliveryHold('board_rollback', 'older'));
    expect(states.copyHold('g1', known)?.code).toBe('board_rollback');
    expect(states.copyHold('g1', { ...known, incarnationMismatch: { expected: BOARD, observed: 'missing', at: 'then' } })?.code).toBe('incarnation_mismatch');
    states.integrityHolds.set('g1', deliveryHold('invalid_post_id', 'bad'));
    expect(states.copyHold('g1', known)?.code).toBe('invalid_post_id');
    states.forget('g1');
    expect(states.held('g1')).toBeUndefined();
  });
});
