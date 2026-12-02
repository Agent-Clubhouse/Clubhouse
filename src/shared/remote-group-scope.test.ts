import { describe, expect, it } from 'vitest';
import { decodeGroupScopeQuery, encodeGroupScopeQuery, isGroupScopePreview } from './remote-group-scope';

describe('remote group scope query (#3999)', () => {
  it('round-trips app and project scopes', () => {
    for (const scope of [{ level: 'app', reach: 'local' }, { level: 'app', reach: 'network' }, { level: 'project', projectId: 'p q/&=', reach: 'network' }] as const) {
      expect(decodeGroupScopeQuery(encodeGroupScopeQuery(scope))).toEqual(scope);
    }
  });
  it.each([
    '', 'level=app', 'reach=local', 'level=app&reach=local&level=app', 'level=app&reach=local&reach=network', 'level=app&reach=local&extra=1',
    'level=app&reach=local&projectId=p', 'level=project&reach=local', 'level=project&reach=local&projectId=', 'level=app&reach=everywhere',
    'level=app&reach=%E0%A4%A', '=app&reach=local', 'level&reach=local', 'level=app&&reach=local', `level=app&reach=local&projectId=${'x'.repeat(600)}`,
    'level=project&reach=local&projectId=%0A',
  ])('refuses %j', query => {
    expect(decodeGroupScopeQuery(query)).toBeNull();
  });
  it('accepts a preview only for the asked target and scope with bounded member lists', () => {
    const target = { groupProjectId: 'gp' }, scope = { level: 'app', reach: 'local' } as const;
    const ok = { version: 1, target, scope, leaving: [{ address: 'a', name: 'A', projectId: 'p' }], returning: [] };
    expect(isGroupScopePreview(ok, target, scope)).toBe(true);
    expect(isGroupScopePreview({ ...ok, extra: 1 }, target, scope)).toBe(false);
    expect(isGroupScopePreview(ok, { groupProjectId: 'other' }, scope)).toBe(false);
    expect(isGroupScopePreview(ok, target, { level: 'app', reach: 'network' })).toBe(false);
    expect(isGroupScopePreview({ ...ok, leaving: Array.from({ length: 501 }, (_, i) => ({ address: `a${i}`, name: 'A' })) }, target, scope)).toBe(false);
    expect(isGroupScopePreview({ ...ok, returning: [{ address: 'a', name: 'A', path: '/private' }] }, target, scope)).toBe(false);
  });
});
