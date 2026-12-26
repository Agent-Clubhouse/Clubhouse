import * as path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as paths from './group-project-paths';

const app = vi.hoisted(() => ({ isPackaged: false, getPath: vi.fn<(name: string) => string>() }));
vi.mock('electron', () => ({ app }));

const home = path.join('test profiles', 'Alice');
const projectId = 'Board_2-A';
const invalidId = /^Invalid group project id\.$/;

const sharedFiles = [
  ['registry.json', paths.registryPath],
  ['tombstones.json', paths.tombstonesPath],
  ['network-outbox.json', paths.networkOutboxPath],
  ['network-accepted-tools.json', paths.networkAcceptedPath],
  ['replica-tombstones.json', paths.replicaTombstonesPath],
  ['network-applied.json', paths.networkAppliedPath],
  ['network-kept-tools.json', paths.networkKeptToolsPath],
  ['network-refusals.json', paths.networkRefusalsPath],
  ['network-operations.json', paths.networkOperationsPath],
  ['network-create-answers.json', paths.networkCreateAnswersPath],
  ['network-create-requests.json', paths.networkCreateRequestsPath],
] as const;

const projectFiles = [
  ['bulletin.json', paths.bulletinPath],
  ['membership.json', paths.membershipPath],
  ['host.json', paths.hostStatePath],
  ['replica.json', paths.replicaStatePath],
  ['roster.json', paths.rosterCachePath],
] as const;

beforeEach(() => {
  app.isPackaged = false;
  app.getPath.mockReturnValue(home);
});

describe.each([
  { mode: 'packaged', packaged: true, folder: '.clubhouse' },
  { mode: 'development', packaged: false, folder: '.clubhouse-dev' },
])('$mode group projects', ({ packaged, folder }) => {
  const root = path.join(home, folder, 'group-projects');

  beforeEach(() => { app.isPackaged = packaged; });

  it('uses the Electron home directory', () => {
    expect(paths.groupProjectsDir()).toBe(root);
    expect(app.getPath).toHaveBeenCalledWith('home');
    expect(paths.groupProjectDir(projectId)).toBe(path.join(root, projectId));
  });

  it.each(sharedFiles)('stores %s directly under the shared root', (file, locate) => {
    expect(locate()).toBe(path.join(root, file));
  });

  it.each(projectFiles)('stores %s in the case-preserving project directory', (file, locate) => {
    expect(locate(projectId)).toBe(path.join(root, projectId, file));
  });
});

describe('group project directory names', () => {
  it('accepts one to 128 ASCII letters, digits, underscores and hyphens', () => {
    for (const id of ['0', '_', '-', projectId, 'Z'.repeat(128)]) {
      expect(() => paths.assertGroupProjectId(id)).not.toThrow();
      expect(paths.groupProjectDir(id)).toBe(path.join(home, '.clubhouse-dev', 'group-projects', id));
    }
  });

  it('rejects empty, overlong and unsafe names before resolving a directory', () => {
    for (const id of ['', 'x'.repeat(129), '.', '..', 'a.b', 'a/b', 'a\\b', 'a b', ' a', 'a\n', 'a\0b', 'é']) {
      expect(() => paths.assertGroupProjectId(id), JSON.stringify(id)).toThrow(invalidId);
      expect(() => paths.groupProjectDir(id), JSON.stringify(id)).toThrow(invalidId);
    }
    expect(app.getPath).not.toHaveBeenCalled();
  });

  it.each(projectFiles)('rejects traversal when resolving %s', (_file, locate) => {
    expect(() => locate('../other')).toThrow(invalidId);
    expect(() => locate('..\\other')).toThrow(invalidId);
  });
});
