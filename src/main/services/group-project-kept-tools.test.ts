import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { MembershipPatch, MemberSwitchChange, QueuedWrite, WriteResult } from '../../shared/group-project-network';

const h = vi.hoisted(() => ({ dir: '' }));
vi.mock('./group-project-paths', () => ({
  networkKeptToolsPath: () => path.join(h.dir, 'kept.json'),
  networkAcceptedPath: () => path.join(h.dir, 'accepted.json'),
}));

import { KeptTools } from './group-project-kept-tools';

const change = (id: string, tools: MemberSwitchChange): QueuedWrite => ({
  id, groupProjectId: 'g1', author: { label: 'user' }, queuedAt: '2026-06-01T00:00:00Z',
  write: { op: 'membership', patch: { set: {}, memberTools: { 'agent@aa': tools } } as unknown as MembershipPatch },
});
const applied = (id: string, seq: number): WriteResult => ({ id, status: 'applied', seq });
const row = (tools: string[]) => ({ groupProjectId: 'g1', address: 'agent@aa', tools });

beforeEach(() => { h.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kept-tools-')); });
afterEach(() => { fs.rmSync(h.dir, { recursive: true, force: true }); });

describe('KeptTools', () => {
  it('keeps off what a refused change turned off, until a host takes a change that decides it', async () => {
    const kept = new KeptTools();
    await kept.keepSwitches(change('a', { off: ['post_bulletin', 'clear_topic'], on: [] }), false);
    expect(await new KeptTools().load()).toEqual([row(['post_bulletin', 'clear_topic'])]);
    await kept.keepSwitches(change('b', { off: [], on: ['clear_topic'] }), false);
    expect(await kept.load()).toEqual([row(['post_bulletin', 'clear_topic'])]);
    await kept.keepSwitches(change('c', { off: [], on: ['clear_topic'] }), true);
    expect(await kept.load()).toEqual([row(['post_bulletin'])]);
  });

  it('turns nothing back on once the answer no longer holds, but still keeps tools off', async () => {
    const kept = new KeptTools();
    const stale = () => { throw new Error('stale'); };
    await kept.keepSwitches(change('a', { off: ['post_bulletin'], on: [] }), false, stale);
    await expect(kept.keepSwitches(change('b', { off: [], on: ['post_bulletin'] }), true, stale)).rejects.toThrow('stale');
    expect(await kept.load()).toEqual([row(['post_bulletin'])]);
  });

  it('keeps the latest accepted change for a member, building on an earlier one the copy has not caught up with', async () => {
    const kept = new KeptTools();
    await kept.keepAccepted([change('a', { off: ['post_bulletin'], on: [] })], [applied('a', 5)], async () => 1);
    await kept.keepAccepted([change('b', { off: ['clear_topic'], on: [] })], [applied('b', 7)], async () => 1);
    await kept.keepAccepted([change('old', { off: ['subscribe_topic'], on: [] })], [applied('old', 6)], async () => 1);
    expect(await kept.loadAccepted()).toEqual([{ ...row(['post_bulletin', 'clear_topic']), seq: 7 }]);
    // Caught up past both: only what this change says.
    await kept.keepAccepted([change('c', { off: ['subscribe_topic'], on: [] })], [applied('c', 9)], async () => 8);
    expect(await kept.loadAccepted()).toEqual([{ ...row(['subscribe_topic']), seq: 9 }]);
  });

  it('keeps nothing for a change the host refused', async () => {
    const kept = new KeptTools();
    await kept.keepAccepted([change('a', { off: ['post_bulletin'], on: [] })], [{ id: 'a', status: 'refused', reason: 'no' }], async () => 1);
    expect(await kept.loadAccepted()).toEqual([]);
  });

  it('refuses a file with one wrong row, rather than turning that member’s tools back on', async () => {
    fs.writeFileSync(path.join(h.dir, 'kept.json'), JSON.stringify({ version: 1, items: [row(['post_bulletin']), { groupProjectId: 'g1', address: 'agent@aa' }] }));
    await expect(new KeptTools().load()).rejects.toThrow('unreadable');
  });
});
