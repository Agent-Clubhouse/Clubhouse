import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { GroupProjectNetworkRefusal, GroupProjectOperation } from '../../shared/group-project-types';

const h = vi.hoisted(() => ({ dir: '', active: true, holdNextRead: null as Promise<void> | null }));
const file = (name: string) => path.join(h.dir, `${name}.json`);
vi.mock('fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs/promises')>();
  return {
    ...real,
    readFile: async (name: string, encoding: 'utf-8') => {
      const hold = h.holdNextRead;
      h.holdNextRead = null;
      try { return await real.readFile(name, encoding); } finally { await hold; }
    },
  };
});
vi.mock('./group-project-paths', () => ({
  networkOutboxPath: () => file('outbox'),
  networkRefusalsPath: () => file('refusals'),
  networkOperationsPath: () => file('operations'),
}));
vi.mock('./group-project-registry', () => ({ groupProjectRegistry: { touch: vi.fn() } }));
vi.mock('./group-project-write-authority', () => ({
  assertGroupWriteCurrent: vi.fn(), groupWritePrecondition: (): undefined => undefined, withoutGroupWriteScope: (run: () => void) => run(),
}));
vi.mock('./group-change-signal', () => ({ markBoardChanged: vi.fn() }));
vi.mock('./log-failure', () => ({ logFailure: vi.fn() }));
vi.mock('./pairing-bindings', () => ({ capturePairing: () => () => h.active, recordActive: () => h.active, remotePeers: (peers: string[]) => peers }));

import type { KeptTools } from './group-project-kept-tools';
import { GroupWriteOutbox, underPairing, whileActive, type OutboxItem } from './group-project-outbox';

const item = (id: string, more: Partial<OutboxItem> = {}): OutboxItem => ({
  id, host: 'aa', groupProjectId: 'g1', author: { label: 'user' }, queuedAt: new Date().toISOString(), write: { op: 'deleteTopic', topic: 'news' }, ...more,
});
const attempt = { version: 1 as const, batchId: 'b', since: 's', sourceMachine: 'me', host: 'aa', payloadHash: 'p' };
const saved = <T>(name: string) => (JSON.parse(fs.readFileSync(file(name), 'utf8')) as { items: T[] }).items;
const ids = (items: readonly { id: string }[]) => items.map((entry) => entry.id);

const keepSwitches = vi.fn<KeptTools['keepSwitches']>();
const notifyRefusal = vi.fn<(refusal: GroupProjectNetworkRefusal) => void>();
const open = () => new GroupWriteOutbox({ keepSwitches } as unknown as KeptTools, notifyRefusal);
const add = (outbox: GroupWriteOutbox, ...added: OutboxItem[]) => outbox.edit((items) => ({ items: [...items, ...added], result: undefined }));

beforeEach(() => {
  h.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'group-outbox-'));
  h.active = true;
  keepSwitches.mockReset().mockResolvedValue(undefined);
  notifyRefusal.mockReset();
});
afterEach(() => { fs.rmSync(h.dir, { recursive: true, force: true }); });

describe('waiting changes', () => {
  it('keeps both of two changes made at once, across a restart', async () => {
    const outbox = open();
    await Promise.all([add(outbox, item('a')), add(outbox, item('b'))]);
    expect(ids(await open().load())).toEqual(['a', 'b']);
  });

  it('keeps a change saved while someone else’s first read was still under way', async () => {
    const outbox = open();
    let finish!: () => void;
    h.holdNextRead = new Promise((resolve) => { finish = resolve; });
    const slow = outbox.load();
    await add(outbox, item('a'));
    finish();
    expect(ids(await slow)).toEqual(['a']);
    await add(outbox, item('b'));
    expect(ids(saved('outbox'))).toEqual(['a', 'b']);
  });

  it('saves nothing when an edit changes nothing', async () => {
    const outbox = open();
    expect(await outbox.edit((items) => ({ items, result: 'same', unchanged: true }))).toBe('same');
    expect(fs.existsSync(file('outbox'))).toBe(false);
  });

  it('saves nothing once the answer behind an edit no longer holds', async () => {
    const outbox = open();
    let holds = true;
    const edit = outbox.edit((items) => { holds = false; return { items: [...items, item('a')], result: undefined }; }, () => { if (!holds) throw new Error('stale'); });
    await expect(edit).rejects.toThrow('stale');
    expect(await outbox.load()).toEqual([]);
  });

  it('does not take a missing file for an empty queue after a save failed with changes waiting', async () => {
    const outbox = open();
    await add(outbox, item('a'));
    fs.rmSync(file('outbox'));
    fs.mkdirSync(file('outbox'));
    await expect(add(outbox, item('b'))).rejects.toThrow();
    fs.rmdirSync(file('outbox'));
    await expect(outbox.load()).rejects.toMatchObject({ code: 'outcome_unknown' });
  });

  it('takes back a claim without touching the other changes', async () => {
    const outbox = open();
    await add(outbox, item('a', { attempt }), item('b', { attempt }));
    await outbox.clearAttempts([item('a')]);
    expect((await outbox.load()).map((entry) => entry.attempt !== undefined)).toEqual([false, true]);
  });
});

describe('answers', () => {
  it('records the first answer only, but lets an unknown outcome be answered later', async () => {
    const outbox = open();
    expect(await outbox.settle(item('a'), { status: 'unknown', since: 's', reason: 'r' })).toBe(true);
    await outbox.settle(item('a'), { status: 'applied' });
    await outbox.settle(item('a'), { status: 'refused', reason: 'late' });
    expect(saved<GroupProjectOperation>('operations')).toMatchObject([{ id: 'a', section: 'cleanup', outcome: { status: 'applied' } }]);
  });

  it('keeps a refused change’s tools off before it records the answer', async () => {
    const outbox = open();
    keepSwitches.mockImplementation(async () => { expect(fs.existsSync(file('operations'))).toBe(false); });
    await outbox.settle(item('a'), { status: 'refused', reason: 'no' });
    expect(keepSwitches).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }), false, undefined);
  });

  it('reads a malformed saved answer as no answer', async () => {
    const good = { id: 'a', groupProjectId: 'g1', op: 'update', section: 'details', author: { label: 'user' }, since: 's', settledAt: new Date().toISOString(), outcome: { status: 'applied' } };
    fs.writeFileSync(file('operations'), JSON.stringify({ version: 1, items: [good, { ...good, id: 'b', outcome: { status: 'done' } }, { ...good, id: 'c', settledAt: 'never' }] }));
    expect(ids(await open().settled.load())).toEqual(['a']);
  });

  it('keeps an unknown change waiting when its outcome can’t be saved', async () => {
    const outbox = open();
    await add(outbox, item('a', { attempt }));
    fs.mkdirSync(file('operations'));
    await expect(outbox.archiveUnknown([item('a', { attempt })])).rejects.toThrow('Could not preserve the unknown outcome');
    expect(ids(await outbox.load())).toEqual(['a']);
  });
});

describe('refusals', () => {
  it('keeps and announces a refusal once, whatever the notice does', async () => {
    const outbox = open();
    notifyRefusal.mockImplementation(() => { throw new Error('no window'); });
    await outbox.recordRefusal(item('a'), 'Not allowed.');
    await outbox.recordRefusal(item('a'), 'Not allowed.');
    expect(ids(saved('refusals'))).toEqual(['a']);
    expect(notifyRefusal).toHaveBeenCalledTimes(1);
    expect(saved('operations')).toMatchObject([{ id: 'a', outcome: { status: 'refused' } }]);
  });

  it('leaves the change’s own answer alone when only part of it was refused', async () => {
    await open().recordRefusal(item('a'), 'One member is not known.', { settle: false });
    expect(saved('refusals')).toMatchObject([{ id: 'a', reason: 'One member is not known.' }]);
    expect(fs.existsSync(file('operations'))).toBe(false);
  });

  it('clears a group project’s refusals and their statuses, and nothing else', async () => {
    const outbox = open();
    await outbox.recordRefusal(item('a'), 'no');
    await outbox.recordRefusal(item('b', { groupProjectId: 'g2' }), 'no');
    await outbox.settle(item('c'), { status: 'applied' });
    await outbox.dismissRefusals('g1');
    expect(ids(saved('refusals'))).toEqual(['b']);
    expect(ids(saved('operations'))).toEqual(['b', 'c']);
  });
});

describe('pairing', () => {
  it('stops work for changes whose pairing ended', () => {
    const fence = whileActive([item('a')]);
    expect(fence).not.toThrow();
    h.active = false;
    expect(fence).toThrow();
  });

  it('ends quietly when the pairing ends during the work, and passes on any other failure', async () => {
    const work = underPairing('aa', async (_pairing, fence) => { h.active = false; fence(); return 'done'; });
    expect(await work).toBeUndefined();
    await expect(underPairing('aa', async () => { throw new Error('disk full'); })).rejects.toThrow('disk full');
  });
});
