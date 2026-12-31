import { beforeEach, expect, it, vi } from 'vitest';
import * as path from 'path';
import * as os from 'os';
import { pathToFileURL } from 'url';
type FixtureProject = { id: string; path: string; name: string };
const f = vi.hoisted(() => ({
  peer: { epoch: 1 } as { epoch: number } | undefined,
  projects: [] as FixtureProject[],
  registrations: new Map(),
  fileUrlsUseWindows: undefined as boolean | undefined,
  snapshot: { projects: [] as FixtureProject[], agents: {} as Record<string, unknown[]> },
}));
vi.mock('url', async (original) => {
  const actual = await original<typeof import('url')>();
  return {
    ...actual,
    fileURLToPath: (value: string | URL, options?: Parameters<typeof actual.fileURLToPath>[1]) =>
      actual.fileURLToPath(value, f.fileUrlsUseWindows === undefined ? options : { ...options, windows: f.fileUrlsUseWindows }),
  };
});
vi.mock('fs/promises', () => ({
  stat: vi.fn(async () => ({ isFile: () => true })),
  realpath: vi.fn(async (value: string) => value),
}));
vi.mock('./agent-runtime/registry', () => ({ getAgentRuntime: () => undefined }));
vi.mock('./agent-runtime/chat-files', async (original) => {
  const { chatLinkPathCandidates } = await original<typeof import('./agent-runtime/chat-files')>();
  return { chatLinkPathCandidates, resolveChatFile: vi.fn(async (_agent: string, file: string) => file) };
});
vi.mock('./project-store', () => ({ list: vi.fn(async () => f.projects) }));
vi.mock('./agent-registry', () => ({ agentRegistry: { getAllRegistrations: () => f.registrations } }));
vi.mock('./annex-peers', () => ({ getPeer: vi.fn(() => f.peer), trustOf: (peer: unknown) => peer }));
vi.mock('./annex-client', () => ({ getSatellite: () => ({ alias: 'Mini', snapshot: f.snapshot }) }));
vi.mock('./html-preview-permissions', async () => {
  const crypto = await import('crypto');
  return {
    htmlScopeHash: (values: string[]) => crypto.createHash('sha256').update(JSON.stringify(values)).digest('hex'),
  };
});
import { resolveHtmlPreviewScope } from './html-preview-identity';
import { chatLinkPathCandidates, resolveChatFile } from './agent-runtime/chat-files';
beforeEach(() => {
  f.peer = { epoch: 1 };
  f.projects = [];
  f.registrations.clear();
  f.fileUrlsUseWindows = undefined;
  f.snapshot = {
    projects: [{ id: 'project', path: '/remote/project', name: 'Remote project' }],
    agents: { project: [{ id: 'agent' }] },
  };
});
it('binds local files to canonical file and owning project identities without persisting paths', async () => {
  const root = path.resolve('/project');
  f.projects = [{ id: 'p', path: root, name: 'Project' }];
  const first = await resolveHtmlPreviewScope({ path: 'report.html', root });
  const same = await resolveHtmlPreviewScope({ path: path.join(root, 'report.html') });
  const sibling = await resolveHtmlPreviewScope({ path: path.join(root, 'other.html') });
  expect(first).toEqual(same);
  expect(first.localFile).toBe(path.join(root, 'report.html'));
  expect(first.fileKey).toMatch(/^[a-f0-9]{64}$/);
  expect(first.projectKey).toBe(sibling.projectKey);
  expect(first.fileKey).not.toBe(sibling.fileKey);
  expect(await resolveHtmlPreviewScope({ path: path.resolve('/project-sibling/report.html') })).not.toHaveProperty(
    'projectKey',
    first.projectKey,
  );
});
it('preserves permission identity for agent paths without deriving a local companion capability', async () => {
  const target = { path: path.resolve('/project/report.html') };
  const local = await resolveHtmlPreviewScope(target);
  const agent = await resolveHtmlPreviewScope({ ...target, agentId: 'agent' });
  expect(agent.fileKey).toBe(local.fileKey);
  expect(agent).not.toHaveProperty('localFile');
});
it('keeps a raw metadata symlink snapshot-only even when its resolved file is in an ordinary folder', async () => {
  const fs = await vi.importActual<typeof import('fs/promises')>('fs/promises');
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'html-preview-selection-'));
  try {
    const ordinary = path.join(scratch, 'report');
    const metadata = path.join(scratch, 'project', '.clubhouse');
    await fs.mkdir(ordinary);
    await fs.mkdir(metadata, { recursive: true });
    const file = path.join(ordinary, 'index.html');
    await fs.writeFile(file, 'report');
    await fs.symlink(ordinary, path.join(metadata, 'alias'), 'junction');
    const selected = path.join(metadata, 'alias', 'index.html');
    const canonical = await fs.realpath(selected);
    const url = pathToFileURL(selected).href.replace('/.clubhouse/', '/%2Eclubhouse/');
    const ordinaryScope = await resolveHtmlPreviewScope({ path: canonical });
    expect(ordinaryScope.localFile).toBe(canonical);
    vi.mocked(resolveChatFile).mockImplementationOnce((_agent, candidate) => fs.realpath(candidate));
    const rawScope = await resolveHtmlPreviewScope({ path: selected });
    expect(rawScope.fileKey).toBe(ordinaryScope.fileKey);
    expect(rawScope).not.toHaveProperty('localFile');
    for (const selectedPath of [url, '%2Eclubhouse/alias/index.html#bad%zz', encodeURIComponent(url)]) {
      const scope = await resolveHtmlPreviewScope({ path: canonical, selectedPath });
      expect(scope.fileKey).toBe(ordinaryScope.fileKey);
      expect(scope).not.toHaveProperty('localFile');
    }
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
});

it('denies companions when a regular-looking selection resolves into metadata', async () => {
  vi.mocked(resolveChatFile).mockResolvedValueOnce(path.resolve('/project/.clubhouse-dev/private/index.html'));
  expect(await resolveHtmlPreviewScope({ path: path.resolve('/documents/report.html') })).not.toHaveProperty('localFile');
});
it.each([false, true])('detects encoded file URL metadata with Windows path conversion set to %s', async (windows) => {
  f.fileUrlsUseWindows = windows;
  const file = path.resolve('/ordinary/index.html');
  expect((await resolveHtmlPreviewScope({ path: file })).localFile).toBe(file);
  for (const pathname of ['/selected/%2Eclubhouse-dev/index.html', '/C:/selected/%2Eclubhouse-dev/index.html']) {
    const selectedPath = encodeURIComponent('file://' + pathname);
    const candidate = [...chatLinkPathCandidates(selectedPath)].find(({ candidate }) => candidate.startsWith('file:'));
    expect(candidate?.cleaned === '').toBe(windows && pathname.startsWith('/selected/'));
    expect(await resolveHtmlPreviewScope({ path: file, selectedPath })).not.toHaveProperty('localFile');
  }
});
it('does not admit companion roots outside the file viewer’s supplied root', async () => {
  const root = path.resolve('/project');
  const scope = await resolveHtmlPreviewScope({ path: '../another/report.html', root });
  expect(scope).not.toHaveProperty('localFile');
});
it('supplies registered metadata paths even for a local file outside every registered project', async () => {
  const project = path.resolve('/project');
  f.projects = [{ id: 'project', path: project, name: 'Project' }];
  const scope = await resolveHtmlPreviewScope({ path: path.resolve('/elsewhere/index.html') });
  expect(scope.projectMetadataDirectories).toEqual([
    path.join(project, '.clubhouse'),
    path.join(project, '.clubhouse', 'plugin-data'),
    path.join(project, '.clubhouse', 'plugin-data-local'),
    path.join(project, '.clubhouse-dev'),
  ]);
});
it('keeps external worktree file identities distinct while retaining the owning project scope', async () => {
  const root = path.resolve('/project'),
    checkout = path.resolve('/checkout');
  f.projects = [{ id: 'p', path: root, name: 'Project' }];
  f.registrations.set('agent', { projectPath: root, cwd: checkout });
  const main = await resolveHtmlPreviewScope({ path: 'a.html', root }),
    other = await resolveHtmlPreviewScope({ path: 'a.html', root: checkout });
  expect(main.projectKey).toBe(other.projectKey);
  expect(main.fileKey).not.toBe(other.fileKey);
});
it('binds remote choices to host trust, project and remote path, never receiving-computer filesystem resolution', async () => {
  const first = await resolveHtmlPreviewScope({ projectId: 'remote||mini||project', path: 'report.html' });
  expect(vi.mocked(resolveChatFile)).not.toHaveBeenCalled();
  expect(first.fileKey).toMatch(/^[a-f0-9]{64}$/);
  expect(first).not.toHaveProperty('localFile');
  const agent = await resolveHtmlPreviewScope({ agentId: 'remote||mini||agent', path: 'report.html' });
  expect(first).toEqual(agent);
  const otherHost = await resolveHtmlPreviewScope({ projectId: 'remote||other||project', path: 'report.html' });
  expect(first.fileKey).not.toBe(otherHost.fileKey);
  f.peer = { epoch: 2 };
  const rePair = await resolveHtmlPreviewScope({ projectId: 'remote||mini||project', path: 'report.html' });
  expect(rePair.projectKey).not.toBe(first.projectKey);
});
it('fails closed for unknown or malformed remote identities and unvalidated snapshots', async () => {
  f.peer = undefined;
  expect(await resolveHtmlPreviewScope({ projectId: 'remote||missing||project', path: 'report.html' })).toEqual({
    fileLabel: 'report.html',
  });
  expect(await resolveHtmlPreviewScope({ projectId: 'remote||malformed', path: 'report.html' })).toEqual({
    fileLabel: 'report.html',
  });
  expect(resolveChatFile).not.toHaveBeenCalled();
});
