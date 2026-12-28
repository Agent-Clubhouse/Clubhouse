import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { workspace as fixtures } from '../../../specs/fixtures/projects-and-links.json';
import { addProject, list, remove, update } from '../services/project-store';
import { ImportStore } from '../services/project-import/store';
import { parseRemoteIdentity } from '../services/project-import/git';

let root: string;
vi.mock('../services/base-dir', () => ({ getBaseDirPath: () => join(root, 'app') }));
vi.mock('../services/log-service', () => ({ appLog: vi.fn() }));
vi.mock('../services/project-import/change-signal', () => ({ markImportsChanged: vi.fn() }));

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'clubhouse-workspace-spec-')));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it('binds each workspace fixture to a scenario in the feature', () => {
  const feature = readFileSync(new URL('../../../specs/projects-workspace.feature', import.meta.url), 'utf8');
  const titles = [...feature.matchAll(/^ {2}Scenario: (.+)$/gm)].map((match) => match[1]);
  for (const { scenario } of Object.values(fixtures)) expect(titles.filter((title) => title === scenario)).toHaveLength(1);
});

it(fixtures.alias.scenario, async () => {
  const { folder, alias, expectedCount } = fixtures.alias;
  const directory = join(root, folder);
  const link = join(root, alias);
  await mkdir(directory);
  await symlink(directory, link, 'junction');

  const opened = await addProject(directory);
  expect(opened.created).toBe(true);
  expect(await addProject(link)).toEqual({ project: opened.project, created: false });
  const projects = await list();
  expect(projects).toHaveLength(expectedCount);
  expect(projects[0]).toEqual(opened.project);
});

it(fixtures.reopen.scenario, async () => {
  const { folder, file, contents, settings } = fixtures.reopen;
  const directory = join(root, folder);
  const work = join(directory, file);
  await mkdir(directory);
  await writeFile(work, contents);
  const { project } = await addProject(directory);
  await update(project.id, settings);

  await remove(project.id);
  expect(await list()).toEqual([]);
  expect(await readFile(work, 'utf8')).toBe(contents);

  const reopened = await addProject(directory);
  expect(reopened.project).toMatchObject(settings);
  expect(await list()).toEqual([reopened.project]);
  expect(await readFile(work, 'utf8')).toBe(contents);
});

it(fixtures.importReview.scenario, async () => {
  const { url, folder, branch, commit, expectedStatus } = fixtures.importReview;
  const destination = join(root, folder);
  const register = vi.fn(async () => { throw new Error('Import registered before approval'); });
  const run = vi.fn<() => Promise<string>>();
  const refs = `ref: refs/heads/${branch}\tHEAD\n${commit}\tHEAD\n${commit}\trefs/heads/${branch}\n`;
  const { ProjectImportService } = await import('../services/project-import/service');
  const service = new ProjectImportService({
    store: new ImportStore(join(root, 'imports.json')),
    git: { remote: async (source, requested) => parseRemoteIdentity(source, refs, requested), run },
    listProjects: async () => [],
    register,
  });
  const result = await service.preview('dispatcher', { url, destination });
  expect(result.status).toBe('ready');
  if (result.status !== 'ready') throw new Error('Expected an import review');
  expect(result.plan).toMatchObject({ destination, branch, commit });
  await expect(readFile(destination)).rejects.toMatchObject({ code: 'ENOENT' });

  const ask = vi.fn(async () => ({ kind: 'asked' as const, text: 'Needs you' }));
  expect(await service.start('dispatcher', result.plan.id, destination, ask)).toMatchObject({ status: expectedStatus });
  expect(ask).toHaveBeenCalledWith(result.plan);
  expect(run).not.toHaveBeenCalled();
  expect(register).not.toHaveBeenCalled();
  await expect(readFile(destination)).rejects.toMatchObject({ code: 'ENOENT' });
});
