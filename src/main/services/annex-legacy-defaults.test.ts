import { describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig } from '../../shared/types';
import { AgentTransitionError } from './agent-transition';
import {
  createAnnexLegacyDefaultsHost,
  type AnnexLegacyDefaultsHostDeps,
} from './annex-legacy-defaults';

const PROJECT = { id: 'proj-1', path: '/abs/proj-1' };

function plainAgent(overrides: Partial<DurableAgentConfig> = {}): DurableAgentConfig {
  return {
    id: 'durable-1',
    name: 'Plain Agent',
    color: 'indigo',
    orchestrator: 'claude-code',
    worktreePath: '/abs/proj-1/.clubhouse/agents/plain-agent',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeDeps(overrides: Partial<AnnexLegacyDefaultsHostDeps> = {}): AnnexLegacyDefaultsHostDeps {
  return {
    describeLegacyDefaults: vi.fn(async () => ({
      hasValues: true,
      instructions: 'Use strict mode token=sk-secret1234567890123456',
      pluginInstructions: [{ pluginId: 'demo', label: 'Plugin note token=sk-plug1234567890123456' }],
      permissions: { allow: ['Read(*)'], deny: ['Bash(rm -rf *)'] },
      mcpServers: [{ key: 'gh' }],
      mcpJsonValid: true,
      mcpJson: JSON.stringify({
        mcpServers: {
          gh: {
            command: 'npx',
            args: ['--token', 'ghp_1234567890abcdefghij123456', '--mode=fast'],
            env: { API_KEY: 'super-secret-env', SAFE: 'ok' },
          },
        },
      }),
      commands: { buildCommand: 'npm run build --token=sk-cmd1234567890123456', testCommand: 'npm test' },
      inheritingMcp: [{ id: 'durable-1', name: 'Plain Agent' }],
      pluginsWithParts: ['demo'],
      plainAgents: [{ id: 'durable-1', name: 'Plain Agent', cli: 'Claude Code' }],
    })),
    previewImportAsParts: vi.fn(async () => ({
      parts: [{ kind: 'block' as const, name: 'Project legacy instructions', status: 'new' as const }],
      notes: ['Permission rules are not parts.'],
    })),
    importAsParts: vi.fn(async () => ({
      created: [{ id: 'part-1', kind: 'block' as const, name: 'Project legacy instructions' }],
      existing: [],
      notes: [],
    })),
    previewCopyIntoAgent: vi.fn(async () => ({
      agentName: 'Plain Agent',
      cli: 'Claude Code',
      changes: [
        { item: 'instructions' as const, target: 'CLAUDE.md', action: 'write' as const, detail: 'Written with project instructions.' },
        { item: 'buildCommand' as const, target: 'Build command', action: 'set' as const, detail: 'npm run build --token=sk-cmd1234567890123456' },
      ],
      blocked: null,
    })),
    copyIntoAgent: vi.fn(async () => ({
      agentName: 'Plain Agent',
      cli: 'Claude Code',
      changes: [
        { item: 'instructions' as const, target: 'CLAUDE.md', action: 'write' as const, detail: 'Written with project instructions.' },
      ],
      blocked: null,
    })),
    previewCopyIntoNewAgent: vi.fn(async (_projectPath, name, orchestrator) => ({
      agentName: name,
      cli: orchestrator === 'codex-cli' ? 'Codex CLI' : 'Claude Code',
      changes: [{ item: 'instructions' as const, target: 'CLAUDE.md', action: 'write' as const, detail: 'Written.' }],
      blocked: null,
    })),
    getDurableConfig: vi.fn(async (_p, id) => (id === 'durable-1' ? plainAgent() : null)),
    withAgentTransition: vi.fn(async (_agentId, fn) => fn()),
    getRegisteredProviderIds: vi.fn(() => new Set(['claude-code', 'codex-cli'])),
    ...overrides,
  };
}

describe('annex-legacy-defaults host handlers', () => {
  it('describes legacy defaults with secrets redacted across mcpJson, instructions and commands', async () => {
    const deps = makeDeps();
    const host = createAnnexLegacyDefaultsHost(deps);

    expect(await host.describeForRemote(PROJECT, () => false)).toEqual({
      status: 403,
      body: { error: 'authorization_revoked' },
    });

    const reply = await host.describeForRemote(PROJECT, () => true);
    expect(reply.status).toBe(200);
    const serialized = JSON.stringify(reply.body);
    expect(serialized).not.toContain('sk-secret1234567890123456');
    expect(serialized).not.toContain('sk-plug1234567890123456');
    expect(serialized).not.toContain('ghp_1234567890abcdefghij123456');
    expect(serialized).not.toContain('super-secret-env');
    expect(serialized).not.toContain('sk-cmd1234567890123456');
    const body = reply.body as { projectId: string; summary: { mcpJson: string; commands: { testCommand?: string } } };
    expect(body.projectId).toBe('proj-1');
    expect(JSON.parse(body.summary.mcpJson).mcpServers.gh.env).toEqual({ API_KEY: '<redacted>', SAFE: 'ok' });
    expect(JSON.parse(body.summary.mcpJson).mcpServers.gh.args).toEqual(['--token', '<redacted>', '--mode=fast']);
    expect(body.summary.commands.testCommand).toBe('npm test');
  });

  it('previews import read-only and imports additively with post-commit auth drop protection', async () => {
    const deps = makeDeps();
    const host = createAnnexLegacyDefaultsHost(deps);

    const preview = await host.previewImportForRemote(PROJECT, () => true);
    expect(preview.status).toBe(200);
    expect(deps.importAsParts).not.toHaveBeenCalled();

    const imported = await host.importForRemote(PROJECT, () => true);
    expect(imported).toEqual({
      status: 200,
      body: {
        projectId: 'proj-1',
        result: {
          created: [{ id: 'part-1', kind: 'block', name: 'Project legacy instructions' }],
          existing: [],
          notes: [],
        },
      },
    });

    let authed = true;
    const dropHost = createAnnexLegacyDefaultsHost(makeDeps({
      importAsParts: vi.fn(async () => {
        authed = false;
        return { created: [], existing: [], notes: [] };
      }),
    }));
    expect(await dropHost.importForRemote(PROJECT, () => authed)).toEqual({
      status: 409,
      body: { error: 'legacy_defaults_committed_connection_changed', committed: true },
    });
  });

  it('previews copy read-only, enforcing agent existence and plain-agent eligibility', async () => {
    const deps = makeDeps({
      getDurableConfig: vi.fn(async (_p, id) => {
        if (id === 'durable-1') return plainAgent();
        if (id === 'managed-1') return plainAgent({ id: 'managed-1', managed: { templateId: 't1', parts: [] } as never });
        if (id === 'disposed-1') return plainAgent({ id: 'disposed-1', disposedAt: '2026-01-02T00:00:00.000Z' } as never);
        return null;
      }),
    });
    const host = createAnnexLegacyDefaultsHost(deps);

    expect(await host.previewCopyForRemote(PROJECT, '../bad', () => true)).toEqual({ status: 400, body: { error: 'invalid_id' } });
    expect(await host.previewCopyForRemote(PROJECT, 'missing', () => true)).toEqual({ status: 404, body: { error: 'agent_not_found' } });
    expect(await host.previewCopyForRemote(PROJECT, 'managed-1', () => true)).toEqual({ status: 409, body: { error: 'agent_not_plain' } });
    expect(await host.previewCopyForRemote(PROJECT, 'disposed-1', () => true)).toEqual({ status: 409, body: { error: 'agent_not_plain' } });

    const ok = await host.previewCopyForRemote(PROJECT, 'durable-1', () => true);
    expect(ok.status).toBe(200);
    expect(JSON.stringify(ok.body)).not.toContain('sk-cmd1234567890123456');
    expect(deps.copyIntoAgent).not.toHaveBeenCalled();
  });

  it('copies inside withAgentTransition, re-checking authorization and preconditions before writing', async () => {
    let authed = true;
    const revokedInLockDeps = makeDeps({
      withAgentTransition: vi.fn(async (_id, fn) => {
        authed = false;
        return fn();
      }),
    });
    const revokedHost = createAnnexLegacyDefaultsHost(revokedInLockDeps);
    expect(await revokedHost.copyForRemote(PROJECT, 'durable-1', () => authed)).toEqual({
      status: 403,
      body: { error: 'authorization_revoked' },
    });
    expect(revokedInLockDeps.copyIntoAgent).not.toHaveBeenCalled();

    const blockedDeps = makeDeps({
      getDurableConfig: vi.fn(async () => plainAgent({ worktreePath: undefined })),
    });
    expect(await createAnnexLegacyDefaultsHost(blockedDeps).copyForRemote(PROJECT, 'durable-1', () => true)).toEqual({
      status: 409,
      body: { error: 'agent_copy_blocked' },
    });
    expect(blockedDeps.copyIntoAgent).not.toHaveBeenCalled();

    const okDeps = makeDeps();
    const ok = await createAnnexLegacyDefaultsHost(okDeps).copyForRemote(PROJECT, 'durable-1', () => true);
    expect(ok.status).toBe(200);
    expect(okDeps.withAgentTransition).toHaveBeenCalledWith('durable-1', expect.any(Function));
    expect(okDeps.copyIntoAgent).toHaveBeenCalledWith('/abs/proj-1', 'durable-1');

    const busyDeps = makeDeps({
      withAgentTransition: vi.fn(async () => { throw new AgentTransitionError(); }),
    });
    expect(await createAnnexLegacyDefaultsHost(busyDeps).copyForRemote(PROJECT, 'durable-1', () => true)).toEqual({
      status: 409,
      body: { error: 'agent_transition_busy' },
    });
  });

  it('validates new-agent copy preview names with validateAgentGitName and registered orchestrators without trailing undefined', async () => {
    const deps = makeDeps();
    const host = createAnnexLegacyDefaultsHost(deps);

    expect(await host.previewCopyNewForRemote(PROJECT, '../evil', undefined, () => true)).toEqual({
      status: 400,
      body: { error: 'invalid_name' },
    });
    expect(await host.previewCopyNewForRemote(PROJECT, '.', undefined, () => true)).toEqual({
      status: 400,
      body: { error: 'invalid_name' },
    });
    expect(await host.previewCopyNewForRemote(PROJECT, 'CON', undefined, () => true)).toEqual({
      status: 400,
      body: { error: 'invalid_name' },
    });
    expect(await host.previewCopyNewForRemote(PROJECT, 'nul', undefined, () => true)).toEqual({
      status: 400,
      body: { error: 'invalid_name' },
    });
    expect(await host.previewCopyNewForRemote(PROJECT, 'com1', undefined, () => true)).toEqual({
      status: 400,
      body: { error: 'invalid_name' },
    });
    expect(await host.previewCopyNewForRemote(PROJECT, 'bad.lock', undefined, () => true)).toEqual({
      status: 400,
      body: { error: 'invalid_name' },
    });
    expect(await host.previewCopyNewForRemote(PROJECT, '-flag', undefined, () => true)).toEqual({
      status: 400,
      body: { error: 'invalid_name' },
    });
    expect(await host.previewCopyNewForRemote(PROJECT, 'keen-heron', '../bad', () => true)).toEqual({
      status: 400,
      body: { error: 'invalid_orchestrator' },
    });
    expect(await host.previewCopyNewForRemote(PROJECT, 'keen-heron', 'antigravity-cli', () => true)).toEqual({
      status: 400,
      body: { error: 'unknown_orchestrator' },
    });
    expect(deps.previewCopyIntoNewAgent).not.toHaveBeenCalled();

    const okUnderscore = await host.previewCopyNewForRemote(PROJECT, '_helper', undefined, () => true);
    expect(okUnderscore.status).toBe(200);
    expect(deps.previewCopyIntoNewAgent).toHaveBeenLastCalledWith('/abs/proj-1', '_helper');

    const okDefault = await host.previewCopyNewForRemote(PROJECT, 'keen-heron', undefined, () => true);
    expect(okDefault.status).toBe(200);
    expect(deps.previewCopyIntoNewAgent).toHaveBeenLastCalledWith('/abs/proj-1', 'keen-heron');

    const okExplicit = await host.previewCopyNewForRemote(PROJECT, 'keen-heron', 'codex-cli', () => true);
    expect(okExplicit.status).toBe(200);
    expect(deps.previewCopyIntoNewAgent).toHaveBeenLastCalledWith('/abs/proj-1', 'keen-heron', 'codex-cli');
  });

  const REVOKED = { status: 403, body: { error: 'authorization_revoked' } };
  const COMMITTED = { status: 409, body: { error: 'legacy_defaults_committed_connection_changed', committed: true } };
  type Host = ReturnType<typeof createAnnexLegacyDefaultsHost>;
  const ROUTES: Array<[route: keyof Host, service: keyof AnnexLegacyDefaultsHostDeps, ask: (host: Host, authorized: () => boolean) => Promise<unknown>]> = [
    ['describeForRemote', 'describeLegacyDefaults', (host, authorized) => host.describeForRemote(PROJECT, authorized)],
    ['previewImportForRemote', 'previewImportAsParts', (host, authorized) => host.previewImportForRemote(PROJECT, authorized)],
    ['importForRemote', 'importAsParts', (host, authorized) => host.importForRemote(PROJECT, authorized)],
    ['previewCopyForRemote', 'previewCopyIntoAgent', (host, authorized) => host.previewCopyForRemote(PROJECT, 'durable-1', authorized)],
    ['copyForRemote', 'copyIntoAgent', (host, authorized) => host.copyForRemote(PROJECT, 'durable-1', authorized)],
    ['previewCopyNewForRemote', 'previewCopyIntoNewAgent', (host, authorized) => host.previewCopyNewForRemote(PROJECT, 'keen-heron', undefined, authorized)],
  ];

  it.each(ROUTES)('%s tells a caller whose access ends what became of it', async (_route, service, ask) => {
    const deps = makeDeps();
    expect(await ask(createAnnexLegacyDefaultsHost(deps), () => false)).toEqual(REVOKED);
    expect(deps[service]).not.toHaveBeenCalled();
    const changes = service === 'importAsParts' || service === 'copyIntoAgent';
    for (const fails of [false, true]) {
      let still = true;
      const work = makeDeps()[service] as (...args: unknown[]) => Promise<unknown>;
      const host = createAnnexLegacyDefaultsHost(makeDeps({ [service]: async (...args: unknown[]) => {
        still = false;
        if (fails) throw new Error('EIO');
        return work(...args);
      } }));
      expect(await ask(host, () => still)).toEqual(changes && !fails ? COMMITTED : REVOKED);
    }
    const failing = createAnnexLegacyDefaultsHost(makeDeps({ [service]: async () => { throw new Error('EIO'); } }));
    await expect(ask(failing, () => true)).rejects.toThrow('EIO');
  });

  it('takes secrets out of every text, and passes on nothing it does not know', async () => {
    const dirty = (text: string) => `${text} --token=sk-secret1234567890123456`;
    const clean = (text: string) => `${text} --token=<redacted>`;
    const more = { path: '/abs/secret' };
    const texts = (t: (text: string) => string, extra = {}) => ({
      summary: {
        hasValues: true, instructions: t('Rule'), pluginInstructions: [{ pluginId: 'p', label: t('Label'), ...extra }], permissions: { allow: [t('Allow')], deny: [t('Deny')] },
        mcpServers: [{ key: 'a', pluginId: 'p', ...extra }, { key: 'b' }], mcpJsonValid: true, mcpJson: '', commands: { buildCommand: t('build'), testCommand: t('test'), lintCommand: t('lint') },
        inheritingMcp: [{ id: 'a1', name: 'A', ...extra }], pluginsWithParts: ['p'], plainAgents: [{ id: 'a1', name: 'A', cli: 'c', ...extra }], ...extra,
      },
      preview: { parts: [{ kind: 'block', name: t('Part'), status: 'new', pluginId: 'p', ...extra }, { kind: 'mcp', name: 'Plain', status: 'new' }], notes: [t('Note')], ...extra },
      result: { created: [{ id: 'i1', kind: 'block', name: t('Created'), ...extra }], pluginParts: [t('Plugin')], existing: [{ id: 'i2', kind: 'mcp', name: t('Existing'), ...extra }], notes: [t('Note')], ...extra },
      copy: { agentName: 'A', cli: 'c', changes: [{ item: 'instructions', target: 'CLAUDE.md', action: 'write', detail: t('Detail'), ...extra }], blocked: t('Blocked'), ...extra },
    });
    const [from, to] = [texts(dirty, more), texts(clean)];
    const host = createAnnexLegacyDefaultsHost(makeDeps({
      describeLegacyDefaults: async () => from.summary as never, previewImportAsParts: async () => from.preview as never, importAsParts: async () => from.result as never,
      previewCopyIntoAgent: async () => from.copy as never, copyIntoAgent: async () => from.copy as never, previewCopyIntoNewAgent: async () => from.copy as never,
    }));
    const answers: unknown[] = [];
    for (const [, , ask] of ROUTES) answers.push(((await ask(host, () => true)) as { body: unknown }).body);
    expect(answers).toStrictEqual([
      { projectId: 'proj-1', summary: to.summary }, { projectId: 'proj-1', preview: to.preview }, { projectId: 'proj-1', result: to.result },
      { projectId: 'proj-1', agentId: 'durable-1', preview: to.copy }, { projectId: 'proj-1', agentId: 'durable-1', result: to.copy }, { projectId: 'proj-1', preview: to.copy },
    ]);
    const empty = createAnnexLegacyDefaultsHost(makeDeps({ describeLegacyDefaults: async () => ({ ...from.summary, commands: {} }) as never }));
    expect((await empty.describeForRemote(PROJECT, () => true)).body).toStrictEqual({ projectId: 'proj-1', summary: { ...to.summary, commands: {} } });
  });

  it('copies nothing into an agent that changed or was lost while it waited', async () => {
    const copy = async (deps: Partial<AnnexLegacyDefaultsHostDeps>, authorized = () => true, id = 'durable-1') => {
      const all = makeDeps(deps);
      const reply = await createAnnexLegacyDefaultsHost(all).copyForRemote(PROJECT, id, authorized);
      expect(all.copyIntoAgent).not.toHaveBeenCalled();
      return reply;
    };
    expect(await copy({}, undefined, '../bad')).toEqual({ status: 400, body: { error: 'invalid_id' } });
    expect(await copy({}, undefined, 'missing')).toEqual({ status: 404, body: { error: 'agent_not_found' } });
    expect(await copy({ getDurableConfig: async () => plainAgent({ managed: { parts: [] } as never }) })).toEqual({ status: 409, body: { error: 'agent_not_plain' } });
    expect(await copy({ getDurableConfig: async () => plainAgent({ creation: { state: 'failed' } as never }) })).toEqual({ status: 409, body: { error: 'agent_copy_blocked' } });
    for (const found of [plainAgent(), null]) {
      let still = true;
      expect(await copy({ getDurableConfig: async () => { still = false; return found; } }, () => still)).toEqual(REVOKED);
      still = true;
      const reply = await createAnnexLegacyDefaultsHost(makeDeps({ getDurableConfig: async () => { still = false; return found; } })).previewCopyForRemote(PROJECT, 'durable-1', () => still);
      expect(reply).toEqual(REVOKED);
    }
    let still = true;
    const getDurableConfig = vi.fn(async () => plainAgent());
    expect(await copy({ getDurableConfig, withAgentTransition: async (_id, run) => { still = false; return run(); } }, () => still)).toEqual(REVOKED);
    expect(getDurableConfig).not.toHaveBeenCalled();
  });

  it('says a copy was made when only what follows it failed', async () => {
    let still = true;
    const withAgentTransition: AnnexLegacyDefaultsHostDeps['withAgentTransition'] = async (_id, run) => { await run(); throw new Error('EIO'); };
    const copyIntoAgent = vi.fn(async () => { still = false; return { agentName: '', cli: '', changes: [], blocked: null as string | null }; });
    expect(await createAnnexLegacyDefaultsHost(makeDeps({ withAgentTransition, copyIntoAgent })).copyForRemote(PROJECT, 'durable-1', () => still)).toEqual(COMMITTED);
    await expect(createAnnexLegacyDefaultsHost(makeDeps({ withAgentTransition })).copyForRemote(PROJECT, 'durable-1', () => true)).rejects.toThrow('EIO');
  });
});
