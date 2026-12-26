import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssetProjection, CatalogEntry } from '../../../shared/asset-catalog-types';
import {
  CLUBHOUSE_MCP_PART_ID,
  type ManagedAgentSetup,
  type ManagedPartContent,
  type ManagedTemplate,
} from '../../../shared/managed-agents-types';
import { MAX_QUICK_RUN_CHANGES } from '../../../shared/types';
import { BUILTIN_BLOCK_IDS } from './builtins';
import { BUILTINS } from './builtin-index';
import { ManagedError } from './managed-errors';
import type { ManagedAgentsService } from './service';

vi.mock('./service', async () => {
  const [{ ManagedError: RealManagedError }, { builtinPart: realBuiltinPart }, { withClubhouseSetup: realWithClubhouseSetup }] =
    await Promise.all([
      import('./managed-errors'),
      import('./builtin-index'),
      import('./setup-lists'),
    ]);
  return {
    ManagedError: RealManagedError,
    builtinPart: realBuiltinPart,
    withClubhouseSetup: realWithClubhouseSetup,
  };
});

import { quickManagedLaunch, quickRunSetup } from './quick-launch';

function defaultProjection(id: string, kind: 'block' | 'skill' | 'mcp' | 'rule'): AssetProjection {
  if (kind === 'block') return { kind: 'block', bytes: 0 };
  if (kind === 'skill') return { kind: 'skill', skillName: id, filePaths: ['SKILL.md'] };
  if (kind === 'mcp') return { kind: 'mcp', serverKey: id, transport: 'stdio', envVars: [] };
  return { kind: 'rule', bytes: 0, activation: 'always' };
}

function makeEntry(
  id: string,
  kind: 'block' | 'skill' | 'mcp' | 'rule',
  overrides: Partial<CatalogEntry> = {},
): CatalogEntry {
  return {
    id,
    kind,
    name: id,
    owner: { kind: 'library' },
    source: { kind: 'user' },
    headRevision: 1,
    revisions: [
      {
        revision: 1,
        savedAt: '2026-01-01T00:00:00.000Z',
        contentHash: 'a'.repeat(64),
        projection: defaultProjection(id, kind),
      },
    ],
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeService(overrides: {
  live?: Record<string, CatalogEntry>;
  heads?: Record<string, { entry: CatalogEntry; content: ManagedPartContent; droppedEnvValues: string[] }>;
  template?: ManagedTemplate;
  fromTemplate?: ManagedAgentSetup;
  checkSetup?: (setup: Omit<ManagedAgentSetup, 'version'>) => Promise<ManagedAgentSetup>;
} = {}): {
  service: ManagedAgentsService;
  liveEntries: ReturnType<typeof vi.fn>;
  checkSetup: ReturnType<typeof vi.fn>;
  getTemplate: ReturnType<typeof vi.fn>;
  setupFromTemplate: ReturnType<typeof vi.fn>;
  headContent: ReturnType<typeof vi.fn>;
} {
  const live = overrides.live ?? {};
  const heads = overrides.heads ?? {};
  const liveEntries = vi.fn(async () => live);
  const checkSetup = vi.fn(
    overrides.checkSetup ?? (async (s: Omit<ManagedAgentSetup, 'version'>): Promise<ManagedAgentSetup> => ({
      version: 1,
      blocks: [...s.blocks],
      skills: [...s.skills],
      mcps: [...s.mcps],
    })),
  );
  const getTemplate = vi.fn(async (id: string) => {
    if (!overrides.template || overrides.template.id !== id) throw new ManagedError('not_found');
    return overrides.template;
  });
  const setupFromTemplate = vi.fn(async (id: string) => {
    if (!overrides.template || overrides.template.id !== id) throw new ManagedError('not_found');
    return {
      setup: overrides.fromTemplate ?? {
        version: 1 as const,
        blocks: [...overrides.template.setup.blocks],
        skills: [...overrides.template.setup.skills],
        mcps: [...overrides.template.setup.mcps],
        templateId: overrides.template.id,
      },
      settings: overrides.template.settings ?? {},
    };
  });
  const headContent = vi.fn(async (id: string) => heads[id] ?? null);

  const service = {
    liveEntries,
    checkSetup,
    getTemplate,
    setupFromTemplate,
    headContent,
  } as unknown as ManagedAgentsService;

  return { service, liveEntries, checkSetup, getTemplate, setupFromTemplate, headContent };
}

describe('managed-agents/quick-launch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    BUILTINS.delete('retired-block');
  });

  afterEach(() => {
    BUILTINS.delete('retired-block');
    vi.restoreAllMocks();
  });

  describe('quickRunSetup', () => {
    it('returns unchanged working setup without calling service when no changes are requested', async () => {
      const { service, liveEntries, checkSetup } = makeService();
      const working = { blocks: ['b1'], skills: ['s1'], mcps: [CLUBHOUSE_MCP_PART_ID] };

      const result = await quickRunSetup(service, working, {});

      expect(result).toEqual({ setup: working, changes: { added: [], removed: [] } });
      expect(liveEntries).not.toHaveBeenCalled();
      expect(checkSetup).not.toHaveBeenCalled();
    });

    it('rejects templates with managed plugin selections before fast-path or service calls', async () => {
      const { service, liveEntries } = makeService();
      const working = {
        blocks: ['b1'],
        skills: [],
        mcps: [CLUBHOUSE_MCP_PART_ID],
        plugins: [{ id: 'plugin-a', enabled: false, excludedConstituents: [] }],
      };

      const err = await quickRunSetup(service, working, {}).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ManagedError);
      expect(err).toMatchObject({ code: 'not_permitted' });
      expect(liveEntries).not.toHaveBeenCalled();
    });

    it('allows exactly MAX_QUICK_RUN_CHANGES parts and rejects MAX_QUICK_RUN_CHANGES + 1', async () => {
      const exactAddIds = Array.from({ length: MAX_QUICK_RUN_CHANGES }, (_, i) => `b-add-${i}`);
      const exactRemoveIds = Array.from({ length: MAX_QUICK_RUN_CHANGES }, (_, i) => `b-rem-${i}`);
      const live: Record<string, CatalogEntry> = Object.fromEntries(
        exactAddIds.map((id) => [id, makeEntry(id, 'block')]),
      );
      const { service, liveEntries } = makeService({ live });
      const working = { blocks: [...exactRemoveIds], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID] };

      const exactRes = await quickRunSetup(service, working, {
        addParts: exactAddIds,
        removeParts: exactRemoveIds,
      });
      expect(exactRes.changes.added).toHaveLength(MAX_QUICK_RUN_CHANGES);
      expect(exactRes.changes.removed).toHaveLength(MAX_QUICK_RUN_CHANGES);

      liveEntries.mockClear();
      const tooMany = [...exactAddIds, 'b-overflow'];
      await expect(quickRunSetup(service, working, { addParts: tooMany })).rejects.toMatchObject({
        code: 'invalid',
      });
      await expect(quickRunSetup(service, working, { removeParts: tooMany })).rejects.toMatchObject({
        code: 'invalid',
      });
      expect(liveEntries).not.toHaveBeenCalled();
    });

    it('refuses removing the Clubhouse MCP part', async () => {
      const { service, checkSetup } = makeService();
      const working = { blocks: ['b1'], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID] };

      await expect(
        quickRunSetup(service, working, { removeParts: [CLUBHOUSE_MCP_PART_ID] }),
      ).rejects.toMatchObject({ code: 'invalid' });
      expect(checkSetup).not.toHaveBeenCalled();
    });

    it('adds library blocks and MCPs, maps durable Identity to working Identity, preserves setup.skills, and uses checked blocks/mcps', async () => {
      const live: Record<string, CatalogEntry> = {
        [BUILTIN_BLOCK_IDS.identityHelper]: makeEntry(BUILTIN_BLOCK_IDS.identityHelper, 'block'),
        'b-keep': makeEntry('b-keep', 'block'),
        'b-new': makeEntry('b-new', 'block'),
        'm-new': makeEntry('m-new', 'mcp'),
      };
      const { service, checkSetup } = makeService({
        live,
        checkSetup: async (s) => ({
          version: 1,
          blocks: [...s.blocks, 'b-checked-sentinel'],
          skills: ['should-be-ignored'],
          mcps: [...s.mcps, 'm-checked-sentinel'],
        }),
      });
      const working = {
        blocks: ['b-keep', 'b-drop'],
        skills: ['s-keep', 's-drop'],
        mcps: [CLUBHOUSE_MCP_PART_ID, 'm-keep', 'm-drop'],
      };

      const res = await quickRunSetup(service, working, {
        addParts: [BUILTIN_BLOCK_IDS.identity, 'b-new', 'b-new', 'b-keep', 'm-new'],
        removeParts: ['b-drop', 's-drop', 'm-drop', 'b-missing'],
      });

      expect(checkSetup).toHaveBeenCalledWith({
        blocks: ['b-keep', BUILTIN_BLOCK_IDS.identityHelper, 'b-new'],
        skills: [],
        mcps: [CLUBHOUSE_MCP_PART_ID, 'm-keep', 'm-new'],
      });
      expect(res).toEqual({
        setup: {
          blocks: ['b-keep', BUILTIN_BLOCK_IDS.identityHelper, 'b-new', 'b-checked-sentinel'],
          skills: ['s-keep'],
          mcps: [CLUBHOUSE_MCP_PART_ID, 'm-keep', 'm-new', 'm-checked-sentinel'],
        },
        changes: {
          added: [BUILTIN_BLOCK_IDS.identityHelper, 'b-new', 'm-new'],
          removed: ['b-drop', 's-drop', 'm-drop'],
        },
      });
      // Input working setup is not mutated
      expect(working.blocks).toEqual(['b-keep', 'b-drop']);
      expect(working.skills).toEqual(['s-keep', 's-drop']);
      expect(working.mcps).toEqual([CLUBHOUSE_MCP_PART_ID, 'm-keep', 'm-drop']);
    });

    it('rejects missing, non-library, retired builtin, and unsupported-kind parts with not_found', async () => {
      const live: Record<string, CatalogEntry> = {
        'proj-block': makeEntry('proj-block', 'block', { owner: { kind: 'project', projectId: 'p1' } }),
        'retired-block': makeEntry('retired-block', 'block'),
        'rule-part': makeEntry('rule-part', 'rule'),
      };
      BUILTINS.set('retired-block', {
        id: 'retired-block',
        kind: 'block',
        name: 'Retired',
        description: '',
        retired: true,
        payload: { content: '' },
      });
      const { service } = makeService({ live });
      const working = { blocks: [], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID] };

      for (const partId of ['does-not-exist', 'proj-block', 'retired-block', 'rule-part']) {
        const err = await quickRunSetup(service, working, { addParts: [partId] }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(ManagedError);
        expect(err).toMatchObject({
          code: 'not_found',
          message: "A part to add isn't in the library.",
        });
      }
    });

    it('rejects adding skills, rejects MCPs when mcpLaunchFlags is false, and allows MCPs when true or omitted', async () => {
      const live: Record<string, CatalogEntry> = {
        'sk-1': makeEntry('sk-1', 'skill'),
        'm-1': makeEntry('m-1', 'mcp'),
      };
      const { service } = makeService({ live });
      const working = { blocks: [], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID] };

      await expect(quickRunSetup(service, working, { addParts: ['sk-1'] })).rejects.toMatchObject({
        code: 'invalid',
      });
      await expect(
        quickRunSetup(service, working, { addParts: ['m-1'] }, { mcpLaunchFlags: false }),
      ).rejects.toMatchObject({ code: 'invalid' });

      const allowedTrue = await quickRunSetup(service, working, { addParts: ['m-1'] }, { mcpLaunchFlags: true });
      expect(allowedTrue.setup.mcps).toEqual([CLUBHOUSE_MCP_PART_ID, 'm-1']);
      expect(allowedTrue.changes.added).toEqual(['m-1']);
    });

    it('cancels out a part removed and added back (including identity <-> identityHelper normalization)', async () => {
      const live: Record<string, CatalogEntry> = {
        [BUILTIN_BLOCK_IDS.identityHelper]: makeEntry(BUILTIN_BLOCK_IDS.identityHelper, 'block'),
        'b-1': makeEntry('b-1', 'block'),
      };
      const { service } = makeService({ live });
      const working = {
        blocks: [BUILTIN_BLOCK_IDS.identityHelper, 'b-1'],
        skills: [],
        mcps: [CLUBHOUSE_MCP_PART_ID],
      };

      const res = await quickRunSetup(service, working, {
        addParts: ['b-1', BUILTIN_BLOCK_IDS.identity],
        removeParts: ['b-1', BUILTIN_BLOCK_IDS.identity],
      });

      expect(res.setup.blocks).toEqual(['b-1', BUILTIN_BLOCK_IDS.identityHelper]);
      expect(res.changes).toEqual({ added: [], removed: [] });
    });
  });

  describe('quickManagedLaunch', () => {
    it('rejects templates with independent execution policy settings or managed plugins before setupFromTemplate', async () => {
      const sandboxed: ManagedTemplate = {
        id: 'tpl-sandbox',
        name: 'Sandboxed',
        description: '',
        builtin: false,
        setup: { blocks: [], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID] },
        settings: { sandbox: 'workspace-write' },
      };
      const s1 = makeService({ template: sandboxed });
      await expect(
        quickManagedLaunch({
          service: s1.service,
          projectPath: path.resolve('repo'),
          cwd: path.resolve('repo'),
          agentId: 'q-1',
          agentName: 'swift-fox',
          templateId: 'tpl-sandbox',
        }),
      ).rejects.toThrow(/durable agent/i);
      expect(s1.setupFromTemplate).not.toHaveBeenCalled();

      const withApproval: ManagedTemplate = {
        ...sandboxed,
        id: 'tpl-approval',
        settings: { approvalPolicy: 'on-request' },
      };
      const s2 = makeService({ template: withApproval });
      await expect(
        quickManagedLaunch({
          service: s2.service,
          projectPath: path.resolve('repo'),
          cwd: path.resolve('repo'),
          agentId: 'q-2',
          agentName: 'swift-fox',
          templateId: 'tpl-approval',
        }),
      ).rejects.toThrow(/durable agent/i);
      expect(s2.setupFromTemplate).not.toHaveBeenCalled();

      const withPlugins: ManagedTemplate = {
        id: 'tpl-plug',
        name: 'Plugged',
        description: '',
        builtin: false,
        setup: {
          blocks: [],
          skills: [],
          mcps: [CLUBHOUSE_MCP_PART_ID],
          plugins: [{ id: 'plug-1', enabled: true, excludedConstituents: [] }],
        },
        settings: {},
      };
      const s3 = makeService({ template: withPlugins });
      const err = await quickManagedLaunch({
        service: s3.service,
        projectPath: path.resolve('repo'),
        cwd: path.resolve('repo'),
        agentId: 'q-3',
        agentName: 'swift-fox',
        templateId: 'tpl-plug',
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ManagedError);
      expect(err).toMatchObject({ code: 'not_permitted' });
      expect(s3.setupFromTemplate).not.toHaveBeenCalled();
    });

    it('assembles instructions, normalizes backslashes in relative path, counts dropped blocks/skills/mcps plus unresolved missing parts', async () => {
      const identityEntry = makeEntry(BUILTIN_BLOCK_IDS.identityHelper, 'block');
      const skillEntry = makeEntry('sk-1', 'skill');
      const mcpEntry = makeEntry('mcp-docs', 'mcp');
      const clubhouseEntry = makeEntry(CLUBHOUSE_MCP_PART_ID, 'mcp');

      const template: ManagedTemplate = {
        id: 'tpl-2',
        name: 'Quick Dev',
        description: '',
        builtin: false,
        setup: {
          blocks: [BUILTIN_BLOCK_IDS.identity, 'b-dropped', 'b-unresolved'],
          skills: ['sk-1', 'sk-dropped'],
          mcps: [CLUBHOUSE_MCP_PART_ID, 'mcp-docs', 'mcp-dropped'],
        },
        settings: {},
      };

      const { service, getTemplate, setupFromTemplate } = makeService({
        template,
        // Drops 1 block, 1 skill, 1 mcp (dropped = 3); b-unresolved stays in fromTemplate but headContent returns null (+1 missing = 4)
        fromTemplate: {
          version: 1,
          blocks: [BUILTIN_BLOCK_IDS.identity, 'b-unresolved'],
          skills: ['sk-1'],
          mcps: [CLUBHOUSE_MCP_PART_ID, 'mcp-docs'],
          templateId: 'tpl-2',
        },
        live: {
          [BUILTIN_BLOCK_IDS.identityHelper]: identityEntry,
          'b-unresolved': makeEntry('b-unresolved', 'block'),
          'sk-1': skillEntry,
          'mcp-docs': mcpEntry,
          [CLUBHOUSE_MCP_PART_ID]: clubhouseEntry,
        },
        heads: {
          [BUILTIN_BLOCK_IDS.identityHelper]: {
            entry: identityEntry,
            content: {
              kind: 'block',
              content: 'Agent @@AgentName in @@Path on @@StandbyBranch (keep @@Mission)',
            },
            droppedEnvValues: [],
          },
          'sk-1': {
            entry: skillEntry,
            content: { kind: 'skill', skillName: 'build', files: [{ path: 'SKILL.md', content: '# Build' }] },
            droppedEnvValues: [],
          },
          'mcp-docs': {
            entry: mcpEntry,
            content: {
              kind: 'mcp',
              serverKey: 'docs',
              transport: 'stdio',
              command: 'npx',
              args: ['docs-mcp'],
              envVars: ['DOCS_TOKEN'],
            },
            droppedEnvValues: [],
          },
          [CLUBHOUSE_MCP_PART_ID]: {
            entry: clubhouseEntry,
            content: { kind: 'mcp', serverKey: 'clubhouse', transport: 'stdio', command: 'clubhouse-mcp-bridge' },
            droppedEnvValues: [],
          },
        },
      });

      const projectPath = path.resolve('repo');
      // Multi-segment backslash path proves ALL backslashes are normalized (not just the first) on every OS.
      const cwd = path.join(projectPath, 'packages\\api\\src');

      const res = await quickManagedLaunch({
        service,
        projectPath,
        cwd,
        agentId: 'q-2',
        agentName: 'swift-fox',
        templateId: 'tpl-2',
        branch: 'feat/quick',
      });

      expect(getTemplate).toHaveBeenCalledWith('tpl-2');
      expect(setupFromTemplate).toHaveBeenCalledWith('tpl-2');
      expect(res).toEqual({
        templateId: 'tpl-2',
        instructions: 'Agent swift-fox in packages/api/src/ on feat/quick (keep @@Mission)',
        servers: {
          docs: { command: 'npx', args: ['docs-mcp'], env_vars: ['DOCS_TOKEN'] },
        },
        skippedSkills: 1,
        missing: 4,
        changes: { added: [], removed: [] },
      });
    });

    it('forwards launch-level removeParts (skill + MCP) and mcpLaunchFlags: false into quickRunSetup', async () => {
      const identityEntry = makeEntry(BUILTIN_BLOCK_IDS.identityHelper, 'block');
      const skillEntry = makeEntry('sk-1', 'skill');
      const mcpDocs = makeEntry('mcp-docs', 'mcp');
      const mcpExtra = makeEntry('mcp-extra', 'mcp');
      const clubhouseEntry = makeEntry(CLUBHOUSE_MCP_PART_ID, 'mcp');
      const template: ManagedTemplate = {
        id: 'tpl-changes',
        name: 'Removable',
        description: '',
        builtin: false,
        setup: {
          blocks: [BUILTIN_BLOCK_IDS.identity],
          skills: ['sk-1'],
          mcps: [CLUBHOUSE_MCP_PART_ID, 'mcp-docs'],
        },
        settings: {},
      };
      const { service, getTemplate, setupFromTemplate } = makeService({
        template,
        live: {
          [BUILTIN_BLOCK_IDS.identityHelper]: identityEntry,
          'sk-1': skillEntry,
          'mcp-docs': mcpDocs,
          'mcp-extra': mcpExtra,
          [CLUBHOUSE_MCP_PART_ID]: clubhouseEntry,
        },
        heads: {
          [BUILTIN_BLOCK_IDS.identityHelper]: {
            entry: identityEntry,
            content: { kind: 'block', content: 'Ready' },
            droppedEnvValues: [],
          },
          'sk-1': {
            entry: skillEntry,
            content: { kind: 'skill', skillName: 'build', files: [{ path: 'SKILL.md', content: '# Build' }] },
            droppedEnvValues: [],
          },
          'mcp-docs': {
            entry: mcpDocs,
            content: { kind: 'mcp', serverKey: 'docs', transport: 'stdio', command: 'npx', args: ['docs-mcp'] },
            droppedEnvValues: [],
          },
          [CLUBHOUSE_MCP_PART_ID]: {
            entry: clubhouseEntry,
            content: { kind: 'mcp', serverKey: 'clubhouse', transport: 'stdio', command: 'clubhouse-mcp-bridge' },
            droppedEnvValues: [],
          },
        },
      });

      const projectPath = path.resolve('repo');
      const removedRes = await quickManagedLaunch({
        service,
        projectPath,
        cwd: projectPath,
        agentId: 'q-rem',
        agentName: 'bold-owl',
        templateId: 'tpl-changes',
        removeParts: ['sk-1', 'mcp-docs'],
      });

      expect(getTemplate).toHaveBeenCalledWith('tpl-changes');
      expect(setupFromTemplate).toHaveBeenCalledWith('tpl-changes');
      expect(removedRes.servers).toEqual({});
      expect(removedRes.skippedSkills).toBe(0);
      expect(removedRes.changes).toEqual({ added: [], removed: ['sk-1', 'mcp-docs'] });

      const err = await quickManagedLaunch({
        service,
        projectPath,
        cwd: projectPath,
        agentId: 'q-nomcp',
        agentName: 'bold-owl',
        templateId: 'tpl-changes',
        addParts: ['mcp-extra'],
        mcpLaunchFlags: false,
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ManagedError);
      expect(err).toMatchObject({ code: 'invalid' });
    });

    it('uses ./ for project-root cwd and "the checked-out branch" when branch is omitted or null', async () => {
      const identityEntry = makeEntry(BUILTIN_BLOCK_IDS.identityHelper, 'block');
      const extraBlock = makeEntry('b-extra', 'block');
      const clubhouseEntry = makeEntry(CLUBHOUSE_MCP_PART_ID, 'mcp');
      const template: ManagedTemplate = {
        id: 'tpl-root',
        name: 'Root Quick',
        description: '',
        builtin: false,
        setup: {
          blocks: [BUILTIN_BLOCK_IDS.identity],
          skills: [],
          mcps: [CLUBHOUSE_MCP_PART_ID],
        },
        settings: {},
      };
      const { service } = makeService({
        template,
        live: {
          [BUILTIN_BLOCK_IDS.identityHelper]: identityEntry,
          'b-extra': extraBlock,
          [CLUBHOUSE_MCP_PART_ID]: clubhouseEntry,
        },
        heads: {
          [BUILTIN_BLOCK_IDS.identityHelper]: {
            entry: identityEntry,
            content: { kind: 'block', content: 'path=@@Path branch=@@StandbyBranch' },
            droppedEnvValues: [],
          },
          'b-extra': {
            entry: extraBlock,
            content: { kind: 'block', content: 'Extra rule' },
            droppedEnvValues: [],
          },
          [CLUBHOUSE_MCP_PART_ID]: {
            entry: clubhouseEntry,
            content: { kind: 'mcp', serverKey: 'clubhouse', transport: 'stdio', command: 'clubhouse-mcp-bridge' },
            droppedEnvValues: [],
          },
        },
      });

      const projectPath = path.resolve('repo');
      const res = await quickManagedLaunch({
        service,
        projectPath,
        cwd: projectPath,
        agentId: 'q-root',
        agentName: 'calm-lynx',
        templateId: 'tpl-root',
        branch: null,
        addParts: ['b-extra'],
      });

      expect(res.instructions).toBe('path=./ branch=the checked-out branch\n\nExtra rule');
      expect(res.changes).toEqual({ added: ['b-extra'], removed: [] });
      expect(res.skippedSkills).toBe(0);
      expect(res.missing).toBe(0);
    });
  });
});
