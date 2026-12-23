import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '../../shared/types';
import { DEFAULT_PROJECT_STATE } from '../../shared/project-state';
import {
  createAnnexProjectParityHost,
  listClubhouseFilesConfined,
  MAX_REPO_KEYS_BYTES,
  type AnnexProjectParityDeps,
} from './annex-project-parity';
import * as projectStateStore from './project-state-store';
import {
  readLaunchWrapper,
  readWrapperCatalogSnapshot,
  writeLaunchWrapper as writeLaunchWrapperService,
  writeWrapperCatalogSnapshot,
} from './agent-settings-service';
import { readRemoteProjectDefaults, validateRemoteDefaultsPatch } from './project-maintenance';

const PROJECT_A: Project = { id: 'proj_a', name: 'Alpha', path: '/test/alpha', displayName: 'Alpha 🚀 (main)', emoji: '🔥' };
const PROJECT_B: Project = { id: 'proj_b', name: 'Beta', path: '/test/beta' };

function makeDeps(overrides: Partial<AnnexProjectParityDeps> = {}): AnnexProjectParityDeps {
  return {
    listProjects: vi.fn(async () => [PROJECT_A, PROJECT_B]),
    reorderProjects: vi.fn(async (orderedIds: string[], precondition?: () => void) => {
      precondition?.();
      return orderedIds.map((id) => [PROJECT_A, PROJECT_B].find((p) => p.id === id)!).filter(Boolean);
    }),
    repoKeysFor: vi.fn(async () => ({ proj_a: 'github.com/org/alpha' })),
    isInsideGitRepo: vi.fn(async () => true),
    gitInit: vi.fn(async () => true),
    assertAllowedPath: vi.fn(async () => undefined),
    listClubhouseFiles: vi.fn(async () => ({ files: ['agents.json', 'agents/', 'agents/a1.json'], truncated: false })),
    isProjectStateReady: vi.fn(() => true),
    applyProjectStateChange: vi.fn(() => true),
    getProjectState: vi.fn(() => ({ ...DEFAULT_PROJECT_STATE, idleDays: 14 })),
    writeLaunchWrapper: vi.fn(async (_projectPath, _wrapper, precondition) => {
      precondition?.();
    }),
    writeMcpCatalog: vi.fn(async (_projectPath, _catalog, precondition) => {
      precondition?.();
    }),
    writeDefaultMcps: vi.fn(async (_projectPath, _mcpIds, precondition) => {
      precondition?.();
    }),
    applyProjectLinks: vi.fn(async (_op, current) => {
      if (!current()) throw new Error('Project link pairing changed.');
      return { view: { revision: 1, links: [['proj_a', 'proj_b']], keptSeparate: [] }, committed: true };
    }),
    clubhouseDirExists: vi.fn(async () => true),
    resetProject: vi.fn(async (_projectPath, precondition) => {
      precondition?.();
    }),
    reviewImportRetirement: vi.fn(async (agentId, importId, destination) => ({
      ok: true as const,
      value: {
        id: 'review-tok-1',
        importId,
        agentId,
        destination,
        directoryIdentity: '1:55',
        outcome: { phase: 'failed' as const, failedAt: 'initializing' as const, reason: 'history_unavailable' },
      },
    })),
    retireImport: vi.fn(async (reviewId, hooks) => {
      hooks?.precondition?.();
      hooks?.onCommitted?.();
      return {
        ok: true as const,
        value: {
          id: 'imp-1',
          plan: {
            id: 'plan-1', agentId: 'dispatcher', url: 'https://github.com/org/repo.git',
            destination: '/projects/repo', parent: '/projects', parentIdentity: '1:2',
            branch: 'main', defaultBranch: 'main', commit: 'a'.repeat(40), headCommit: 'a'.repeat(40),
            createdAt: 0, expiresAt: 1000, effects: [],
          },
          phase: 'failed' as const, updatedAt: 10, cloneCompleted: false,
          agentCreated: false as const, agentStarted: false as const,
          recovery: 'Import claim retired.',
          retirement: {
            id: reviewId, importId: 'imp-1', agentId: 'dispatcher', destination: '/projects/repo',
            outcome: { phase: 'failed' as const, failedAt: 'initializing' as const, reason: 'history_unavailable' },
            reviewedAt: 10, phase: 'completed' as const,
          },
        },
      };
    }),
    broadcastSnapshotRefresh: vi.fn(),
    ...overrides,
  };
}

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('annex-project-parity host handlers (#4675)', () => {
  it('returns the complete repoKeysFor map and respects revoked authorization', async () => {
    const deps = makeDeps();
    const host = createAnnexProjectParityHost(deps);

    expect(await host.readRepoKeys(() => true)).toEqual({
      status: 200,
      body: { repoKeys: { proj_a: 'github.com/org/alpha' } },
    });
    expect(deps.repoKeysFor).toHaveBeenCalledWith([PROJECT_A, PROJECT_B]);

    expect(await host.readRepoKeys(() => false)).toEqual({
      status: 403,
      body: { error: 'authorization_revoked' },
    });
  });

  it('checks git status and runs git init for registered projects while confining paths and redacting sandbox errors', async () => {
    const deps = makeDeps();
    const host = createAnnexProjectParityHost(deps);

    expect(await host.checkGit('proj_a', () => true)).toEqual({
      status: 200,
      body: { isGitRepo: true },
    });
    expect(deps.assertAllowedPath).toHaveBeenCalledWith(PROJECT_A.path);
    expect(deps.isInsideGitRepo).toHaveBeenCalledWith(PROJECT_A.path);

    expect(await host.gitInit('proj_a', {}, () => true)).toEqual({
      status: 200,
      body: { ok: true },
      committed: true,
    });
    expect(deps.gitInit).toHaveBeenCalledWith(PROJECT_A.path);

    expect(await host.checkGit('../etc', () => true)).toEqual({ status: 400, body: { error: 'invalid_id' } });
    expect(await host.gitInit('proj_a', { extra: true }, () => true)).toEqual({ status: 400, body: { error: 'invalid_body' } });
    expect(await host.gitInit('missing', {}, () => true)).toEqual({ status: 404, body: { error: 'project_not_found' } });

    // Sandbox refusal never leaks raw host filesystem paths.
    const sandboxDeps = makeDeps({
      assertAllowedPath: vi.fn(async () => {
        throw new Error('Access denied outside sandbox: /Users/secret/private/alpha');
      }),
    });
    const sandboxHost = createAnnexProjectParityHost(sandboxDeps);
    for (const reply of [
      await sandboxHost.checkGit('proj_a', () => true),
      await sandboxHost.gitInit('proj_a', {}, () => true),
      await sandboxHost.listClubhouseFiles('proj_a', () => true),
    ]) {
      expect(reply).toEqual({ status: 403, body: { error: 'path_not_allowed' } });
      expect(JSON.stringify(reply)).not.toContain('/Users/secret');
    }
    expect(sandboxDeps.isInsideGitRepo).not.toHaveBeenCalled();
    expect(sandboxDeps.gitInit).not.toHaveBeenCalled();
    expect(sandboxDeps.listClubhouseFiles).not.toHaveBeenCalled();
  });

  it('reorders projects with validated ids, preserves user-authored text verbatim, and refreshes snapshots', async () => {
    const deps = makeDeps();
    const host = createAnnexProjectParityHost(deps);

    const res = await host.reorderProjects({ orderedIds: ['proj_b', 'proj_a'] }, () => true);
    expect(res).toEqual({ status: 200, body: { projects: [PROJECT_B, PROJECT_A] }, committed: true });
    expect((res.body as { projects: Project[] }).projects[1].displayName).toBe('Alpha 🚀 (main)');
    expect((res.body as { projects: Project[] }).projects[1].emoji).toBe('🔥');
    expect(deps.reorderProjects).toHaveBeenCalledWith(['proj_b', 'proj_a'], expect.any(Function));
    expect(deps.broadcastSnapshotRefresh).toHaveBeenCalledTimes(1);

    expect(await host.reorderProjects({ orderedIds: ['../evil'] }, () => true)).toEqual({
      status: 400,
      body: { error: 'invalid_id' },
    });
    expect(await host.reorderProjects({ orderedIds: ['proj_a'], extra: 1 }, () => true)).toEqual({
      status: 400,
      body: { error: 'invalid_body' },
    });
  });

  it('lists .clubhouse files without following symlinks outside the project', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-parity-files-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-outside-'));
    tempDirs.push(root, outside);
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'nope');
    fs.mkdirSync(path.join(root, '.clubhouse', 'agents'), { recursive: true });
    fs.writeFileSync(path.join(root, '.clubhouse', 'agents.json'), '[]');
    fs.writeFileSync(path.join(root, '.clubhouse', 'agents', 'a1.json'), '{}');
    fs.symlinkSync(outside, path.join(root, '.clubhouse', 'escape'));
    // Second escape route: symlinked subdirectory and file nested inside .clubhouse.
    fs.symlinkSync(outside, path.join(root, '.clubhouse', 'agents', 'linked-sub'));
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, '.clubhouse', 'agents', 'linked-file'));

    const { files, truncated } = await listClubhouseFilesConfined(root);
    expect(truncated).toBe(false);
    expect(files).toContain('agents.json');
    expect(files).toContain('agents/');
    expect(files).toContain('agents/a1.json');
    expect(files.some((entry) => entry.includes('secret.txt'))).toBe(false);
    expect(files.some((entry) => entry.includes('escape') || entry.includes('linked-sub') || entry.includes('linked-file'))).toBe(false);

    // Walker reports truncation visibly when hitting file-count or byte caps.
    const countCapped = await listClubhouseFilesConfined(root, { maxFiles: 2 });
    expect(countCapped.files).toHaveLength(2);
    expect(countCapped.truncated).toBe(true);

    const byteCapped = await listClubhouseFilesConfined(root, { maxBytes: 24 });
    expect(byteCapped.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(byteCapped.files), 'utf8')).toBeLessThanOrEqual(24);

    // Third escape route: .clubhouse itself is a symlink to an outside folder.
    const symlinkedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-parity-rootlink-'));
    tempDirs.push(symlinkedRoot);
    fs.symlinkSync(outside, path.join(symlinkedRoot, '.clubhouse'));
    expect(await listClubhouseFilesConfined(symlinkedRoot)).toEqual({ files: [], truncated: false });

    const host = createAnnexProjectParityHost(makeDeps({
      listProjects: vi.fn(async () => [{ id: 'proj_a', name: 'Alpha', path: root }]),
      listClubhouseFiles: listClubhouseFilesConfined,
    }));
    const res = await host.listClubhouseFiles('proj_a', () => true);
    expect(res.status).toBe(200);
    expect((res.body as { files: string[]; truncated?: boolean }).files).toContain('agents.json');
    expect((res.body as { truncated?: boolean }).truncated).toBeUndefined();

    // Host surfaces walker-level truncation directly in the reply.
    const truncatedHost = createAnnexProjectParityHost(makeDeps({
      listProjects: vi.fn(async () => [{ id: 'proj_a', name: 'Alpha', path: root }]),
      listClubhouseFiles: (p) => listClubhouseFilesConfined(p, { maxFiles: 2 }),
    }));
    const truncRes = await truncatedHost.listClubhouseFiles('proj_a', () => true);
    expect(truncRes.status).toBe(200);
    expect(truncRes.body).toEqual({ files: countCapped.files, truncated: true });
  });

  it('caps oversized repoKeys replies by UTF-8 bytes and reports truncated', async () => {
    const bigRepoKeys: Record<string, string> = {};
    for (let i = 0; i < 600; i++) {
      bigRepoKeys[`proj_${i}`] = `github.com/org/${'r'.repeat(600)}_${i}`;
    }
    const host = createAnnexProjectParityHost(makeDeps({
      repoKeysFor: vi.fn(async () => bigRepoKeys),
    }));

    const repoReply = await host.readRepoKeys(() => true);
    expect(repoReply.status).toBe(200);
    expect((repoReply.body as { truncated?: boolean }).truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify((repoReply.body as { repoKeys: Record<string, string> }).repoKeys), 'utf8')).toBeLessThanOrEqual(MAX_REPO_KEYS_BYTES);
  });

  it('applies project state ops with strict body and op keys and rejects remote-supplied identity fields', async () => {
    const deps = makeDeps();
    const host = createAnnexProjectParityHost(deps);

    const res = await host.applyProjectState(
      { op: { type: 'setIdleDays', days: 14 } },
      () => true,
    );
    expect(res).toEqual({
      status: 200,
      body: { state: { ...DEFAULT_PROJECT_STATE, idleDays: 14 } },
      committed: true,
    });
    expect(deps.applyProjectStateChange).toHaveBeenCalledWith({ type: 'setIdleDays', days: 14 });
    expect(vi.mocked(deps.applyProjectStateChange).mock.calls[0]).toHaveLength(1);
    expect(deps.broadcastSnapshotRefresh).toHaveBeenCalledTimes(1);

    // Rejects remote-supplied clientId/seq and extra keys inside op.
    expect(await host.applyProjectState(
      { clientId: 'local-window-1', seq: 3, op: { type: 'setIdleDays', days: 14 } },
      () => true,
    )).toEqual({ status: 400, body: { error: 'invalid_body' } });
    expect(await host.applyProjectState(
      { op: { type: 'setIdleDays', days: 14, extra: true } },
      () => true,
    )).toEqual({ status: 400, body: { error: 'invalid_body' } });

    // Rejects invalid ops and unready state.
    expect(await host.applyProjectState({ op: { type: 'nope' } }, () => true)).toEqual({
      status: 400,
      body: { error: 'invalid_body' },
    });
    expect(await host.applyProjectState({ op: { type: 'setPinned', projectId: '../evil', pinned: true } }, () => true)).toEqual({
      status: 400,
      body: { error: 'invalid_id' },
    });
    vi.mocked(deps.isProjectStateReady).mockReturnValueOnce(false);
    expect(await host.applyProjectState({ op: { type: 'setIdleDays', days: 7 } }, () => true)).toEqual({
      status: 409,
      body: { error: 'project_state_not_ready' },
    });
  });

  it('rechecks authorization at commit, aborts mid-await revocations with zero write, and reports 409 committed on post-commit revocation', async () => {
    let allowed = true;
    const deps = makeDeps({
      assertAllowedPath: vi.fn(async () => { allowed = false; }),
    });
    const host = createAnnexProjectParityHost(deps);

    expect(await host.gitInit('proj_a', {}, () => allowed)).toEqual({
      status: 403,
      body: { error: 'authorization_revoked' },
    });
    expect(deps.gitInit).not.toHaveBeenCalled();

    allowed = true;
    expect(await host.checkGit('proj_a', () => allowed)).toEqual({
      status: 403,
      body: { error: 'authorization_revoked' },
    });
    expect(deps.isInsideGitRepo).not.toHaveBeenCalled();

    allowed = true;
    expect(await host.listClubhouseFiles('proj_a', () => allowed)).toEqual({
      status: 403,
      body: { error: 'authorization_revoked' },
    });
    expect(deps.listClubhouseFiles).not.toHaveBeenCalled();

    // gitInit: post-commit revocation reports 409 committed when git init succeeded, 403 when it failed.
    let gitAllowed = true;
    const committedGitHost = createAnnexProjectParityHost(makeDeps({
      gitInit: vi.fn(async () => {
        gitAllowed = false;
        return true;
      }),
    }));
    expect(await committedGitHost.gitInit('proj_a', {}, () => gitAllowed)).toEqual({
      status: 409,
      body: { error: 'authorization_revoked_after_commit', committed: true },
      committed: true,
    });

    gitAllowed = true;
    const failedGitHost = createAnnexProjectParityHost(makeDeps({
      gitInit: vi.fn(async () => {
        gitAllowed = false;
        return false;
      }),
    }));
    expect(await failedGitHost.gitInit('proj_a', {}, () => gitAllowed)).toEqual({
      status: 403,
      body: { error: 'authorization_revoked' },
    });

    // Reorder: revoked before write never commits or broadcasts.
    const blockedReorderDeps = makeDeps();
    const blockedReorderHost = createAnnexProjectParityHost(blockedReorderDeps);
    expect(await blockedReorderHost.reorderProjects({ orderedIds: ['proj_b', 'proj_a'] }, () => false)).toEqual({
      status: 403,
      body: { error: 'authorization_revoked' },
    });
    expect(blockedReorderDeps.reorderProjects).not.toHaveBeenCalled();
    expect(blockedReorderDeps.broadcastSnapshotRefresh).not.toHaveBeenCalled();

    // Reorder: mid-await revocation caught by commit precondition aborts with zero write and zero broadcast.
    let midAwaitAllowed = true;
    let committed = false;
    const midAwaitDeps = makeDeps({
      reorderProjects: vi.fn(async (_orderedIds, precondition) => {
        await Promise.resolve();
        midAwaitAllowed = false;
        precondition?.();
        committed = true;
        return [PROJECT_B, PROJECT_A];
      }),
    });
    const midAwaitHost = createAnnexProjectParityHost(midAwaitDeps);
    expect(await midAwaitHost.reorderProjects({ orderedIds: ['proj_b', 'proj_a'] }, () => midAwaitAllowed)).toEqual({
      status: 403,
      body: { error: 'authorization_revoked' },
    });
    expect(committed).toBe(false);
    expect(midAwaitDeps.broadcastSnapshotRefresh).not.toHaveBeenCalled();

    // Reorder: once reorderProjects commits, finish broadcastSnapshotRefresh and return 409 committed.
    let reorderAllowed = true;
    const reorderDeps = makeDeps({
      reorderProjects: vi.fn(async (_orderedIds, precondition) => {
        precondition?.();
        reorderAllowed = false;
        return [PROJECT_B, PROJECT_A];
      }),
    });
    const reorderHost = createAnnexProjectParityHost(reorderDeps);
    expect(await reorderHost.reorderProjects({ orderedIds: ['proj_b', 'proj_a'] }, () => reorderAllowed)).toEqual({
      status: 409,
      body: { error: 'authorization_revoked_after_commit', committed: true },
      committed: true,
    });
    expect(reorderDeps.broadcastSnapshotRefresh).toHaveBeenCalledTimes(1);

    // State apply: revoked before write never invokes applyProjectStateChange or broadcasts.
    const stateDeps = makeDeps();
    const stateHost = createAnnexProjectParityHost(stateDeps);
    expect(await stateHost.applyProjectState({ op: { type: 'setIdleDays', days: 7 } }, () => false)).toEqual({
      status: 403,
      body: { error: 'authorization_revoked' },
    });
    expect(stateDeps.applyProjectStateChange).not.toHaveBeenCalled();
    expect(stateDeps.broadcastSnapshotRefresh).not.toHaveBeenCalled();

    // State apply: once applyProjectStateChange commits, broadcast snapshot refresh and return 409 committed.
    let stateAllowed = true;
    const committedStateDeps = makeDeps({
      applyProjectStateChange: vi.fn(() => {
        stateAllowed = false;
        return true;
      }),
    });
    const committedStateHost = createAnnexProjectParityHost(committedStateDeps);
    expect(await committedStateHost.applyProjectState({ op: { type: 'setIdleDays', days: 7 } }, () => stateAllowed)).toEqual({
      status: 409,
      body: { error: 'authorization_revoked_after_commit', committed: true },
      committed: true,
    });
    expect(committedStateDeps.broadcastSnapshotRefresh).toHaveBeenCalledTimes(1);

    // State apply: no-op revoked during call returns 403 authorization_revoked.
    let noopAllowed = true;
    const noopStateDeps = makeDeps({
      applyProjectStateChange: vi.fn(() => {
        noopAllowed = false;
        return false;
      }),
    });
    const noopStateHost = createAnnexProjectParityHost(noopStateDeps);
    expect(await noopStateHost.applyProjectState({ op: { type: 'setIdleDays', days: 7 } }, () => noopAllowed)).toEqual({
      status: 403,
      body: { error: 'authorization_revoked' },
    });
  });

  it('wires real project-state-store ops end to end through applyProjectState', async () => {
    projectStateStore.hydrateProjectState({ ...DEFAULT_PROJECT_STATE, idleDays: 7 });
    const broadcast = vi.fn();
    const host = createAnnexProjectParityHost(makeDeps({
      isProjectStateReady: () => projectStateStore.isProjectStateReady(),
      applyProjectStateChange: (op) => projectStateStore.applyProjectStateChange(op),
      getProjectState: () => projectStateStore.getProjectState(),
      broadcastSnapshotRefresh: broadcast,
    }));

    const pinRes = await host.applyProjectState(
      { op: { type: 'setPinned', projectId: 'proj_real_1', pinned: true } },
      () => true,
    );
    expect(pinRes.status).toBe(200);
    expect((pinRes.body as { state: { pinnedProjectIds: string[] } }).state.pinnedProjectIds).toContain('proj_real_1');
    expect(broadcast).toHaveBeenCalledTimes(1);

    // Clean up the pin from the real singleton store.
    const unpinRes = await host.applyProjectState(
      { op: { type: 'forget', projectIds: ['proj_real_1'] } },
      () => true,
    );
    expect(unpinRes.status).toBe(200);
    expect((unpinRes.body as { state: { pinnedProjectIds: string[] } }).state.pinnedProjectIds).not.toContain('proj_real_1');
    await projectStateStore.flushProjectStateForTests();
  });

  it('writes launch wrapper with env stored only and never echoed in reply, and clears on null', async () => {
    const deps = makeDeps();
    const host = createAnnexProjectParityHost(deps);
    const wrapper = {
      binary: 'devwrap',
      separator: '--',
      orchestratorMap: { 'claude-code': { subcommand: 'claude' } },
      env: { API_TOKEN: 'super-secret-value-123', REGION: 'us-west-2' },
      contributingPluginId: 'demo-plugin',
    };
    const res = await host.writeLaunchWrapper('proj_a', { wrapper }, () => true);
    expect(res).toEqual({
      status: 200,
      body: {
        ok: true,
        configured: true,
        binary: 'devwrap',
        separator: '--',
        envNames: ['API_TOKEN', 'REGION'],
        hasEnv: true,
      },
      committed: true,
    });
    expect(JSON.stringify(res)).not.toContain('super-secret-value-123');
    expect(JSON.stringify(res)).not.toContain('us-west-2');
    expect(deps.writeLaunchWrapper).toHaveBeenCalledWith(PROJECT_A.path, wrapper, expect.any(Function));
    expect(deps.broadcastSnapshotRefresh).toHaveBeenCalledTimes(1);

    const clearRes = await host.writeLaunchWrapper('proj_a', { wrapper: null }, () => true);
    expect(clearRes).toEqual({ status: 200, body: { ok: true, configured: false }, committed: true });
    expect(deps.writeLaunchWrapper).toHaveBeenLastCalledWith(
      PROJECT_A.path,
      undefined,
      expect.any(Function),
      { clearCatalogSnapshot: true },
    );

    // Rejects unknown keys, missing required fields, and invalid env keys.
    expect(await host.writeLaunchWrapper('proj_a', { wrapper, extra: 1 }, () => true)).toEqual({ status: 400, body: { error: 'invalid_body' } });
    expect(await host.writeLaunchWrapper('proj_a', { wrapper: { binary: '', separator: '--', orchestratorMap: {} } }, () => true)).toEqual({ status: 400, body: { error: 'invalid_body' } });
    expect(await host.writeLaunchWrapper('proj_a', { wrapper: { binary: 'w', separator: '--', orchestratorMap: {}, env: { 'BAD=KEY': 'v' } } }, () => true)).toEqual({ status: 400, body: { error: 'invalid_body' } });
    expect(await host.writeLaunchWrapper('../bad', { wrapper: null }, () => true)).toEqual({ status: 400, body: { error: 'invalid_id' } });
    expect(await host.writeLaunchWrapper('missing', { wrapper: null }, () => true)).toEqual({ status: 404, body: { error: 'project_not_found' } });
  });

  it('writes MCP catalog and default MCPs with strict validation and commit-time revocation semantics', async () => {
    const deps = makeDeps();
    const host = createAnnexProjectParityHost(deps);
    const catalog = [{ id: 'ado', name: 'Azure DevOps', description: 'Work items' }];
    expect(await host.writeMcpCatalog('proj_a', { catalog }, () => true)).toEqual({
      status: 200,
      body: { ok: true, count: 1 },
      committed: true,
    });
    expect(await host.writeDefaultMcps('proj_a', { mcpIds: ['ado', 'custom-id'] }, () => true)).toEqual({
      status: 200,
      body: { ok: true, mcpIds: ['ado', 'custom-id'] },
      committed: true,
    });
    expect(await host.writeMcpCatalog('proj_a', { catalog: [{ id: 'dup', name: 'A', description: '' }, { id: 'dup', name: 'B', description: '' }] }, () => true)).toEqual({
      status: 400,
      body: { error: 'invalid_body' },
    });
    expect(await host.writeDefaultMcps('proj_a', { mcpIds: [''] }, () => true)).toEqual({
      status: 400,
      body: { error: 'invalid_body' },
    });

    // Mid-await revocation before commit returns 403; post-commit returns 409 committed.
    let allowed = true;
    const preRevokeDeps = makeDeps({
      writeMcpCatalog: vi.fn(async (_p, _c, precondition) => {
        allowed = false;
        precondition?.();
      }),
    });
    expect(await createAnnexProjectParityHost(preRevokeDeps).writeMcpCatalog('proj_a', { catalog }, () => allowed)).toEqual({
      status: 403,
      body: { error: 'authorization_revoked' },
    });
    expect(preRevokeDeps.broadcastSnapshotRefresh).not.toHaveBeenCalled();

    let postAllowed = true;
    const postRevokeDeps = makeDeps({
      writeDefaultMcps: vi.fn(async (_p, _ids, precondition) => {
        precondition?.();
        postAllowed = false;
      }),
    });
    expect(await createAnnexProjectParityHost(postRevokeDeps).writeDefaultMcps('proj_a', { mcpIds: ['ado'] }, () => postAllowed)).toEqual({
      status: 409,
      body: { error: 'authorization_revoked_after_commit', committed: true },
      committed: true,
    });
    expect(postRevokeDeps.broadcastSnapshotRefresh).toHaveBeenCalledTimes(1);
  });

  it('applies project links remotely with strict op keys, pairing precondition, and post-commit 409', async () => {
    const deps = makeDeps();
    const host = createAnnexProjectParityHost(deps);
    const op = { type: 'link' as const, a: 'proj_a', b: 'proj_b' };
    expect(await host.applyProjectLinks({ op }, () => true)).toEqual({
      status: 200,
      body: { view: { revision: 1, links: [['proj_a', 'proj_b']], keptSeparate: [] } },
      committed: true,
    });
    expect(await host.applyProjectLinks({ op: { type: 'unlink', a: 'proj_a', b: 'extra' } }, () => true)).toEqual({
      status: 400,
      body: { error: 'invalid_body' },
    });
    expect(await host.applyProjectLinks({ op, extra: true }, () => true)).toEqual({
      status: 400,
      body: { error: 'invalid_body' },
    });

    let postAllowed = true;
    const postDeps = makeDeps({
      applyProjectLinks: vi.fn(async (_o, current) => {
        expect(current()).toBe(true);
        postAllowed = false;
        return { view: { revision: 2, links: [], keptSeparate: [] }, committed: true };
      }),
    });
    expect(await createAnnexProjectParityHost(postDeps).applyProjectLinks({ op }, () => postAllowed)).toEqual({
      status: 409,
      body: { error: 'authorization_revoked_after_commit', committed: true },
      committed: true,
    });
    expect(postDeps.broadcastSnapshotRefresh).toHaveBeenCalledTimes(1);
  });

  it('resets .clubhouse without closing, requires exact project name confirmation, and handles revocation', async () => {
    const deps = makeDeps();
    const host = createAnnexProjectParityHost(deps);

    // Requires exact project name (displayName || name).
    expect(await host.resetProject('proj_a', {}, () => true)).toEqual({ status: 400, body: { error: 'invalid_body' } });
    expect(await host.resetProject('proj_a', { confirmName: 'Alpha' }, () => true)).toEqual({
      status: 400,
      body: { error: 'confirmation_required' },
    });
    expect(deps.resetProject).not.toHaveBeenCalled();

    const okRes = await host.resetProject('proj_a', { confirmName: 'Alpha 🚀 (main)' }, () => true);
    expect(okRes).toEqual({ status: 200, body: { ok: true }, committed: true });
    expect(deps.resetProject).toHaveBeenCalledWith(PROJECT_A.path, expect.any(Function), expect.any(Function));
    expect(deps.broadcastSnapshotRefresh).toHaveBeenCalledTimes(1);

    // Missing .clubhouse returns { ok: true } without invoking resetProject.
    const missingDeps = makeDeps({ clubhouseDirExists: vi.fn(async () => false) });
    expect(await createAnnexProjectParityHost(missingDeps).resetProject('proj_b', { confirmName: 'Beta' }, () => true)).toEqual({
      status: 200,
      body: { ok: true },
    });
    expect(missingDeps.resetProject).not.toHaveBeenCalled();

    // rm failure returns { ok: false } without leaking host path.
    const failDeps = makeDeps({
      resetProject: vi.fn(async () => {
        throw new Error('EACCES: /Users/secret/beta/.clubhouse');
      }),
    });
    const failRes = await createAnnexProjectParityHost(failDeps).resetProject('proj_b', { confirmName: 'Beta' }, () => true);
    expect(failRes).toEqual({ status: 200, body: { ok: false } });
    expect(JSON.stringify(failRes)).not.toContain('/Users/secret');

    // Pre-commit revocation returns 403; post-commit returns 409 committed.
    let preAllowed = true;
    const preDeps = makeDeps({
      resetProject: vi.fn(async (_p, precondition) => {
        preAllowed = false;
        precondition?.();
      }),
    });
    expect(await createAnnexProjectParityHost(preDeps).resetProject('proj_b', { confirmName: 'Beta' }, () => preAllowed)).toEqual({
      status: 403,
      body: { error: 'authorization_revoked' },
    });

    let postAllowed = true;
    const postDeps = makeDeps({
      resetProject: vi.fn(async (_p, precondition, onDeleteStarted) => {
        precondition?.();
        onDeleteStarted?.();
        postAllowed = false;
      }),
    });
    expect(await createAnnexProjectParityHost(postDeps).resetProject('proj_b', { confirmName: 'Beta' }, () => postAllowed)).toEqual({
      status: 409,
      body: { error: 'authorization_revoked_after_commit', committed: true },
      committed: true,
    });
    expect(postDeps.broadcastSnapshotRefresh).toHaveBeenCalledTimes(1);

    // Failure after fs.rm has started while revoked returns 409 committed (partial delete may have occurred).
    let rmFailAllowed = true;
    const rmFailRevokedDeps = makeDeps({
      resetProject: vi.fn(async (_p, precondition, onDeleteStarted) => {
        precondition?.();
        onDeleteStarted?.();
        rmFailAllowed = false;
        throw new Error('EACCES: partial delete failure');
      }),
    });
    expect(await createAnnexProjectParityHost(rmFailRevokedDeps).resetProject('proj_b', { confirmName: 'Beta' }, () => rmFailAllowed)).toEqual({
      status: 409,
      body: { error: 'authorization_revoked_after_commit', committed: true },
      committed: true,
    });
    expect(rmFailRevokedDeps.broadcastSnapshotRefresh).toHaveBeenCalledTimes(1);

    // Failure before fs.rm starts while revoked returns 403 authorization_revoked.
    let beforeRmAllowed = true;
    const beforeRmRevokedDeps = makeDeps({
      resetProject: vi.fn(async () => {
        beforeRmAllowed = false;
        throw new Error('audit failed before rm');
      }),
    });
    expect(await createAnnexProjectParityHost(beforeRmRevokedDeps).resetProject('proj_b', { confirmName: 'Beta' }, () => beforeRmAllowed)).toEqual({
      status: 403,
      body: { error: 'authorization_revoked' },
    });
    expect(beforeRmRevokedDeps.broadcastSnapshotRefresh).not.toHaveBeenCalled();
  });

  it('atomically clears wrapperCatalogSnapshot when writeLaunchWrapper receives wrapper: null so removed MCP ids are no longer eligible', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'annex-project-wrapper-clear-'));
    tempDirs.push(dir);
    const project: Project = { id: 'proj_real', name: 'Real', path: dir };
    await writeLaunchWrapperService(dir, {
      binary: 'devwrap',
      separator: '--',
      orchestratorMap: { 'claude-code': { subcommand: 'claude' } },
      env: { TOKEN: 'secret' },
    });
    await writeWrapperCatalogSnapshot(dir, {
      lastSeenCatalog: [{ id: 'stale-mcp', name: 'Stale', description: 'Old catalog item' }],
      lastSeenAt: '2026-12-01T00:00:00.000Z',
    });
    expect(await readWrapperCatalogSnapshot(dir)).toBeDefined();

    const host = createAnnexProjectParityHost(makeDeps({
      listProjects: vi.fn(async () => [project]),
      writeLaunchWrapper: (projectPath, wrapper, precondition, options) =>
        writeLaunchWrapperService(projectPath, wrapper, precondition, options),
    }));

    const clearRes = await host.writeLaunchWrapper('proj_real', { wrapper: null }, () => true);
    expect(clearRes).toEqual({ status: 200, body: { ok: true, configured: false }, committed: true });
    expect(await readLaunchWrapper(dir)).toBeUndefined();
    expect(await readWrapperCatalogSnapshot(dir)).toBeUndefined();

    const defaults = await readRemoteProjectDefaults(dir);
    expect(defaults.wrapper).toBeNull();
    expect(defaults.catalogSnapshot).toBeNull();
    expect(() => validateRemoteDefaultsPatch({ defaultMcps: ['stale-mcp'] }, defaults)).toThrow(
      'Choose MCP IDs from the receiving project catalog.',
    );
  });

  it('reviews and confirms pre-clone import retirement with commit-time revocation handling', async () => {
    const deps = makeDeps();
    const host = createAnnexProjectParityHost(deps);

    const reviewRes = await host.reviewImportRetirement(
      { agentId: 'dispatcher', importId: 'imp-1', destination: '/projects/repo' },
      () => true,
    );
    expect(reviewRes.status).toBe(200);
    expect(reviewRes.body).toMatchObject({ ok: true, value: { id: 'review-tok-1', importId: 'imp-1' } });

    const retireRes = await host.retireImport({ reviewId: 'review-tok-1' }, () => true);
    expect(retireRes.status).toBe(200);
    expect(retireRes.committed).toBe(true);
    expect(retireRes.body).toMatchObject({ ok: true, value: { id: 'imp-1', retirement: { id: 'review-tok-1', phase: 'completed' } } });
    expect(deps.broadcastSnapshotRefresh).toHaveBeenCalledTimes(1);

    // Strict keys on review and retire.
    expect(await host.reviewImportRetirement({ agentId: 'a', importId: 'i', destination: '/p', extra: 1 }, () => true)).toEqual({
      status: 400,
      body: { error: 'invalid_body' },
    });
    expect(await host.retireImport({ reviewId: '' }, () => true)).toEqual({
      status: 400,
      body: { error: 'invalid_body' },
    });

    // Pre-commit revocation returns 403; post-commit returns 409 committed.
    let preAllowed = true;
    const preDeps = makeDeps({
      retireImport: vi.fn(async (_id, hooks) => {
        preAllowed = false;
        try {
          hooks?.precondition?.();
        } catch {
          return { ok: false as const, reason: 'authorization_revoked', message: 'Revoked' };
        }
        return { ok: false as const, reason: 'unexpected', message: 'unexpected' };
      }),
    });
    expect(await createAnnexProjectParityHost(preDeps).retireImport({ reviewId: 'review-tok-1' }, () => preAllowed)).toEqual({
      status: 403,
      body: { error: 'authorization_revoked' },
    });
    expect(preDeps.broadcastSnapshotRefresh).not.toHaveBeenCalled();

    let postAllowed = true;
    const postDeps = makeDeps({
      retireImport: vi.fn(async (reviewId, hooks) => {
        hooks?.precondition?.();
        hooks?.onCommitted?.();
        postAllowed = false;
        return deps.retireImport(reviewId);
      }),
    });
    expect(await createAnnexProjectParityHost(postDeps).retireImport({ reviewId: 'review-tok-1' }, () => postAllowed)).toEqual({
      status: 409,
      body: { error: 'authorization_revoked_after_commit', committed: true },
      committed: true,
    });
    expect(postDeps.broadcastSnapshotRefresh).toHaveBeenCalledTimes(1);
  });
});

describe('annex-project-parity: every route', () => {
  type Host = ReturnType<typeof createAnnexProjectParityHost>;
  type Ask = (host: Host, authorized: () => boolean, id?: string) => Promise<{ status: number; body: unknown }>;
  type Route = [string, Array<keyof AnnexProjectParityDeps>, Ask];
  const REVOKED = { status: 403, body: { error: 'authorization_revoked' } };
  const MADE = { status: 409, body: { error: 'authorization_revoked_after_commit', committed: true }, committed: true };
  const refused = (status: number, error: string) => ({ status, body: { error } });
  const yes = () => true;
  const WRAPPER = { binary: 'run', separator: '--', orchestratorMap: { 'claude-code': { subcommand: 'claude' } } };
  const FIND = ['listProjects', 'assertAllowedPath'] as const;

  const PROJECT_READS: Route[] = [
    ['checkGit', [...FIND, 'isInsideGitRepo'], (h, ok, id = 'proj_a') => h.checkGit(id, ok)],
    ['listClubhouseFiles', [...FIND, 'listClubhouseFiles'], (h, ok, id = 'proj_a') => h.listClubhouseFiles(id, ok)],
  ];
  const READS: Route[] = [
    ...PROJECT_READS,
    ['readRepoKeys', ['listProjects', 'repoKeysFor'], (h, ok) => h.readRepoKeys(ok)],
    ['reviewImportRetirement', ['reviewImportRetirement'], (h, ok) => h.reviewImportRetirement({ agentId: 'a', importId: 'i', destination: '/d' }, ok)],
  ];
  /** The last thing each one asks is the change. */
  const PROJECT_CHANGES: Route[] = [
    ['gitInit', [...FIND, 'gitInit'], (h, ok, id = 'proj_a') => h.gitInit(id, {}, ok)],
    ['writeLaunchWrapper', [...FIND, 'writeLaunchWrapper'], (h, ok, id = 'proj_a') => h.writeLaunchWrapper(id, { wrapper: WRAPPER }, ok)],
    ['writeMcpCatalog', [...FIND, 'writeMcpCatalog'], (h, ok, id = 'proj_a') => h.writeMcpCatalog(id, { catalog: [] }, ok)],
    ['writeDefaultMcps', [...FIND, 'writeDefaultMcps'], (h, ok, id = 'proj_a') => h.writeDefaultMcps(id, { mcpIds: ['m'] }, ok)],
    ['resetProject', [...FIND, 'clubhouseDirExists', 'resetProject'], (h, ok, id = 'proj_b') => h.resetProject(id, { confirmName: 'Beta' }, ok)],
  ];
  const CHANGES: Route[] = [
    ...PROJECT_CHANGES,
    ['reorderProjects', ['reorderProjects'], (h, ok) => h.reorderProjects({ orderedIds: ['proj_b', 'proj_a'] }, ok)],
    ['applyProjectState', ['isProjectStateReady', 'applyProjectStateChange'], (h, ok) => h.applyProjectState({ op: { type: 'setIdleDays', days: 7 } }, ok)],
    ['applyProjectLinks', ['applyProjectLinks'], (h, ok) => h.applyProjectLinks({ op: { type: 'link', a: 'proj_a', b: 'proj_b' } }, ok)],
    ['retireImport', ['retireImport'], (h, ok) => h.retireImport({ reviewId: 'review-1' }, ok)],
  ];
  const ASIDE = new Set(['broadcastSnapshotRefresh', 'getProjectState']);

  /** A host that notes what it asks, and calls `during` once that has answered. */
  function traced(during: (count: number) => void = () => {}) {
    const asked: string[] = [];
    const deps = makeDeps();
    const noted = Object.fromEntries(Object.entries(deps).map(([name, service]) => [name, ASIDE.has(name) ? service : (...args: unknown[]) => {
      asked.push(name);
      const at = asked.length;
      const result: unknown = (service as (...a: unknown[]) => unknown)(...args);
      if (!(result instanceof Promise)) { during(at); return result; }
      return result.then((value: unknown) => { during(at); return value; });
    }])) as unknown as AnnexProjectParityDeps;
    return { asked, deps, host: createAnnexProjectParityHost(noted) };
  }

  it.each(READS)('%s stops at whichever access ends in, also when that fails', async (_name, services, ask) => {
    const { host, asked } = traced();
    expect((await ask(host, yes)).status).toBe(200);
    expect(asked).toEqual(services);
    for (let last = 0; last <= services.length; last++) {
      let still = last > 0;
      const leaving = traced((count) => { if (count === last) still = false; });
      expect(await ask(leaving.host, () => still)).toEqual(REVOKED);
      expect(leaving.asked).toEqual(services.slice(0, last));
      if (last === 0) continue;
      still = true;
      const failing = makeDeps({ [services[last - 1]]: vi.fn(async () => { still = false; throw new Error('/private/path'); }) });
      expect(await ask(createAnnexProjectParityHost(failing), () => still)).toEqual(REVOKED);
    }
  });

  it.each(CHANGES)('%s changes nothing once access has ended, and says so when it already has', async (name, services, ask) => {
    const paired = traced();
    expect(await ask(paired.host, yes)).toMatchObject({ status: 200, committed: true });
    expect(paired.asked).toEqual(services);
    expect(paired.deps.broadcastSnapshotRefresh).toHaveBeenCalledTimes(name === 'gitInit' ? 0 : 1);
    for (let last = 0; last <= services.length; last++) {
      let still = last > 0;
      const { host, asked, deps } = traced((count) => { if (count === last) still = false; });
      expect(await ask(host, () => still)).toEqual(last === services.length ? MADE : REVOKED);
      expect(asked).toEqual(services.slice(0, last));
      expect(deps.broadcastSnapshotRefresh).toHaveBeenCalledTimes(last === services.length && name !== 'gitInit' ? 1 : 0);
    }
  });

  it.each([...PROJECT_READS, ...PROJECT_CHANGES])('%s refuses a project it cannot read, does not have, or may not touch', async (_name, _services, ask) => {
    const { host, asked } = traced();
    for (const id of ['..%2Fetc', '%E0%A4%A', '', '..']) expect(await ask(host, yes, id)).toEqual(refused(400, 'invalid_id'));
    expect(asked).toEqual([]);
    expect(await ask(host, yes, 'proj_gone')).toEqual(refused(404, 'project_not_found'));
    expect(asked).toEqual(['listProjects']);
    const outside = makeDeps({ assertAllowedPath: vi.fn(async () => { throw new Error('/private/path'); }) });
    expect(await ask(createAnnexProjectParityHost(outside), yes)).toEqual(refused(403, 'path_not_allowed'));
  });

  it('refuses a body it cannot read before asking anything', async () => {
    const { host, asked } = traced();
    const long = 'x'.repeat(65_537);
    const many = (count: number, value: unknown) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`k${i}`, value]));
    const wrappers: unknown[] = [
      undefined, 'run', { ...WRAPPER, binary: '' }, { ...WRAPPER, binary: 'a\0' }, { ...WRAPPER, separator: long }, { ...WRAPPER, extra: 1 },
      { ...WRAPPER, orchestratorMap: [] }, { ...WRAPPER, orchestratorMap: many(101, { subcommand: '' }) }, { ...WRAPPER, orchestratorMap: { c: { subcommand: 'x', more: 1 } } },
      { ...WRAPPER, orchestratorMap: { constructor: { subcommand: 'x' } } }, { ...WRAPPER, orchestratorMap: { '': { subcommand: 'x' } } }, { ...WRAPPER, orchestratorMap: { ['k'.repeat(1025)]: { subcommand: 'x' } } },
      { ...WRAPPER, env: null }, { ...WRAPPER, env: { 'A=B': 'x' } }, { ...WRAPPER, env: { A: 1 } }, { ...WRAPPER, env: many(257, '') }, { ...WRAPPER, env: { ['k'.repeat(257)]: '' } }, { ...WRAPPER, env: JSON.parse('{"__proto__":"x"}') },
      { ...WRAPPER, refreshCommandId: 5 }, { ...WRAPPER, contributingPluginId: null }, { ...WRAPPER, env: many(5, 'x'.repeat(60_000)) },
    ];
    for (const wrapper of wrappers) expect(await host.writeLaunchWrapper('proj_a', { wrapper }, yes)).toEqual(refused(400, 'invalid_body'));
    const entry = { id: 'm', name: 'M', description: '' };
    for (const catalog of [undefined, {}, [{ ...entry, id: '' }], [entry, entry], [{ ...entry, extra: 1 }], Array.from({ length: 5 }, (_, i) => ({ ...entry, id: `m${i}`, description: 'x'.repeat(60_000) }))]) {
      expect(await host.writeMcpCatalog('proj_a', { catalog }, yes)).toEqual(refused(400, 'invalid_body'));
    }
    for (const mcpIds of [undefined, [''], [1], 'm', Array(300).fill('x'.repeat(1000))]) expect(await host.writeDefaultMcps('proj_a', { mcpIds }, yes)).toEqual(refused(400, 'invalid_body'));
    for (const confirmName of [undefined, '', 5, 'a\0', 'x'.repeat(257)]) expect(await host.resetProject('proj_a', { confirmName }, yes)).toEqual(refused(400, 'invalid_body'));
    for (const reviewId of [undefined, '', 5, 'x'.repeat(201)]) expect(await host.retireImport({ reviewId }, yes)).toEqual(refused(400, 'invalid_body'));
    expect(await host.reviewImportRetirement({ agentId: 'a', importId: 'i', destination: 'x'.repeat(4097) }, yes)).toEqual(refused(400, 'invalid_body'));
    expect(await host.reorderProjects({ orderedIds: Array(1001).fill('proj_a') }, yes)).toEqual(refused(400, 'invalid_body'));
    for (const op of [null, 'forget', {}, { type: 'constructor' }, { type: 'setIdleDays', days: 7, projectId: 'proj_a' }, { type: 'setIdleDays', days: 'x' }, { type: 'forget', projectIds: Array(1001).fill('proj_a') }]) {
      expect(await host.applyProjectState({ op }, yes)).toEqual(refused(400, 'invalid_body'));
    }
    for (const op of [null, {}, { type: 'toString', a: 'proj_a' }, { type: 'link', a: 'proj_a' }, { type: 'unlink', a: 'proj_a', b: 'proj_b' }]) expect(await host.applyProjectLinks({ op }, yes)).toEqual(refused(400, 'invalid_body'));
    const notEmpty: unknown[] = [null, [], { x: 1 }];
    for (const body of notEmpty) expect(await host.gitInit('proj_a', body, yes)).toEqual(refused(400, 'invalid_body'));
    for (const orderedIds of [['..'], ['a/b'], [1]]) expect(await host.reorderProjects({ orderedIds }, yes)).toEqual(refused(400, 'invalid_id'));
    for (const op of [{ type: 'markActivity', projectId: 'a/b', at: 1 }, { type: 'forget', projectIds: ['proj_a', '..'] }]) expect(await host.applyProjectState({ op }, yes)).toEqual(refused(400, 'invalid_id'));
    expect(asked).toEqual([]);
  });

  it('takes the longest wrapper names it allows, and saves the wrapper as it was sent', async () => {
    const deps = makeDeps();
    const wrapper = { ...WRAPPER, separator: '', orchestratorMap: { ['k'.repeat(1024)]: { subcommand: '' } }, env: { ['E'.repeat(256)]: '' }, refreshCommandId: 'r', contributingPluginId: 'p' };
    expect((await createAnnexProjectParityHost(deps).writeLaunchWrapper('proj_a', { wrapper }, yes)).status).toBe(200);
    expect(vi.mocked(deps.writeLaunchWrapper).mock.calls[0].slice(0, 2)).toEqual([PROJECT_A.path, wrapper]);
  });

  it('shows nothing and commits nothing when nothing changed', async () => {
    const deps = makeDeps({
      applyProjectStateChange: vi.fn(() => false),
      applyProjectLinks: vi.fn(async () => ({ view: { revision: 1, links: [], keptSeparate: [] }, committed: false })),
      gitInit: vi.fn(async () => false),
      clubhouseDirExists: vi.fn(async () => false),
    });
    const host = createAnnexProjectParityHost(deps);
    for (const name of ['applyProjectState', 'applyProjectLinks', 'gitInit', 'resetProject']) {
      const reply = await CHANGES.find(([route]) => route === name)![2](host, yes);
      expect(reply.status).toBe(200);
      expect(reply).not.toHaveProperty('committed');
    }
    expect(deps.broadcastSnapshotRefresh).not.toHaveBeenCalled();
    expect(deps.resetProject).not.toHaveBeenCalled();
  });

  it('says a reset did not work, and shows what is gone when it had begun', async () => {
    for (const begun of [false, true]) {
      const deps = makeDeps({ resetProject: vi.fn(async (_path, check, started) => { check?.(); if (begun) started?.(); throw new Error('EBUSY /private/path'); }) });
      expect(await createAnnexProjectParityHost(deps).resetProject('proj_b', { confirmName: 'Beta' }, yes)).toEqual({ status: 200, body: { ok: false } });
      expect(deps.broadcastSnapshotRefresh).toHaveBeenCalledTimes(begun ? 1 : 0);
    }
  });

  it.each([
    ['Project link pairing changed.', 403, 'authorization_revoked'],
    ['Annex identity is not ready for project links.', 409, 'project_links_not_ready'],
    ['That computer isn’t paired now.', 409, 'peer_not_paired'],
    ["That computer isn't paired now.", 409, 'peer_not_paired'],
    ['Too many project link records.', 409, 'project_links_limit_reached'],
    ['Only a paired controller can apply remote project links.', 403, 'peer_role_not_allowed'],
    ['Invalid project link change.', 400, 'invalid_body'],
    ['Invalid remote project reference.', 400, 'invalid_body'],
    ['A project cannot link to itself.', 400, 'invalid_body'],
  ])('answers the link failure "%s" with %i %s', async (message, status, code) => {
    const host = createAnnexProjectParityHost(makeDeps({ applyProjectLinks: vi.fn(async () => { throw new Error(message); }) }));
    expect(await host.applyProjectLinks({ op: { type: 'unlink', a: 'proj_a' } }, yes)).toEqual(refused(status, code));
  });

  it('throws on any other failure', async () => {
    const lost = vi.fn(async () => { throw new Error('EIO'); });
    const host = createAnnexProjectParityHost(makeDeps({ applyProjectLinks: lost, writeDefaultMcps: lost, listProjects: lost }));
    await expect(host.applyProjectLinks({ op: { type: 'unlink', a: 'proj_a' } }, yes)).rejects.toThrow('EIO');
    await expect(host.writeDefaultMcps('proj_a', { mcpIds: [] }, yes)).rejects.toThrow('EIO');
  });

  it('cuts projects, state and links to what the caller will read, in order', async () => {
    const names = (count: number, size: number) => Array.from({ length: count }, (_, i) => `${i}-${'é'.repeat(size)}`);
    const pinned = names(1100, 10);
    const state = { pinnedProjectIds: pinned, inactiveProjectIds: names(1100, 100), projectActivity: Object.fromEntries(names(1000, 140).map((id) => [id, 1])), idleDays: 3 };
    const view = { revision: 4, links: names(900, 200).map((id) => [id]), keptSeparate: names(400, 200), inactive: names(900, 200).map((id) => [id]) };
    const host = createAnnexProjectParityHost(makeDeps({
      getProjectState: vi.fn(() => state),
      applyProjectLinks: vi.fn(async () => ({ view, committed: true })),
      reorderProjects: vi.fn(async () => Array(1001).fill(PROJECT_B)),
    }));
    const body = async (ask: Promise<{ body: unknown }>) => (await ask).body as Record<string, never> & { truncated?: boolean };
    const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');

    const cutState = await body(host.applyProjectState({ op: { type: 'setIdleDays', days: 3 } }, yes));
    expect(cutState).toMatchObject({ truncated: true, state: { pinnedProjectIds: pinned.slice(0, 1000), idleDays: 3 } });
    expect(size(cutState.state)).toBeLessThanOrEqual(512 * 1024);
    expect(size(cutState.state)).toBeGreaterThan(500 * 1024);

    const cutLinks = await body(host.applyProjectLinks({ op: { type: 'unlink', a: 'proj_a' } }, yes));
    const { keptSeparate } = cutLinks.view as { keptSeparate: string[] };
    expect(keptSeparate.length).toBeGreaterThan(300);
    expect(cutLinks).toEqual({ truncated: true, view: { revision: 4, links: view.links, keptSeparate: view.keptSeparate.slice(0, keptSeparate.length), inactive: [] } });
    expect(size(cutLinks.view)).toBeLessThanOrEqual(512 * 1024);

    const cutProjects = await body(host.reorderProjects({ orderedIds: ['proj_b'] }, yes));
    expect(cutProjects.truncated).toBe(true);
    expect(cutProjects.projects).toHaveLength(1000);
  });

  it('takes at most 1000 of each list in the project state', async () => {
    const ids = Array.from({ length: 1001 }, (_, i) => `proj_${i}`);
    for (const [list, all] of [['inactiveProjectIds', ids], ['projectActivity', Object.fromEntries(ids.map((id) => [id, 1]))]] as const) {
      const state = { ...DEFAULT_PROJECT_STATE, pinnedProjectIds: ['x'.repeat(530_000)], [list]: all };
      const host = createAnnexProjectParityHost(makeDeps({ getProjectState: vi.fn(() => state) }));
      const { body } = await host.applyProjectState({ op: { type: 'setIdleDays', days: 3 } }, yes);
      const cut = (body as { state: Record<string, object> }).state;
      expect(cut.pinnedProjectIds).toEqual([]);
      expect(Object.keys(cut[list])).toHaveLength(1000);
    }
  });

  it('lists no file after the first one that does not fit', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-parity-cut-'));
    tempDirs.push(root);
    fs.mkdirSync(path.join(root, '.clubhouse', 'a'), { recursive: true });
    for (const name of ['a/much-longer-name.json', 'b']) fs.writeFileSync(path.join(root, '.clubhouse', ...name.split('/')), '');
    expect(await listClubhouseFilesConfined(root, { maxBytes: 20 })).toEqual({ files: ['a/'], truncated: true });
  });

  it('answers with the names of the wrapper\'s variables in order', async () => {
    const { body } = await createAnnexProjectParityHost(makeDeps()).writeLaunchWrapper('proj_a', { wrapper: { ...WRAPPER, env: { B: 'secret', A: 'secret' } } }, yes);
    expect(body).toEqual({ ok: true, configured: true, binary: 'run', separator: '--', envNames: ['A', 'B'], hasEnv: true });
  });

  it('refuses an import answer too large to send, and stops a retirement whose access has ended', async () => {
    const large = { ok: false as const, reason: 'x'.repeat(140_000), message: '' };
    const host = createAnnexProjectParityHost(makeDeps({ reviewImportRetirement: vi.fn(async () => large) as never }));
    expect(await host.reviewImportRetirement({ agentId: 'a', importId: 'i', destination: '/d' }, yes)).toEqual(refused(500, 'response_too_large'));
    let still = true;
    const retired = vi.fn();
    const leaving = createAnnexProjectParityHost(makeDeps({ retireImport: vi.fn(async (_id, hooks) => { still = false; hooks?.precondition?.(); retired(); return large; }) as never }));
    expect(await leaving.retireImport({ reviewId: 'review-1' }, () => still)).toEqual(REVOKED);
    expect(retired).not.toHaveBeenCalled();
  });

  it('leaves names that are traps out of the repository keys', async () => {
    const host = createAnnexProjectParityHost(makeDeps({ repoKeysFor: vi.fn(async () => JSON.parse('{"__proto__":"x","proj_a":"k","constructor":"y"}')) }));
    expect(await host.readRepoKeys(yes)).toEqual({ status: 200, body: { repoKeys: { proj_a: 'k' } } });
  });
});
