import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => '/nonexistent' } }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));

import { hookInput } from './__fixtures__/plugin-hooks';
import { planManagedPluginProjection, type CanonicalProjectionInput, type LoadedPluginBundle, type LoadedPluginEntry } from './projection';

type Child = LoadedPluginBundle['children'][number];
type Kind = LoadedPluginBundle['payload']['constituents'][number]['kind'];

const pin = (key: string, kind: Kind, assetId = `asset-${key}`) => ({ key, kind, assetId, revision: 1, sha256: 'f'.repeat(64) });
const skill = (key: string, skillName: string, assetId?: string) =>
  ({ constituent: pin(key, 'skill', assetId), kind: 'skill', name: key, payload: { kind: 'skill', skillName, files: [{ path: 'SKILL.md', content: skillName }] } }) as unknown as Child;
const rule = (key: string, content: string, activation = 'always', assetId?: string) =>
  ({ constituent: pin(key, 'rule', assetId), kind: 'rule', name: key, payload: { content, activation, sourceLocation: `rules/${key}.md`, originalTrigger: null } }) as unknown as Child;
const hook = (key: string) => ({ constituent: pin(key, 'hook'), kind: 'hook', name: key, payload: hookInput().hook }) as unknown as Child;
const mcp = (key: string) =>
  ({ constituent: pin(key, 'mcp'), kind: 'mcp', name: key, payload: { serverKey: 'files', transport: 'stdio', command: 'serve' } }) as unknown as Child;

function plugin(id: string, children: Child[], over: { scope?: object; pins?: ReturnType<typeof pin>[] } = {}): LoadedPluginEntry {
  return {
    id, name: `Plugin ${id}`, revision: 3, children,
    payload: {
      schemaVersion: 1, scope: over.scope ?? { kind: 'app' }, description: '', constituents: over.pins ?? children.map((c) => c.constituent),
      inventoryFiles: [], bundleSha256: 'e'.repeat(64),
      provenance: { format: 'clubhouse', importerVersion: 1, sourceKey: 'k', manifestSha256: 'a'.repeat(64), sourceSnapshotSha256: 'b'.repeat(64) },
    },
  } as unknown as LoadedPluginEntry;
}

function plan(loaded: Record<string, LoadedPluginEntry>, over: Partial<CanonicalProjectionInput> & { off?: string[]; excluded?: string[] } = {}) {
  const { off = [], excluded = [], ...input } = over;
  return planManagedPluginProjection({
    standaloneBlocks: [], standaloneSkills: [], standaloneMcps: [],
    selections: Object.keys(loaded).map((id) => ({ id, enabled: !off.includes(id), excludedConstituents: excluded })),
    loadedPlugins: new Map(Object.entries(loaded)), target: { provider: 'claude-code', platform: 'darwin' }, ...input,
  });
}
const codes = (p: ReturnType<typeof plan>) => p.reasons.map((r) => r.code);
const only = <T,>(list: readonly T[]): T => { expect(list).toHaveLength(1); return list[0]; };

describe('planManagedPluginProjection: a plugin that can\'t be used', () => {
  it.each([
    ['missing', { missing: true }, false, []],
    ['missing', { missing: true }, true, ['missing_plugin']],
    ['corrupt', { corrupt: true, message: 'Bad index.' }, false, ['corrupt_or_missing_constituent']],
    ['corrupt', { corrupt: true, message: 'Bad index.' }, true, ['corrupt_or_missing_constituent']],
  ])('%s (%o), enabled %s, gives %o', (_name, entry, enabled, expected) => {
    const p = plan({ A: entry as unknown as LoadedPluginEntry }, { off: enabled ? [] : ['A'] });
    expect(codes(p)).toEqual(expected);
    expect(p.blocked).toBe(expected.length > 0);
    expect(only(p.summary.plugins)).toMatchObject({ id: 'A', enabled, blocked: true, revision: 0 });
  });

  it('belongs to another project', () => {
    const own = { A: plugin('A', [], { scope: { kind: 'project', projectId: 'p1' } }) };
    expect(codes(plan(own, { projectId: 'p1' }))).toEqual([]);
    expect(codes(plan(own, { projectId: 'p2' }))).toEqual(['scope_violation']);
    expect(codes(plan(own))).toEqual(['scope_violation']);
  });

  it('excludes something the plugin does not have', () => {
    const p = plan({ A: plugin('A', [rule('tone', 'Be kind.')]) }, { excluded: ['tone', 'gone', 'lost'] });
    expect(only(p.reasons)).toMatchObject({ code: 'invalid_exclusion', affectedItems: ['A:gone', 'A:lost'] });
    expect(only(p.summary.plugins).blocked).toBe(true);
  });
});

describe('planManagedPluginProjection: what becomes of each part of a plugin', () => {
  it('delivers skills and always-on rules', () => {
    const p = plan({ A: plugin('A', [skill('review', 'Review'), rule('tone', 'Sé amable.')]) });
    expect(p.blocked).toBe(false);
    expect(p.skills.map((s) => s.id)).toEqual(['A:review']);
    expect(p.blocks.map((b) => b.content)).toEqual(['Sé amable.']);
    expect(p.summary.constituents).toEqual([
      expect.objectContaining({ constituentKey: 'review', constituentKind: 'skill', compatibility: 'supported', reasons: [], approval: 'not_required', projection: { destination: '.claude/skills/Review' } }),
      expect.objectContaining({ constituentKey: 'tone', constituentKind: 'rule', compatibility: 'supported', reasons: [], approval: 'not_required', projection: { destination: 'CLAUDE.md', instructionBytes: 11 } }),
    ]);
  });

  it('supports nothing for a CLI it does not know', () => {
    const p = plan({ A: plugin('A', [skill('review', 'Review'), rule('tone', 'Be kind.')]) }, { target: { provider: 'other', platform: 'darwin' } });
    expect(p.summary.constituents.map((c) => c.compatibility)).toEqual(['unsupported', 'unsupported']);
    expect([p.skills, p.blocks]).toEqual([[], []]);
  });

  it.each([
    ['hook', hook('part'), 'hook_execution_disabled', 'needs_review', {}],
    ['mcp', mcp('part'), 'bundled_mcp_disabled', 'not_required', {}],
    ['rule', rule('part', 'Sé amable.', 'glob'), 'scoped_rule_unsupported', 'not_required', { instructionBytes: 11 }],
  ])('keeps a bundled %s inert, and blocks the plugin until it is excluded', (kind, child, code, approval, projection) => {
    const chosen = plan({ A: plugin('A', [child, rule('tone', 'Be kind.')]) });
    const reason = only(chosen.reasons);
    expect(reason).toMatchObject({ code, affectedItems: ['A:part'] });
    expect(reason.message).toContain('Exclude "part" explicitly');
    expect(chosen.summary.constituents[0]).toMatchObject({ constituentKind: kind, compatibility: 'unsupported', approval, projection, reasons: [reason], selected: true, excluded: false });
    expect(only(chosen.summary.inertConstituents)).toMatchObject({ constituentKey: 'part', kind, reason: code, excluded: false, message: reason.message });
    expect(only(chosen.summary.plugins).blocked).toBe(true);

    const without = plan({ A: plugin('A', [child, rule('tone', 'Be kind.')]) }, { excluded: ['part'] });
    expect([without.reasons, without.blocked, only(without.summary.plugins).blocked]).toEqual([[], false, false]);
    expect(without.summary.constituents[0]).toMatchObject({ approval, projection, reasons: [reason], selected: false, excluded: true });
    expect(only(without.summary.inertConstituents).excluded).toBe(true);
    expect(without.blocks.map((b) => b.id)).toEqual(['A:tone']);
  });

  it.each([
    ['fails its check', { constituent: pin('part', 'skill'), corrupt: true, message: 'Hash differs.' }, 'Plugin "Plugin A": Hash differs.'],
    ['is gone', undefined, 'Plugin "Plugin A": Pinned constituent "part" (asset-part@r1) is missing or corrupt.'],
  ])('refuses a part that %s', (_name, child, message) => {
    const loaded = { A: plugin('A', child ? [child as unknown as Child] : [], { pins: [pin('part', 'skill')] }) };
    const reason = { code: 'corrupt_or_missing_constituent', message, affectedItems: ['A:part'] };
    const p = plan(loaded);
    expect(p.reasons).toEqual([reason]);
    expect(only(p.summary.constituents)).toMatchObject({ compatibility: 'unsupported', reasons: [reason], projection: {}, approval: 'not_required' });
    expect(codes(plan(loaded, { excluded: ['part'] }))).toEqual([]);
  });

  it.each(['', '.', '..', '.hidden', 'a/b', 'a\\b'])('refuses the skill folder %j', (folder) => {
    const p = plan({ A: plugin('A', [skill('review', folder)]) });
    const reason = only(p.reasons);
    expect(reason).toMatchObject({ code: 'reserved_skill_name', affectedItems: ['A:review'] });
    expect(only(p.summary.constituents)).toMatchObject({ compatibility: 'unsupported', reasons: [reason] });
    expect(p.skills).toEqual([]);
  });

  it('names both skills that want the same folder, whatever the case', () => {
    const p = plan({ A: plugin('A', [skill('review', 'Review')]), B: plugin('B', [skill('check', 'review')]) });
    const reason = { code: 'skill_folder_collision', message: 'Plugin A: review and Plugin B (check) both install to review/. Pick one.', affectedItems: ['asset-review', 'B:check'] };
    expect(p.reasons).toEqual([reason]);
    expect(p.summary.constituents.map((c) => c.reasons)).toEqual([[], [reason]]);
    expect(p.summary.plugins.map((x) => x.blocked)).toEqual([false, true]);
  });

  it('delivers one copy of a skill or rule that two plugins share', () => {
    const shared = (key: string) => [skill(`${key}-skill`, 'Review', 'same-skill'), rule(`${key}-rule`, 'Be kind.', 'always', 'same-rule')];
    const p = plan({ A: plugin('A', shared('a')), B: plugin('B', shared('b')) });
    expect(p.blocked).toBe(false);
    expect(only(p.skills).contributors).toEqual(['A:a-skill', 'B:b-skill']);
    expect(p.blocks.map((b) => b.id)).toEqual(['A:a-rule']);
  });

  it('delivers nothing from a plugin that is off, nor a part that is excluded', () => {
    const parts = { A: plugin('A', [skill('review', 'Review'), rule('tone', 'Be kind.')]) };
    for (const p of [plan(parts, { off: ['A'] }), plan(parts, { excluded: ['review', 'tone'] })]) {
      expect([p.skills, p.blocks, p.reasons]).toEqual([[], [], []]);
      expect(p.summary.constituents.map((c) => [c.compatibility, c.selected])).toEqual([['supported', false], ['supported', false]]);
    }
  });
});
