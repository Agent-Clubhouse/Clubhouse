import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => '/tmp/clubhouse-scope-host-test' } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./group-project-host', () => {
  class GroupProjectHostError extends Error { constructor(readonly code: string, message: string) { super(message); } }
  return { GroupProjectHostError, groupProjectHost: { previewScope: vi.fn(), boardRecordWitness: vi.fn() } };
});

import { createAnnexGroupScope } from './annex-group-scope-host';
import { GroupProjectHostError } from './group-project-host';

const OWNER = JSON.stringify(['aa', 'pin-1', 'controller', 'pair-1', 1]);
const target = { groupProjectId: 'gp_scope' };
const scope = { level: 'app', reach: 'network' } as const;
const answer = { scope, leaving: [{ address: 'a@host', name: 'Ada', projectId: 'p' }], returning: [{ address: 'b@host', name: 'Bo' }] };

function host(overrides: { record?: () => string | null; preview?: () => Promise<typeof answer> } = {}) {
  const record = vi.fn(overrides.record ?? (() => 'r1'));
  const preview = vi.fn(overrides.preview ?? (async () => structuredClone(answer)));
  return { record, preview, scope: createAnnexGroupScope({ record, preview: preview as never }) };
}

describe('annex group scope host (#3999)', () => {
  it('returns the native preview and an assertion over the group record, and calls nothing else', async () => {
    const h = host(), current = vi.fn();
    const result = await h.scope.read(target, scope, OWNER, current);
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
    await expect(h.scope.read(target, scope, OWNER, () => undefined)).rejects.toThrow('group_scope_stale');
  });
  it('a retired pair or request stops before the native preview runs', async () => {
    const h = host();
    await expect(h.scope.read(target, scope, OWNER, () => { throw new Error('group_scope_authorization_revoked'); })).rejects.toThrow('group_scope_authorization_revoked');
    await expect(h.scope.read(target, scope, '', () => undefined)).rejects.toThrow('group_scope_authorization_revoked');
    expect(h.preview).not.toHaveBeenCalled();
  });
  it('a retired pair after the preview yields no data', async () => {
    let live = true;
    const h = host({ preview: async () => { live = false; return structuredClone(answer); } });
    await expect(h.scope.read(target, scope, OWNER, () => { if (!live) throw new Error('group_scope_authorization_revoked'); })).rejects.toThrow('group_scope_authorization_revoked');
  });
  it('refuses a copy, a missing record and host errors with closed codes only', async () => {
    await expect(host({ record: () => null }).scope.read(target, scope, OWNER, () => undefined)).rejects.toThrow('group_scope_target_unavailable');
    for (const [code, expected] of [['not_host', 'group_scope_not_host'], ['not_found', 'group_scope_target_unavailable'], ['invalid', 'group_scope_invalid'],
      ['network_unavailable', 'group_scope_network_unavailable'], ['other', 'group_scope_unavailable']] as const) {
      const h = host({ preview: async () => { throw new GroupProjectHostError(code, '/private/host/path'); } });
      const error = await h.scope.read(target, scope, OWNER, () => undefined).catch(e => e as Error);
      expect(error.message).toBe(expected);
    }
    await expect(host().scope.read({ groupProjectId: '../x' }, scope, OWNER, () => undefined)).rejects.toThrow('group_scope_invalid');
    await expect(host().scope.read(target, { level: 'project', reach: 'local' } as never, OWNER, () => undefined)).rejects.toThrow('group_scope_invalid');
  });
});
