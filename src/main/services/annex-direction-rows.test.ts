import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionDirection } from '../../shared/connection-grants';
import type { WireDirection } from './connection-directions-network';
import { isLinked, mergeRow, nameIn, pairOf, peersFor, sourcesOf, toWire } from './annex-direction-rows';

const fx = vi.hoisted(() => ({
  remoteName: vi.fn<(address: string) => string | undefined>(),
  collect: vi.fn<typeof import('./persisted-bindings').collectSourcesByPair>(),
  bindings: vi.fn<(id: string) => Array<{ targetId: string; disabledTools?: string[] }>>(),
}));
vi.mock('./annex-agent-call-peers', () => ({
  CLOCK_SKEW_MS: 300_000,
  isNetworkComputer: (machine: string) => ['peer', 'other'].includes(machine),
}));
vi.mock('./annex-agent-names', () => ({ remoteAgentName: fx.remoteName }));
vi.mock('./persisted-bindings', () => ({
  collectSourcesByPair: fx.collect,
  persistedPairKey: (from: string, to: string) => from + '>' + to,
}));
vi.mock('./clubhouse-mcp/binding-manager', () => ({ bindingManager: { getBindingsForAgent: fx.bindings } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

const now = '2026-10-01T00:00:00.000Z';
const old = '2026-09-01T00:00:00.000Z';
const ahead = '2026-10-01T00:05:00.001Z';
const origin = { self: 'home', machine: 'peer', now: Date.parse(now) };
const local = { agentId: 'a' };
const remote = { agentId: 'b', machineId: 'peer' };
const pair = { from: local, to: remote };
const saved: ConnectionDirection = { ...pair, disabledTools: ['wake'], updatedAt: old };
const row: WireDirection = {
  from: { agentId: 'a', machine: 'HOME', name: 'Here' },
  to: { agentId: 'b', machine: 'PEER', name: 'There' },
  link: true, disabledTools: ['read_output'], updatedAt: now,
};
const source = { agentId: 'maker', machineId: 'peer', createdAt: old };
const authored = { ...row, userLink: false, agentLinks: [source], setByAgent: 'maker' };
const describeAgent = vi.fn<Parameters<typeof toWire>[2]>();

beforeEach(() => {
  describeAgent.mockResolvedValue(undefined);
  fx.collect.mockResolvedValue({ bySource: new Map(), failed: [] });
  fx.bindings.mockReturnValue([]);
});
afterEach(() => { vi.resetAllMocks(); });

describe('direction recipients and sources', () => {
  it('counts user, card and live agent sources independently of removal history', () => {
    expect(isLinked(undefined)).toBe(false);
    expect(isLinked({ ...saved, agentLinks: [{ ...source, removedAt: now }] })).toBe(false);
    expect(isLinked({ ...saved, link: { createdAt: old } })).toBe(true);
    expect(isLinked({ ...saved, cardLink: { createdAt: old } })).toBe(true);
    expect(isLinked({ ...saved, agentLinks: [source] })).toBe(true);
  });

  it('excludes implicit and explicit self, lowercases and deduplicates in endpoint order', () => {
    expect(peersFor(pair, 'home')).toEqual(['peer']);
    expect(peersFor({ from: { ...local, machineId: 'HOME' }, to: local }, 'home')).toEqual([]);
    expect(peersFor({ from: remote, to: { ...local, machineId: 'PEER' } }, 'home')).toEqual(['peer']);
    expect(peersFor({ from: remote, to: { ...local, machineId: 'OTHER' } }, 'home')).toEqual(['peer', 'other']);
  });
});

describe('toWire', () => {
  it('looks up each name at its own end and sends only wire fields', async () => {
    describeAgent.mockResolvedValue({ name: 'Here' });
    fx.remoteName.mockReturnValue('There');
    expect(await toWire({
      ...saved, to: { ...remote, machineId: 'PEER' }, enabledTools: ['local'], inactive: true,
      cardLink: { createdAt: old }, agentLinks: [source], setByAgent: 'maker',
    }, 'HOME', describeAgent)).toStrictEqual({
      from: { agentId: 'a', machine: 'home', name: 'Here' },
      to: { agentId: 'b', machine: 'peer', name: 'There' },
      disabledTools: ['wake'], updatedAt: old, link: true, userLink: false, cardLink: true,
      agentLinks: [source], removedByUser: false, toolsProtected: true, setByAgent: 'maker',
    });
    expect(describeAgent.mock.calls).toEqual([['a']]);
    expect(fx.remoteName.mock.calls).toEqual([['b@peer']]);
    expect(fx.collect).not.toHaveBeenCalled();
  });

  it('omits missing names and protection on a remote sender, retaining tombstones', async () => {
    const agentLinks = [{ ...source, removedAt: now }];
    expect(await toWire({ ...saved, from: remote, to: local, removedByUser: true, agentLinks }, 'home', describeAgent))
      .toStrictEqual({
        from: { agentId: 'b', machine: 'peer' }, to: { agentId: 'a', machine: 'home' },
        disabledTools: ['wake'], updatedAt: old, link: false, userLink: false, cardLink: false,
        removedByUser: true, agentLinks,
      });
  });

  it('defaults missing sources to an empty list and omits protection without agent links', async () => {
    describeAgent.mockResolvedValue({ name: '' });
    expect(await toWire(saved, 'home', describeAgent)).toStrictEqual({
      from: { agentId: 'a', machine: 'home' }, to: { agentId: 'b', machine: 'peer' },
      disabledTools: ['wake'], updatedAt: old, link: false, userLink: false, cardLink: false,
      agentLinks: [], removedByUser: false,
    });
  });

  it('protects a user link or user-edited switches even with a live agent source', async () => {
    const direction = { ...saved, agentLinks: [source] };
    expect(await toWire(direction, 'home', describeAgent)).toMatchObject({
      link: true, userLink: false, cardLink: false, toolsProtected: true,
    });
    expect(await toWire({ ...direction, link: { createdAt: old }, setByAgent: 'maker' }, 'home', describeAgent))
      .toMatchObject({ link: true, userLink: true, toolsProtected: true });
    expect(fx.collect).not.toHaveBeenCalled();
  });

  it('propagates a failed local description', async () => {
    describeAgent.mockRejectedValue(new Error('inventory unavailable'));
    await expect(toWire(saved, 'home', describeAgent)).rejects.toThrow('inventory unavailable');
  });

  it('protects switches when a different source holds the pair or inspection fails', async () => {
    const send = () => toWire({ ...saved, agentLinks: [source], setByAgent: 'maker' }, 'home', describeAgent);
    const key = 'a>b@peer';
    fx.collect.mockResolvedValueOnce({
      bySource: new Map([['network-agent-connections', new Set([key])], ['canvas', new Set(['a>b@other'])]]), failed: [],
    });
    expect((await send()).toolsProtected).toBe(false);
    fx.collect.mockResolvedValueOnce({ bySource: new Map([['canvas', new Set([key])]]), failed: [] });
    expect((await send()).toolsProtected).toBe(true);
    fx.collect.mockResolvedValueOnce({ bySource: new Map(), failed: ['canvas'] });
    expect((await send()).toolsProtected).toBe(true);
  });
});

describe('incoming directions', () => {
  it('requires a valid wire row between these exact machines in either orientation', () => {
    expect(pairOf(row, origin)).toStrictEqual(pair);
    const incoming = { ...row, from: row.to, to: row.from };
    expect(pairOf(incoming, origin)).toStrictEqual({ from: remote, to: local });
    expect(nameIn(row, pair)).toEqual({ 'b@peer': 'There' });
    expect(nameIn(incoming, { from: remote, to: local })).toEqual({ 'b@peer': 'There' });
    expect(pairOf({ ...row, updatedAt: 'bad' }, origin)).toBeUndefined();
    expect(pairOf({ ...row, from: { ...row.from, machine: 'other' } }, origin)).toBeUndefined();
    expect(pairOf({ ...row, to: { ...row.to, machine: 'other' } }, origin)).toBeUndefined();
  });

  it('learns only a nonempty remote name of at most 200 characters', () => {
    const read = (name: unknown) => nameIn({ ...row, to: { ...row.to, name: name as string } }, pair);
    const limit = 'n'.repeat(200);
    expect(read(limit)).toEqual({ 'b@peer': limit });
    for (const invalid of ['', limit + 'n', undefined, ['not text']]) expect(read(invalid)).toEqual({});
  });

  it('preserves legacy card ownership and rejects active sources under a false link', () => {
    expect(sourcesOf(row, { ...saved, cardLink: { createdAt: old } }, origin))
      .toEqual({ userLink: false, cardLink: true, agentLinks: [], active: true });
    expect(sourcesOf(row, undefined, origin)).toEqual({ userLink: true, cardLink: false, agentLinks: [], active: true });
    expect(sourcesOf({ ...authored, link: false }, undefined, origin)).toBeUndefined();
    const both = { ...saved, cardLink: { createdAt: old }, link: { createdAt: old } };
    expect(sourcesOf(row, both, origin)).toMatchObject({ userLink: true, cardLink: true });
    expect(sourcesOf({ ...row, link: false }, both, origin)).toMatchObject({ userLink: false, cardLink: false, active: false });
    expect(sourcesOf({ ...row, userLink: true }, both, origin)).toMatchObject({ userLink: true, cardLink: false });
  });

  it('accepts creations only from the sender and sanitizes dates and metadata', () => {
    const agentLinks = [
      { ...source, machineId: 'home' }, { ...source, machineId: 'other' },
      { ...source, machineId: 'stranger', removedByUser: true, removedAt: now },
      { ...source, createdAt: 'bad' }, { ...source, agentId: '' },
      { ...source, machineId: 'PEER', name: 'Maker', createdAt: ahead, extra: 'private' },
    ];
    expect(sourcesOf({ ...authored, agentLinks }, undefined, origin)).toStrictEqual({
      userLink: false, cardLink: false, active: true, agentLinks: [{ ...source, name: 'Maker', createdAt: now }],
    });
  });

  it('discards malformed sources before capping the first 50 valid creators', () => {
    const read = (agentLinks: unknown) =>
      sourcesOf({ ...authored, agentLinks: agentLinks as WireDirection['agentLinks'] }, undefined, origin).agentLinks;
    const max = 'a'.repeat(200);
    const valid = [{ ...source, agentId: max }, ...Array.from({ length: 49 }, (_, i) => ({ ...source, agentId: String(i) }))];
    expect(read({})).toEqual([]);
    expect(read([
      null, { ...source, agentId: 1 }, { ...source, agentId: max + 'a' }, { ...source, machineId: 3 },
      ...valid, { ...source, agentId: 'overflow' },
    ])).toEqual(valid);
  });

  it('sanitizes optional fields independently and allows exactly five minutes of skew', () => {
    const name = 'n'.repeat(200);
    const edge = '2026-10-01T00:05:00.000Z';
    const agentLinks = [
      { ...source, name, createdAt: edge, removedAt: ahead },
      { ...source, agentId: 'two', name: name + 'n', removedAt: 'invalid' },
      { ...source, agentId: 'three', name: ['not text'], removedByUser: 1 },
    ] as WireDirection['agentLinks'];
    expect(sourcesOf({ ...authored, agentLinks }, undefined, origin).agentLinks).toStrictEqual([
      { ...source, name, createdAt: edge, removedAt: now },
      { ...source, agentId: 'two' }, { ...source, agentId: 'three' },
    ]);
  });

  it('limits non-creator removals to user actions or clearing the matching user tombstone', () => {
    const ours = { ...source, machineId: 'home', removedAt: now };
    const removed = { ...ours, removedByUser: true };
    const receive = (agentLinks: unknown[], current?: ConnectionDirection) =>
      sourcesOf({ ...authored, link: false, agentLinks: agentLinks as WireDirection['agentLinks'] }, current, origin);
    expect(receive([ours, removed])).toEqual({ userLink: false, cardLink: false, active: false, agentLinks: [removed] });
    expect(receive([ours], { ...saved, agentLinks: [removed] }).agentLinks).toEqual([ours]);
    const unrelated = [{ ...removed, agentId: 'another' }, { ...removed, machineId: 'other' }, ours];
    expect(receive([ours], { ...saved, agentLinks: unrelated }).agentLinks).toEqual([]);
    expect(receive([{ ...removed, removedAt: 'invalid' }, { ...ours, removedByUser: 1 }]).agentLinks).toEqual([]);
  });
});

function merge(wire: WireDirection, current?: ConnectionDirection) {
  return mergeRow(wire, pairOf(wire, origin), current, sourcesOf(wire, current, origin), origin);
}

describe('mergeRow', () => {
  it('filters and deduplicates tool names, clamps future edits and preserves link creation', async () => {
    const link = { createdAt: old };
    const longest = 'y'.repeat(100);
    const tools = Array.from({ length: 49 }, (_, i) => 'tool_' + i);
    const disabledTools = [longest, '', longest, null, longest + 'y', ...tools, 'overflow'];
    expect(await merge({ ...row, updatedAt: ahead, disabledTools }, { ...saved, link }))
      .toStrictEqual({ ...pair, link, disabledTools: [longest, ...tools], updatedAt: now });
  });

  it('requires a live source by this agent on the sender before accepting its edit', async () => {
    expect(await merge({ ...authored, setByAgent: 'other' })).toBeUndefined();
    expect(await merge({ ...authored, agentLinks: [{ ...source, removedAt: now }] })).toBeUndefined();
    expect(await merge(authored)).toStrictEqual({
      ...pair, disabledTools: ['read_output'], updatedAt: now, agentLinks: [source], setByAgent: 'maker',
    });
  });

  it('does not treat a same-named maker on another computer as the author', async () => {
    // Exercise the author's machine check independently of the earlier sourcesOf filter.
    const agentLinks = [{ ...source, machineId: 'other' }];
    const sources = { userLink: false, cardLink: false, active: true, agentLinks };
    expect(await mergeRow({ ...authored, agentLinks }, pair, undefined, sources, origin)).toBeUndefined();
  });

  it('preserves local switches, author and edit time when only sources may change', async () => {
    const current = { ...saved, setByAgent: 'other' };
    expect(await merge(authored, current)).toStrictEqual({ ...current, agentLinks: [source] });
    for (const held of [{ link: { createdAt: old } }, { cardLink: { createdAt: old } }]) {
      const owned = { ...saved, ...held, setByAgent: 'maker' };
      expect(await merge(authored, owned)).toStrictEqual({ ...owned, agentLinks: [source] });
    }
    expect(await merge({ ...authored, setByAgent: 'stranger' }, saved)).toStrictEqual({ ...saved, agentLinks: [source] });
  });

  it('blocks agent resurrection but accepts an explicit user reconnect', async () => {
    const removed = { ...saved, removedByUser: true };
    expect(await merge(authored, removed)).toBeUndefined();
    expect(await merge({ ...row, removedByUser: false }, removed)).toStrictEqual({
      ...pair, disabledTools: row.disabledTools, updatedAt: now, link: { createdAt: now },
    });
  });

  it('requires an explicit reconnect with a user or card source to clear a removal', async () => {
    const removed = { ...saved, removedByUser: true };
    expect(await merge(row, removed)).toHaveProperty('removedByUser', true);
    expect(await merge({ ...row, link: false, removedByUser: false }, removed)).toHaveProperty('removedByUser', true);
    const card = { ...row, removedByUser: false, userLink: false, cardLink: true };
    expect(await merge(card, removed)).toStrictEqual({
      ...pair, disabledTools: row.disabledTools, updatedAt: now, cardLink: { createdAt: now },
    });
    expect((await merge(card, { ...saved, cardLink: { createdAt: old } })).cardLink).toEqual({ createdAt: old });
  });

  it('honors removal only from a user and ignores protection asserted for the local sender', async () => {
    expect(await merge({ ...row, link: false, removedByUser: true, toolsProtected: true }))
      .toStrictEqual({ ...pair, disabledTools: row.disabledTools, updatedAt: now, removedByUser: true });
    expect(await merge({ ...authored, removedByUser: true })).not.toHaveProperty('removedByUser');
  });

  it('allows the same author to edit until another source holds the local direction', async () => {
    const current = { ...saved, setByAgent: 'maker', agentLinks: [source] };
    expect(await merge(authored, current)).toStrictEqual({ ...current, disabledTools: ['read_output'], updatedAt: now });
    fx.collect.mockResolvedValue({ bySource: new Map([['canvas', new Set(['a>b@peer'])]]), failed: [] });
    expect(await merge(authored, current)).toStrictEqual(current);
    expect(fx.bindings).not.toHaveBeenCalled();
  });

  it('uses only matching live switches when other sources cannot be read', async () => {
    fx.collect.mockResolvedValue({ bySource: new Map(), failed: ['canvas'] });
    fx.bindings.mockReturnValue([{ targetId: 'b@other', disabledTools: ['wrong'] }]);
    expect(await merge(authored)).toBeUndefined();
    fx.bindings.mockReturnValue([{ targetId: 'b@peer', disabledTools: ['send_file'] }]);
    expect(await merge(authored)).toStrictEqual({ ...pair, disabledTools: ['send_file'], updatedAt: now, agentLinks: [source] });
    fx.bindings.mockReturnValue([{ targetId: 'b@peer' }]);
    expect((await merge(authored)).disabledTools).toEqual([]);
    expect(fx.bindings).toHaveBeenLastCalledWith('a');
  });

  it('records explicit remote protection even when false', async () => {
    expect(await merge({ ...authored, from: row.to, to: row.from, toolsProtected: false })).toStrictEqual({
      from: remote, to: local, disabledTools: row.disabledTools, updatedAt: now,
      agentLinks: [source], setByAgent: 'maker', agentToolsProtected: false,
    });
    expect(fx.collect).not.toHaveBeenCalled();
  });
});
