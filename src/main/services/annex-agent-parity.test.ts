import { describe, expect, it, vi } from 'vitest';
import type { DeleteResult, DurableAgentConfig, HelperCascadeResult, HelperDisposeChecks, Project, RemoveDisposedManyResult } from '../../shared/types';
import type { HelperAccessResolution, TurnOffOrchestrationResult } from '../../shared/orchestration-policy';
import type { AgentGrantsView, GrantChange, GrantToolMap } from '../../shared/agent-grant-changes';
import {
  isValidHelperProvider,
  isValidParityId,
  agentBackupPath,
  agentBackupRestorePath,
  agentDeleteHelpersPreviewPath,
  agentDisposeChecksPath,
  agentGrantsPath,
  agentGrantsResetPath,
  agentGrantsUndoPath,
  agentHelperAccessPath,
  agentHelpersPath,
  agentRemoveDisposedPath,
  agentSessionNamePath,
  agentTurnOffOrchestrationPath,
  GRANT_TOOLS_PATH,
  REMOVE_DISPOSED_MANY_PATH,
} from '../../shared/remote-agent-parity';
import {
  createAnnexAgentParityHost,
  type AnnexAgentParityDeps,
} from './annex-agent-parity';
import { AgentNotFoundError, OrchestratorNotFoundError } from './agent-errors';
import { GrantUndoError } from './agent-grants-service';

const PROJECT_A: Project = { id: 'proj_a', name: 'Project A', path: '/workspace/a' };
const PROJECT_B: Project = { id: 'proj_b', name: 'Project B', path: '/workspace/b' };
const DISPATCHER_PROJECT: Project = { id: '__dispatcher__', name: 'Dispatcher', path: '/app/dispatcher' };

function makeConfig(overrides: Partial<DurableAgentConfig> = {}): DurableAgentConfig {
  return {
    id: 'helper_1',
    name: 'calm-otter',
    color: 'indigo',
    createdAt: '2026-01-01T00:00:00.000Z',
    parentAgentId: 'orch_1',
    ...overrides,
  };
}

function makeDeps(overrides: Partial<AnnexAgentParityDeps> = {}): AnnexAgentParityDeps {
  return {
    listProjects: vi.fn(async () => [PROJECT_A, PROJECT_B]),
    dispatcherFolderProject: vi.fn((id: string) => (id === '__dispatcher__' ? DISPATCHER_PROJECT : undefined)),
    listHelpersEverywhere: vi.fn(async () => [
      { projectPath: PROJECT_A.path, config: makeConfig({ id: 'h1' }) },
      { projectPath: PROJECT_B.path, config: makeConfig({ id: 'h2', disposedAt: '2026-01-02T00:00:00.000Z' }) },
    ]),
    getDisposeChecks: vi.fn(async (): Promise<HelperDisposeChecks> => ({ dirty: 1, unpushed: 2, unmerged: 0 })),
    resolveHelpersForDelete: vi.fn(async (): Promise<HelperCascadeResult> => ({ ok: true, message: 'Would delete 1 helper(s)', helperIds: ['h1'] })),
    resolveHelperLaunchSettings: vi.fn(async (): Promise<HelperAccessResolution> => ({
      freeAgentMode: false,
      permissionMode: 'auto',
      access: 'ask',
      level: 'standard',
      ceiling: 'standard',
      ceilingAccess: 'ask',
      clamped: false,
    })),
    readAgentGrants: vi.fn(async (): Promise<AgentGrantsView> => ({
      rows: [],
      carried: [],
      helper: false,
      dispatcher: false,
      orchestrates: true,
    })),
    grantToolMap: vi.fn((): GrantToolMap => ({ 'agent.read': ['read_output'] })),
    getBackupInfo: vi.fn(async () => ({ backupAgents: [makeConfig({ id: 'recovered_1' })], currentCount: 0, recoveryRequired: true })),
    getDurableConfig: vi.fn(async (_projectPath: string, agentId: string) =>
      agentId === 'h_disposed'
        ? makeConfig({ id: 'h_disposed', name: 'old-helper', disposedAt: '2026-01-02T00:00:00.000Z' })
        : agentId === 'h_live'
          ? makeConfig({ id: 'h_live', name: 'live-helper' })
          : null),
    deleteUnregister: vi.fn(async (): Promise<DeleteResult> => ({ ok: true, message: 'Removed from agents list' })),
    removeDisposedHelpersOf: vi.fn(async () => 0),
    isDispatcherAgent: vi.fn((projectPath: string, agentId: string) => projectPath === DISPATCHER_PROJECT.path || agentId === 'dispatcher'),
    turnOffOrchestration: vi.fn(async (): Promise<TurnOffOrchestrationResult> => ({
      ok: true,
      message: 'Orchestration turned off',
      helperIds: ['h1'],
    })),
    updateSessionName: vi.fn(async () => undefined),
    setAgentGrant: vi.fn(async (_projectPath: string, _agentId: string, _change: Omit<GrantChange, 'by' | 'at'>): Promise<AgentGrantsView> => ({
      rows: [],
      carried: [],
      helper: false,
      dispatcher: false,
      orchestrates: true,
    })),
    resetAgentGrants: vi.fn(async (): Promise<AgentGrantsView> => ({
      rows: [],
      carried: [],
      helper: false,
      dispatcher: false,
      orchestrates: true,
    })),
    undoAgentGrantChange: vi.fn(async (): Promise<AgentGrantsView> => ({
      rows: [],
      carried: [],
      helper: false,
      dispatcher: false,
      orchestrates: true,
    })),
    restoreFromBackup: vi.fn(async () => ({ restoredCount: 2, agents: [makeConfig({ id: 'a1' }), makeConfig({ id: 'a2' })] })),
    broadcastSnapshotRefresh: vi.fn(),
    ...overrides,
  };
}

describe('remote-agent-parity shared validators and paths (#4666)', () => {
  it('accepts normal ids and refuses empty, traversal, slash, whitespace, @, control and overlong ids', () => {
    expect(isValidParityId('proj_a')).toBe(true);
    expect(isValidParityId('__dispatcher__')).toBe(true);
    expect(isValidParityId('agent-1.2_3')).toBe(true);
    for (const bad of ['', '.', '..', '../etc', 'a/b', 'a\\b', 'a b', 'agent@host', 'a\0b', 'a\nb', 'x'.repeat(241), null, 42]) {
      expect(isValidParityId(bad), String(bad)).toBe(false);
    }
  });

  it('validates helperProvider identifiers strictly', () => {
    expect(isValidHelperProvider('claude-code')).toBe(true);
    expect(isValidHelperProvider('codex_cli')).toBe(true);
    for (const bad of ['', '../x', 'a/b', 'a b', 'x'.repeat(65), null]) {
      expect(isValidHelperProvider(bad), String(bad)).toBe(false);
    }
  });

  it('builds canonical route paths', () => {
    expect(agentHelpersPath('proj_a', 'orch_1', { recursive: true, includeDisposed: true }))
      .toBe('/api/v1/projects/proj_a/agents/orch_1/helpers?recursive=true&includeDisposed=true');
    expect(agentDisposeChecksPath('proj_a', 'h1')).toBe('/api/v1/projects/proj_a/agents/h1/dispose-checks');
    expect(agentDeleteHelpersPreviewPath('proj_a', 'orch_1', 'dispose'))
      .toBe('/api/v1/projects/proj_a/agents/orch_1/delete-helpers-preview?choice=dispose');
    expect(agentHelperAccessPath('proj_a', 'orch_1', 'claude-code'))
      .toBe('/api/v1/projects/proj_a/agents/orch_1/helper-access?helperProvider=claude-code');
    expect(agentGrantsPath('proj_a', 'orch_1')).toBe('/api/v1/projects/proj_a/agents/orch_1/grants');
    expect(GRANT_TOOLS_PATH).toBe('/api/v1/app/grant-tools');
    expect(agentBackupPath('proj_a')).toBe('/api/v1/projects/proj_a/agent-backup');
    expect(agentRemoveDisposedPath('proj_a', 'h1')).toBe('/api/v1/projects/proj_a/agents/h1/remove-disposed');
    expect(REMOVE_DISPOSED_MANY_PATH).toBe('/api/v1/agents/remove-disposed');
    expect(agentTurnOffOrchestrationPath('proj_a', 'orch_1')).toBe('/api/v1/projects/proj_a/agents/orch_1/turn-off-orchestration');
    expect(agentSessionNamePath('orch_1', 'sess_1')).toBe('/api/v1/agents/orch_1/sessions/sess_1/name');
    expect(agentGrantsResetPath('proj_a', 'orch_1')).toBe('/api/v1/projects/proj_a/agents/orch_1/grants/reset');
    expect(agentGrantsUndoPath('proj_a', 'orch_1')).toBe('/api/v1/projects/proj_a/agents/orch_1/grants/undo');
    expect(agentBackupRestorePath('proj_a')).toBe('/api/v1/projects/proj_a/agent-backup/restore');
  });
});

describe('annex-agent-parity host read handlers (#4666)', () => {
  it('lists cross-project and disposed helpers with projectIds through listHelpersEverywhere', async () => {
    const deps = makeDeps();
    const host = createAnnexAgentParityHost(deps);
    const reply = await host.readHelpers('proj_a', 'orch_1', new URLSearchParams('recursive=false&includeDisposed=true'), () => true);
    expect(reply.status).toBe(200);
    expect(deps.listHelpersEverywhere).toHaveBeenCalledWith(PROJECT_A.path, 'orch_1', { recursive: false, includeDisposed: true });
    expect(reply.body).toEqual([
      { projectId: 'proj_a', projectPath: PROJECT_A.path, config: expect.objectContaining({ id: 'h1' }) },
      { projectId: 'proj_b', projectPath: PROJECT_B.path, config: expect.objectContaining({ id: 'h2', disposedAt: '2026-01-02T00:00:00.000Z' }) },
    ]);
  });

  it('rejects malformed ids and invalid query params on readHelpers without calling host services', async () => {
    const deps = makeDeps();
    const host = createAnnexAgentParityHost(deps);
    expect(await host.readHelpers('..', 'orch_1', new URLSearchParams(), () => true)).toEqual({ status: 400, body: { error: 'invalid_id' } });
    expect(await host.readHelpers('proj_a', '%E0%A4%A', new URLSearchParams(), () => true)).toEqual({ status: 400, body: { error: 'invalid_id' } });
    expect(await host.readHelpers('proj_a', 'orch_1', new URLSearchParams('recursive=yes'), () => true)).toEqual({ status: 400, body: { error: 'invalid_query' } });
    expect(await host.readHelpers('proj_a', 'orch_1', new URLSearchParams('extra=1'), () => true)).toEqual({ status: 400, body: { error: 'invalid_query' } });
    expect(deps.listHelpersEverywhere).not.toHaveBeenCalled();
  });

  it('reads dispose checks through agentConfig.getDisposeChecks', async () => {
    const deps = makeDeps();
    const host = createAnnexAgentParityHost(deps);
    const reply = await host.readDisposeChecks('proj_a', 'h1', () => true);
    expect(reply).toEqual({ status: 200, body: { dirty: 1, unpushed: 2, unmerged: 0 } });
    expect(deps.getDisposeChecks).toHaveBeenCalledWith(PROJECT_A.path, 'h1');
  });

  it('previews resolve-helpers-for-delete strictly in dryRun mode', async () => {
    const deps = makeDeps();
    const host = createAnnexAgentParityHost(deps);
    const reply = await host.readDeleteHelpersPreview('proj_a', 'orch_1', new URLSearchParams('choice=dispose'), () => true);
    expect(reply).toEqual({ status: 200, body: { ok: true, message: 'Would delete 1 helper(s)', helperIds: ['h1'] } });
    expect(deps.resolveHelpersForDelete).toHaveBeenCalledWith(PROJECT_A.path, 'orch_1', 'dispose', { dryRun: true });

    expect(await host.readDeleteHelpersPreview('proj_a', 'orch_1', new URLSearchParams(), () => true)).toEqual({ status: 400, body: { error: 'invalid_query' } });
    expect(await host.readDeleteHelpersPreview('proj_a', 'orch_1', new URLSearchParams('choice=cancel'), () => true)).toEqual({ status: 400, body: { error: 'invalid_query' } });
    expect(await host.readDeleteHelpersPreview('proj_a', 'orch_1', new URLSearchParams('choice=dispose&dryRun=false'), () => true)).toEqual({ status: 400, body: { error: 'invalid_query' } });
  });

  it('resolves helper launch access and maps missing orchestrator to 404', async () => {
    const deps = makeDeps();
    const host = createAnnexAgentParityHost(deps);
    const reply = await host.readHelperAccess('proj_a', 'orch_1', new URLSearchParams('helperProvider=codex-cli'), () => true);
    expect(reply.status).toBe(200);
    expect(deps.resolveHelperLaunchSettings).toHaveBeenCalledWith(PROJECT_A.path, 'orch_1', { helperProvider: 'codex-cli' });

    vi.mocked(deps.resolveHelperLaunchSettings).mockRejectedValueOnce(new OrchestratorNotFoundError());
    expect(await host.readHelperAccess('proj_a', 'missing', new URLSearchParams(), () => true)).toEqual({ status: 404, body: { error: 'agent_not_found' } });
    vi.mocked(deps.resolveHelperLaunchSettings).mockRejectedValueOnce(new Error('Orchestrator not found'));
    await expect(host.readHelperAccess('proj_a', 'missing', new URLSearchParams(), () => true)).rejects.toThrow('Orchestrator not found');
    expect(await host.readHelperAccess('proj_a', 'orch_1', new URLSearchParams('helperProvider=../bad'), () => true)).toEqual({ status: 400, body: { error: 'invalid_query' } });
  });

  it('reads saved grants for ordinary agents and the Dispatcher, and grant tools catalog', async () => {
    const deps = makeDeps();
    const host = createAnnexAgentParityHost(deps);
    expect((await host.readAgentGrants('proj_a', 'orch_1', () => true)).status).toBe(200);
    expect(deps.readAgentGrants).toHaveBeenCalledWith(PROJECT_A.path, 'orch_1');

    expect((await host.readAgentGrants('__dispatcher__', 'dispatcher', () => true)).status).toBe(200);
    expect(deps.readAgentGrants).toHaveBeenCalledWith(DISPATCHER_PROJECT.path, 'dispatcher');

    vi.mocked(deps.readAgentGrants).mockRejectedValueOnce(new AgentNotFoundError());
    expect(await host.readAgentGrants('proj_a', 'missing', () => true)).toEqual({ status: 404, body: { error: 'agent_not_found' } });
    vi.mocked(deps.readAgentGrants).mockRejectedValueOnce(new Error('Agent not found'));
    await expect(host.readAgentGrants('proj_a', 'missing', () => true)).rejects.toThrow('Agent not found');

    expect(await host.readGrantTools(() => true)).toEqual({ status: 200, body: { 'agent.read': ['read_output'] } });
  });

  it('reads project backup info passively and returns null when healthy', async () => {
    const deps = makeDeps();
    const host = createAnnexAgentParityHost(deps);
    const damaged = await host.readBackupInfo('proj_a', () => true);
    expect(damaged).toEqual({
      status: 200,
      body: { backupAgents: [expect.objectContaining({ id: 'recovered_1' })], currentCount: 0, recoveryRequired: true },
    });
    expect(deps.getBackupInfo).toHaveBeenCalledWith(PROJECT_A.path);

    vi.mocked(deps.getBackupInfo).mockResolvedValueOnce(null);
    expect(await host.readBackupInfo('proj_a', () => true)).toEqual({ status: 200, body: null });
    expect(await host.readBackupInfo('unknown_proj', () => true)).toEqual({ status: 404, body: { error: 'project_not_found' } });
  });

  it('refuses with 403 authorization_revoked when authorization drops mid-read', async () => {
    let ok = true;
    const deps = makeDeps({
      readAgentGrants: vi.fn(async () => {
        ok = false;
        return { rows: [], carried: [], helper: false, dispatcher: false, orchestrates: false };
      }),
    });
    const host = createAnnexAgentParityHost(deps);
    expect(await host.readAgentGrants('proj_a', 'orch_1', () => ok)).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
  });

  it('redacts secret MCP flags, secret-looking commands, mission and prompts in readHelpers and readBackupInfo', async () => {
    const secretRecord = makeConfig({
      id: 'h_secret',
      mcpConfigs: {
        github: { '--token': 'super-secret-value', '--api-key': 'another-secret', '--org': 'clubhouse' },
        custom: { '--url': 'https://user:pass123@example.com/api' },
      },
      buildCommand: 'npm run build --token=ghp_123456789012345678901234',
      testCommand: 'API_KEY=my_secret_key npm test',
      lintCommand: 'curl -H "Authorization: Bearer abcdef123456" https://example.com',
      mission: 'Use sk-abcdefghijklmnop123456 to call the API',
      pendingTask: 'Deploy with password=hunter2',
      quickAgentDefaults: { systemPrompt: 'Token is github_pat_123456789012345678901234' },
    });
    const deps = makeDeps({
      listHelpersEverywhere: vi.fn(async () => [{ projectPath: PROJECT_A.path, config: secretRecord }]),
      getBackupInfo: vi.fn(async () => ({ backupAgents: [secretRecord], currentCount: 0, recoveryRequired: true })),
    });
    const host = createAnnexAgentParityHost(deps);

    const helpersReply = await host.readHelpers('proj_a', 'orch_1', new URLSearchParams('includeDisposed=true'), () => true);
    expect(helpersReply.status).toBe(200);
    const helpersJson = JSON.stringify(helpersReply.body);
    for (const secret of ['super-secret-value', 'another-secret', 'pass123', 'ghp_123456789012345678901234', 'my_secret_key', 'abcdef123456', 'sk-abcdefghijklmnop123456', 'hunter2', 'github_pat_123456789012345678901234']) {
      expect(helpersJson, `helpers leaked ${secret}`).not.toContain(secret);
    }
    const helperCfg = (helpersReply.body as Array<{ config: DurableAgentConfig }>)[0].config;
    expect(helperCfg.mcpConfigs?.github['--token']).toBe('<redacted>');
    expect(helperCfg.mcpConfigs?.github['--api-key']).toBe('<redacted>');
    expect(helperCfg.mcpConfigs?.github['--org']).toBe('clubhouse');
    expect(helperCfg.buildCommand).toContain('<redacted>');
    expect(helperCfg.testCommand).toContain('<redacted>');
    expect(helperCfg.lintCommand).toContain('<redacted>');
    expect(helperCfg.mission).toContain('<redacted>');
    expect(helperCfg.pendingTask).toContain('<redacted>');
    expect(helperCfg.quickAgentDefaults?.systemPrompt).toContain('<redacted>');

    const backupReply = await host.readBackupInfo('proj_a', () => true);
    expect(backupReply.status).toBe(200);
    const backupJson = JSON.stringify(backupReply.body);
    for (const secret of ['super-secret-value', 'another-secret', 'pass123', 'ghp_123456789012345678901234', 'my_secret_key', 'abcdef123456', 'sk-abcdefghijklmnop123456', 'hunter2', 'github_pat_123456789012345678901234']) {
      expect(backupJson, `backup leaked ${secret}`).not.toContain(secret);
    }
    const backupCfg = (backupReply.body as { backupAgents: DurableAgentConfig[] }).backupAgents[0];
    expect(backupCfg.mcpConfigs?.github['--token']).toBe('<redacted>');
    expect(backupCfg.mcpConfigs?.github['--org']).toBe('clubhouse');
    // Original record in memory must not be mutated.
    expect(secretRecord.mcpConfigs?.github['--token']).toBe('super-secret-value');
  });
});

describe('annex-agent-parity host write handlers (#4666)', () => {
  it('removes a disposed helper and cleans up its disposed children, refusing a live agent', async () => {
    const deps = makeDeps();
    const host = createAnnexAgentParityHost(deps);

    const okRes = await host.removeDisposed('proj_a', 'h_disposed', {}, () => true);
    expect(okRes).toEqual({ status: 200, body: { ok: true, message: 'Removed from agents list' } });
    expect(deps.deleteUnregister).toHaveBeenCalledWith(PROJECT_A.path, 'h_disposed');
    expect(deps.removeDisposedHelpersOf).toHaveBeenCalledWith(PROJECT_A.path, 'h_disposed');
    expect(deps.broadcastSnapshotRefresh).toHaveBeenCalledTimes(1);

    const liveRes = await host.removeDisposed('proj_a', 'h_live', {}, () => true);
    expect(liveRes).toEqual({ status: 200, body: { ok: false, message: "live-helper isn't deleted" } });

    const missingRes = await host.removeDisposed('proj_a', 'h_missing', {}, () => true);
    expect(missingRes).toEqual({ status: 200, body: { ok: true, message: 'Already removed' } });

    expect(await host.removeDisposed('proj_a', 'h_disposed', { extra: true }, () => true)).toEqual({ status: 400, body: { error: 'invalid_body' } });
  });

  it('removes many disposed helpers by registered projectId only and rejects malformed entries or raw projectPath', async () => {
    const deps = makeDeps();
    const host = createAnnexAgentParityHost(deps);

    const res = await host.removeDisposedMany({
      entries: [
        { projectId: 'proj_a', agentId: 'h_disposed' },
        { projectId: 'proj_a', agentId: 'h_live' },
        { projectId: 'proj_unknown', agentId: 'h_disposed' },
      ],
    }, () => true);
    expect(res.status).toBe(200);
    expect(res.body as RemoveDisposedManyResult).toEqual({
      removed: 1,
      failed: [
        { agentId: 'h_live', message: "live-helper isn't deleted" },
        { agentId: 'h_disposed', message: 'Project not found' },
      ],
    });
    expect(deps.broadcastSnapshotRefresh).toHaveBeenCalledTimes(1);

    expect(await host.removeDisposedMany({ entries: [{ projectPath: '/etc', agentId: 'h1' }] }, () => true)).toEqual({ status: 400, body: { error: 'invalid_body' } });
    expect(await host.removeDisposedMany({ entries: [{ projectId: '../bad', agentId: 'h1' }] }, () => true)).toEqual({ status: 400, body: { error: 'invalid_id' } });
  });

  it('turns off orchestration with keep/dispose/cancel choice and refuses Dispatcher targets', async () => {
    const deps = makeDeps();
    const host = createAnnexAgentParityHost(deps);

    vi.mocked(deps.turnOffOrchestration).mockResolvedValueOnce({ ok: true, message: 'Off', helperIds: ['h1'], disposedAgents: [{ projectPath: PROJECT_A.path, agentId: 'h1' }] });
    const res = await host.turnOffOrchestration('proj_a', 'orch_1', { choice: 'keep', force: false }, () => true);
    expect(res).toEqual({ status: 200, body: { ok: true, message: 'Off', helperIds: ['h1'] } }); // No local paths.
    expect(deps.turnOffOrchestration).toHaveBeenCalledWith(PROJECT_A.path, 'orch_1', 'keep', { force: false });
    expect(deps.broadcastSnapshotRefresh).toHaveBeenCalledTimes(1);

    const dispRes = await host.turnOffOrchestration('__dispatcher__', 'dispatcher', { choice: 'dispose' }, () => true);
    expect(dispRes.status).toBe(400);
    expect((dispRes.body as { error: string }).error).toBe('dispatcher_not_allowed');

    expect(await host.turnOffOrchestration('proj_a', 'orch_1', { choice: 'invalid' }, () => true)).toEqual({ status: 400, body: { error: 'invalid_body' } });
  });

  it('redacts secret values in unpushedCommits[].subject across readDisposeChecks, readDeleteHelpersPreview, and turnOffOrchestration (#5883)', async () => {
    const checksWithSecret = {
      dirty: 0,
      unpushed: 1,
      unmerged: 1,
      unmergedBase: 'origin/main',
      unpushedCommits: [
        { sha: 'abcdef1', subject: 'deploy with Authorization: Bearer secret_bearer_999 and password=hunter2', ref: 'helper/standby' },
      ],
    };
    const deps = makeDeps({
      getDisposeChecks: vi.fn(async () => checksWithSecret),
      resolveHelpersForDelete: vi.fn(async () => ({
        ok: false,
        message: 'helper has work that deleting would lose',
        blocked: [{ agentId: 'h1', name: 'helper', checks: checksWithSecret }],
      })),
      turnOffOrchestration: vi.fn(async () => ({
        ok: false,
        message: 'helper has work that deleting would lose',
        blocked: [{ agentId: 'h1', name: 'helper', checks: checksWithSecret }],
      })),
    });
    const host = createAnnexAgentParityHost(deps);

    const disposeReply = await host.readDisposeChecks('proj_a', 'h1', () => true);
    expect(disposeReply.status).toBe(200);
    const disposeJson = JSON.stringify(disposeReply.body);
    expect(disposeJson).not.toContain('secret_bearer_999');
    expect(disposeJson).not.toContain('hunter2');
    expect(disposeJson).toContain('<redacted>');

    const previewReply = await host.readDeleteHelpersPreview('proj_a', 'orch_1', new URLSearchParams('choice=dispose'), () => true);
    expect(previewReply.status).toBe(200);
    const previewJson = JSON.stringify(previewReply.body);
    expect(previewJson).not.toContain('secret_bearer_999');
    expect(previewJson).not.toContain('hunter2');
    expect(previewJson).toContain('<redacted>');

    const turnOffReply = await host.turnOffOrchestration('proj_a', 'orch_1', { choice: 'dispose' }, () => true);
    expect(turnOffReply.status).toBe(200);
    const turnOffJson = JSON.stringify(turnOffReply.body);
    expect(turnOffJson).not.toContain('secret_bearer_999');
    expect(turnOffJson).not.toContain('hunter2');
    expect(turnOffJson).toContain('<redacted>');

    // Original object in memory must not be mutated.
    expect(checksWithSecret.unpushedCommits[0].subject).toContain('secret_bearer_999');
  });

  it('updates or clears a session friendly name and refuses invalid ids/names', async () => {
    const deps = makeDeps();
    const host = createAnnexAgentParityHost(deps);

    expect(await host.updateSessionName('orch_1', 'sess-123', { projectId: 'proj_a', friendlyName: 'Fix tests' }, () => true))
      .toEqual({ status: 200, body: { ok: true } });
    expect(deps.updateSessionName).toHaveBeenCalledWith(PROJECT_A.path, 'orch_1', 'sess-123', 'Fix tests');

    expect(await host.updateSessionName('orch_1', 'sess-123', { projectId: 'proj_a', friendlyName: null }, () => true))
      .toEqual({ status: 200, body: { ok: true } });
    expect(deps.updateSessionName).toHaveBeenCalledWith(PROJECT_A.path, 'orch_1', 'sess-123', null);

    expect(await host.updateSessionName('orch_1', '../evil', { projectId: 'proj_a', friendlyName: 'x' }, () => true))
      .toEqual({ status: 400, body: { error: 'invalid_id' } });
    expect(await host.updateSessionName('orch_1', 'sess-123', { projectId: '../bad', friendlyName: 'x' }, () => true))
      .toEqual({ status: 400, body: { error: 'invalid_id' } });
    expect(await host.updateSessionName('orch_1', 'sess-123', { projectId: 'proj_a', friendlyName: 'a'.repeat(201) }, () => true))
      .toEqual({ status: 400, body: { error: 'invalid_body' } });
  });

  it('sets and resets grants through agent-grants-service, rejecting extra fields like by/at and mapping host refusals', async () => {
    const deps = makeDeps();
    const host = createAnnexAgentParityHost(deps);

    const setRes = await host.setAgentGrant(
      'proj_a',
      'orch_1',
      { action: 'agent.read', target: { kind: 'any' }, mode: 'allow' },
      () => true,
    );
    expect(setRes.status).toBe(200);
    expect(deps.setAgentGrant).toHaveBeenCalledWith(PROJECT_A.path, 'orch_1', {
      action: 'agent.read',
      target: { kind: 'any' },
      mode: 'allow',
    });

    // Preserve an explicit own Ask first exactly, including after Off.
    for (const mode of ['off', 'ask'] as const) {
      expect((await host.setAgentGrant('proj_a', 'orch_1', { action: 'connection.manage', target: { kind: 'self' }, mode }, () => true)).status).toBe(200);
      expect(deps.setAgentGrant).toHaveBeenLastCalledWith(PROJECT_A.path, 'orch_1', { action: 'connection.manage', target: { kind: 'self' }, mode });
    }

    // Reject forged metadata keys (by/at/template).
    expect(await host.setAgentGrant(
      'proj_a',
      'orch_1',
      { action: 'agent.read', target: { kind: 'any' }, mode: 'allow', by: 'agent' },
      () => true,
    )).toEqual({ status: 400, body: { error: 'invalid_body' } });

    vi.mocked(deps.setAgentGrant).mockRejectedValueOnce(new Error('This permission is always on.'));
    expect(await host.setAgentGrant(
      'proj_a',
      'orch_1',
      { action: 'agent.read', target: { kind: 'self' }, mode: 'off' },
      () => true,
    )).toEqual({ status: 400, body: { error: 'grant_refused', message: 'This permission is always on.' } });

    vi.mocked(deps.setAgentGrant).mockRejectedValueOnce(new AgentNotFoundError());
    expect(await host.setAgentGrant(
      'proj_a',
      'missing',
      { action: 'agent.read', target: { kind: 'any' }, mode: 'allow' },
      () => true,
    )).toEqual({ status: 404, body: { error: 'agent_not_found' } });

    vi.mocked(deps.setAgentGrant).mockRejectedValueOnce(new Error('Agent not found'));
    expect(await host.setAgentGrant(
      'proj_a',
      'missing',
      { action: 'agent.read', target: { kind: 'any' }, mode: 'allow' },
      () => true,
    )).toEqual({ status: 400, body: { error: 'grant_refused', message: 'Grant change was refused.' } });

    const resetRes = await host.resetAgentGrants('proj_a', 'orch_1', {}, () => true);
    expect(resetRes.status).toBe(200);
    expect(deps.resetAgentGrants).toHaveBeenCalledWith(PROJECT_A.path, 'orch_1');

    vi.mocked(deps.resetAgentGrants).mockRejectedValueOnce(new AgentNotFoundError());
    expect(await host.resetAgentGrants('proj_a', 'missing', {}, () => true)).toEqual({ status: 404, body: { error: 'agent_not_found' } });
    vi.mocked(deps.resetAgentGrants).mockRejectedValueOnce(new Error('Agent not found'));
    await expect(host.resetAgentGrants('proj_a', 'missing', {}, () => true)).rejects.toThrow('Agent not found');
  });

  it('restores agent settings from backup, redacts returned DurableAgentConfig records, and maps unsaved/no-backup errors to 409', async () => {
    const secretAgent = makeConfig({
      id: 'a1',
      mcpConfigs: { github: { '--token': 'restore_secret_tok', '--org': 'clubhouse' } },
      buildCommand: 'build --api-key restore_secret_key',
    });
    const deps = makeDeps({
      restoreFromBackup: vi.fn(async () => ({ restoredCount: 1, agents: [secretAgent] })),
    });
    const host = createAnnexAgentParityHost(deps);

    const okRes = await host.restoreFromBackup('proj_a', {}, () => true);
    expect(okRes.status).toBe(200);
    expect(deps.restoreFromBackup).toHaveBeenCalledWith(PROJECT_A.path);
    expect(deps.broadcastSnapshotRefresh).toHaveBeenCalledTimes(1);
    const json = JSON.stringify(okRes.body);
    expect(json).not.toContain('restore_secret_tok');
    expect(json).not.toContain('restore_secret_key');
    expect((okRes.body as { agents: DurableAgentConfig[] }).agents[0].mcpConfigs?.github['--token']).toBe('<redacted>');
    expect((okRes.body as { agents: DurableAgentConfig[] }).agents[0].mcpConfigs?.github['--org']).toBe('clubhouse');

    vi.mocked(deps.restoreFromBackup).mockRejectedValueOnce(new Error('No valid backup is available. Repair .clubhouse/agents.json before starting an agent.'));
    const failRes = await host.restoreFromBackup('proj_a', {}, () => true);
    expect(failRes.status).toBe(409);
    expect(failRes.body).toEqual({
      error: 'restore_refused',
      message: 'No valid backup is available. Repair .clubhouse/agents.json before starting an agent.',
    });
  });

  it('replaces unexpected filesystem errors from setAgentGrant and restoreFromBackup with fixed generic messages', async () => {
    const deps = makeDeps();
    const host = createAnnexAgentParityHost(deps);

    vi.mocked(deps.setAgentGrant).mockRejectedValueOnce(
      new Error("EACCES: permission denied, open '/Users/alice/private-repo/.clubhouse/agents.json'"),
    );
    const grantRes = await host.setAgentGrant(
      'proj_a',
      'orch_1',
      { action: 'agent.read', target: { kind: 'any' }, mode: 'allow' },
      () => true,
    );
    expect(grantRes).toEqual({ status: 400, body: { error: 'grant_refused', message: 'Grant change was refused.' } });
    expect(JSON.stringify(grantRes.body)).not.toContain('/Users/alice');

    vi.mocked(deps.restoreFromBackup).mockRejectedValueOnce(
      new Error("ENOENT: no such file or directory, open '/Users/alice/private-repo/.clubhouse/agents.json.bak'"),
    );
    const restoreRes = await host.restoreFromBackup('proj_a', {}, () => true);
    expect(restoreRes).toEqual({ status: 409, body: { error: 'restore_refused', message: 'Could not restore agent settings from backup.' } });
    expect(JSON.stringify(restoreRes.body)).not.toContain('/Users/alice');
  });

  it('validates and forwards undoAgentGrantChange parity requests (#5889)', async () => {
    const deps = makeDeps();
    const host = createAnnexAgentParityHost(deps);

    expect(await host.undoAgentGrantChange('proj_a', 'orch_1', { historyEntryId: '../bad' }, () => true)).toEqual({
      status: 400, body: { error: 'invalid_body' },
    });
    expect(await host.undoAgentGrantChange('proj_a', 'orch_1', { historyEntryId: 'gh_1', extra: true }, () => true)).toEqual({
      status: 400, body: { error: 'invalid_body' },
    });

    const ok = await host.undoAgentGrantChange('proj_a', 'orch_1', { historyEntryId: 'gh_1' }, () => true);
    expect(ok.status).toBe(200);
    expect(deps.undoAgentGrantChange).toHaveBeenCalledWith(PROJECT_A.path, 'orch_1', 'gh_1');

    vi.mocked(deps.undoAgentGrantChange!).mockRejectedValueOnce(new GrantUndoError('grant_change_already_undone'));
    expect(await host.undoAgentGrantChange('proj_a', 'orch_1', { historyEntryId: 'gh_1' }, () => true)).toEqual({
      status: 409, body: { error: 'grant_change_already_undone', message: 'This permission change was already undone.' },
    });

    vi.mocked(deps.undoAgentGrantChange!).mockRejectedValueOnce(new GrantUndoError('grant_change_not_found'));
    expect(await host.undoAgentGrantChange('proj_a', 'orch_1', { historyEntryId: 'gh_1' }, () => true)).toEqual({
      status: 404, body: { error: 'grant_change_not_found', message: 'Permission change not found.' },
    });

    vi.mocked(deps.undoAgentGrantChange!).mockRejectedValueOnce(new GrantUndoError('agent_not_found'));
    expect(await host.undoAgentGrantChange('proj_a', 'orch_1', { historyEntryId: 'gh_1' }, () => true)).toEqual({
      status: 404, body: { error: 'agent_not_found' },
    });
  });
});

type AgentHost = ReturnType<typeof createAnnexAgentParityHost>;
type Ask = (host: AgentHost, authorized: () => boolean, projectId?: string, agentId?: string) => Promise<{ status: number; body: unknown }>;
const NO_QUERY = new URLSearchParams();

/** Every route that names an agent, with the services it asks in order. */
const AGENT_ROUTES: Array<[string, string[], Ask]> = [
  ['readHelpers', ['listProjects', 'listHelpersEverywhere', 'listProjects'], (h, ok, p = 'proj_a', a = 'orch_1') => h.readHelpers(p, a, NO_QUERY, ok)],
  ['readDisposeChecks', ['listProjects', 'getDisposeChecks'], (h, ok, p = 'proj_a', a = 'h1') => h.readDisposeChecks(p, a, ok)],
  ['readDeleteHelpersPreview', ['listProjects', 'resolveHelpersForDelete'], (h, ok, p = 'proj_a', a = 'orch_1') => h.readDeleteHelpersPreview(p, a, new URLSearchParams('choice=keep'), ok)],
  ['readHelperAccess', ['listProjects', 'resolveHelperLaunchSettings'], (h, ok, p = 'proj_a', a = 'orch_1') => h.readHelperAccess(p, a, NO_QUERY, ok)],
  ['readAgentGrants', ['listProjects', 'readAgentGrants'], (h, ok, p = 'proj_a', a = 'orch_1') => h.readAgentGrants(p, a, ok)],
  ['removeDisposed', ['listProjects', 'getDurableConfig', 'deleteUnregister', 'removeDisposedHelpersOf', 'broadcastSnapshotRefresh'], (h, ok, p = 'proj_a', a = 'h_disposed') => h.removeDisposed(p, a, {}, ok)],
  ['turnOffOrchestration', ['listProjects', 'turnOffOrchestration', 'broadcastSnapshotRefresh'], (h, ok, p = 'proj_a', a = 'orch_1') => h.turnOffOrchestration(p, a, { choice: 'keep' }, ok)],
  ['updateSessionName', ['listProjects', 'updateSessionName'], (h, ok, p = 'proj_a', a = 'orch_1') => h.updateSessionName(a, 'sess_1', { projectId: p, friendlyName: 'Mine' }, ok)],
  ['setAgentGrant', ['listProjects', 'setAgentGrant'], (h, ok, p = 'proj_a', a = 'orch_1') => h.setAgentGrant(p, a, { action: 'agent.read', target: '*', mode: 'allow' }, ok)],
  ['resetAgentGrants', ['listProjects', 'resetAgentGrants'], (h, ok, p = 'proj_a', a = 'orch_1') => h.resetAgentGrants(p, a, undefined, ok)],
  ['undoAgentGrantChange', ['listProjects', 'undoAgentGrantChange'], (h, ok, p = 'proj_a', a = 'orch_1') => h.undoAgentGrantChange(p, a, { historyEntryId: 'gh_1' }, ok)],
];
const ALL_ROUTES: typeof AGENT_ROUTES = [
  ...AGENT_ROUTES,
  ['readBackupInfo', ['listProjects', 'getBackupInfo'], (h, ok, p = 'proj_a') => h.readBackupInfo(p, ok)],
  ['restoreFromBackup', ['listProjects', 'restoreFromBackup', 'broadcastSnapshotRefresh'], (h, ok, p = 'proj_a') => h.restoreFromBackup(p, {}, ok)],
  ['readGrantTools', ['grantToolMap'], (h, ok) => h.readGrantTools(ok)],
  ['removeDisposedMany', ['listProjects', 'getDurableConfig', 'deleteUnregister', 'removeDisposedHelpersOf', 'listProjects', 'getDurableConfig', 'broadcastSnapshotRefresh'],
    (h, ok) => h.removeDisposedMany({ entries: [{ projectId: 'proj_a', agentId: 'h_disposed' }, { projectId: 'proj_a', agentId: 'h_live' }] }, ok)],
];
/** A change that has begun is finished, and shown to everyone, whoever is still paired. */
const FINISHES: Record<string, string[]> = {
  deleteUnregister: ['removeDisposedHelpersOf', 'broadcastSnapshotRefresh'],
  removeDisposedHelpersOf: ['broadcastSnapshotRefresh'],
  turnOffOrchestration: ['broadcastSnapshotRefresh'],
  restoreFromBackup: ['broadcastSnapshotRefresh'],
};
const QUIET = new Set(['dispatcherFolderProject', 'isDispatcherAgent']);

/** Deps that note each service asked, and call `during` while it answers. */
function tracedDeps(during: (count: number) => void = () => {}, overrides: Partial<AnnexAgentParityDeps> = {}) {
  const asked: string[] = [];
  const deps = Object.fromEntries(Object.entries(makeDeps(overrides)).map(([name, service]) => [name, QUIET.has(name) ? service : (...args: unknown[]) => {
    asked.push(name);
    during(asked.length);
    return (service as (...a: unknown[]) => unknown)(...args);
  }])) as unknown as AnnexAgentParityDeps;
  return { host: createAnnexAgentParityHost(deps), asked };
}

describe('annex-agent-parity: access that ends halfway', () => {
  const REVOKED = { status: 403, body: { error: 'authorization_revoked' } };

  it.each(ALL_ROUTES)('%s asks its services in order, and none before access is checked', async (_name, services, ask) => {
    const paired = tracedDeps();
    expect((await ask(paired.host, () => true)).status).toBe(200);
    expect(paired.asked).toEqual(services);

    const unpaired = tracedDeps();
    expect(await ask(unpaired.host, () => false)).toEqual(REVOKED);
    expect(unpaired.asked).toEqual([]);
  });

  it.each(ALL_ROUTES)('%s stops at whichever service access ends in, but finishes a change it began', async (_name, services, ask) => {
    for (let last = 1; last <= services.length; last++) {
      let paired = true;
      const { host, asked } = tracedDeps((count) => { if (count === last) paired = false; });
      expect(await ask(host, () => paired)).toEqual(REVOKED);
      const removedEarlier = services.slice(0, last).includes('removeDisposedHelpersOf') && services[last - 1] !== 'broadcastSnapshotRefresh';
      const finishes = removedEarlier ? ['broadcastSnapshotRefresh'] : FINISHES[services[last - 1]] ?? [];
      expect(asked).toEqual([...services.slice(0, last), ...finishes]);
    }
  });

  it.each(ALL_ROUTES)('%s says access ended when a service fails after it did', async (_name, services, ask) => {
    let paired = true;
    const failing = services.findIndex((name) => name !== 'listProjects');
    const { host } = tracedDeps((count) => { if (count === failing + 1) { paired = false; throw new Error('/private/path'); } });
    expect(await ask(host, () => paired)).toEqual(REVOKED);
  });
});

describe('annex-agent-parity: what a request names', () => {
  it.each(AGENT_ROUTES)('%s refuses an id it cannot read, and a project this computer does not have', async (_name, _services, ask) => {
    for (const bad of ['..%2Fetc', '%E0%A4%A', 'a%20b', '']) {
      const { host, asked } = tracedDeps();
      expect(await ask(host, () => true, bad)).toEqual({ status: 400, body: { error: 'invalid_id' } });
      expect(await ask(host, () => true, 'proj_a', bad)).toEqual({ status: 400, body: { error: 'invalid_id' } });
      expect(asked).toEqual([]);
    }
    const { host, asked } = tracedDeps();
    expect(await ask(host, () => true, 'proj_unknown')).toEqual({ status: 404, body: { error: 'project_not_found' } });
    expect(asked).toEqual(['listProjects']);
  });

  it.each([
    ['readHelpers', 'recursive=true&recursive=true'], ['readHelpers', 'recursive=yes'], ['readHelpers', 'includeDisposed='], ['readHelpers', 'other=1'],
    ['readDeleteHelpersPreview', ''], ['readDeleteHelpersPreview', 'choice=cancel'], ['readDeleteHelpersPreview', 'choice=keep&choice=keep'], ['readDeleteHelpersPreview', 'choice=keep&force=true'],
    ['readHelperAccess', 'helperProvider=a&helperProvider=b'], ['readHelperAccess', 'helperProvider=..'], ['readHelperAccess', 'provider=a'], ['readHelperAccess', '__proto__=a'],
  ] as const)('%s refuses the query "%s"', async (name, query) => {
    const { host, asked } = tracedDeps();
    expect(await host[name]('proj_a', 'orch_1', new URLSearchParams(query), () => true)).toEqual({ status: 400, body: { error: 'invalid_query' } });
    expect(asked).toEqual([]);
  });

  it('passes flags on as given, and leaves out what was not', async () => {
    const deps = makeDeps();
    const host = createAnnexAgentParityHost(deps);
    await host.readHelpers('proj_a', 'orch_1', new URLSearchParams('recursive=false&includeDisposed=true'), () => true);
    expect(deps.listHelpersEverywhere).toHaveBeenLastCalledWith(PROJECT_A.path, 'orch_1', { recursive: false, includeDisposed: true });
    await host.readHelpers('proj_a', 'orch_1', NO_QUERY, () => true);
    expect(deps.listHelpersEverywhere).toHaveBeenLastCalledWith(PROJECT_A.path, 'orch_1', { recursive: undefined, includeDisposed: undefined });
  });

  it('keeps the backup of the Dispatcher folder out of reach', async () => {
    const { host } = tracedDeps();
    expect(await host.readBackupInfo('__dispatcher__', () => true)).toEqual({ status: 404, body: { error: 'project_not_found' } });
    expect(await host.restoreFromBackup('__dispatcher__', {}, () => true)).toEqual({ status: 404, body: { error: 'project_not_found' } });
  });

  it.each([
    ['removeDisposed', [1]], ['removeDisposed', []], ['resetAgentGrants', { a: 1 }], ['resetAgentGrants', null],
    ['turnOffOrchestration', { choice: 'drop' }], ['turnOffOrchestration', { choice: 'keep', force: 'yes' }], ['turnOffOrchestration', { choice: 'keep', by: 'me' }],
    ['setAgentGrant', { action: 'a', target: 'b', mode: 'ask', by: 'me' }], ['setAgentGrant', undefined], ['undoAgentGrantChange', {}],
  ] as const)('%s refuses the body %j', async (name, body) => {
    const { host, asked } = tracedDeps();
    expect(await host[name]('proj_a', 'orch_1', body, () => true)).toEqual({ status: 400, body: { error: 'invalid_body' } });
    expect(asked).toEqual([]);
  });

  it('refuses a list of deleted helpers that is too long, or not a list', async () => {
    const { host, asked } = tracedDeps();
    const entry = { projectId: 'proj_a', agentId: 'h_gone' };
    for (const body of [{ entries: Array(5001).fill(entry) }, { entries: 'all' }, { entries: [entry, 'all'] }, { entries: [entry], force: true }, null]) {
      expect(await host.removeDisposedMany(body, () => true)).toEqual({ status: 400, body: { error: 'invalid_body' } });
    }
    expect(asked).toEqual([]);
    expect(await host.removeDisposedMany({ entries: Array(5000).fill(entry) }, () => true)).toEqual({ status: 200, body: { removed: 0, failed: [] } });
  });
});

describe('annex-agent-parity: removals that do not go through', () => {
  it('passes on why, and shows nothing as changed', async () => {
    const deps = makeDeps({ deleteUnregister: vi.fn(async (): Promise<DeleteResult> => ({ ok: false, message: 'Settings are being saved' })) });
    const host = createAnnexAgentParityHost(deps);
    expect(await host.removeDisposed('proj_a', 'h_disposed', undefined, () => true)).toEqual({ status: 200, body: { ok: false, message: 'Settings are being saved' } });
    expect(await host.removeDisposedMany({ entries: [{ projectId: 'proj_a', agentId: 'h_disposed' }] }, () => true)).toEqual({
      status: 200, body: { removed: 0, failed: [{ agentId: 'h_disposed', message: 'Settings are being saved' }] },
    });
    expect(deps.removeDisposedHelpersOf).not.toHaveBeenCalled();
    expect(deps.broadcastSnapshotRefresh).not.toHaveBeenCalled();
  });

  it('shows what was removed before a later removal failed', async () => {
    const deps = makeDeps();
    vi.mocked(deps.deleteUnregister).mockResolvedValueOnce({ ok: true, message: 'Removed' }).mockRejectedValueOnce(new Error('disk full'));
    const entry = { projectId: 'proj_a', agentId: 'h_disposed' };
    await expect(createAnnexAgentParityHost(deps).removeDisposedMany({ entries: [entry, entry] }, () => true)).rejects.toThrow('disk full');
    expect(deps.broadcastSnapshotRefresh).toHaveBeenCalledTimes(1);
  });

  it('shows a removal whose own deleted helpers could not be cleaned up', async () => {
    const deps = makeDeps({ removeDisposedHelpersOf: vi.fn(async () => { throw new Error('disk full'); }) });
    const host = createAnnexAgentParityHost(deps);
    await expect(host.removeDisposed('proj_a', 'h_disposed', {}, () => true)).rejects.toThrow('disk full');
    await expect(host.removeDisposedMany({ entries: [{ projectId: 'proj_a', agentId: 'h_disposed' }] }, () => true)).rejects.toThrow('disk full');
    expect(deps.broadcastSnapshotRefresh).toHaveBeenCalledTimes(2);
  });

  it('says nothing changed when turning off orchestration was cancelled or refused', async () => {
    const deps = makeDeps();
    const host = createAnnexAgentParityHost(deps);
    for (const result of [{ ok: true, cancelled: true, message: 'Cancelled' }, { ok: false, message: 'Busy' }] as TurnOffOrchestrationResult[]) {
      vi.mocked(deps.turnOffOrchestration).mockResolvedValueOnce(result);
      expect(await host.turnOffOrchestration('proj_a', 'orch_1', { choice: 'dispose', force: true }, () => true)).toEqual({ status: 200, body: result });
    }
    expect(deps.turnOffOrchestration).toHaveBeenLastCalledWith(PROJECT_A.path, 'orch_1', 'dispose', { force: true });
    expect(deps.broadcastSnapshotRefresh).not.toHaveBeenCalled();
  });
});

describe('annex-agent-parity: what leaves this computer', () => {
  const TOKEN = 'sk-ant-api03-1234567890abcdefghijklmnopqrstuvwxyz1234567890';

  it('keeps secrets out of every message a check or a removal gives', async () => {
    const said = `git said ${TOKEN}`;
    const host = createAnnexAgentParityHost(makeDeps({
      getDisposeChecks: vi.fn(async (): Promise<HelperDisposeChecks> => ({ dirty: 0, unpushed: 0, unmerged: 0, error: said })),
      resolveHelpersForDelete: vi.fn(async (): Promise<HelperCascadeResult> => ({ ok: false, message: said, helperIds: [] })),
      turnOffOrchestration: vi.fn(async () => ({ ok: false, message: said, failed: [{ id: 'h1', name: 'h1', reason: said }] }) as unknown as TurnOffOrchestrationResult),
      deleteUnregister: vi.fn(async (): Promise<DeleteResult> => ({ ok: false, message: said })),
    }));
    const replies = [
      await host.readDisposeChecks('proj_a', 'h1', () => true),
      await host.readDeleteHelpersPreview('proj_a', 'orch_1', new URLSearchParams('choice=dispose'), () => true),
      await host.turnOffOrchestration('proj_a', 'orch_1', { choice: 'dispose' }, () => true),
      await host.removeDisposed('proj_a', 'h_disposed', {}, () => true),
    ];
    for (const reply of replies) {
      expect(reply.status).toBe(200);
      expect(JSON.stringify(reply.body)).toContain('git said');
      expect(JSON.stringify(reply.body)).not.toContain(TOKEN);
    }
  });

  it('asks for the projects of helpers only when there are helpers', async () => {
    const { host, asked } = tracedDeps(undefined, { listHelpersEverywhere: vi.fn(async () => []) });
    expect(await host.readHelpers('proj_a', 'orch_1', NO_QUERY, () => true)).toEqual({ status: 200, body: [] });
    expect(asked).toEqual(['listProjects', 'listHelpersEverywhere']);
  });

  it('lists helpers without their projects when the projects cannot be read again', async () => {
    const deps = makeDeps();
    vi.mocked(deps.listProjects).mockResolvedValueOnce([PROJECT_A]).mockRejectedValueOnce(new Error('locked'));
    const { body } = await createAnnexAgentParityHost(deps).readHelpers('proj_a', 'orch_1', NO_QUERY, () => true);
    expect(body).toMatchObject([{ projectId: undefined, projectPath: PROJECT_A.path }, { projectPath: PROJECT_B.path }]);
  });

  it('says who owns a helper only while it is not deleted', async () => {
    const helperOwnership = vi.fn(() => ({ state: 'owned' }) as never);
    const { body } = await createAnnexAgentParityHost(makeDeps({ helperOwnership })).readHelpers('proj_a', 'orch_1', NO_QUERY, () => true);
    expect((body as Array<{ ownership?: unknown }>).map((h) => 'ownership' in h)).toEqual([true, false]);
    expect(helperOwnership.mock.calls).toEqual([['h1']]);
  });

  it('shows nothing as changed when a backup restored nobody', async () => {
    const deps = makeDeps({ restoreFromBackup: vi.fn(async () => ({ restoredCount: 0, agents: [] })) });
    expect(await createAnnexAgentParityHost(deps).restoreFromBackup('proj_a', undefined, () => true)).toEqual({ status: 200, body: { restoredCount: 0, agents: [] } });
    expect(deps.broadcastSnapshotRefresh).not.toHaveBeenCalled();
  });
});
