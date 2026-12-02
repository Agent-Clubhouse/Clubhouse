import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => '/tmp/clubhouse-scope-host-test' } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./group-project-host', () => {
  class GroupProjectHostError extends Error { constructor(readonly code: string, message: string) { super(message); } }
  return { GroupProjectHostError, groupProjectHost: { previewScope: vi.fn(), boardRecordWitness: vi.fn(), isNetworkMember: vi.fn(), selfMachine: vi.fn(), get: vi.fn(), isReplica: vi.fn(), onChange: vi.fn() } };
});

import { createAnnexGroupScope } from './annex-group-scope-host';
import { GroupProjectHostError, groupProjectHost } from './group-project-host';

const OWNER = JSON.stringify(['aa', 'pin-1', 'controller', 'pair-1', 1]);
const ASKER = 'AA:01';
const target = { groupProjectId: 'gp_scope' };
const scope = { level: 'app', reach: 'network' } as const;
const answer = { scope, leaving: [{ address: 'a@host', name: 'Ada', projectId: 'p' }], returning: [{ address: 'b@host', name: 'Bo' }] };

function host(overrides: { record?: () => string | null; membership?: () => number; preview?: () => Promise<typeof answer> } = {}) {
  const record = vi.fn(overrides.record ?? (() => 'r1'));
  const membership = vi.fn(overrides.membership ?? (() => 0));
  const preview = vi.fn(overrides.preview ?? (async () => structuredClone(answer)));
  return { record, membership, preview, scope: createAnnexGroupScope({ record, membership, preview: preview as never }) };
}
/** The real roster gate over a mocked host: a Network member asking about a Network-reach group held here. */
function network(o: { member?: boolean; reach?: 'local' | 'network'; replica?: boolean; self?: string | null; found?: boolean } = {}) {
  vi.mocked(groupProjectHost.isNetworkMember).mockImplementation(machine => (o.member ?? true) && machine === ASKER.toLowerCase());
  vi.mocked(groupProjectHost.selfMachine).mockReturnValue(o.self === undefined ? 'host:01' : o.self);
  vi.mocked(groupProjectHost.get).mockResolvedValue((o.found ?? true) ? { id: 'gp_scope', scope: { level: 'app', reach: o.reach ?? 'network' } } as never : null);
  vi.mocked(groupProjectHost.isReplica).mockReturnValue(o.replica ?? false);
}

describe('annex group scope host (#3999)', () => {
  beforeEach(() => network());
  it('answers a Network member about a Network-reach group project held here', async () => {
    const h = host();
    expect((await h.scope.read(target, scope, OWNER, ASKER, () => undefined)).data.leaving).toEqual(answer.leaving);
    expect(groupProjectHost.isNetworkMember).toHaveBeenCalledWith(ASKER.toLowerCase());
  });
  it.each([
    ['a paired computer that is not a Network member', { member: false }],
    ['a group project whose reach is local', { reach: 'local' as const }],
    ['a copy rather than the host', { replica: true }],
    ['a group project that is not here', { found: false }],
    ['a host without a Network identity', { self: null }],
  ])('refuses %s with one indistinguishable code before any preview or record read', async (_name, setup) => {
    network(setup);
    const h = host();
    const error = await h.scope.read(target, scope, OWNER, ASKER, () => undefined).catch(e => e as Error);
    expect(error.message).toBe('group_scope_target_unavailable');
    expect(h.preview).not.toHaveBeenCalled(); expect(h.record).not.toHaveBeenCalled();
  });
  it('refuses an empty asker and a failing gate the same way', async () => {
    const h = host();
    await expect(h.scope.read(target, scope, OWNER, '', () => undefined)).rejects.toThrow('group_scope_target_unavailable');
    vi.mocked(groupProjectHost.get).mockRejectedValue(new Error('/private/path'));
    await expect(h.scope.read(target, scope, OWNER, ASKER, () => undefined)).rejects.toThrow('group_scope_target_unavailable');
    expect(h.preview).not.toHaveBeenCalled();
  });
  it('returns the native preview and an assertion over the group record, and calls nothing else', async () => {
    const h = host(), current = vi.fn();
    const result = await h.scope.read(target, scope, OWNER, ASKER, current);
    expect(result.data).toEqual({ version: 1, target, scope, leaving: answer.leaving, returning: answer.returning });
    expect(h.preview).toHaveBeenCalledTimes(1); expect(h.preview).toHaveBeenCalledWith('gp_scope', scope);
    expect(current).toHaveBeenCalled();
    expect(() => result.assertRecoveryCurrent()).not.toThrow();
    h.record.mockReturnValue('r2');
    expect(() => result.assertRecoveryCurrent()).toThrow('group_scope_stale');
  });
  it('a record that changes during the preview is stale before any data leaves', async () => {
    let n = 0;
    const h = host({ record: () => (n++ === 0 ? 'r1' : 'r2') });
    await expect(h.scope.read(target, scope, OWNER, ASKER, () => undefined)).rejects.toThrow('group_scope_stale');
  });
  it('a retired pair or request stops before the native preview runs', async () => {
    const h = host();
    await expect(h.scope.read(target, scope, OWNER, ASKER, () => { throw new Error('group_scope_authorization_revoked'); })).rejects.toThrow('group_scope_authorization_revoked');
    await expect(h.scope.read(target, scope, '', ASKER, () => undefined)).rejects.toThrow('group_scope_authorization_revoked');
    expect(h.preview).not.toHaveBeenCalled();
  });
  it('a retired pair after the preview yields no data', async () => {
    let live = true;
    const h = host({ preview: async () => { live = false; return structuredClone(answer); } });
    await expect(h.scope.read(target, scope, OWNER, ASKER, () => { if (!live) throw new Error('group_scope_authorization_revoked'); })).rejects.toThrow('group_scope_authorization_revoked');
  });
  it('refuses a copy, a missing record and host errors with closed codes only', async () => {
    await expect(host({ record: () => null }).scope.read(target, scope, OWNER, ASKER, () => undefined)).rejects.toThrow('group_scope_target_unavailable');
    for (const [code, expected] of [['not_host', 'group_scope_not_host'], ['not_found', 'group_scope_target_unavailable'], ['invalid', 'group_scope_invalid'],
      ['network_unavailable', 'group_scope_network_unavailable'], ['other', 'group_scope_unavailable']] as const) {
      const h = host({ preview: async () => { throw new GroupProjectHostError(code, '/private/host/path'); } });
      const error = await h.scope.read(target, scope, OWNER, ASKER, () => undefined).catch(e => e as Error);
      expect(error.message).toBe(expected);
    }
    await expect(host().scope.read({ groupProjectId: '../x' }, scope, OWNER, ASKER, () => undefined)).rejects.toThrow('group_scope_invalid');
    await expect(host().scope.read(target, { level: 'project', reach: 'local' } as never, OWNER, ASKER, () => undefined)).rejects.toThrow('group_scope_invalid');
  });
  it('binds the membership revision too: a change during or after the preview is stale', async () => {
    let n = 0;
    await expect(host({ membership: () => n++ }).scope.read(target, scope, OWNER, ASKER, () => undefined)).rejects.toThrow('group_scope_stale');
    let rev = 3;
    const h = host({ membership: () => rev });
    const result = await h.scope.read(target, scope, OWNER, ASKER, () => undefined);
    expect(() => result.assertRecoveryCurrent()).not.toThrow();
    rev = 4;
    expect(() => result.assertRecoveryCurrent()).toThrow('group_scope_stale');
  });
  it('counts membership changes the host announces, and only for that group project', async () => {
    vi.mocked(groupProjectHost.onChange).mockClear();
    const h = createAnnexGroupScope({ record: () => 'r1', preview: (async () => structuredClone(answer)) as never });
    const result = await h.read(target, scope, OWNER, ASKER, () => undefined);
    const listener = vi.mocked(groupProjectHost.onChange).mock.calls[0]?.[0] as (c: { groupProjectId: string; part: string }) => void;
    expect(listener).toBeTypeOf('function');
    listener({ groupProjectId: 'gp_other', part: 'membership' });
    listener({ groupProjectId: 'gp_scope', part: 'board' });
    expect(() => result.assertRecoveryCurrent()).not.toThrow();
    listener({ groupProjectId: 'gp_scope', part: 'membership' });
    expect(() => result.assertRecoveryCurrent()).toThrow('group_scope_stale');
  });
  it('caps previews in flight per asker, releases them, and leaves other askers alone', async () => {
    const release: Array<() => void> = [];
    const h = host({ preview: () => new Promise(resolve => { release.push(() => resolve(structuredClone(answer))); }) });
    const run = (asker: string) => h.scope.read(target, scope, OWNER, asker, () => undefined);
    const held = Array.from({ length: 8 }, () => run(ASKER));
    await expect(run(ASKER.toUpperCase())).rejects.toThrow('group_scope_busy');
    network();
    await vi.waitFor(() => expect(release.length).toBe(8));
    release.forEach(r => r()); await Promise.all(held);
    const again = run(ASKER); await vi.waitFor(() => expect(release.length).toBe(9)); release[8](); await again;
  });
  it('a refused or failed read frees its slot', async () => {
    network({ member: false });
    const h = host();
    for (let i = 0; i < 20; i++) await expect(h.scope.read(target, scope, OWNER, ASKER, () => undefined)).rejects.toThrow('group_scope_target_unavailable');
  });
  it('a preview too big to carry is group_scope_too_large, not unavailable', async () => {
    const wide = Array.from({ length: 200 }, (_, i) => ({ address: `a${i}@host`.padEnd(400, 'x'), name: 'n'.repeat(400) }));
    const big = host({ preview: async () => ({ scope, leaving: wide, returning: [] }) });
    await expect(big.scope.read(target, scope, OWNER, ASKER, () => undefined)).rejects.toThrow('group_scope_too_large');
    const many = Array.from({ length: 501 }, (_, i) => ({ address: `a${i}`, name: 'n' }));
    await expect(host({ preview: async () => ({ scope, leaving: [], returning: many }) }).scope.read(target, scope, OWNER, ASKER, () => undefined)).rejects.toThrow('group_scope_too_large');
  });
});
