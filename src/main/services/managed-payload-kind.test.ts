import { describe, expect, it } from 'vitest';
import type { McpAssetPayload } from '../../shared/asset-catalog-types';
import { CLUBHOUSE_MCP_PART_ID } from '../../shared/managed-agents-types';
import type { ManagedMcpDraft } from '../../shared/remote-managed-mcps';
import type { ManagedSkillDraft, ManagedSkillHeader } from '../../shared/remote-managed-payloads';
import { MCP_STAGE, SKILL_STAGE } from './annex-managed-payload-staging-routes';
import { MCP_PAYLOADS, SKILL_PAYLOADS } from './managed-payload-kind';

const skill: ManagedSkillDraft = {
  name: 'Illustrate',
  description: 'Draw a picture',
  content: {
    skillName: 'illustrate',
    files: [
      { path: 'SKILL.md', content: 'é🌊' },
      { path: 'image.bin', content: 'AP8=', encoding: 'base64' },
    ],
  },
};

const mcp: ManagedMcpDraft = {
  name: 'Search',
  description: 'Find cafés',
  content: { serverKey: 'search', transport: 'stdio', command: 'node', args: ['search.js'], envVars: ['REGION'] },
};

describe('skill payloads', () => {
  it('uses skill staging and setup without a fork restriction', () => {
    expect(SKILL_PAYLOADS).toMatchObject({ kind: 'skill', setup: 'skills', ...SKILL_STAGE });
    expect(SKILL_PAYLOADS.mayFork).toBeUndefined();
  });

  it('round-trips UTF-8 draft bytes and normalizes the name unless preservation is requested', () => {
    const literal = { ...skill, name: ' Illustrate ' };
    const bytes = SKILL_PAYLOADS.encodeDraft(literal);
    expect(bytes).toStrictEqual(Buffer.from(JSON.stringify(literal)));
    expect(SKILL_PAYLOADS.parseDraft(bytes)).toStrictEqual(skill);
    expect(SKILL_PAYLOADS.parseDraft(bytes, { preserve: true })).toStrictEqual(literal);
  });

  it('keeps all files visible and tags the complete bundle as skill content', () => {
    const revision = { assetId: 'pictures', revision: 2, payload: skill.content };
    const saved = Buffer.from(JSON.stringify({ ...revision, kind: 'skill' }));
    expect(SKILL_PAYLOADS.parseRevision(saved, false)).toStrictEqual(revision);
    expect(SKILL_PAYLOADS.visible(revision.payload)).toStrictEqual(skill.content);
    expect(SKILL_PAYLOADS.toContent(skill.content)).toStrictEqual({ kind: 'skill', ...skill.content });
  });

  it('counts UTF-8 text bytes and decoded binary bytes', () => {
    // é and 🌊 take 2 and 4 bytes respectively, and AP8= encodes two bytes.
    expect(SKILL_PAYLOADS.describe(skill.content)).toStrictEqual({ skillName: 'illustrate', files: 2, bytes: 8 });
  });
});

describe('MCP payloads', () => {
  it('uses MCP staging and reserves only the Clubhouse part', () => {
    expect(MCP_PAYLOADS).toMatchObject({ kind: 'mcp', setup: 'mcps', ...MCP_STAGE });
    expect(MCP_PAYLOADS.mayFork(CLUBHOUSE_MCP_PART_ID)).toBe(false);
    expect(MCP_PAYLOADS.mayFork('custom')).toBe(true);
    expect(MCP_PAYLOADS.mayFork(`${CLUBHOUSE_MCP_PART_ID}-copy`)).toBe(true);
    expect(MCP_PAYLOADS.mayFork(CLUBHOUSE_MCP_PART_ID.toUpperCase())).toBe(true);
  });

  it('round-trips an MCP draft and retains its command, arguments and environment names', () => {
    const literal = { ...mcp, description: ' Find cafés ' };
    const bytes = MCP_PAYLOADS.encodeDraft(literal);
    expect(bytes).toStrictEqual(Buffer.from(JSON.stringify(literal)));
    expect(MCP_PAYLOADS.parseDraft(bytes)).toStrictEqual(mcp);
    expect(MCP_PAYLOADS.parseDraft(bytes, { preserve: true })).toStrictEqual(literal);
    expect(MCP_PAYLOADS.toContent(mcp.content)).toStrictEqual({ kind: 'mcp', ...mcp.content });
    expect(MCP_PAYLOADS.describe(mcp.content)).toStrictEqual({ serverKey: 'search', transport: 'stdio' });
  });

  it('rejects host-only values when encoding a draft', () => {
    const draft = { ...mcp, content: { ...mcp.content, env: { LOCATION: 'host-only' } } };
    expect(() => MCP_PAYLOADS.encodeDraft(draft)).toThrow('managed_mcps_invalid_payload');
  });

  it('retains a public HTTP endpoint and describes its transport', () => {
    const content = { serverKey: 'remote', transport: 'http' as const, url: 'https://example.org/search' };
    expect(MCP_PAYLOADS.visible(content)).toStrictEqual(content);
    expect(MCP_PAYLOADS.describe(content)).toStrictEqual({ serverKey: 'remote', transport: 'http' });
  });

  it('preserves the complete saved revision but exposes only public fields and environment names', () => {
    const payload: McpAssetPayload = {
      ...mcp.content,
      env: { LOCATION: 'host-only' },
      auth: 'external',
      upstream: { package: 'private-search', version: '1.0' },
    };
    const revision = { assetId: 'search-server', revision: 3, payload };
    const saved = Buffer.from(JSON.stringify({ ...revision, kind: 'mcp' }));
    const parsed = MCP_PAYLOADS.parseRevision(saved, false);
    expect(parsed).toStrictEqual(revision);
    expect(MCP_PAYLOADS.visible(parsed.payload)).toStrictEqual({ ...mcp.content, envVars: ['REGION', 'LOCATION'] });
  });
});

describe.each([
  { label: 'skill', payloads: SKILL_PAYLOADS },
  { label: 'MCP', payloads: MCP_PAYLOADS },
])('$label staging guards', ({ payloads: { isChange, isHeader } }) => {
  const target = { projectId: 'project', agentId: 'agent' };
  const revision = 'a'.repeat(64);

  it('requires a stage for creation', () => {
    const change = { target, revision, action: 'create' };
    expect(isChange(change)).toBe(false);
    expect(isChange({ ...change, stage: { session: 'b'.repeat(36), digest: revision } })).toBe(true);
  });

  it('binds a new-part header to the requested target', () => {
    const header: ManagedSkillHeader = {
      version: 1, target, revision, selected: false, consumers: [], templates: [], part: null, payload: null,
    };
    expect(isHeader(header, target)).toBe(true);
    expect(isHeader(header, { ...target, agentId: 'another' })).toBe(false);
  });
});
