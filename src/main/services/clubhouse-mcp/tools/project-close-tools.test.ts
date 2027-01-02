import { removeTestTempDirSync } from '../../../../../test/temp-dir';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
const execSpy = vi.hoisted(() => ({ calls: [] as Array<{ file: string; args: readonly string[]; options: Record<string, unknown> | undefined }> }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  const custom = (actual.execFile as unknown as Record<symbol, (...args: unknown[]) => unknown>)[promisify.custom];
  const wrapped = ((file: string, args: readonly string[], options: Record<string, unknown>, ...rest: unknown[]) => {
    execSpy.calls.push({ file, args, options });
    return (actual.execFile as (...a: unknown[]) => unknown)(file, args, options, ...rest);
  }) as typeof actual.execFile;
  (wrapped as unknown as Record<symbol, unknown>)[promisify.custom] = (file: string, args: readonly string[], options?: Record<string, unknown>) => {
    execSpy.calls.push({ file, args, options });
    return custom(file, args, options);
  };
  return { ...actual, execFile: wrapped };
});
const tmp = vi.hoisted(() => {
  const fs = require('node:fs');
  const root = fs.realpathSync.native(fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'close-project-')));
  return { root, base: require('node:path').join(root, 'home') };
});
const state = vi.hoisted(() => ({ approved: false, agents: [] as { id: string; name: string; worktreePath?: string }[], running: new Map(), tools: new Map<string, { handler: (id: string, args: Record<string, unknown>) => Promise<any>; options: any }>(), describe: undefined as undefined | ((args: Record<string, unknown>) => Promise<string>) }));
vi.mock('../tool-registry', () => ({ approvedClosePreview: () => state.approved, registerGlobalTool: (name: string, _def: unknown, handler: any, options: any) => state.tools.set(name, { handler, options }) }));
vi.mock('../ask-first', () => ({ describeCallsForAsk: (_name: string, fn: any) => { state.describe = fn; } }));
vi.mock('../../base-dir', () => ({ getBaseDirPath: () => tmp.base }));
vi.mock('../../agent-config', () => ({ initializeDurableProjects: vi.fn(), isSameProject: async (a: string, b: string) => require('node:fs').realpathSync(a) === require('node:fs').realpathSync(b), listDurable: async (projectPath: string) => JSON.parse(require('node:fs').readFileSync(require('node:path').join(projectPath, '.clubhouse', 'agents.json'), 'utf8')) }));
vi.mock('../../agent-registry', () => ({ agentRegistry: { getAllRegistrations: () => state.running } }));
vi.mock('../../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../../sound-service', () => ({ getSettings: () => ({}), saveSettings: vi.fn() }));
import * as store from '../../project-store';
import { closePolicy, closeRefusesAwake, closeRefusesRisk, previewCloseProject, registerProjectCloseTools } from './project-close-tools';
const call = async (projectId: string, force = false) => JSON.parse((await state.tools.get('close_project')!.handler('dispatcher', { projectId, force })).content[0].text);
const snapshot = (dir: string): unknown => Object.fromEntries(fs.readdirSync(dir).sort().map(name => { const target = path.join(dir, name); return [name, fs.lstatSync(target).isDirectory() ? snapshot(target) : fs.readFileSync(target).toString('base64')]; }));
let count = 0;
async function fixture(gitRepo = false) {
  const dir = path.join(tmp.root, `project-${++count}`); fs.mkdirSync(path.join(dir, '.clubhouse'), { recursive: true });
  state.agents = [{ id: 'sleeping', name: 'Sleeping' }];
  fs.writeFileSync(path.join(dir, '.clubhouse', 'agents.json'), JSON.stringify(state.agents));
  if (gitRepo) { const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' }); git('init'); git('config', 'core.autocrlf', 'false'); git('add', '.'); git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'fixture'); }
  state.agents = [{ id: 'sleeping', name: 'Sleeping' }];
  return store.add(dir);
}
beforeEach(() => { execSpy.calls.length = 0; state.approved = false; state.running.clear(); registerProjectCloseTools(); });
afterEach(() => { vi.unstubAllEnvs(); });
afterAll(() => removeTestTempDirSync(tmp.root));
it('centralizes the decided keep/refuse/force policies', () => {
  expect(closePolicy).toEqual({ agents: 'keep', workAtRisk: 'refuse_unless_forced', awake: 'refuse' });
  expect(closeRefusesAwake([{ state: 'running' }])).toBe(true);
  expect(closeRefusesRisk(true, false)).toBe(true);
  expect(closeRefusesRisk(true, true)).toBe(false);
});
it('registers read and remove grants for the project', () => {
  expect(state.tools.get('close_project')!.options.grant.actions).toEqual(['project.remove']);
  expect(state.tools.get('preview_close_project')!.options.grant.actions).toEqual(['project.read']);
});
it('preview and close preserve folder bytes, agents and settings through re-add', async () => {
  const project = await fixture();
  await store.saveCroppedIcon(project.id, `data:image/png;base64,${Buffer.from('fixture-icon').toString('base64')}`);
  await store.update(project.id, { displayName: 'Keep me', color: '#123456' });
  const before = snapshot(project.path);
  expect((await previewCloseProject(project.id)).agents[0].state).toBe('sleeping');
  expect(snapshot(project.path)).toEqual(before);
  expect((await call(project.id)).status).toBe('closed');
  expect(snapshot(project.path)).toEqual(before);
  const restored = await store.add(project.path);
  expect(restored.icon).toBeTruthy();
  expect(await store.readIconData(restored.icon!)).toContain(Buffer.from('fixture-icon').toString('base64'));
  expect(restored.displayName).toBe('Keep me'); expect(restored.color).toBe('#123456');
  expect((await previewCloseProject(restored.id)).agents).toHaveLength(1);
});
it('leaves deleted helpers out of the preview', async () => {
  const project = await fixture();
  fs.writeFileSync(path.join(project.path, '.clubhouse', 'agents.json'), JSON.stringify([...state.agents, { id: 'gone', name: 'Gone', disposedAt: '2026-12-20T00:00:00.000Z' }]));
  expect((await previewCloseProject(project.id)).agents.map(a => a.id)).toEqual(['sleeping']);
});
it('refuses running agents even with force', async () => {
  const project = await fixture(); state.running.set('sleeping', { projectPath: project.path });
  expect(await call(project.id, true)).toMatchObject({ reason: 'agents_awake', awakeAgents: [{ id: 'sleeping', name: 'Sleeping' }], offer: { tool: 'sleep_agent', via: 'call_wire_tool' } });
  expect(state.running.has('sleeping')).toBe(true);
});
it('reports unpushed commits and dirty files; force needs reviewed human approval', async () => {
  const project = await fixture(true);
  execFileSync('git', ['-C', project.path, 'remote', 'add', 'fixture', path.join(tmp.root, 'remote.git')]);
  const tree = path.join(tmp.root, 'linked-tree');
  execFileSync('git', ['-C', project.path, 'worktree', 'add', '-b', 'linked', tree], { stdio: 'ignore' });
  const treeBefore = snapshot(tree);
  fs.writeFileSync(path.join(project.path, 'dirty'), 'work');
  const before = snapshot(project.path); const preview = await previewCloseProject(project.id);
  expect(preview.worktrees.some(w => path.resolve(w.path) === fs.realpathSync.native(tree))).toBe(true);
  expect(preview.worktrees[0].hasRemote).toBe(true); expect(preview.worktrees[0].unpushedCommits).toContain('fixture');
  expect(preview.worktrees[0].uncommittedFiles).toContain('dirty');
  expect(await state.describe!({ projectId: project.id, force: true })).toContain('WARNING');
  expect((await call(project.id)).reason).toBe('work_at_risk');
  expect((await call(project.id, true)).reason).toBe('work_at_risk');
  state.approved = true; expect((await call(project.id, true)).status).toBe('closed');
  expect(snapshot(project.path)).toEqual(before);
  expect(snapshot(tree)).toEqual(treeBefore);
});

it('recognizes awake agents registered through another folder spelling', async () => {
  const project = await fixture();
  const alias = path.join(tmp.root, 'project-alias');
  fs.symlinkSync(project.path, alias, process.platform === 'win32' ? 'junction' : 'dir');
  state.running.set('sleeping', { projectPath: alias });
  expect((await call(project.id)).reason).toBe('agents_awake');
});

it('allows closing old clean history without a remote', async () => {
  const project = await fixture(true);
  const initial = execFileSync('git', ['-C', project.path, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const commits = Array.from({ length: 301 }, (_, i) => `commit refs/heads/history\ncommitter Test <test@example.invalid> ${1700000000 + i} +0000\ndata 7\nfixture\n${i === 0 ? `from ${initial}\n` : ''}\n`).join('');
  execFileSync('git', ['-C', project.path, 'fast-import', '--quiet'], { input: commits, stdio: ['pipe', 'ignore', 'pipe'] });
  execFileSync('git', ['-C', project.path, 'symbolic-ref', 'HEAD', 'refs/heads/history']);
  expect(Number(execFileSync('git', ['-C', project.path, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim())).toBeGreaterThan(300);
  const preview = await previewCloseProject(project.id);
  expect(preview.worktrees[0]).toMatchObject({ hasRemote: false, unpushedCommits: '', uncommittedFiles: '' });
  expect((await call(project.id)).status).toBe('closed');
});

it('deduplicates canonical worktree paths across saved aliases and Git output', async () => {
  const project = await fixture(true);
  const alias = path.join(tmp.root, 'saved-worktree-alias');
  fs.symlinkSync(project.path, alias, process.platform === 'win32' ? 'junction' : 'dir');
  fs.writeFileSync(path.join(project.path, '.clubhouse', 'agents.json'), JSON.stringify([{ id: 'sleeping', name: 'Sleeping', worktreePath: alias }]));
  const preview = await previewCloseProject(project.id);
  expect(preview.worktrees).toHaveLength(1);
  expect(preview.worktrees[0].path).toBe(fs.realpathSync.native(project.path));
});

it('passes C locale, GIT_TERMINAL_PROMPT=0, and windowsHide: true on git subprocesses', async () => {
  vi.stubEnv('LC_ALL', 'fr_FR.UTF-8');
  vi.stubEnv('LANGUAGE', 'fr');
  vi.stubEnv('GIT_TERMINAL_PROMPT', '1');
  const project = await fixture(false);
  execSpy.calls.length = 0;
  const preview = await previewCloseProject(project.id);
  expect(preview.worktrees).toHaveLength(1);
  expect(preview.worktrees[0]).toMatchObject({ hasRemote: false, uncommittedFiles: '', unpushedCommits: '' });
  expect(preview.worktrees[0].inspectionError).toBeUndefined();
  expect(execSpy.calls.length).toBeGreaterThan(0);
  for (const call of execSpy.calls) {
    expect(call.file).toBe('git');
    expect(call.options).toMatchObject({
      timeout: 15000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
      env: expect.objectContaining({
        LC_ALL: 'C',
        LANGUAGE: 'C',
        GIT_TERMINAL_PROMPT: '0',
      }),
    });
  }
});
