import { describe, expect, it } from 'vitest';
import { CLUBHOUSE_MCP_PART_ID, type ManagedAgentSetup, type ManagedPluginSelection } from '../../../shared/managed-agents-types';
import { ManagedError } from './managed-errors';
import {
  KINDS, LIST_OF_KIND, isKind, listOf, mapLists, replaceIn, sameParts,
  withClubhousePart, withClubhousePartIn, withClubhouseSetup, type SetupParts,
} from './setup-lists';

const parts = { blocks: ['policy', 'notes'], skills: ['build', 'test'], mcps: ['docs', 'search'] };
const plugins: ManagedPluginSelection[] = [
  { id: 'tools', enabled: true, excludedConstituents: ['lint'] },
  { id: 'review', enabled: false, excludedConstituents: [] },
];

describe('managed part lists', () => {
  it('recognizes only singular, case-sensitive part kinds and finds their lists', () => {
    expect(LIST_OF_KIND).toEqual({ block: 'blocks', skill: 'skills', mcp: 'mcps' });
    expect(KINDS).toEqual(['block', 'skill', 'mcp']);
    for (const kind of KINDS) {
      expect(isKind(kind)).toBe(true);
      expect(listOf(parts, kind)).toBe(parts[LIST_OF_KIND[kind]]);
    }
    for (const other of ['blocks', 'MCP', 'plugin', 'constructor', '']) expect(isKind(other)).toBe(false);
  });

  it('maps each list independently, carrying unrelated setup fields through', () => {
    const setup = { ...parts, templateId: 'starter', plugins };
    expect(mapLists(setup, ids => ids.slice(1))).toEqual({
      blocks: ['notes'], skills: ['test'], mcps: ['search'], templateId: 'starter', plugins,
    });
    expect(setup.blocks).toEqual(['policy', 'notes']);
  });

  it('replaces exact IDs and keeps the first occurrence after replacement in each list', () => {
    const setup = {
      blocks: ['old', 'other', 'new'], skills: ['new', 'other', 'old'],
      mcps: ['older', 'old', 'old', 'other', 'other'], templateId: 'starter',
    };
    expect(replaceIn(setup, 'old', 'new')).toEqual({
      blocks: ['new', 'other'], skills: ['new', 'other'], mcps: ['older', 'new', 'other'], templateId: 'starter',
    });
    expect(replaceIn(setup, 'old', null)).toEqual({
      blocks: ['other', 'new'], skills: ['new', 'other'], mcps: ['older', 'other'], templateId: 'starter',
    });
    expect(setup.blocks).toEqual(['old', 'other', 'new']);
  });
});

describe('the required Clubhouse MCP', () => {
  it('prepends it if absent and copies an existing list without reordering it', () => {
    expect(withClubhousePart(parts.mcps)).toEqual([CLUBHOUSE_MCP_PART_ID, 'docs', 'search']);
    const present = ['docs', CLUBHOUSE_MCP_PART_ID, 'search'];
    const result = withClubhousePart(present);
    expect(result).toEqual(present);
    expect(result).not.toBe(present);
  });

  it('copies only templates that need the part, preserving template and setup fields', () => {
    const template = { name: 'starter', setup: { ...parts, plugins } };
    const result = withClubhousePartIn(template);
    expect(result).not.toBe(template);
    expect(result.setup).not.toBe(template.setup);
    expect(result).toEqual({
      name: 'starter', setup: { ...parts, plugins, mcps: [CLUBHOUSE_MCP_PART_ID, 'docs', 'search'] },
    });
    expect(template.setup.mcps).toEqual(['docs', 'search']);
    const present = { setup: { ...parts, mcps: ['docs', CLUBHOUSE_MCP_PART_ID] } };
    expect(withClubhousePartIn(present)).toBe(present);
  });
});

describe('withClubhouseSetup', () => {
  it.each([0, 3])('rejects unsupported version %i as invalid', version => {
    const read = () => withClubhouseSetup({ ...parts, version } as ManagedAgentSetup);
    expect(read).toThrow(ManagedError);
    expect(read).toThrow(expect.objectContaining({ code: 'invalid' }));
  });

  it('normalizes legacy selections and keeps the original version for an empty list', () => {
    const legacy: ManagedAgentSetup = { ...parts, version: 1, templateId: 'starter' };
    const normalized: ManagedAgentSetup = { ...legacy, plugins: [], mcps: [CLUBHOUSE_MCP_PART_ID, 'docs', 'search'] };
    expect(withClubhouseSetup(legacy)).toStrictEqual(normalized);
    expect(withClubhouseSetup({ ...legacy, plugins: [] })).toStrictEqual(normalized);
    expect(withClubhouseSetup({ ...legacy, version: 2 })).toStrictEqual({ ...normalized, version: 2 });
    expect(legacy.mcps).toEqual(['docs', 'search']);
  });

  it('upgrades plugin selections to version 2, validates them and copies nested exclusions', () => {
    const setup: ManagedAgentSetup = { ...parts, version: 1, plugins };
    const result = withClubhouseSetup(setup);
    expect(result.version).toBe(2);
    expect(withClubhouseSetup({ ...setup, plugins: [plugins[1]] }).version).toBe(2);
    expect(result.plugins).toEqual(plugins);
    expect(result.plugins[0].excludedConstituents).not.toBe(plugins[0].excludedConstituents);
    expect(() => withClubhouseSetup({ ...setup, plugins: [plugins[0], plugins[0]] })).toThrow();
  });
});

describe('sameParts', () => {
  it('treats implicit Clubhouse and absent plugins as their normalized lists', () => {
    const normalized: SetupParts = { ...parts, mcps: [CLUBHOUSE_MCP_PART_ID, ...parts.mcps], plugins: [] };
    expect(sameParts(parts, normalized)).toBe(true);
    expect(sameParts(normalized, { ...parts, plugins: undefined })).toBe(true);
    expect(sameParts({ ...parts, plugins }, { ...parts, plugins: structuredClone(plugins) })).toBe(true);
  });

  it.each(['blocks', 'skills', 'mcps', 'plugins'] as const)('compares %s in order and in full', key => {
    const setup = { ...parts, plugins };
    expect(sameParts(setup, { ...setup, [key]: [...setup[key]].reverse() })).toBe(false);
    expect(sameParts(setup, { ...setup, [key]: setup[key].slice(1) })).toBe(false);
  });

  it('includes enabled state and excluded constituents in plugin identity', () => {
    for (const patch of [{ enabled: false }, { excludedConstituents: ['format'] }]) {
      const changed = [{ ...plugins[0], ...patch }, plugins[1]];
      expect(sameParts({ ...parts, plugins }, { ...parts, plugins: changed })).toBe(false);
    }
  });
});
