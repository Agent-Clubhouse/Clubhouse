import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CLUBHOUSE_MCP_PART_ID, PREPARE_HANDOFF_SKILL_ID as gated, type ManagedAgentSetup, type ManagedPartContent,
} from '../../../shared/managed-agents-types';
import type { DurableAgentConfig } from '../../../shared/types';
import type { OrchestratorProvider } from '../../orchestrators/types';
import { canonicalHash } from '../asset-catalog/canonical-hash';
import { MAX_BLOCK_BYTES } from '../asset-catalog/validation';
import { CODEX_HELPER_TOOLS_NOTE } from './codex-helper-note';
import {
  composeManagedText, managedGrantedSkillIds, managedSettingsRows, mcpServersOf, renderManagedInstructions,
  resolveSetup, setGrantedSkills,
} from './resolved-setup';
import type { ManagedAgentsService } from './service';

vi.mock('./service', async () => ({
  ...await import('./setup-lists'), ...await import('./managed-errors'),
}));
vi.mock('../remote-management-authority', () => ({}));
vi.mock('./builtins', () => ({}));
vi.mock('../agent-settings-service', () => ({}));
vi.mock('../source-control-settings', () => ({}));
vi.mock('../agent-scratch', () => ({ agentScratchDir: (id: string) => 'scratch/' + id }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../agent-runtime/launch-runtime-preference', () => ({
  resolveLaunchRuntimePreference: (_id: string, mode = 'terminal') => ({ mode }),
}));
vi.mock('../free-agent-settings', () => ({
  agentAccess: (agent: DurableAgentConfig) => agent.access ?? 'ask',
}));

const agent: DurableAgentConfig = {
  id: 'a1', name: 'Ada', color: 'blue', createdAt: '2026-01-01', worktreePath: '/repo/work',
  branch: 'feature', orchestrator: 'claude-code',
};
const empty: ManagedAgentSetup = { version: 1, blocks: [], skills: [], mcps: [] };
const selection = { id: 'plugin', enabled: true, excludedConstituents: ['server'] };
const selected = { ...empty, plugins: [selection] };
const provider = {
  id: 'codex-cli', displayName: 'Codex',
  conventions: { configDir: '.codex', skillsRoot: '.agents/skills', legacyInstructionsFile: 'AGENTS.md' },
} as OrchestratorProvider;

function catalog(parts: Record<string, ManagedPartContent> = {}) {
  const content: Record<string, ManagedPartContent> = {
    [CLUBHOUSE_MCP_PART_ID]: { kind: 'mcp', serverKey: 'bridge', transport: 'stdio', command: 'internal' },
    ...parts,
  };
  const headContent = vi.fn(async (id: string) => content[id] ? {
    entry: { name: id, headRevision: 3, source: { kind: 'custom' } }, content: content[id], droppedEnvValues: [],
  } : null);
  const readPluginBundle = vi.fn();
  const projectIdForPath = vi.fn(async () => 'project');
  const getTemplate = vi.fn();
  const service = {
    headContent, readPluginBundle, projectIdForPath, getTemplate, defaultHelperTemplateId: async () => 'default',
  } as unknown as ManagedAgentsService;
  return { service, headContent, readPluginBundle, projectIdForPath, getTemplate };
}

let resetGrants: (() => void) | undefined;
afterEach(() => {
  resetGrants?.();
  resetGrants = undefined;
  vi.restoreAllMocks();
});

describe('managed setup', () => {
  it('keeps instruction order, fills only managed wildcards and follows the actual CLI for the helper note', async () => {
    const { service } = catalog({
      second: { kind: 'block', content: '@@Persona @@Mission @@BuildCommand' },
      first: { kind: 'block', content: '@@AgentName @@Path @@StandbyBranch @@ScratchPath' },
    });
    const helper = { ...agent, parentAgentId: 'parent' };
    const resolved = await resolveSetup(service, { ...empty, blocks: ['first', 'missing', 'second'] }, helper);
    expect(resolved.missing).toEqual(['missing']);
    expect(composeManagedText(resolved)).toBe('@@AgentName @@Path @@StandbyBranch @@ScratchPath\n\n@@Persona @@Mission @@BuildCommand');
    const text = 'Ada work/ feature scratch/a1\n\n@@Persona @@Mission @@BuildCommand';
    expect(await renderManagedInstructions('/repo', helper, resolved)).toBe(text);
    expect(await renderManagedInstructions('/repo', helper, resolved, provider.id)).toBe(text + '\n\n' + CODEX_HELPER_TOOLS_NOTE);
    expect(resolved.pluginProjection).toMatchObject({ plugins: [], target: { provider: 'claude-code' } });
    expect(resolved.pluginPlan).toBeUndefined();
  });

  it('treats gated skills as grants only, appends after chosen skills and ignores unrelated grants', async () => {
    const { service } = catalog({
      [gated]: { kind: 'skill', skillName: 'handoff', files: [] },
      own: { kind: 'skill', skillName: 'mine', files: [] },
    });
    const saved = { ...empty, skills: [gated, 'own'] };
    resetGrants = setGrantedSkills(() => ['unrelated', gated]);
    expect((await resolveSetup(service, saved)).skills.map(s => s.id)).toEqual(['own']);
    const result = await resolveSetup(service, saved, agent);
    expect(result.skills).toMatchObject([{ id: 'own' }, { id: gated, builtin: true, revision: 3 }]);
    expect(result.missing).toEqual([]);
    expect(saved.skills).toEqual([gated, 'own']);
  });

  it('gives an existing skill precedence over the grant regardless of folder case', async () => {
    const { service } = catalog({
      [gated]: { kind: 'skill', skillName: 'HandOff', files: [] },
      own: { kind: 'skill', skillName: 'HANDOFF', files: [] },
    });
    resetGrants = setGrantedSkills(() => [gated]);
    const result = await resolveSetup(service, { ...empty, skills: ['own'] }, agent);
    expect(result.skills.map(s => s.id)).toEqual(['own']);
    expect(result.grantedSkipped).toEqual([{ name: gated, folder: 'HandOff', keptName: 'own' }]);
  });

  it('reports a wrong-kind grant as missing instead of delivering it as a skill', async () => {
    const { service } = catalog({ [gated]: { kind: 'block', content: 'unexpected' } });
    resetGrants = setGrantedSkills(() => [gated]);
    const result = await resolveSetup(service, empty, agent);
    expect(result.skills).toEqual([]);
    expect(result.missing).toEqual([gated]);
  });

  it('does not let a stale disposer clear the current grant provider', () => {
    const old = setGrantedSkills(() => []);
    resetGrants = setGrantedSkills(a => a.id === agent.id ? [gated] : []);
    old();
    expect(managedGrantedSkillIds(agent)).toEqual([gated]);
    resetGrants();
    expect(managedGrantedSkillIds(agent)).toEqual([]);
  });

  it('normalizes the bridge and passes only external server definitions with copied args and env names', async () => {
    const args = ['--stdio'];
    const envVars = ['TOKEN'];
    const { service } = catalog({
      reserved: { kind: 'mcp', serverKey: 'clubhouse', transport: 'stdio', command: 'shadow' },
      local: { kind: 'mcp', serverKey: 'local', transport: 'stdio', command: 'tool', args, envVars, env: { TOKEN: 'ignored' } },
      remote: { kind: 'mcp', serverKey: 'remote', transport: 'sse', url: 'https://example.test', envVars: [] },
    });
    const result = await resolveSetup(service, { ...empty, mcps: ['reserved', 'local', 'remote'] });
    expect(result.mcps.map(m => m.id)).toEqual([CLUBHOUSE_MCP_PART_ID, 'reserved', 'local', 'remote']);
    const servers = mcpServersOf(result);
    args.push('changed');
    envVars.push('OTHER');
    expect(servers).toStrictEqual({
      local: { command: 'tool', args: ['--stdio'], env_vars: ['TOKEN'] },
      remote: { type: 'sse', url: 'https://example.test' },
    });
  });

  it('rejects oversized composition without exposing block text', () => {
    const block = { id: 'large', name: 'Large', builtin: false, revision: 1, content: 'x'.repeat(MAX_BLOCK_BYTES + 1) };
    expect(() => composeManagedText({ blocks: [block], skills: [], mcps: [], missing: [] })).toThrow(/^block_too_large$/);
  });
});

describe('plugin projection', () => {
  it('reports missing selections and propagates read failures without a partial plan', async () => {
    const { service, readPluginBundle } = catalog();
    const error = new Error('catalog unavailable');
    readPluginBundle.mockResolvedValueOnce({ missing: true }).mockRejectedValueOnce(error);
    const result = await resolveSetup(service, selected);
    expect(result.pluginProjection).toMatchObject({
      blocked: true, reasons: [{ code: 'missing_plugin', affectedItems: ['plugin'] }],
    });
    await expect(resolveSetup(service, selected)).rejects.toBe(error);
  });

  it.each(['legacyInstructionsFile', 'configDir', 'skillsRoot'])('blocks plugin delivery without %s', async key => {
    const { service } = catalog();
    const incomplete = { ...provider, conventions: { ...provider.conventions, [key]: undefined } } as unknown as OrchestratorProvider;
    await expect(resolveSetup(service, selected, agent, { provider: incomplete })).rejects.toMatchObject({
      name: 'ManagedStartRefused', code: 'plugin_projection_blocked',
    });
  });

  it('refuses a future agent version even when the selection itself is readable', async () => {
    const { service } = catalog();
    const future = { ...agent, managed: { ...selected, version: 3 } } as unknown as DurableAgentConfig;
    await expect(resolveSetup(service, selected, future, { projectPath: '/repo', provider })).rejects.toMatchObject({
      isManagedError: true, code: 'invalid',
    });
  });

  it('projects an always-on rule after standalone text, keeps bundled MCPs inert and separates plan identity from rendering', async () => {
    const { service, readPluginBundle, projectIdForPath } = catalog({ intro: { kind: 'block', content: 'First' } });
    const rule = { key: 'guide', kind: 'rule', assetId: 'guide', revision: 1, sha256: 'a'.repeat(64) };
    const server = { ...rule, key: 'server', kind: 'mcp', assetId: 'mcp' };
    const skill = { ...rule, key: 'lint', kind: 'skill', assetId: 'skill' };
    readPluginBundle.mockImplementation(async (id: string) => ({
      id, name: 'Bundle', revision: 2,
      payload: {
        scope: { kind: 'project', projectId: 'project' }, constituents: [rule, server, skill],
        inventoryFiles: [], bundleSha256: 'b'.repeat(64),
      },
      children: [
        { constituent: rule, kind: 'rule', payload: { activation: 'always', content: 'Hello @@AgentName' } },
        { constituent: server, kind: 'mcp', payload: { serverKey: 'internal' } },
        { constituent: skill, kind: 'skill', payload: { skillName: 'lint', files: [] } },
      ],
    }));
    const setup = {
      ...selected, blocks: ['intro'],
      plugins: [selection, { ...selection, id: 'disabled', enabled: false }],
    };
    const helper = { ...agent, runtimeMode: 'chat' as const, parentAgentId: 'parent', managed: setup };
    const result = await resolveSetup(service, setup, helper, { projectPath: '/repo', provider });
    expect(projectIdForPath).toHaveBeenCalledWith('/repo', agent.worktreePath);
    expect(composeManagedText(result)).toBe('First\n\nHello @@AgentName');
    expect(result.mcps.map(m => m.id)).toEqual([CLUBHOUSE_MCP_PART_ID]);
    expect(result.pluginProjection).toMatchObject({
      blocked: false, target: { provider: 'codex-cli', runtime: 'chat' },
      antigravityBudget: { bytes: Buffer.byteLength('First\n\nHello Ada\n\n' + CODEX_HELPER_TOOLS_NOTE) },
    });
    expect(result.executionPlanDigest).toEqual(result.pluginProjection?.executionPlanDigest);
    expect(result.skills.map(s => s.id)).toEqual(['plugin:lint']);
    // Only the enabled bundle contributes. Its excluded server is still a pinned decision.
    expect(result.pluginPlan).toBe(canonicalHash([{
      id: 'plugin', revision: 2, bundleSha256: 'b'.repeat(64), excludedConstituents: ['server'],
      constituents: [
        { key: 'guide', assetId: 'guide', revision: 1, sha256: rule.sha256, selected: true },
        { key: 'server', assetId: 'mcp', revision: 1, sha256: server.sha256, selected: false },
        { key: 'lint', assetId: 'skill', revision: 1, sha256: skill.sha256, selected: true },
      ],
    }]));
    const preview = await resolveSetup(service, setup, { ...agent, orchestrator: 'copilot-cli' });
    expect(preview.pluginProjection?.target.provider).toBe('copilot-cli');
    expect(preview.pluginPlan).toBe(result.pluginPlan);
    expect(preview.executionPlanDigest).not.toEqual(result.executionPlanDigest);
  });
});

describe('settings preview', () => {
  it('skips template reads for non-orchestrators and leaves supported chat access unchanged', async () => {
    const { service, getTemplate } = catalog();
    const rows = await managedSettingsRows(service, {
      ...agent, access: 'auto_edit', runtimeMode: 'chat', helperTemplateId: 'unused', model: 'small', effort: 'high',
    }, provider);
    expect(getTemplate).not.toHaveBeenCalled();
    expect(Object.fromEntries(rows.map(r => [r.key, r.value]))).toMatchObject({
      access: 'Auto-accept edits', orchestration: 'Off', model: 'small', effort: 'high',
    });
  });

  it('shows actual terminal access and execution policy alongside the orchestrator template', async () => {
    const { service, getTemplate } = catalog();
    getTemplate.mockResolvedValue({ name: 'Review' });
    const rows = await managedSettingsRows(service, {
      ...agent, access: 'auto_edit', sandbox: 'read-only', approvalPolicy: 'on-request',
      orchestration: { orchestrate: true }, helperTemplateId: 'review',
    }, provider);
    expect(getTemplate).toHaveBeenCalledWith('review');
    expect(Object.fromEntries(rows.map(r => [r.key, r.value]))).toMatchObject({
      cli: 'Codex', access: 'Auto-accept edits, starts at Ask first in the terminal', sandbox: 'Read only',
      approvalPolicy: 'Ask when needed', helperTemplate: 'Review',
    });
  });

  it('omits an unreadable template while retaining the helper ceiling and chat fallback', async () => {
    const { service, getTemplate } = catalog();
    getTemplate.mockRejectedValue(new Error('missing'));
    const rows = await managedSettingsRows(service, {
      ...agent, access: 'auto', freeAgentMode: true, runtimeMode: 'chat', parentAgentId: 'parent', orchestration: { orchestrate: true },
    }, { ...provider, id: 'copilot-cli' });
    expect(getTemplate).toHaveBeenCalledWith('default');
    expect(rows.map(r => r.key)).not.toContain('helperTemplate');
    expect(rows.map(r => r.key)).not.toContain('dispatcher');
    expect(rows.find(r => r.key === 'access')?.value).toBe('Auto, starts at Ask first in chat, never above its orchestrator');
  });
});
