import { beforeEach, describe, expect, it } from 'vitest';
import {
  CLUBHOUSE_MCP_PART_ID, IDENTITY_BLOCK_ID, PREPARE_HANDOFF_SKILL_ID, WORKING_IDENTITY_BLOCK_ID,
} from '../../../shared/managed-agents-types';
import { ARTIFACTS_BLOCK_ID, ARTIFACTS_BLOCK_TEXT } from './app-blocks/artifacts';
import { PREPARE_HANDOFF_SKILL_MD, PREPARE_HANDOFF_SKILL_NAME } from './app-skills/prepare-handoff';
import { BUILTIN_SKILL_TEXT, BUILTIN_TEXT } from './builtin-text/index';
import {
  BUILTIN_BLOCK_IDS, BUILTIN_MANIFEST, BUILTIN_SKILL_IDS, DEFAULT_HELPER_TEMPLATE_ID,
  builtinParts, builtinTemplates, withWorkingIdentity,
} from './builtins';

describe('built-in catalog', () => {
  it('resolves the manifest in order, using the CLI folder name for skill delivery', () => {
    const parts = builtinParts();
    const { blocks, skills } = BUILTIN_MANIFEST;
    expect(parts.map(p => p.id)).toEqual([
      ...blocks.map(b => b.id), ...skills.map(s => s.id),
      CLUBHOUSE_MCP_PART_ID, PREPARE_HANDOFF_SKILL_ID, ARTIFACTS_BLOCK_ID,
    ]);
    expect(new Set(parts.map(p => p.id)).size).toBe(parts.length);
    for (const [ids, entries] of [
      [Object.values(BUILTIN_BLOCK_IDS), blocks],
      [Object.values(BUILTIN_SKILL_IDS), skills],
    ] as const) {
      expect(new Set<string>(ids).size).toBe(ids.length);
      expect(entries.map(entry => entry.id)).toEqual(expect.arrayContaining(ids));
    }
    const byId = new Map(parts.map(part => [part.id, part]));
    for (const block of blocks) {
      expect(byId.get(block.id)).toMatchObject({
        kind: 'block', name: block.name, description: block.description,
        payload: { content: BUILTIN_TEXT[block.file].replaceAll('\r\n', '\n').trim() },
      });
    }
    for (const skill of skills) {
      expect(byId.get(skill.id)).toMatchObject({
        kind: 'skill', name: skill.name, description: skill.description,
        payload: { skillName: skill.skillName, files: [
          { path: 'SKILL.md', content: BUILTIN_SKILL_TEXT[skill.file].replaceAll('\r\n', '\n') },
        ] },
      });
    }
  });

  it('includes the bridge placeholder, handoff skill and app-owned artifacts instructions', () => {
    expect(builtinParts().slice(-3)).toMatchObject([
      { kind: 'mcp', payload: { serverKey: 'clubhouse', transport: 'stdio', command: 'clubhouse-mcp-bridge' } },
      { kind: 'skill', payload: { skillName: PREPARE_HANDOFF_SKILL_NAME, files: [
        { path: 'SKILL.md', content: PREPARE_HANDOFF_SKILL_MD },
      ] } },
      { kind: 'block', payload: { content: ARTIFACTS_BLOCK_TEXT.trim() } },
    ]);
  });

  it('builds ordered references with the Clubhouse MCP even for templates with no skills', () => {
    const templates = builtinTemplates();
    const parts = new Map(builtinParts().map(part => [part.id, part.kind]));
    expect(templates.map(t => t.id)).toEqual(BUILTIN_MANIFEST.templates.map(t => t.id));
    for (const [i, source] of BUILTIN_MANIFEST.templates.entries()) {
      expect(templates[i]).toMatchObject({
        name: source.name, description: source.description, builtin: true, settings: source.settings,
        setup: { blocks: source.blocks, skills: source.skills ?? [], mcps: [CLUBHOUSE_MCP_PART_ID] },
      });
      expect(templates[i].settings.isolateMcps).toBe(true);
      expect(templates[i].setup.blocks).not.toBe(source.blocks);
      expect(templates[i].setup.skills).not.toBe(source.skills);
      for (const id of templates[i].setup.blocks) expect(parts.get(id)).toBe('block');
      for (const id of templates[i].setup.skills) expect(parts.get(id)).toBe('skill');
      expect(templates[i].settings).not.toBe(source.settings);
      if (source.settings.orchestration) {
        expect(templates[i].settings.orchestration).not.toBe(source.settings.orchestration);
      }
    }
    expect(DEFAULT_HELPER_TEMPLATE_ID).toBe('builtin-template-helper');
    const helper = templates.find(t => t.id === DEFAULT_HELPER_TEMPLATE_ID);
    expect(helper?.setup.blocks).toContain(WORKING_IDENTITY_BLOCK_ID);
  });
});

describe('builder export edge cases', () => {
  // Keep these conditions independent of which built-ins ship in the current manifest.
  const blockFile = 'retired-test.md';
  const skillFile = 'skills/retired-test/SKILL.md';
  beforeEach(() => {
    const original = { ...BUILTIN_MANIFEST };
    const common = { name: 'Old', description: 'For migration', retired: true };
    BUILTIN_MANIFEST.blocks = [{ ...common, id: 'block', file: blockFile }];
    BUILTIN_MANIFEST.skills = [{ ...common, id: 'skill', skillName: 'old', file: skillFile }];
    BUILTIN_MANIFEST.templates = [{ ...common, id: 'template', blocks: ['block'], skills: ['skill'], settings: {} }];
    BUILTIN_TEXT[blockFile] = '  first\r\nsecond\r\nthird\r\n';
    BUILTIN_SKILL_TEXT[skillFile] = '---\r\nname: old\r\n---\r\n';
    return () => {
      Object.assign(BUILTIN_MANIFEST, original);
      delete BUILTIN_TEXT[blockFile];
      delete BUILTIN_SKILL_TEXT[skillFile];
    };
  });

  it('preserves retirement and LF text for migration, trimming only block content', () => {
    const [block, skill] = builtinParts();
    expect(block).toMatchObject({ retired: true, payload: { content: 'first\nsecond\nthird' } });
    expect(skill).toMatchObject({
      retired: true, payload: { files: [{ path: 'SKILL.md', content: '---\nname: old\n---\n' }] },
    });
    expect(builtinTemplates()[0]).toMatchObject({ retired: true, setup: { blocks: ['block'], skills: ['skill'] } });
  });

  it.each([blockFile, skillFile])('identifies a missing %s and points to the sync script', file => {
    if (file === blockFile) delete BUILTIN_TEXT[file];
    else delete BUILTIN_SKILL_TEXT[file];
    expect(builtinParts).toThrow(`${file} is missing; run scripts/sync-builtin-text.mjs`);
  });
});

describe('working identity', () => {
  it('leaves a setup without a durable identity alone', () => {
    const setup = { blocks: [WORKING_IDENTITY_BLOCK_ID, 'details'] };
    expect(withWorkingIdentity(setup)).toBe(setup);
  });

  it('keeps only the earliest identity slot, preserving other blocks, fields and the original setup', () => {
    const blocks = ['intro', IDENTITY_BLOCK_ID, 'details', WORKING_IDENTITY_BLOCK_ID, 'details'];
    const setup = { blocks: [...blocks], skills: ['skill'] };
    expect(withWorkingIdentity(setup)).toEqual({
      blocks: ['intro', WORKING_IDENTITY_BLOCK_ID, 'details', 'details'], skills: ['skill'],
    });
    expect(setup.blocks).toEqual(blocks);
  });
});
