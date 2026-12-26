import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CLUBHOUSE_MCP_PART_ID, PREPARE_HANDOFF_SKILL_ID, type ManagedAgentSetup, type ManagedPartContent,
  type ManagedNativeInputPreflightReport, type ManagedPluginSelection,
} from '../../../shared/managed-agents-types';
import type { DurableAgentConfig } from '../../../shared/types';
import type { OrchestratorProvider } from '../../orchestrators/types';
import * as excludes from './claude-excludes';
import { CODEX_HELPER_TOOLS_NOTE } from './codex-helper-note';
import * as skills from './deliver-skills';
import * as files from './delivery-files';
import { delivered, failedDeliveries, forgetDelivery } from './delivery-records';
import { inspectNativeInputs } from './native-preflight';
import type { LoadedPluginEntry } from './projection';
import { setGrantedSkills } from './resolved-setup';
import type { ManagedAgentsService } from './service';
import type { DeliveryRecord } from './setup-fingerprint';
import { previewManagedSetup } from './setup-preview';

// Use the real resolver, composer, provider descriptors and compatibility receipt.
// Keep catalog access, application settings and worktree inspection local to the test.
vi.mock('./service', async () => ({ ...await import('./setup-lists'), ...await import('./managed-errors') }));
vi.mock('./native-preflight', () => ({ inspectNativeInputs: vi.fn() }));
vi.mock('./builtins', () => ({}));
vi.mock('../remote-management-authority', () => ({}));
vi.mock('../agent-settings-service', () => ({}));
vi.mock('../source-control-settings', () => ({}));
vi.mock('../agent-scratch', () => ({ agentScratchDir: () => 'scratch/ada' }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../agent-runtime/launch-runtime-preference', () => ({ resolveLaunchRuntimePreference: () => ({ mode: 'terminal' }) }));
vi.mock('../free-agent-settings', () => ({ agentAccess: () => 'ask' }));

const projectPath = path.resolve('preview-project');
const worktree = path.join(projectPath, 'trees', 'ada');
const empty: ManagedAgentSetup = { version: 1, blocks: [], skills: [], mcps: [] };
const agent: DurableAgentConfig = {
  id: 'ada', name: 'Ada', color: 'blue', createdAt: '2026-01-01', orchestrator: 'claude-code', managed: empty,
};
const selection: ManagedPluginSelection = { id: 'bundle', enabled: true, excludedConstituents: [] };
const build: ManagedPartContent = {
  kind: 'skill', skillName: 'build', files: [{ path: 'SKILL.md', content: 'Run' }, { path: 'run.sh', content: 'echo ok' }],
};

function cli(id: string, skillsRoot?: string) {
  return {
    id, displayName: 'Preview CLI',
    conventions: { configDir: '.cli', legacyInstructionsFile: 'AGENTS.md', skillsDir: 'skills', skillsRoot },
  } as OrchestratorProvider;
}

function catalog(parts: Record<string, ManagedPartContent> = {}) {
  const content: Record<string, ManagedPartContent> = {
    [CLUBHOUSE_MCP_PART_ID]: { kind: 'mcp', serverKey: 'clubhouse', transport: 'stdio', command: 'bridge' },
    ...parts,
  };
  const headContent = vi.fn(async (id: string) => content[id] ? {
    entry: { name: 'Part ' + id, headRevision: 1, source: { kind: id === 'custom' || id === 'external' ? 'custom' : 'builtin' } },
    content: content[id], droppedEnvValues: id === 'external' ? ['TOKEN'] : [],
  } : null);
  const consumers = vi.fn(async (id: string) => id === 'intro' ? ['a', 'b'] : ['a']);
  const readPluginBundle = vi.fn(async (): Promise<LoadedPluginEntry> => ({ missing: true }));
  const projectIdForPath = async (dir: string) => dir === projectPath ? 'project' : undefined;
  const getTemplate = vi.fn(async () => ({ name: 'Reviewer' }));
  const isRunning = vi.fn((id: string) => id === agent.id);
  const service = {
    headContent, consumers, readPluginBundle, getTemplate, defaultHelperTemplateId: async () => 'default', isRunning, projectIdForPath,
  } as unknown as ManagedAgentsService;
  return { service, headContent, consumers, readPluginBundle, getTemplate, isRunning };
}

let resetGrants: (() => void) | undefined;
beforeEach(() => {
  vi.spyOn(skills, 'otherSkillFolders').mockResolvedValue({ tracked: [], untracked: [], kept: [] });
  vi.spyOn(skills, 'deliveredBefore').mockResolvedValue(['previous']);
  vi.spyOn(skills, 'projectOwnSkills').mockResolvedValue(new Set());
  vi.spyOn(excludes, 'parentInstructionFiles').mockResolvedValue([]);
  vi.spyOn(excludes, 'readLocalSettings').mockResolvedValue({ settings: {}, exists: false });
  vi.spyOn(files, 'copilotRepoInstructions').mockResolvedValue([]);
  vi.mocked(inspectNativeInputs).mockImplementation(async (_, provider) => ({
    provider, status: 'clean', findings: [], isolatedPaths: [],
  }));
});

afterEach(() => {
  resetGrants?.();
  resetGrants = undefined;
  forgetDelivery(agent.id);
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

describe('previewManagedSetup', () => {
  it('returns only the empty preview without catalog or worktree reads for an unmanaged agent', async () => {
    const { service, headContent } = catalog();
    await expect(previewManagedSetup({
      service, projectPath, agent: { ...agent, managed: undefined, worktreePath: worktree }, provider: cli('codex-cli'),
    })).resolves.toStrictEqual({ instructions: '', blocks: [], skills: [], mcps: [], missing: [] });
    expect(headContent).not.toHaveBeenCalled();
    expect(skills.otherSkillFolders).not.toHaveBeenCalled();
    expect(inspectNativeInputs).not.toHaveBeenCalled();
  });

  it('previews draft blocks in order with inclusive line ranges, use counts and the effective helper CLI', async () => {
    const { service } = catalog({
      intro: { kind: 'block', content: 'Hello @@AgentName\n@@Path @@StandbyBranch' },
      custom: { kind: 'block', content: '@@ScratchPath @@BuildCommand' },
    });
    const setup = { ...empty, blocks: ['intro', 'gone', 'custom'] };
    // A multiline substitution makes the two coordinate systems diverge.
    const draft = { ...agent, name: 'Ada\nLovelace', branch: 'topic', parentAgentId: 'parent', worktreePath: worktree };
    const before = structuredClone({ draft, setup });
    const result = await previewManagedSetup({ service, projectPath, agent: draft, provider: cli('codex-cli'), setup });
    expect(result.rawInstructions).toBe('Hello @@AgentName\n@@Path @@StandbyBranch\n\n@@ScratchPath @@BuildCommand');
    expect(result.instructions).toBe('Hello Ada\nLovelace\ntrees/ada/ topic\n\nscratch/ada @@BuildCommand\n\n' + CODEX_HELPER_TOOLS_NOTE);
    expect(result.blocks).toStrictEqual([
      { id: 'intro', name: 'Part intro', builtin: true, usedBy: 2, startLine: 1, endLine: 3, rawStartLine: 1, rawEndLine: 2 },
      { id: 'custom', name: 'Part custom', builtin: false, usedBy: 1, startLine: 5, endLine: 5, rawStartLine: 4, rawEndLine: 4 },
    ]);
    expect(result.missing).toEqual(['gone']);
    expect(result.settings).toContainEqual({ key: 'cli', label: 'CLI', value: 'Preview CLI' });
    expect(result.pluginProjection?.target.provider).toBe('codex-cli');
    expect(result).not.toHaveProperty('antigravityBudget');
    expect(files.copilotRepoInstructions).not.toHaveBeenCalled();
    expect({ draft, setup }).toStrictEqual(before);
    expect(delivered.has(agent.id)).toBe(false);
  });

  it('shows the saved skills, template and grant conflict even without a provider', async () => {
    const { service } = catalog({ custom: build, [PREPARE_HANDOFF_SKILL_ID]: build });
    resetGrants = setGrantedSkills(a => a.id === agent.id ? [PREPARE_HANDOFF_SKILL_ID] : []);
    const saved = { ...agent, worktreePath: worktree, managed: { ...empty, skills: ['custom'] }, orchestration: { orchestrate: true } };
    const result = await previewManagedSetup({ service, agent: saved, projectPath, provider: undefined, projectOwnFrom: projectPath });
    expect(result.skills).toStrictEqual([
      { id: 'custom', name: 'Part custom', skillName: 'build', folder: 'skills/build', files: 2 },
    ]);
    expect(result.grantedSkipped).toEqual([
      "Part custom uses build/, so the built-in Part " + PREPARE_HANDOFF_SKILL_ID + " skill isn't delivered. Rename one to get both.",
    ]);
    expect(result.settings).toContainEqual({ key: 'helperTemplate', label: 'Helper template', value: 'Reviewer' });
    expect(result).not.toHaveProperty('cliName');
    expect(skills.projectOwnSkills).not.toHaveBeenCalled();
    expect(inspectNativeInputs).not.toHaveBeenCalled();
  });

  it('keeps a granted skill visible when the helper template cannot be read', async () => {
    const { service, getTemplate } = catalog({ [PREPARE_HANDOFF_SKILL_ID]: { ...build, skillName: 'handoff' } });
    getTemplate.mockRejectedValue(new Error('template removed'));
    resetGrants = setGrantedSkills(() => [PREPARE_HANDOFF_SKILL_ID]);
    const result = await previewManagedSetup({
      service, projectPath, provider: cli('codex-cli'), agent: { ...agent, orchestration: { orchestrate: true } },
    });
    expect(result.skills).toMatchObject([{ id: PREPARE_HANDOFF_SKILL_ID, folder: '.cli/skills/handoff', files: 2 }]);
    expect(result.settings?.map(row => row.key)).toContain('helpers');
    expect(result.settings?.map(row => row.key)).not.toContain('helperTemplate');
  });

  it('checks the draft checkout for project-owned skills without inspecting it as a worktree', async () => {
    const { service } = catalog({ builder: build });
    const provider = cli('codex-cli', '.agents\\shared\\skills');
    vi.mocked(skills.projectOwnSkills).mockResolvedValue(new Set(['build']));
    const result = await previewManagedSetup({
      service, projectPath, agent, provider, projectOwnFrom: projectPath, setup: { ...empty, skills: ['builder'] },
    });
    expect(skills.projectOwnSkills).toHaveBeenCalledWith(projectPath, provider, [expect.objectContaining({ id: 'builder' })], []);
    expect(result.skills[0]).toMatchObject({ folder: '.agents/shared/skills/build', projectOwn: "Using the project's own build skill" });
    expect(skills.deliveredBefore).not.toHaveBeenCalled();
    expect(skills.otherSkillFolders).not.toHaveBeenCalled();
    expect(inspectNativeInputs).not.toHaveBeenCalled();
    expect(result).not.toHaveProperty('grantedSkipped');
  });

  it('reports worktree skill sources, Copilot instructions and preflight findings without exposing MCP values', async () => {
    const { service } = catalog({
      builder: build, external: { kind: 'mcp', serverKey: 'tool', transport: 'stdio', command: 'run', envVars: ['TOKEN'], env: { TOKEN: 'old' } },
    });
    const provider = cli('copilot-cli');
    vi.mocked(skills.otherSkillFolders).mockResolvedValue({ tracked: ['repo'], kept: ['left'], keptReason: 'git', untracked: ['tmp'] });
    vi.mocked(files.copilotRepoInstructions).mockResolvedValue(['CLAUDE.md']);
    const report: ManagedNativeInputPreflightReport = {
      provider: provider.id, status: 'refused', isolatedPaths: [],
      findings: [{ provider: provider.id, family: 'hooks', relativePath: 'hooks', action: 'refused', reason: 'ambient' }],
    };
    vi.mocked(inspectNativeInputs).mockResolvedValue(report);
    const result = await previewManagedSetup({
      service, projectPath, agent: { ...agent, worktreePath: worktree }, provider,
      setup: { ...empty, skills: ['builder'], mcps: ['external'] },
    });
    expect(files.copilotRepoInstructions).toHaveBeenCalledWith(worktree, provider);
    expect(skills.otherSkillFolders).toHaveBeenCalledWith(worktree, provider, ['build']);
    expect(skills.deliveredBefore).toHaveBeenCalledWith(path.join(worktree, '.cli', 'skills'));
    expect(skills.projectOwnSkills).toHaveBeenCalledWith(worktree, provider, [expect.objectContaining({ id: 'builder' })], ['previous']);
    expect(result).toMatchObject({
      cliName: 'Preview CLI', repoSkills: ['.cli/skills/repo'], keptSkills: ['.cli/skills/left'], keptSkillsReason: 'git',
      alsoRead: ['CLAUDE.md'], nativeInputPreflight: report,
    });
    expect(result.mcps).toStrictEqual([
      { id: CLUBHOUSE_MCP_PART_ID, name: 'Part ' + CLUBHOUSE_MCP_PART_ID, serverKey: 'clubhouse', builtin: true },
      { id: 'external', name: 'Part external', serverKey: 'tool', builtin: false, droppedEnvValues: ['TOKEN'] },
    ]);
    expect(inspectNativeInputs).toHaveBeenCalledWith(worktree, provider.id, undefined, {
      admittedMcpServers: { tool: { command: 'run', env_vars: ['TOKEN'] } }, allowUntrackedAntigravityUserMcp: false,
    });
  });

  it('shows which Claude parent instructions are excluded only when settings can be updated', async () => {
    const { service } = catalog();
    const args = { service, projectPath, agent: { ...agent, worktreePath: worktree }, provider: cli('claude-code') };
    const file = { path: path.join(projectPath, 'CLAUDE.md'), folder: false };
    const rules = { path: path.join(projectPath, '.claude', 'rules'), folder: true };
    vi.mocked(excludes.parentInstructionFiles).mockResolvedValue([file, rules]);
    // Pattern escaping depends on the platform. Simulate one unmatchable file on either OS.
    const patterns = vi.spyOn(excludes, 'excludePatterns').mockReturnValue({ patterns: [], unmatched: [file] });
    const partial = await previewManagedSetup(args);
    expect(excludes.parentInstructionFiles).toHaveBeenCalledWith(worktree);
    expect(excludes.readLocalSettings).toHaveBeenCalledWith(path.join(worktree, '.cli', 'settings.local.json'));
    expect(partial.notRead).toEqual(['.claude/rules/']);
    expect(partial.alsoRead).toEqual(['CLAUDE.md']);
    patterns.mockReturnValue({ patterns: [], unmatched: [] });
    expect(await previewManagedSetup(args)).not.toHaveProperty('alsoRead');
    vi.mocked(excludes.readLocalSettings).mockResolvedValue(null);
    const unreadable = await previewManagedSetup(args);
    expect(unreadable.alsoRead).toEqual(['CLAUDE.md', '.claude/rules/']);
    expect(unreadable).not.toHaveProperty('notRead');
  });

  it('omits empty inventories, incomplete kept-skill evidence and a clean preflight', async () => {
    const { service } = catalog();
    const args = { service, projectPath, agent: { ...agent, worktreePath: worktree }, provider: cli('copilot-cli') };
    const inventories: Awaited<ReturnType<typeof skills.otherSkillFolders>>[] = [
      { tracked: [], untracked: [], kept: ['left'] },
      { tracked: [], untracked: [], kept: [], keptReason: 'link' },
    ];
    for (const inventory of inventories) {
      vi.mocked(skills.otherSkillFolders).mockResolvedValueOnce(inventory);
      const result = await previewManagedSetup(args);
      for (const key of ['repoSkills', 'keptSkills', 'keptSkillsReason', 'alsoRead', 'nativeInputPreflight']) {
        expect(result).not.toHaveProperty(key);
      }
    }
  });

  it('shows the rendered Antigravity byte boundary without truncating overflowing text', async () => {
    const prefix = 'é'.repeat(11_998);
    const { service } = catalog({ intro: { kind: 'block', content: prefix + '@@AgentName' } });
    const provider = cli('antigravity-cli');
    const args = { service, projectPath, provider, setup: { ...empty, blocks: ['intro'] } };
    const exact = await previewManagedSetup({ ...args, agent: { ...agent, name: 'Ada1' } });
    expect(exact.antigravityBudget).toMatchObject({ bytes: 24_000, fits: true });
    const large = await previewManagedSetup({ ...args, agent: { ...agent, name: 'Ada12' } });
    expect(large.instructions).toBe(prefix + 'Ada12');
    expect(large.antigravityBudget).toMatchObject({ bytes: 24_001, maxBytes: 24_000, fits: false });
  });

  it('allows untracked Antigravity user MCPs only without plugin selections, even for a missing plugin', async () => {
    const { service } = catalog();
    const provider = cli('antigravity-cli');
    const args = { service, projectPath, agent: { ...agent, worktreePath: worktree }, provider };
    await previewManagedSetup(args);
    expect(inspectNativeInputs).toHaveBeenLastCalledWith(worktree, provider.id, undefined, {
      admittedMcpServers: {}, allowUntrackedAntigravityUserMcp: true,
    });
    const blocked = await previewManagedSetup({ ...args, setup: { ...empty, plugins: [selection] } });
    expect(blocked.pluginProjection).toMatchObject({ blocked: true, reasons: [{ code: 'missing_plugin' }] });
    expect(inspectNativeInputs).toHaveBeenLastCalledWith(worktree, provider.id, undefined, {
      admittedMcpServers: {}, allowUntrackedAntigravityUserMcp: false,
    });
  });

  it('shows a project plugin rule after standalone blocks without querying its use count', async () => {
    const { service, readPluginBundle, consumers } = catalog({ intro: { kind: 'block', content: 'Start' } });
    const rule = { key: 'guide', kind: 'rule' as const, assetId: 'rule', revision: 1, sha256: 'a'.repeat(64) };
    readPluginBundle.mockResolvedValue({
      id: 'bundle', name: 'Plugin', revision: 1,
      payload: {
        schemaVersion: 1, description: '', scope: { kind: 'project', projectId: 'project' },
        constituents: [rule], inventoryFiles: [], bundleSha256: 'b'.repeat(64),
        provenance: {
          format: 'clubhouse', importerVersion: 1, sourceKey: 'bundle',
          manifestSha256: 'c'.repeat(64), sourceSnapshotSha256: 'd'.repeat(64),
        },
      },
      children: [{
        constituent: rule, kind: 'rule', name: 'Guide',
        payload: { activation: 'always', content: 'Hello @@AgentName', sourceLocation: 'guide.md', originalTrigger: 'always' },
      }],
    });
    const result = await previewManagedSetup({
      service, agent, projectPath, provider: cli('codex-cli'), setup: { ...empty, blocks: ['intro'], plugins: [selection] },
    });
    expect(result.pluginProjection?.blocked).toBe(false);
    expect(result.instructions).toBe('Start\n\nHello Ada');
    expect(result.blocks[1]).toMatchObject({ id: 'bundle:guide', name: 'Plugin: guide', usedBy: 0, startLine: 3 });
    expect(consumers.mock.calls).toEqual([['intro']]);
  });

  it('distinguishes running, stopped and failed deliveries without rewriting the last receipt', async () => {
    const { service, isRunning } = catalog({ intro: { kind: 'block', content: 'New' } });
    const args = { service, agent, projectPath, provider: cli('codex-cli') };
    const previous = (await previewManagedSetup(args)).pluginProjection;
    const record: DeliveryRecord = { fingerprint: 'old', deliveredAt: '2026-01-01', order: [], parts: {}, pluginProjection: previous };
    delivered.set(agent.id, structuredClone(record));
    const next = { ...args, setup: { ...empty, blocks: ['intro'] } };
    const running = await previewManagedSetup(next);
    expect(running.compatibility).toMatchObject({
      desired: running.pluginProjection, materialized: previous, running: previous, matchesDesired: false,
      setupChanged: true, runningEvidence: 'recorded_at_start',
    });
    const stopped = await previewManagedSetup({ ...next, service: { ...service, isRunning: undefined } });
    expect(stopped.compatibility).toMatchObject({ materialized: previous, running: null, setupChanged: false });
    failedDeliveries.set(agent.id, 'failed');
    const failed = await previewManagedSetup(next);
    expect(failed.compatibility).toMatchObject({ materialized: null, running: null, matchesDesired: null });
    expect(isRunning).toHaveBeenCalledWith(agent.id);
    expect(delivered.get(agent.id)).toStrictEqual(record);
    expect(failedDeliveries.get(agent.id)).toBe('failed');
  });

  it.each(['catalog', 'consumers', 'preflight'])('propagates a %s failure without recording a delivery', async stage => {
    const { service, headContent, consumers } = catalog({ intro: { kind: 'block', content: 'Start' } });
    const failure = new Error(stage + ' offline');
    if (stage === 'catalog') headContent.mockRejectedValueOnce(failure);
    if (stage === 'consumers') consumers.mockRejectedValueOnce(failure);
    if (stage === 'preflight') vi.mocked(inspectNativeInputs).mockRejectedValueOnce(failure);
    await expect(previewManagedSetup({
      service, projectPath, agent: { ...agent, worktreePath: worktree }, provider: cli('codex-cli'),
      setup: { ...empty, blocks: ['intro'] },
    })).rejects.toBe(failure);
    expect(delivered.has(agent.id)).toBe(false);
    expect(failedDeliveries.has(agent.id)).toBe(false);
  });
});
