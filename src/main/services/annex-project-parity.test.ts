import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '../../shared/types';
import { DEFAULT_PROJECT_STATE } from '../../shared/project-state';
import {
  createAnnexProjectParityHost,
  listClubhouseFilesConfined,
  type AnnexProjectParityDeps,
} from './annex-project-parity';

const PROJECT_A: Project = { id: 'proj_a', name: 'Alpha', path: '/test/alpha' };
const PROJECT_B: Project = { id: 'proj_b', name: 'Beta', path: '/test/beta' };

function makeDeps(overrides: Partial<AnnexProjectParityDeps> = {}): AnnexProjectParityDeps {
  return {
    listProjects: vi.fn(async () => [PROJECT_A, PROJECT_B]),
    reorderProjects: vi.fn(async (orderedIds: string[]) =>
      orderedIds.map((id) => [PROJECT_A, PROJECT_B].find((p) => p.id === id)!).filter(Boolean),
    ),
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

  it('checks git status and runs git init for registered projects while confining paths and rejecting malformed ids', async () => {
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
    });
    expect(deps.gitInit).toHaveBeenCalledWith(PROJECT_A.path);

    expect(await host.checkGit('../etc', () => true)).toEqual({ status: 400, body: { error: 'invalid_id' } });
    expect(await host.gitInit('proj_a', { extra: true }, () => true)).toEqual({ status: 400, body: { error: 'invalid_body' } });
    expect(await host.gitInit('missing', {}, () => true)).toEqual({ status: 404, body: { error: 'project_not_found' } });
  });

  it('reorders projects with validated ids and refreshes snapshots', async () => {
    const deps = makeDeps();
    const host = createAnnexProjectParityHost(deps);

    const res = await host.reorderProjects({ orderedIds: ['proj_b', 'proj_a'] }, () => true);
    expect(res).toEqual({ status: 200, body: { projects: [PROJECT_B, PROJECT_A] } });
    expect(deps.reorderProjects).toHaveBeenCalledWith(['proj_b', 'proj_a']);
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

    const files = await listClubhouseFilesConfined(root);
    expect(files).toContain('agents.json');
    expect(files).toContain('agents/');
    expect(files).toContain('agents/a1.json');
    expect(files.some((entry) => entry.includes('secret.txt'))).toBe(false);

    const host = createAnnexProjectParityHost(makeDeps({
      listProjects: vi.fn(async () => [{ id: 'proj_a', name: 'Alpha', path: root }]),
      listClubhouseFiles: listClubhouseFilesConfined,
    }));
    const res = await host.listClubhouseFiles('proj_a', () => true);
    expect(res.status).toBe(200);
    expect((res.body as { files: string[] }).files).toContain('agents.json');
  });

  it('applies all project state ops through parseProjectStateOp and respects readiness', async () => {
    const deps = makeDeps();
    const host = createAnnexProjectParityHost(deps);

    const res = await host.applyProjectState(
      { clientId: 'win-1', seq: 3, op: { type: 'setIdleDays', days: 14 } },
      () => true,
    );
    expect(res).toEqual({
      status: 200,
      body: { state: { ...DEFAULT_PROJECT_STATE, idleDays: 14 } },
    });
    expect(deps.applyProjectStateChange).toHaveBeenCalledWith(
      { type: 'setIdleDays', days: 14 },
      { clientId: 'win-1', seq: 3 },
    );
    expect(deps.broadcastSnapshotRefresh).toHaveBeenCalledTimes(1);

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
});
