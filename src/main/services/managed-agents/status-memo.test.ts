import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssetProjection, CatalogEntry } from '../../../shared/asset-catalog-types';
import { CLUBHOUSE_MCP_PART_ID, PREPARE_HANDOFF_SKILL_ID, type ManagedAgentSetup } from '../../../shared/managed-agents-types';
import type { DurableAgentConfig } from '../../../shared/types';
import { managedGrantedSkillIds, resolveManagedSetup, type ResolvedManagedSetup } from './delivery';
import type { ManagedAgentsService } from './service';
import { libraryHeadsOnce, resolveSetupForStatus, type LibraryHeads } from './status-memo';

vi.mock('./delivery', () => ({ managedGrantedSkillIds: vi.fn(), resolveManagedSetup: vi.fn() }));

const resolve = vi.mocked(resolveManagedSetup);
const grants = vi.mocked(managedGrantedSkillIds);
const empty: ResolvedManagedSetup = { blocks: [], skills: [], mcps: [], missing: [] };
const block = { id: 'rules', name: 'Rules', revision: 2, builtin: false };
const skill = { id: 'review', name: 'Review', revision: 2, builtin: false };
const mcp = { id: CLUBHOUSE_MCP_PART_ID, name: 'Clubhouse', revision: 2, builtin: true };

function agent(lists: Partial<ManagedAgentSetup> = {}): DurableAgentConfig {
  return {
    id: 'a', name: 'Agent', color: 'blue', createdAt: 'today',
    managed: { version: 1, blocks: [block.id], skills: [skill.id], mcps: [], ...lists },
  };
}

function entry(id: string, name: string, kind: 'block' | 'skill' | 'mcp'): CatalogEntry {
  const projection: AssetProjection = kind === 'block' ? { kind, bytes: 1 }
    : kind === 'skill' ? { kind, skillName: id, filePaths: ['SKILL.md'] }
      : { kind, serverKey: 'clubhouse', transport: 'stdio', envVars: [] };
  return {
    id, name, kind, source: { kind: 'user' }, owner: { kind: 'library' }, createdAt: 'today', headRevision: 2,
    revisions: [1, 2].map(revision => ({
      revision, contentHash: String(revision).repeat(64), savedAt: 'today', projection,
    })),
  };
}

function library() {
  const heads: LibraryHeads = {
    [block.id]: entry(block.id, block.name, 'block'),
    [skill.id]: entry(skill.id, skill.name, 'skill'),
    [mcp.id]: entry(mcp.id, mcp.name, 'mcp'),
  };
  const liveEntries = vi.fn(async () => heads);
  const service = { liveEntries } as unknown as ManagedAgentsService;
  return { heads, liveEntries, service };
}

function resolved(): ResolvedManagedSetup {
  return {
    blocks: [{ ...block, content: 'private instructions' }],
    skills: [{ ...skill, content: { kind: 'skill', skillName: 'review', files: [{ path: 'SKILL.md', content: 'text' }] } }],
    mcps: [{ ...mcp, content: { kind: 'mcp', serverKey: 'clubhouse', transport: 'stdio' }, droppedEnvValues: ['TOKEN'] }],
    missing: ['gone'],
  };
}

beforeEach(() => {
  grants.mockReturnValue([]);
  resolve.mockResolvedValue(empty);
});

describe('status reads', () => {
  it('shares a lazy index promise within a batch, including across simultaneous calls', async () => {
    const { service, liveEntries, heads } = library();
    const batch = libraryHeadsOnce(service);
    expect(liveEntries).not.toHaveBeenCalled();
    const first = batch();
    expect(batch()).toBe(first);
    expect(await first).toBe(heads);
    expect(batch()).toBe(first);
    expect(liveEntries).toHaveBeenCalledTimes(1);
    expect(libraryHeadsOnce(service)()).not.toBe(first);
  });

  it('coalesces identical reads, keeps only metadata and isolates services', async () => {
    const { service, liveEntries } = library();
    const batch = libraryHeadsOnce(service);
    const a = agent({ blocks: [block.id, 'gone'] });
    resolve.mockResolvedValue(resolved());
    const [one, two] = await Promise.all([resolveSetupForStatus(service, a, batch), resolveSetupForStatus(service, a, batch)]);
    expect(one).toStrictEqual({ blocks: [block], skills: [skill], mcps: [mcp], missing: ['gone'] });
    expect(two).toBe(one);
    expect(await resolveSetupForStatus(service, { ...a, id: 'another' }, batch)).toBe(one);
    expect(liveEntries).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledExactlyOnceWith(service, a.managed, a);
    expect(await resolveSetupForStatus(library().service, a)).not.toBe(one);
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it('resolves plugin plans afresh, forwarding project context without reading the index', async () => {
    const { service, liveEntries } = library();
    const a = agent({ version: 2, plugins: [{ id: 'tools', enabled: true, excludedConstituents: [] }] });
    for (const projectPath of ['project', undefined]) {
      const pluginPlan = projectPath ? 'project-plan' : 'default-plan';
      resolve.mockResolvedValueOnce({ ...resolved(), pluginPlan });
      expect(await resolveSetupForStatus(service, a, undefined, projectPath)).toStrictEqual({
        blocks: [block], skills: [skill], mcps: [mcp], missing: ['gone'], pluginPlan,
      });
      expect(resolve).toHaveBeenLastCalledWith(service, a.managed, a, projectPath ? { projectPath } : undefined);
    }
    expect(liveEntries).not.toHaveBeenCalled();
  });
});

describe('status cache keys', () => {
  it.each(['blocks', 'skills', 'mcps'] as const)('distinguishes %s even when both ids are missing', async list => {
    const { service } = library();
    await resolveSetupForStatus(service, agent({ [list]: ['one'] }));
    await resolveSetupForStatus(service, agent({ [list]: ['two'] }));
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it('distinguishes grants and follows the head of a granted skill', async () => {
    const { service, heads } = library();
    const a = agent();
    grants.mockReturnValue(['old-grant']);
    await resolveSetupForStatus(service, a);
    grants.mockReturnValue([PREPARE_HANDOFF_SKILL_ID]);
    await resolveSetupForStatus(service, a);
    heads[PREPARE_HANDOFF_SKILL_ID] = entry(PREPARE_HANDOFF_SKILL_ID, 'Handoff', 'skill');
    await resolveSetupForStatus(service, a);
    expect(grants).toHaveBeenCalledWith(a);
    expect(resolve).toHaveBeenCalledTimes(3);
  });

  it('keeps missing slots when a replacement has the same metadata as the removed block', async () => {
    const { service, heads } = library();
    const a = agent({ blocks: [block.id, 'replacement'] });
    resolve.mockResolvedValueOnce({ ...resolved(), missing: ['replacement'] });
    expect((await resolveSetupForStatus(service, a)).missing).toEqual(['replacement']);

    heads.replacement = { ...heads[block.id], id: 'replacement' };
    delete heads[block.id];
    const next = resolved();
    next.blocks[0].id = 'replacement';
    next.missing = [block.id];
    resolve.mockResolvedValueOnce(next);
    expect((await resolveSetupForStatus(service, a)).missing).toEqual([block.id]);
  });

  it.each([block, skill, mcp])('tracks head changes to $name', async ({ id }) => {
    const { service, heads } = library();
    const a = agent();
    await resolveSetupForStatus(service, a);
    heads[id].name += ' renamed';
    await resolveSetupForStatus(service, a);
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it('keys kind, provenance, head revision and latest hash independently, ignoring history', async () => {
    const { service, heads } = library();
    const part = heads[block.id];
    const read = () => resolveSetupForStatus(service, agent());
    const initial = await read();
    part.revisions[0].contentHash = 'a'.repeat(64);
    expect(await read()).toBe(initial);
    part.revisions[1].contentHash = 'b'.repeat(64);
    await read();
    part.headRevision++;
    await read();
    part.source = { kind: 'builtin', builtinId: 'rules' };
    await read();
    part.kind = 'skill';
    await read();
    expect(resolve).toHaveBeenCalledTimes(5);
  });
});

describe('eviction', () => {
  it.each(['block rename', 'skill update', 'MCP update', 'missing skill'])('returns but does not cache a mid-read %s', async change => {
    const { service } = library();
    const a = agent();
    const changed = resolved();
    if (change === 'block rename') changed.blocks[0].name = 'Renamed';
    if (change === 'skill update') changed.skills[0].revision++;
    if (change === 'MCP update') changed.mcps[0].revision++;
    if (change === 'missing skill') {
      changed.skills = [];
      changed.missing.push(skill.id);
    }
    resolve.mockResolvedValueOnce(changed);
    const first = await resolveSetupForStatus(service, a);
    expect(first.blocks[0].name).toBe(changed.blocks[0].name);
    expect(first.skills[0]?.revision).toBe(changed.skills[0]?.revision);
    expect(first.mcps[0].revision).toBe(changed.mcps[0].revision);
    expect(first.missing).toEqual(changed.missing);
    expect(await resolveSetupForStatus(service, a)).toEqual(empty);
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it('rethrows the original rejection and retries the same key', async () => {
    const { service } = library();
    const failure = new Error('library offline');
    resolve.mockRejectedValueOnce(failure);
    await expect(resolveSetupForStatus(service, agent())).rejects.toBe(failure);
    expect(await resolveSetupForStatus(service, agent())).toEqual(empty);
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it('retains 500 keys and evicts the first insertion even after a hit', async () => {
    const { service } = library();
    const read = (i: number) => resolveSetupForStatus(service, agent({ blocks: ['part-' + i] }));
    const oldest = await read(0);
    for (let i = 1; i < 500; i++) await read(i);
    expect(await read(0)).toBe(oldest);
    const newest = await read(500);
    expect(await read(500)).toBe(newest);
    expect(resolve).toHaveBeenCalledTimes(501);
    expect(await read(0)).not.toBe(oldest);
    expect(resolve).toHaveBeenCalledTimes(502);
  });
});
