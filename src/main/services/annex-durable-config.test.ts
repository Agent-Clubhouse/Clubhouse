import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig } from '../../shared/types';
import { REDACTED } from '../telemetry/diag-redaction';
import {
  mergeDurableConfigPatch,
  readDurableConfigForRemote,
  redactDurableConfigForRemote,
  redactMcpConfigsForRemote,
  updateDurableConfigForRemote,
  validateRemoteDurableConfigPatch,
  type DurableConfigHostDeps,
} from './annex-durable-config';
import { AgentConfigParityError } from './annex-agent-config-parity';
import {
  redactDurableConfigForRemote as sharedRedactDurableConfigForRemote,
  redactMcpConfigsForRemote as sharedRedactMcpConfigsForRemote,
} from './remote-durable-config-redaction';
import { clearAgentConfigCache, getDurableConfig, updateDurableConfig } from './agent-config';

function makeAgent(overrides: Partial<DurableAgentConfig> = {}): DurableAgentConfig {
  return {
    id: 'agent-1',
    name: 'Builder',
    color: 'indigo',
    createdAt: '2026-12-01T00:00:00.000Z',
    orchestrator: 'claude-code',
    model: 'opus',
    effort: 'medium',
    persona: 'legacy-qa',
    clubhouseModeOverride: false,
    freeAgentMode: true,
    access: 'auto',
    mission: 'legacy-mission',
    buildCommand: 'npm run build',
    testCommand: 'npm test',
    lintCommand: 'npm run lint',
    sourceControlProvider: 'github',
    quickAgentDefaults: {
      systemPrompt: 'Be concise.',
      allowedTools: ['Read(**)'],
      defaultModel: 'sonnet',
      freeAgentMode: true,
    },
    mcpIds: ['ado', 'kusto'],
    mcpConfigs: {
      ado: { '--org': 'contoso', '--token': 'ghp_1234567890abcdefghij123456', API_KEY: 'super-secret-value' },
      kusto: { '--cluster': 'https://user:secretpass@help.kusto.windows.net' },
    },
    ...overrides,
  };
}

describe('annex durable config host service (#4667)', () => {
  it('returns the full saved record with saved access and redacts MCP secrets without dropping non-secret fields', async () => {
    const saved = makeAgent({ access: undefined, freeAgentMode: true });
    const deps: DurableConfigHostDeps = {
      getDurableConfig: vi.fn(async () => saved),
      updateDurableConfig: vi.fn(async () => undefined),
      withSavedAccess: (config) => ({ ...config, access: config.access ?? 'auto' }),
    };

    const result = await readDurableConfigForRemote(deps, { id: 'p1', path: '/project' }, 'agent-1', false);
    expect(deps.getDurableConfig).toHaveBeenCalledWith('/project', 'agent-1');
    expect(result.version).toBe(1);
    expect(result.projectId).toBe('p1');
    expect(result.agentId).toBe('agent-1');
    expect(result.config).toMatchObject({
      id: 'agent-1',
      name: 'Builder',
      orchestrator: 'claude-code',
      model: 'opus',
      effort: 'medium',
      persona: 'legacy-qa',
      clubhouseModeOverride: false,
      access: 'auto',
      mission: 'legacy-mission',
      buildCommand: 'npm run build',
      testCommand: 'npm test',
      lintCommand: 'npm run lint',
      sourceControlProvider: 'github',
      mcpIds: ['ado', 'kusto'],
    });
    expect(result.config.mcpConfigs).toEqual({
      ado: { '--org': 'contoso', '--token': REDACTED, API_KEY: REDACTED },
      kusto: { '--cluster': `https://${REDACTED}@help.kusto.windows.net` },
    });
    expect(JSON.stringify(result)).not.toContain('ghp_1234567890abcdefghij123456');
    expect(JSON.stringify(result)).not.toContain('super-secret-value');
    expect(JSON.stringify(result)).not.toContain('secretpass');
  });

  it('forwards forLaunch=true to getDurableConfig for launch-verified reads', async () => {
    const deps: DurableConfigHostDeps = {
      getDurableConfig: vi.fn(async () => makeAgent()),
      updateDurableConfig: vi.fn(async () => undefined),
      withSavedAccess: (config) => config,
    };

    await readDurableConfigForRemote(deps, { id: 'p1', path: '/project' }, 'agent-1', true);
    expect(deps.getDurableConfig).toHaveBeenCalledWith('/project', 'agent-1', { forLaunch: true });
  });

  it('redacts secret tokens embedded in commands and prompts while leaving ordinary text intact', () => {
    const redacted = redactDurableConfigForRemote(makeAgent({
      buildCommand: 'TOKEN=my-secret-123 npm run build',
      testCommand: 'npm test -- --watch=false',
      quickAgentDefaults: { systemPrompt: 'Use key sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAA carefully.' },
    }));
    expect(redacted.buildCommand).toBe(`TOKEN=${REDACTED} npm run build`);
    expect(redacted.testCommand).toBe('npm test -- --watch=false');
    expect(redacted.quickAgentDefaults?.systemPrompt).toBe(`Use key ${REDACTED} carefully.`);
    expect(JSON.stringify(redacted)).not.toContain('my-secret-123');
    expect(JSON.stringify(redacted)).not.toContain('sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAA');
  });

  it('reuses the shared remote durable-config redaction helpers directly', () => {
    expect(redactDurableConfigForRemote).toBe(sharedRedactDurableConfigForRemote);
    expect(redactMcpConfigsForRemote).toBe(sharedRedactMcpConfigsForRemote);
  });

  it('refuses unknown or protected patch fields without calling updateDurableConfig', () => {
    for (const bad of [
      null,
      [],
      'str',
      {},
      { orchestrator: 'codex-cli' },
      { model: 'gpt-5' },
      { sandbox: 'workspace-write' },
      { approvalPolicy: 'never' },
      { providerTransition: { version: 2 } },
      { orchestration: { orchestrate: true } },
      { managed: { blocks: [] } },
      { helperTemplateId: 'tmpl-1' },
      { effort: 'invalid-effort-level!!!' },
      { sourceControlProvider: 'gitlab' },
      { quickAgentDefaults: { access: 'superuser' } },
      { quickAgentDefaults: { unknownKey: true } },
      { mcpIds: [123] },
      { mcpConfigs: { __proto__: { a: 'b' } } },
    ]) {
      expect(() => validateRemoteDurableConfigPatch(bad)).toThrow(AgentConfigParityError);
    }
  });

  it('merges partial quickAgentDefaults and mcpConfigs without dropping unset fields or saved legacy values', () => {
    const existing = makeAgent();
    const merged = mergeDurableConfigPatch(existing, {
      quickAgentDefaults: { systemPrompt: 'Updated prompt.' },
      mcpConfigs: { ado: { '--org': 'fabrikam', '--token': REDACTED } },
      buildCommand: 'pnpm build',
    });

    // Only patched top-level fields appear in updates.
    expect(Object.keys(merged).sort()).toEqual(['buildCommand', 'mcpConfigs', 'quickAgentDefaults']);
    expect(merged.buildCommand).toBe('pnpm build');
    // Unset quickAgentDefaults subfields AND legacy freeAgentMode are preserved.
    expect(merged.quickAgentDefaults).toEqual({
      systemPrompt: 'Updated prompt.',
      allowedTools: ['Read(**)'],
      defaultModel: 'sonnet',
      freeAgentMode: true,
    });
    // Unset MCP servers (kusto) and secret flags echoed as REDACTED are preserved.
    expect(merged.mcpConfigs).toEqual({
      ado: { '--org': 'fabrikam', '--token': 'ghp_1234567890abcdefghij123456', API_KEY: 'super-secret-value' },
      kusto: { '--cluster': 'https://user:secretpass@help.kusto.windows.net' },
    });
  });

  it('persists partial updates through the real agent-config service without dropping legacy fields', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'annex-durable-config-'));
    const agentsFile = path.join(root, '.clubhouse', 'agents.json');
    await fs.mkdir(path.dirname(agentsFile), { recursive: true });
    const seed = makeAgent();
    await fs.writeFile(agentsFile, JSON.stringify([seed]), 'utf8');
    clearAgentConfigCache();

    try {
      const deps: DurableConfigHostDeps = {
        getDurableConfig,
        updateDurableConfig: (p, id, u, precondition) => updateDurableConfig(p, id, u, undefined, precondition),
        withSavedAccess: (config) => ({ ...config, access: config.access ?? 'ask' }),
      };

      const updated = await updateDurableConfigForRemote(deps, { id: 'p1', path: root }, 'agent-1', {
        effort: 'high',
        mission: 'release-mission',
        buildCommand: 'make build',
        testCommand: 'make test',
        lintCommand: 'make lint',
        sourceControlProvider: 'azure-devops',
        mcpIds: ['ado'],
        mcpConfigs: { ado: { '--org': 'new-org' } },
        quickAgentDefaults: { defaultModel: 'haiku' },
      });

      expect(updated.config.effort).toBe('high');
      expect(updated.config.mission).toBe('release-mission');
      expect(updated.config.buildCommand).toBe('make build');
      expect(updated.config.testCommand).toBe('make test');
      expect(updated.config.lintCommand).toBe('make lint');
      expect(updated.config.sourceControlProvider).toBe('azure-devops');
      expect(updated.config.mcpIds).toEqual(['ado']);
      expect(updated.config.mcpConfigs?.ado?.['--org']).toBe('new-org');
      expect(updated.config.mcpConfigs?.ado?.['--token']).toBe(REDACTED);
      expect(updated.config.mcpConfigs?.kusto?.['--cluster']).toBe(`https://${REDACTED}@help.kusto.windows.net`);
      expect(updated.config.quickAgentDefaults).toMatchObject({
        systemPrompt: 'Be concise.',
        allowedTools: ['Read(**)'],
        defaultModel: 'haiku',
        freeAgentMode: true,
      });
      // Legacy top-level fields never dropped.
      expect(updated.config.persona).toBe('legacy-qa');
      expect(updated.config.clubhouseModeOverride).toBe(false);
      expect(updated.config.freeAgentMode).toBe(true);
      // Real saved record on disk still retains the real secret token untouched.
      const onDisk = await getDurableConfig(root, 'agent-1');
      expect(onDisk?.mcpConfigs?.ado?.['--token']).toBe('ghp_1234567890abcdefghij123456');
      expect(onDisk?.persona).toBe('legacy-qa');
      expect(onDisk?.clubhouseModeOverride).toBe(false);
    } finally {
      clearAgentConfigCache();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('refuses a stale remote durable config merge when a concurrent local edit changes the target record', async () => {
    const initial = makeAgent({ buildCommand: 'npm run build' });
    const concurrentlyEdited = makeAgent({
      buildCommand: 'npm run build',
      quickAgentDefaults: { systemPrompt: 'Changed locally mid-flight', freeAgentMode: true },
    });
    const deps: DurableConfigHostDeps = {
      getDurableConfig: vi.fn(async () => initial),
      updateDurableConfig: vi.fn(async (_p, _id, _u, precondition) => {
        if (precondition) precondition.check(concurrentlyEdited);
      }),
      withSavedAccess: (config) => config,
    };

    await expect(updateDurableConfigForRemote(deps, { id: 'p1', path: '/project' }, 'agent-1', {
      quickAgentDefaults: { defaultModel: 'haiku' },
    })).rejects.toMatchObject({ code: 'durable_config_stale', statusCode: 409 });
  });
});
