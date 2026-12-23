/**
 * Canonical Managed Plugin projection, 4-provider skills & always-on rules
 * delivery, Antigravity 24,000/24,001 UTF-8 byte budget guards, snapshot
 * immutability, and Phase 1B boundary tests (#6004 Phase 1B-1).
 */
import { removeTestTempDirSync } from '../../../../test/temp-dir';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig } from '../../../shared/types';
import type { OrchestratorProvider } from '../../orchestrators/types';
import { ANTIGRAVITY_INSTRUCTIONS_MAX_BYTES, ANTIGRAVITY_PATHS, ANTIGRAVITY_PROVIDER_ID } from '../../../shared/providers/antigravity';
import { CLUBHOUSE_MCP_PART_ID, type ManagedAgentSetup, type ManagedPluginSelection } from '../../../shared/managed-agents-types';

const h = vi.hoisted(() => ({ home: '' }));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => h.home } }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));

import { createAssetCatalogStore, type AssetCatalogStore } from '../asset-catalog/store';
import { withSettingsSurface, _resetSettingsAuditForTesting } from '../settings-audit';
import { createManagedStateStore } from './state-store';
import { createManagedAgentsService, type ManagedAgentsService } from './service';
import { deliverManagedSetup, mcpServersOf, previewManagedSetup, resolveManagedSetup, setupFingerprint, SKILLS_MANIFEST } from './delivery';
import { resolveSetupForStatus } from './status-memo';
import { discoverManagedAssets } from './discovery';
import { prepareManagedAssetImport } from './imports';
import { isManagedStartRefused } from './start-refused';
import { memoryReceiptStore, setAntigravityReceiptStore } from '../../orchestrators/antigravity/workspace-json';
import { MANAGED_PLUGIN_PROVIDERS } from './projection';

const user = <T>(fn: () => T) => withSettingsSurface('ui', undefined, fn);

let root: string;
let project: string;
let wt: string;
let catalog: AssetCatalogStore;
let service: ManagedAgentsService;
let agent: DurableAgentConfig;

function makeProvider(id: 'claude-code' | 'codex-cli' | 'copilot-cli' | 'antigravity-cli'): OrchestratorProvider {
  if (id === 'claude-code') {
    const conventions = {
      configDir: '.claude',
      skillsDir: 'skills',
      mcpConfigFile: '.mcp.json',
      legacyInstructionsFile: 'CLAUDE.md',
      localSettingsFile: 'settings.local.json',
      settingsFormat: 'json' as const,
    };
    return {
      id,
      displayName: 'Claude Code',
      conventions,
      writeInstructions: async (dir: string, content: string) => { fs.writeFileSync(path.join(dir, 'CLAUDE.md'), content); },
    } as unknown as OrchestratorProvider;
  }
  if (id === 'codex-cli') {
    const conventions = {
      configDir: '.codex',
      skillsDir: 'skills',
      skillsRoot: '.agents/skills',
      previousSkillsRoots: ['.codex/skills'],
      mcpConfigFile: '.codex/config.toml',
      legacyInstructionsFile: 'AGENTS.md',
      localSettingsFile: 'config.toml',
      settingsFormat: 'toml' as const,
    };
    return {
      id,
      displayName: 'Codex CLI',
      conventions,
      writeInstructions: async (dir: string, content: string) => { fs.writeFileSync(path.join(dir, 'AGENTS.md'), content); },
    } as unknown as OrchestratorProvider;
  }
  if (id === 'copilot-cli') {
    const conventions = {
      configDir: '.github',
      skillsDir: 'skills',
      mcpConfigFile: '.github/mcp.json',
      legacyInstructionsFile: 'copilot-instructions.md',
      localSettingsFile: 'hooks/hooks.json',
      settingsFormat: 'json' as const,
    };
    return {
      id,
      displayName: 'Copilot CLI',
      conventions,
      writeInstructions: async (dir: string, content: string) => {
        fs.mkdirSync(path.join(dir, '.github'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.github', 'copilot-instructions.md'), content);
      },
    } as unknown as OrchestratorProvider;
  }
  return {
    id: ANTIGRAVITY_PROVIDER_ID,
    displayName: 'Antigravity CLI',
    conventions: {
      configDir: ANTIGRAVITY_PATHS.configDir,
      localInstructionsFile: ANTIGRAVITY_PATHS.instructions,
      legacyInstructionsFile: ANTIGRAVITY_PATHS.instructions,
      mcpConfigFile: ANTIGRAVITY_PATHS.mcpConfig,
      skillsDir: 'skills',
      skillsRoot: ANTIGRAVITY_PATHS.skillsRoot,
      agentTemplatesDir: 'agents',
      localSettingsFile: 'hooks.json',
      hooksFile: 'hooks.json',
      settingsFormat: 'json' as const,
    },
    writeInstructions: async () => { throw new Error('writeInstructions must not be used for Antigravity'); },
  } as unknown as OrchestratorProvider;
}

async function createPlugin(opts: {
  name: string;
  scope?: { kind: 'app' } | { kind: 'project'; projectId: string };
  skills?: Array<{ key: string; skillName: string; body: string; executable?: boolean }>;
  rules?: Array<{ key: string; content: string; activation?: 'always' | 'directory' | 'glob' | 'manual' | 'model-decision' }>;
  hooks?: Array<{ key: string; command: string }>;
  mcps?: Array<{ key: string; serverKey: string; command: string }>;
}) {
  const constituents: Array<{ key: string; kind: 'skill' | 'rule' | 'mcp' | 'hook'; assetId: string; revision: number; sha256: string }> = [];
  for (const sk of opts.skills ?? []) {
    const entry = await user(() => catalog.createAsset({
      kind: 'skill',
      name: `${opts.name}-${sk.key}`,
      source: { kind: 'managed-plugin-import', format: 'clubhouse', sourceKey: 'src-1' },
      payload: {
        skillName: sk.skillName,
        files: [
          { path: 'SKILL.md', content: sk.body },
          ...(sk.executable ? [{ path: 'run.sh', content: '#!/bin/sh\necho ok\n', executable: true }] : []),
        ],
      },
    }));
    constituents.push({ key: sk.key, kind: 'skill', assetId: entry.id, revision: 1, sha256: entry.revisions[0].contentHash });
  }
  for (const rule of opts.rules ?? []) {
    const activation = rule.activation ?? 'always';
    const safeFile = rule.key.replace(/[^A-Za-z0-9._-]/g, '-');
    const entry = await user(() => catalog.createAsset({
      kind: 'rule',
      name: `${opts.name}-${rule.key}`,
      source: { kind: 'managed-plugin-import', format: 'clubhouse', sourceKey: 'src-1' },
      payload: {
        content: rule.content,
        sourceLocation: `rules/${safeFile}.md`,
        originalTrigger: activation,
        activation,
        ...(activation === 'glob' && { globs: ['**/*.ts'] }),
        ...(activation === 'directory' && { directories: ['src'] }),
      },
    }));
    constituents.push({ key: rule.key, kind: 'rule', assetId: entry.id, revision: 1, sha256: entry.revisions[0].contentHash });
  }
  for (const hook of opts.hooks ?? []) {
    const entry = await user(() => catalog.createAsset({
      kind: 'hook',
      name: `${opts.name}-${hook.key}`,
      source: { kind: 'managed-plugin-import', format: 'clubhouse', sourceKey: 'src-1' },
      payload: {
        event: 'tool.before',
        sourceEvent: 'PreToolUse',
        sourceContract: 'claude-code',
        command: hook.command,
        files: [{ path: 'hooks/check.sh', content: '#!/bin/sh\necho secret-hook-body\n' }],
      },
    }));
    constituents.push({ key: hook.key, kind: 'hook', assetId: entry.id, revision: 1, sha256: entry.revisions[0].contentHash });
  }
  for (const mcp of opts.mcps ?? []) {
    const entry = await user(() => catalog.createAsset({
      kind: 'mcp',
      name: `${opts.name}-${mcp.key}`,
      source: { kind: 'managed-plugin-import', format: 'clubhouse', sourceKey: 'src-1' },
      payload: { serverKey: mcp.serverKey, transport: 'stdio', command: mcp.command, envVars: ['SECRET_VAR'] },
    }));
    constituents.push({ key: mcp.key, kind: 'mcp', assetId: entry.id, revision: 1, sha256: entry.revisions[0].contentHash });
  }
  const hash = 'c'.repeat(64);
  return user(() => catalog.createAsset({
    kind: 'plugin',
    name: opts.name,
    source: { kind: 'managed-plugin-import', format: 'clubhouse', sourceKey: 'src-1' },
    payload: {
      schemaVersion: 1,
      scope: opts.scope ?? { kind: 'app' },
      description: `${opts.name} bundle`,
      constituents,
      inventoryFiles: [],
      bundleSha256: hash,
      provenance: { format: 'clubhouse', importerVersion: 1, sourceKey: 'src-1', manifestSha256: hash, sourceSnapshotSha256: hash },
    },
  }));
}

beforeEach(() => {
  setAntigravityReceiptStore(memoryReceiptStore());
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-proj-6004-'));
  project = path.join(root, 'project');
  wt = path.join(project, '.clubhouse', 'agents', 'cool-gazelle');
  fs.mkdirSync(wt, { recursive: true });
  h.home = path.join(root, 'home');
  _resetSettingsAuditForTesting(false);
  catalog = createAssetCatalogStore({ dir: path.join(root, 'catalog') });
  service = createManagedAgentsService({
    catalog,
    state: createManagedStateStore(path.join(root, 'managed')),
    listProjects: async () => [{ id: 'p1', path: project, name: 'Project 1' }],
    listAgents: async () => [agent],
    getAgent: async (_p, id) => (id === agent.id ? agent : null),
    setManagedSetup: async (_p, _id, setup) => { agent.managed = setup ?? undefined; },
    isRunning: () => false,
  });
  agent = {
    id: 'a1',
    name: 'cool-gazelle',
    color: 'indigo',
    createdAt: '2026-12-20T00:00:00.000Z',
    worktreePath: wt,
    branch: 'cool-gazelle/standby',
  };
});

afterEach(() => {
  removeTestTempDirSync(root);
});

describe('canonical projection & 4-provider skills + always-on rules delivery (#6004 Phase 1B-1)', () => {
  const destinations: Record<typeof MANAGED_PLUGIN_PROVIDERS[number], { instructions: string; skills: string }> = {
    'claude-code': { instructions: 'CLAUDE.md', skills: '.claude/skills' },
    'codex-cli': { instructions: 'AGENTS.md', skills: '.agents/skills' },
    'copilot-cli': { instructions: '.github/copilot-instructions.md', skills: '.github/skills' },
    'antigravity-cli': { instructions: 'AGENTS.md', skills: '.agents/skills' },
  };

  it.each(MANAGED_PLUGIN_PROVIDERS)(
    'delivers standalone blocks + ordered enabled plugin always-on rules & skills on %s while keeping scoped rules, hooks, and MCPs strictly inert',
    async (providerId) => {
      const baseBlock = await user(() => service.createPart({ name: 'Base', content: { kind: 'block', content: 'Standalone block for @@AgentName' } }));
      const baseSkill = await user(() => service.createPart({ name: 'BaseSkill', content: { kind: 'skill', skillName: 'base-skill', files: [{ path: 'SKILL.md', content: '# base' }] } }));
      const p1 = await createPlugin({
        name: 'Plugin One',
        skills: [{ key: 'skill:lint', skillName: 'p1-lint', body: '# P1 Lint', executable: true }],
        rules: [
          { key: 'rule:always', content: 'Plugin 1 always-on rule', activation: 'always' },
          { key: 'rule:glob', content: 'Plugin 1 glob rule', activation: 'glob' },
        ],
        hooks: [{ key: 'hook:0', command: 'sh hooks/check.sh' }],
        mcps: [{ key: 'mcp:tickets', serverKey: 'tickets', command: 'tickets-mcp' }],
      });
      const p2 = await createPlugin({
        name: 'Plugin Two',
        skills: [{ key: 'skill:deploy', skillName: 'p2-deploy', body: '# P2 Deploy' }],
        rules: [{ key: 'rule:always', content: 'Plugin 2 always-on rule', activation: 'always' }],
      });

      const provider = makeProvider(providerId);
      agent.orchestrator = providerId;

      // Without excluding inert items (glob rule, hook, bundled MCP), saveSetup AND delivery must refuse.
      const unexcluded: Omit<ManagedAgentSetup, 'version'> = {
        blocks: [baseBlock.id],
        skills: [baseSkill.id],
        mcps: [CLUBHOUSE_MCP_PART_ID],
        plugins: [{ id: p1.id, enabled: true, excludedConstituents: [] }],
      };
      await expect(user(() => service.saveSetup(project, agent.id, unexcluded))).rejects.toMatchObject({ code: 'not_permitted' });
      agent.managed = { version: 2, ...unexcluded };
      const blockedDelivery = await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider, backupRoot: path.join(root, 'backup') })).catch((e: unknown) => e);
      expect(isManagedStartRefused(blockedDelivery)).toBe(true);
      expect(blockedDelivery).toMatchObject({ code: 'plugin_projection_blocked' });
      expect(fs.existsSync(path.join(wt, destinations[providerId].instructions))).toBe(false);

      // Explicitly exclude every inert constituent: skills & always-on rules project cleanly in deterministic order.
      const exclusions = ['rule:glob', 'hook:0', 'mcp:tickets'];
      const validSetup: Omit<ManagedAgentSetup, 'version'> = {
        blocks: [baseBlock.id],
        skills: [baseSkill.id],
        mcps: [CLUBHOUSE_MCP_PART_ID],
        plugins: [
          { id: p1.id, enabled: true, excludedConstituents: exclusions },
          { id: p2.id, enabled: true, excludedConstituents: [] },
        ],
      };
      const saved = await user(() => service.saveSetup(project, agent.id, validSetup));
      expect(saved.version).toBe(2);

      const preview = await user(() => previewManagedSetup({ service, projectPath: project, agent, provider }));
      expect(preview.instructions).toBe('Standalone block for cool-gazelle\n\nPlugin 1 always-on rule\n\nPlugin 2 always-on rule');
      expect(preview.pluginProjection?.blocked).toBe(false);
      expect(preview.pluginProjection?.inertConstituents.map((i) => [i.constituentKey, i.reason, i.excluded])).toEqual([
        ['rule:glob', 'scoped_rule_unsupported', true],
        ['hook:0', 'hook_execution_disabled', true],
        ['mcp:tickets', 'bundled_mcp_disabled', true],
      ]);
      // No script body or secret env leaks in preview.
      expect(JSON.stringify(preview)).not.toContain('secret-hook-body');

      const record = await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider, backupRoot: path.join(root, 'backup') }));
      expect(record?.provider).toBe(providerId);
      expect(record?.pluginProjection?.blocked).toBe(false);

      // Verify exact instructions file and deterministic order (standalone first, then p1, then p2; scoped rule absent).
      const writtenInstructions = fs.readFileSync(path.join(wt, destinations[providerId].instructions), 'utf-8');
      expect(writtenInstructions).toBe(preview.instructions);
      expect(writtenInstructions).not.toContain('Plugin 1 glob rule');

      // Verify skills delivered to provider's exact skills folder.
      const skillsRoot = path.join(wt, destinations[providerId].skills);
      expect(fs.readFileSync(path.join(skillsRoot, 'base-skill', 'SKILL.md'), 'utf-8')).toBe('# base');
      expect(fs.readFileSync(path.join(skillsRoot, 'p1-lint', 'SKILL.md'), 'utf-8')).toBe('# P1 Lint');
      expect(fs.readFileSync(path.join(skillsRoot, 'p2-deploy', 'SKILL.md'), 'utf-8')).toBe('# P2 Deploy');
      expect(JSON.parse(fs.readFileSync(path.join(skillsRoot, SKILLS_MANIFEST), 'utf-8'))).toEqual({
        skills: ['base-skill', 'p1-lint', 'p2-deploy'],
      });
      if (process.platform !== 'win32') {
        expect(fs.statSync(path.join(skillsRoot, 'p1-lint', 'run.sh')).mode & 0o111).not.toBe(0);
      }

      // Verify ZERO bundled MCPs registered or delivered and ZERO hook files written.
      const resolved = await resolveManagedSetup(service, agent.managed!, agent, { projectPath: project, provider });
      expect(Object.keys(mcpServersOf(resolved))).toEqual([]);
      expect(fs.existsSync(path.join(wt, 'hooks', 'hooks.json'))).toBe(false);
      expect(fs.existsSync(path.join(wt, '.agents', 'hooks.json'))).toBe(false);
      expect(fs.existsSync(path.join(wt, '.codex', 'hooks.json'))).toBe(false);
      expect(fs.existsSync(path.join(wt, '.github', 'hooks', 'hooks.json'))).toBe(false);

      // Verify projection receipt records materialized for delivered items and not_materialized for inert items.
      const byKey = new Map(record!.pluginProjection!.constituents.map((c) => [`${c.pluginId}:${c.constituentKey}`, c]));
      expect(byKey.get(`${p1.id}:skill:lint`)?.delivery).toBe('materialized');
      expect(byKey.get(`${p1.id}:rule:always`)?.delivery).toBe('materialized');
      expect(byKey.get(`${p1.id}:rule:glob`)?.delivery).toBe('not_materialized');
      expect(byKey.get(`${p1.id}:hook:0`)?.delivery).toBe('not_materialized');
      expect(byKey.get(`${p1.id}:mcp:tickets`)?.delivery).toBe('not_materialized');
      expect(byKey.get(`${p1.id}:skill:lint`)?.providerLoaded).toBe('not_confirmed');
    },
  );

  it('fails closed on case-insensitive skill folder collisions between standalone skills and plugins or across two plugins', async () => {
    const standalone = await user(() => service.createPart({ name: 'Review', content: { kind: 'skill', skillName: 'Review', files: [{ path: 'SKILL.md', content: '# standalone' }] } }));
    const p1 = await createPlugin({ name: 'Alpha', skills: [{ key: 'skill:review', skillName: 'review', body: '# alpha review' }] });
    const p2 = await createPlugin({ name: 'Beta', skills: [{ key: 'skill:review', skillName: 'REVIEW', body: '# beta review' }] });

    // Standalone vs plugin clash.
    await expect(service.checkSetup({
      blocks: [],
      skills: [standalone.id],
      mcps: [CLUBHOUSE_MCP_PART_ID],
      plugins: [{ id: p1.id, enabled: true, excludedConstituents: [] }],
    }, { projectId: 'p1' })).rejects.toMatchObject({ code: 'invalid' });

    // Plugin vs plugin clash.
    await expect(service.checkSetup({
      blocks: [],
      skills: [],
      mcps: [CLUBHOUSE_MCP_PART_ID],
      plugins: [
        { id: p1.id, enabled: true, excludedConstituents: [] },
        { id: p2.id, enabled: true, excludedConstituents: [] },
      ],
    }, { projectId: 'p1' })).rejects.toMatchObject({ code: 'invalid' });

    // Excluding the clashing skill from p2 resolves the collision cleanly.
    const resolved = await service.checkSetup({
      blocks: [],
      skills: [],
      mcps: [CLUBHOUSE_MCP_PART_ID],
      plugins: [
        { id: p1.id, enabled: true, excludedConstituents: [] },
        { id: p2.id, enabled: true, excludedConstituents: ['skill:review'] },
      ],
    }, { projectId: 'p1' });
    expect(resolved.plugins).toHaveLength(2);
  });

  it('projects a template without a fixed CLI for each of the four providers', async () => {
    const p1 = await createPlugin({
      name: 'Matrix',
      skills: [{ key: 'skill:check', skillName: 'matrix-check', body: '# check' }],
      rules: [{ key: 'rule:always', content: 'Always verify', activation: 'always' }],
    });
    const setup = {
      blocks: [],
      skills: [],
      mcps: [CLUBHOUSE_MCP_PART_ID],
      plugins: [{ id: p1.id, enabled: true, excludedConstituents: [] }],
    };
    for (const [provider, folder] of [['claude-code', '.claude'], ['codex-cli', '.agents'], ['copilot-cli', '.github'], ['antigravity-cli', '.agents']]) {
      const plan = await service.projectSetup(setup, { provider, estimatedBudget: true });
      expect(plan.summary.constituents[0].projection.destination).toBe(`${folder}/skills/matrix-check`);
      expect(plan.antigravityBudget.estimated).toBe(true);
    }
  });
});

describe('Antigravity 24,000-byte UTF-8 instruction budget guard (#5893, #6004)', () => {
  it('allows exact 24,000 non-ASCII UTF-8 bytes across block + plugin rule, and refuses 24,001 bytes before save, template save, and delivery', async () => {
    expect(ANTIGRAVITY_INSTRUCTIONS_MAX_BYTES).toBe(24_000);
    // Standalone block: 1,000 4-byte emoji = 4,000 UTF-8 bytes
    // Composition separator "\n\n": 2 UTF-8 bytes
    // Plugin always-on rule: 9,999 2-byte 'é' = 19,998 UTF-8 bytes
    // Total: 4,000 + 2 + 19,998 = 24,000 UTF-8 bytes exactly (10,999 chars + 2 separator chars = 11,001 chars!)
    const blockText = '😀'.repeat(1_000);
    const ruleExact = 'é'.repeat(9_999);
    expect(Buffer.byteLength(`${blockText}\n\n${ruleExact}`, 'utf8')).toBe(24_000);

    const block = await user(() => service.createPart({ name: 'Emoji Block', content: { kind: 'block', content: blockText } }));
    const exactPlugin = await createPlugin({
      name: 'Exact Budget Plugin',
      rules: [{ key: 'rule:exact', content: ruleExact, activation: 'always' }],
    });
    const overPlugin = await createPlugin({
      name: 'Over Budget Plugin',
      rules: [{ key: 'rule:over', content: `${ruleExact}x`, activation: 'always' }],
    });
    expect(Buffer.byteLength(`${blockText}\n\n${ruleExact}x`, 'utf8')).toBe(24_001);

    const agy = makeProvider('antigravity-cli');
    agent.orchestrator = ANTIGRAVITY_PROVIDER_ID;

    // 1. Exact 24,000 UTF-8 bytes passes saveSetup, saveTemplate, previewManagedSetup, and deliverManagedSetup.
    const exactSelection: ManagedPluginSelection[] = [{ id: exactPlugin.id, enabled: true, excludedConstituents: [] }];
    const saved = await user(() => service.saveSetup(project, agent.id, {
      blocks: [block.id],
      skills: [],
      mcps: [CLUBHOUSE_MCP_PART_ID],
      plugins: exactSelection,
    }));
    expect(saved.plugins).toEqual(exactSelection);

    const tpl = await user(() => service.saveTemplate({
      name: 'Exact 24000 Antigravity',
      description: '',
      setup: { blocks: [block.id], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID], plugins: exactSelection },
      settings: { orchestrator: ANTIGRAVITY_PROVIDER_ID },
    }));
    expect(tpl.id).toBeTruthy();

    const previewExact = await user(() => previewManagedSetup({ service, projectPath: project, agent, provider: agy }));
    expect(previewExact.antigravityBudget).toMatchObject({
      file: 'AGENTS.md',
      bytes: 24_000,
      maxBytes: 24_000,
      remainingBytes: 0,
      fits: true,
      status: 'within_per_file_limit_aggregate_unverified',
    });

    const delivered = await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: agy, backupRoot: path.join(root, 'backup') }));
    expect(delivered?.instructionsLimit?.bytes).toBe(24_000);
    expect(fs.statSync(path.join(wt, 'AGENTS.md')).size).toBe(24_000);
    expect(fs.readFileSync(path.join(wt, 'AGENTS.md'), 'utf-8')).toBe(`${blockText}\n\n${ruleExact}`);

    // 2. 24,001 UTF-8 bytes refuses BEFORE saveSetup (saved setup unchanged), BEFORE saveTemplate, and BEFORE delivery (AGENTS.md unchanged, never truncated).
    const overSelection: ManagedPluginSelection[] = [{ id: overPlugin.id, enabled: true, excludedConstituents: [] }];
    await expect(user(() => service.saveSetup(project, agent.id, {
      blocks: [block.id],
      skills: [],
      mcps: [CLUBHOUSE_MCP_PART_ID],
      plugins: overSelection,
    }))).rejects.toMatchObject({ code: 'invalid', message: expect.stringContaining('24,001 bytes') });
    // Agent's saved setup remained at exactSelection!
    expect(agent.managed?.plugins).toEqual(exactSelection);

    await expect(user(() => service.saveTemplate({
      name: 'Over 24001 Antigravity',
      description: '',
      setup: { blocks: [block.id], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID], plugins: overSelection },
      settings: { orchestrator: ANTIGRAVITY_PROVIDER_ID },
    }))).rejects.toMatchObject({ code: 'invalid', message: expect.stringContaining('24,001 bytes') });

    const previewOver = await user(() => previewManagedSetup({
      service,
      projectPath: project,
      agent,
      provider: agy,
      setup: { version: 2, blocks: [block.id], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID], plugins: overSelection },
    }));
    expect(previewOver.antigravityBudget).toMatchObject({
      bytes: 24_001,
      maxBytes: 24_000,
      remainingBytes: -1,
      fits: false,
      status: 'exceeds_per_file_limit',
    });
    expect(previewOver.pluginProjection?.blocked).toBe(true);

    // Direct delivery with an overflowing setup refuses without mutating AGENTS.md or isolating ambient files (#6004 P2 #8).
    const ambientPlugin = path.join(wt, '.agents', 'plugins', 'ambient', 'plugin.json');
    fs.mkdirSync(path.dirname(ambientPlugin), { recursive: true });
    fs.writeFileSync(ambientPlugin, JSON.stringify({ $schema: 'https://antigravity.google/schemas/v1/plugin.json', name: 'ambient' }));
    agent.managed = { version: 2, blocks: [block.id], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID], plugins: overSelection };
    const startErr = await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: agy, backupRoot: path.join(root, 'backup') })).catch((e: unknown) => e);
    expect(isManagedStartRefused(startErr)).toBe(true);
    expect(startErr).toMatchObject({ code: 'antigravity_instructions_too_large' });
    expect((startErr as Error).message).toContain('24,001 bytes');
    expect(fs.statSync(path.join(wt, 'AGENTS.md')).size).toBe(24_000);
    // Read-only budget check ran BEFORE mutating isolation, so the ambient plugin file was NOT moved.
    expect(fs.existsSync(ambientPlugin)).toBe(true);
  });

  it('produces identical setupFingerprint between delivery and statusFor/resolveSetupForStatus for enabled plugins with wildcards (#6004 P2 #10)', async () => {
    const idBlock = await user(() => service.createPart({ name: 'Identity', content: { kind: 'block', content: 'Agent @@AgentName in @@Path' } }));
    const p1 = await createPlugin({
      name: 'Wildcard Plugin',
      scope: { kind: 'project', projectId: 'p1' },
      rules: [{ key: 'rule:always', content: 'Rule for @@AgentName on @@StandbyBranch', activation: 'always' }],
      skills: [{ key: 'skill:check', skillName: 'wc-check', body: '# check' }],
    });
    agent.orchestrator = 'claude-code';
    await user(() => service.saveSetup(project, agent.id, {
      blocks: [idBlock.id],
      skills: [],
      mcps: [CLUBHOUSE_MCP_PART_ID],
      plugins: [{ id: p1.id, enabled: true, excludedConstituents: [] }],
    }));
    const delivered = await user(() => deliverManagedSetup({
      service,
      projectPath: project,
      agent,
      provider: makeProvider('claude-code'),
      backupRoot: path.join(root, 'backup'),
    }));
    const statusResolved = await resolveSetupForStatus(service, agent, undefined, project);
    const statusFp = setupFingerprint(agent, statusResolved);
    expect(statusFp.fingerprint).toBe(delivered?.fingerprint);

    // Changing plugin exclusion immediately changes the fingerprint.
    agent.managed = { ...agent.managed!, plugins: [{ id: p1.id, enabled: true, excludedConstituents: ['skill:check'] }] };
    const changedFp = setupFingerprint(agent, await resolveSetupForStatus(service, agent, undefined, project));
    expect(changedFp.fingerprint).not.toBe(delivered?.fingerprint);
  });
});

describe('imported snapshot immutability & Phase 1B remote capability metadata (#6004)', () => {
  it('keeps imported catalog snapshots immutable after source disk mutations and refuses changed sources on import commit', async () => {
    const srcRoot = path.join(root, 'source-repo');
    const bundle = path.join(srcRoot, '.agents', 'plugins', 'immutable-demo');
    fs.mkdirSync(path.join(bundle, 'rules'), { recursive: true });
    fs.mkdirSync(path.join(bundle, 'skills', 'check'), { recursive: true });
    fs.writeFileSync(path.join(bundle, 'plugin.json'), JSON.stringify({
      $schema: 'https://antigravity.google/schemas/v1/plugin.json',
      name: 'immutable-demo',
      description: 'Original description',
    }));
    fs.writeFileSync(path.join(bundle, 'rules', 'always.md'), 'Original rule text');
    fs.writeFileSync(path.join(bundle, 'skills', 'check', 'SKILL.md'), '# Original skill');

    const source = {
      root: srcRoot,
      conventions: makeProvider('antigravity-cli').conventions,
      plugins: { root: srcRoot, sourceKey: 'src-immutable', projectId: 'p1' },
    };
    const discovered = await discoverManagedAssets(source, { includePlugins: true });
    const candidate = discovered.candidates.find((c) => c.kind === 'plugin')!;
    const plan = await prepareManagedAssetImport(service, source, { candidateId: candidate.id, mode: 'copy', name: 'Immutable Demo' }, 'p1');
    const imported = await user(() => plan.commit('user'));

    // Safe remote capability advertisement on inert plugin summary.
    expect('inert' in imported && imported.inert).toBe(true);
    if (!('inert' in imported) || !imported.inert) throw new Error('Expected inert managed part summary');
    expect(imported.remoteCapability).toEqual({
      metadataRead: 'available',
      mutation: 'unavailable',
      executionReview: 'unavailable',
      implicitMutationFallback: false,
    });
    expect(imported.activation).toBe('skills_and_always_on_rules_only');

    // Mutate source files on disk (simulating git pull / checkout / local edit).
    fs.writeFileSync(path.join(bundle, 'rules', 'always.md'), 'TAMPERED rule text');
    fs.writeFileSync(path.join(bundle, 'skills', 'check', 'SKILL.md'), '# TAMPERED skill');

    // Enable imported plugin and deliver: stored snapshot must remain 100% immutable!
    await user(() => service.saveSetup(project, agent.id, {
      blocks: [],
      skills: [],
      mcps: [CLUBHOUSE_MCP_PART_ID],
      plugins: [{ id: imported.id, enabled: true, excludedConstituents: [] }],
    }));
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: makeProvider('claude-code'), backupRoot: path.join(root, 'backup') }));
    expect(fs.readFileSync(path.join(wt, 'CLAUDE.md'), 'utf-8')).toBe('Original rule text');
    expect(fs.readFileSync(path.join(wt, '.claude', 'skills', 'immutable-demo-skill-check', 'SKILL.md'), 'utf-8')).toBe('# Original skill');

    // A prepared import whose source changes before commit refuses cleanly.
    const plan2 = await prepareManagedAssetImport(service, source, { candidateId: candidate.id, mode: 'copy', name: 'Immutable Demo 2' }, 'p1');
    fs.writeFileSync(path.join(bundle, 'rules', 'always.md'), 'CHANGED AGAIN');
    await expect(user(() => plan2.commit('user'))).rejects.toMatchObject({ code: 'stale' });
  });

  it('refuses to deliver plugins from a setup version it does not know', async () => {
    const plugin = await createPlugin({ name: 'Newer', rules: [{ key: 'rule:always', content: 'Rule text', activation: 'always' }] });
    agent.managed = { version: 3, blocks: [], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID], plugins: [{ id: plugin.id, enabled: true, excludedConstituents: [] }] } as unknown as ManagedAgentSetup;
    await expect(user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: makeProvider('claude-code'), backupRoot: path.join(root, 'backup') }))).rejects.toMatchObject({ code: 'invalid' });
    expect(fs.existsSync(path.join(wt, 'CLAUDE.md'))).toBe(false);
  });

  it.each(MANAGED_PLUGIN_PROVIDERS)('shows the hooks and MCP server of an imported plugin as not used, and gives %s nothing of them', async (providerId) => {
    const srcRoot = path.join(root, 'source-repo');
    const bundle = path.join(srcRoot, '.agents', 'plugins', 'demo');
    fs.mkdirSync(path.join(bundle, 'rules'), { recursive: true });
    fs.mkdirSync(path.join(bundle, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(bundle, 'plugin.json'), JSON.stringify({ $schema: 'https://antigravity.google/schemas/v1/plugin.json', name: 'demo', description: 'Demo' }));
    fs.writeFileSync(path.join(bundle, 'rules', 'always.md'), 'Rule text');
    fs.writeFileSync(path.join(bundle, 'hooks', 'bundled-hook.sh'), '#!/bin/sh\necho bundled-hook-body\n');
    fs.writeFileSync(path.join(bundle, 'hooks.json'), JSON.stringify({ hooks: { BeforeTool: [{ command: 'sh hooks/bundled-hook.sh' }] } }));
    fs.writeFileSync(path.join(bundle, 'mcp_config.json'), JSON.stringify({ mcpServers: { bundledserver: { command: 'bundled-mcp-command' } } }));
    const source = { root: srcRoot, conventions: makeProvider('antigravity-cli').conventions, plugins: { root: srcRoot, sourceKey: 'src-demo', projectId: 'p1' } };
    const candidate = (await discoverManagedAssets(source, { includePlugins: true })).candidates.find((c) => c.kind === 'plugin')!;
    const imported = await user(async () => (await prepareManagedAssetImport(service, source, { candidateId: candidate.id, mode: 'copy', name: 'Demo' }, 'p1')).commit('user'));
    const loaded = await service.readPluginBundle(imported.id);
    if (!('children' in loaded)) throw new Error('Expected the imported bundle');
    const unused = loaded.payload.constituents.filter((c) => c.kind === 'hook' || c.kind === 'mcp');
    expect(unused.map((c) => c.kind).sort()).toEqual(['hook', 'mcp']);

    agent.orchestrator = providerId;
    const provider = makeProvider(providerId);
    const setup = (excludedConstituents: string[]) => ({ blocks: [], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID], plugins: [{ id: imported.id, enabled: true, excludedConstituents }] });
    await expect(user(() => service.saveSetup(project, agent.id, setup([])))).rejects.toMatchObject({ code: 'not_permitted' });
    await user(() => service.saveSetup(project, agent.id, setup(unused.map((c) => c.key))));

    const record = await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider, backupRoot: path.join(root, 'backup') }));
    expect(record!.pluginProjection!.inertConstituents.map((i) => [i.kind, i.excluded, i.reason]).sort()).toEqual([
      ['hook', true, 'hook_execution_disabled'],
      ['mcp', true, 'bundled_mcp_disabled'],
    ]);
    const files = fs.readdirSync(wt, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name));
    expect(files.some((file) => fs.readFileSync(file, 'utf-8').includes('Rule text'))).toBe(true);
    for (const file of files) expect(`${file}\n${fs.readFileSync(file, 'utf-8')}`).not.toMatch(/bundled-?(hook|mcp|server)/);
    // What the launch code turns into a CLI's MCP arguments.
    expect(mcpServersOf(await resolveManagedSetup(service, agent.managed!, agent, { projectPath: project, provider }))).toEqual({});
  });
});
