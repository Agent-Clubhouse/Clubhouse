import { describe, expect, it } from 'vitest';
import { rollupUsage } from './usage-rollup.mjs';
import { combineProjectRows, knownTokens, projectLabels, projectUsageRows, sumUsage, tokenShare, tokensPartial } from './usage-projects';

let n = 0;
const turn = (meta: Record<string, unknown>) => ({ ts: '2026-12-30T10:00:00.000Z', ns: 'core:usage', msg: 'Usage turn', meta: { recordId: `r${++n}`, role: 'agent', ...meta } });
function rowsFor(metas: Array<Record<string, unknown>>, names: Array<{ id: string; name: string; displayName?: string }> = []) {
  const out = rollupUsage(metas.map(turn), { groupBy: ['project'], alsoGroupBy: [['project', 'role']] });
  return projectUsageRows(out.rows, out.also[0], projectLabels(out.rows.map((r) => r.project!), names));
}

describe('usage by project', () => {
  it('takes the Dispatcher first, then the recorded project, and anything else as unattributed', () => {
    const out = rollupUsage([
      turn({ role: 'dispatcher', projectId: 'p1' }), turn({ projectId: 'p1' }), turn({}),
      ...['', 7, null, '/a/path', 'two words', '..', 'a..b', 'C:secret', 'c:', 'x'.repeat(129)].map((projectId) => turn({ projectId })),
      // Ids that spell a bucket's name stay projects.
      turn({ projectId: 'dispatcher' }), turn({ projectId: 'unattributed' }),
    ], { groupBy: ['project'] });
    expect(out.rows.map((r) => [r.project, r.turns])).toEqual([
      ['dispatcher', 1], ['project:dispatcher', 1], ['project:p1', 1], ['project:unattributed', 1], ['unattributed', 11],
    ]);
  });

  it('orders by known tokens, then by key, with unknown last', () => {
    const metas = [{ projectId: 'c', input: 5 }, { projectId: 'unknown-use' }, { projectId: 'a', output: 5 }, { projectId: 'zero', input: 0, output: 0 }, { projectId: 'b', input: 9 }];
    const order = ['project:b', 'project:a', 'project:c', 'project:zero', 'project:unknown-use'];
    expect(rowsFor(metas).map((r) => r.project)).toEqual(order);
    expect(rowsFor([...metas].reverse()).map((r) => r.project)).toEqual(order);
  });

  it('orders a project’s roles by known tokens too', () => {
    const [row] = rowsFor([{ projectId: 'a', role: 'helper', input: 1 }, { projectId: 'a', role: 'orchestrator', input: 9 }, { projectId: 'a', role: 'quick' }]);
    expect(row.roles.map((r) => r.role)).toEqual(['orchestrator', 'helper', 'quick']);
  });

  it('uses the whole id when the short one doesn’t tell two rows apart', () => {
    const rows = rowsFor([{ projectId: 'one_abcdef', input: 2 }, { projectId: 'two_abcdef', input: 1 }], [{ id: 'one_abcdef', name: 'Same' }, { id: 'two_abcdef', name: 'Same' }]);
    expect(rows.map((r) => r.label)).toEqual(['Same (one_abcdef)', 'Same (two_abcdef)']);
  });

  it('uses the project’s name when its display name is blank or isn’t text', () => {
    const label = (names: Record<string, unknown>) => rowsFor([{ projectId: 'p_111111', input: 1 }], [{ id: 'p_111111', ...names } as { id: string; name: string }])[0].label;
    for (const displayName of ['   ', '\n', '', 7, {}, null, undefined]) expect(label({ name: ' Real name ', displayName }), JSON.stringify(displayName)).toBe('Real name');
    expect(label({ name: 'Real name', displayName: ' Shown ' })).toBe('Shown');
    expect(label({ name: 7, displayName: {} })).toBe('Unavailable project (111111)');
  });

  it('never gives a project the exact label of another row', () => {
    const rows = rowsFor([{ projectId: 'p_111111', input: 3 }, { projectId: 'p_222222', input: 2 }, { role: 'dispatcher', input: 1 }], [
      { id: 'p_111111', name: 'Unavailable project (222222)' }, { id: 'p_222222', name: '  ' },
    ]);
    expect(new Set(rows.map((r) => r.label)).size).toBe(3);
  });

  it('combines providers’ rows into what one rollup over all of them gives', () => {
    const metas = [
      { provider: 'x', projectId: 'a', role: 'helper', input: 5, cachedInput: 2, output: 1 }, { provider: 'y', projectId: 'a', role: 'helper', output: 9 },
      { provider: 'y', projectId: 'a', role: 'quick' }, { provider: 'x', projectId: 'b', input: 0, output: 0 }, { provider: 'y', projectId: 'c', role: 'unknown' },
    ].map(turn);
    const all = rollupUsage(metas, { groupBy: ['project'], alsoGroupBy: [['project', 'role'], ['provider'], ['provider', 'project'], ['provider', 'project', 'role']] });
    const labels = projectLabels(all.rows.map((r) => r.project!), []);
    const each = ['x', 'y'].flatMap((provider) => projectUsageRows(all.also[2].filter((r) => r.provider === provider), all.also[3].filter((r) => r.provider === provider), labels));
    expect(combineProjectRows(each)).toEqual(projectUsageRows(all.rows, all.also[0], labels));
    expect(sumUsage(all.also[1])).toEqual(all.totals);
    expect(sumUsage([])).toMatchObject({ turns: 0, input: null, output: null });
  });

  it('knows a total from either side, and says when a turn left one out', () => {
    const totals = (metas: Array<Record<string, unknown>>) => rollupUsage(metas.map(turn)).totals;
    expect([knownTokens(totals([{ output: 15 }])), tokensPartial(totals([{ output: 15 }]))]).toEqual([15, true]);
    expect([knownTokens(totals([{}])), tokensPartial(totals([{}]))]).toEqual([null, true]);
    const zero = totals([{ input: 0, output: 0 }]);
    expect([knownTokens(zero), tokensPartial(zero), tokenShare(zero, zero)]).toEqual([0, false, null]);
    expect(tokenShare(zero, totals([{ input: 4, output: 0 }]))).toBe(0);
    expect(tokenShare(zero, undefined)).toBeNull();
    // Turns that said nothing at all still make a total a lower bound.
    expect(tokensPartial(totals([{ input: 1, output: 1 }, {}]))).toBe(true);
  });

  it('does not present overflowed totals or invalid denominators as token shares', () => {
    const totals = (metas: Array<Record<string, unknown>>) => rollupUsage(metas.map(turn)).totals;
    const huge = totals([{ input: 1e308, output: 1e308 }]);
    const repeated = totals([{ input: 1e308, output: 0 }, { input: 1e308, output: 0 }]);
    const combined = sumUsage([totals([{ input: 1e308 }]), totals([{ input: 1e308 }])]);
    for (const total of [huge, repeated, combined]) {
      expect(knownTokens(total)).toBeNull();
      expect(tokenShare(total, total)).toBeNull();
      expect(tokenShare(totals([{ input: 1 }]), total)).toBeNull();
    }
    const small = totals([{ input: 1, output: 0 }]);
    expect(tokenShare(small, { ...small, input: NaN })).toBeNull();
    expect(tokenShare(small, { ...small, input: -1 })).toBeNull();
    expect(tokenShare({ ...small, input: 1e308 }, { ...small, input: 1e-308 })).toBeNull();
  });
});
