import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '../../shared/types';
import { DEFAULT_PROJECT_STATE } from '../../shared/project-state';
import {
  createAnnexProjectParityHost,
  listClubhouseFilesConfined,
  MAX_CLUBHOUSE_FILES_BYTES,
  MAX_REPO_KEYS_BYTES,
  type AnnexProjectParityDeps,
} from './annex-project-parity';
import * as projectStateStore from './project-state-store';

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
    listClubhouseFiles: vi.fn(async () => ['agents.json', 'agents/', 'agents/a1.json']),
    isProjectStateReady: vi.fn(() => true),
    applyProjectStateChange: vi.fn(() => true),
    getProjectState: vi.fn(() => ({ ...DEFAULT_PROJECT_STATE, idleDays: 14 })),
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

  it('caps oversized repoKeys and clubhouse-files replies by UTF-8 bytes and reports truncated', async () => {
    const bigRepoKeys: Record<string, string> = {};
    for (let i = 0; i < 600; i++) {
      bigRepoKeys[`proj_${i}`] = `github.com/org/${'r'.repeat(600)}_${i}`;
    }
    const bigFiles = Array.from({ length: 1200 }, (_, i) => `nested/${'f'.repeat(600)}_${i}.json`);
    const host = createAnnexProjectParityHost(makeDeps({
      repoKeysFor: vi.fn(async () => bigRepoKeys),
      listClubhouseFiles: vi.fn(async () => bigFiles),
    }));

    const repoReply = await host.readRepoKeys(() => true);
    expect(repoReply.status).toBe(200);
    expect((repoReply.body as { truncated?: boolean }).truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify((repoReply.body as { repoKeys: Record<string, string> }).repoKeys), 'utf8')).toBeLessThanOrEqual(MAX_REPO_KEYS_BYTES);

    const filesReply = await host.listClubhouseFiles('proj_a', () => true);
    expect(filesReply.status).toBe(200);
    expect((filesReply.body as { truncated?: boolean }).truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify((filesReply.body as { files: string[] }).files), 'utf8')).toBeLessThanOrEqual(MAX_CLUBHOUSE_FILES_BYTES);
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
});
