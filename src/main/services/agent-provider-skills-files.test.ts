/** Real disposable files/providers; original target/authority leases are modeled, never an app/runtime. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir(), isPackaged: false, on: vi.fn() } }));
vi.mock('./agent-instructions-target', () => ({ captureAgentInstructionsTarget: vi.fn(() => { throw new Error('Use the explicit modeled target lease'); }) }));
vi.mock('./agent-system', () => ({ isAgentRunning: vi.fn(() => false) }));
vi.mock('./agent-transition', () => ({ withAgentTransition: vi.fn((_id: string, run: () => unknown) => run()) }));
vi.mock('fs/promises', async original => { const real = await original<typeof import('fs/promises')>(); return { ...real, writeFile: vi.fn(real.writeFile), rename: vi.fn(real.rename) }; });
import { CodexCliProvider } from '../orchestrators/codex-cli-provider';
import { ClaudeCodeProvider } from '../orchestrators/claude-code-provider';
import { captureAgentProviderSkills, captureAgentProviderSkillFile, type ProviderSkillsFileDeps, PROVIDER_SKILL_TEXT_BYTES } from './agent-provider-skills-files';
import { createAnnexAgentProviderSkills } from './annex-agent-provider-skills-host';

const real = await vi.importActual<typeof import('fs/promises')>('fs/promises');
let root: string, folder: string, file: string, external: string, live: boolean, registered: boolean, running: boolean;
let deps: ProviderSkillsFileDeps;
beforeEach(async () => {
  root = await real.realpath(await real.mkdtemp(path.join(os.tmpdir(), 'provider-skills-')));
  external = root + '-external';
  folder = path.join(root, '.agents', 'skills'); file = path.join(folder, 'review', 'SKILL.md');
  await real.mkdir(path.dirname(file), { recursive: true }); await real.writeFile(file, '---\nname: Review\n---\nOriginal🙂');
  await real.mkdir(path.join(root, '.claude', 'skills', 'foreign'), { recursive: true });
  await real.writeFile(path.join(root, '.claude', 'skills', 'foreign', 'SKILL.md'), 'Other provider');
  live = registered = true; running = false;
  const current = () => { if (!registered) throw new Error('target_retired'); };
  deps = { capture: vi.fn(async () => ({ root, provider: new CodexCliProvider(), project: { id: 'project' }, agent: { id: 'selected' }, scope: 'agent-worktree', current, publicationCurrent: current, close: vi.fn(async () => {}) })) as unknown as ProviderSkillsFileDeps['capture'],
    running: vi.fn(() => running), transition: vi.fn(async (_id: string, run: () => Promise<unknown>) => run()) as ProviderSkillsFileDeps['transition'] };
  vi.mocked(fsp.writeFile).mockImplementation(real.writeFile); vi.mocked(fsp.rename).mockImplementation(real.rename); vi.clearAllMocks();
});
afterEach(async () => { await real.rm(root, { recursive: true, force: true }); await real.rm(external, { force: true }); });
const authorized = () => { if (!live) throw new Error('authorization_retired'); };
const capture = () => captureAgentProviderSkillFile('/registered-project', 'selected', 'review', authorized, deps);

it('uses the captured Codex conventions and returns disk names without loaded/used evidence or paths', async () => {
  const source = await captureAgentProviderSkills('/registered-project', 'selected', authorized, deps);
  try {
    expect(deps.capture).toHaveBeenCalledExactlyOnceWith('/registered-project', 'selected');
    expect(source).toMatchObject({ provider: 'codex-cli', relative: '.agents/skills', rows: [{ name: 'review', managed: false }], total: 1, omitted: 0 });
    expect(JSON.stringify(source)).not.toContain(root); expect(JSON.stringify(source)).not.toContain('foreign');
    expect(JSON.stringify(source)).not.toMatch(/loaded|reported|executed/);
  } finally { await source.close(); }
});
it('the ordinary local list/read/write API remains convention-aware and unchanged', async () => {
  const local = await import('./agent-settings-service');
  const codex = new CodexCliProvider(), claude = new ClaudeCodeProvider();
  expect((await local.listSkills(root, codex.conventions)).map(value => value.name)).toEqual(['review']);
  expect((await local.listSkills(root, claude.conventions)).map(value => value.name)).toEqual(['foreign']);
  await local.writeSkillContent(root, 'review', 'Local edit', codex.conventions);
  expect(await local.readSkillContent(root, 'review', codex.conventions)).toBe('Local edit');
  expect(await real.readFile(path.join(root, '.claude', 'skills', 'foreign', 'SKILL.md'), 'utf8')).toBe('Other provider');
});
it('reads complete literal text and replaces only that existing file once through the selected transition', async () => {
  const source = await capture(), effect = vi.fn();
  try {
    expect(source).toMatchObject({ provider: 'codex-cli', name: 'review', relative: '.agents/skills/review/SKILL.md', editable: true });
    expect(source.content).toBe('---\nname: Review\n---\nOriginal🙂');
    expect(await source.replace('\uFEFFFull literal edit🙂', effect)).toBe(true);
    expect(effect).toHaveBeenCalledOnce(); expect(deps.transition).toHaveBeenCalledWith('selected', expect.any(Function));
    expect(await real.readFile(file, 'utf8')).toBe('\uFEFFFull literal edit🙂');
    await expect(source.replace('No replay', effect)).rejects.toThrow('agent_provider_skills_changed');
    expect(effect).toHaveBeenCalledOnce();
  } finally { await source.close(); }
});
it.each(['authority', 'target', 'file', 'ancestor', 'manifest'] as const)('retires %s between full read and final publication/replacement', async kind => {
  const source = await capture(), effect = vi.fn();
  try {
    if (kind === 'authority') live = false;
    if (kind === 'target') registered = false;
    if (kind === 'file') await real.writeFile(file, 'Changed');
    if (kind === 'ancestor') { await real.rename(path.dirname(file), path.dirname(file) + '-old'); await real.mkdir(path.dirname(file)); await real.writeFile(file, 'Replacement'); }
    if (kind === 'manifest') await real.writeFile(path.join(folder, '.clubhouse-managed-skills.json'), JSON.stringify({ skills: ['review'] }));
    expect(() => source.publicationCurrent()).toThrow();
    await expect(source.replace('Never', effect)).rejects.toThrow();
    expect(effect).not.toHaveBeenCalled(); expect(fsp.writeFile).not.toHaveBeenCalled(); expect(fsp.rename).not.toHaveBeenCalled();
    expect(await real.readFile(file, 'utf8')).not.toBe('Never');
  } finally { await source.close(); }
});
it('refuses while selected agent is running, including a start after the read', async () => {
  const source = await capture(), effect = vi.fn(); running = true;
  try { await expect(source.replace('Never', effect)).rejects.toThrow('agent_provider_skills_agent_running'); expect(effect).not.toHaveBeenCalled(); }
  finally { await source.close(); }
});
it('withholds a list whose authority or directory membership changed', async () => {
  const list = await captureAgentProviderSkills('/registered-project', 'selected', authorized, deps);
  try {
    await real.mkdir(path.join(folder, 'later'));
    expect(() => list.current()).toThrow('agent_provider_skills_changed');
    live = false; expect(() => list.current()).toThrow('authorization_retired');
  } finally { await list.close(); }
});
it('refuses a managed folder and malformed manifest instead of editing delivered parts', async () => {
  const manifest = path.join(folder, '.clubhouse-managed-skills.json');
  await real.writeFile(manifest, JSON.stringify({ skills: ['review'] }));
  const list = await captureAgentProviderSkills('/registered-project', 'selected', authorized, deps);
  expect(list.rows).toEqual([{ name: 'review', managed: true }]); await list.close();
  await expect(capture()).rejects.toThrow('agent_provider_skills_managed');
  await real.writeFile(manifest, '{invalid'); await expect(capture()).rejects.toThrow();
});
it.each(['foo', 'Foo', 'foo.', 'foo '] as const)('refuses retained managed foo requested as %j without any write', async name => {
  await real.mkdir(path.join(folder, 'foo')); await real.writeFile(path.join(folder, 'foo', 'SKILL.md'), 'Retained managed bytes');
  await real.writeFile(path.join(folder, '.clubhouse-managed-skills.json'), JSON.stringify({ skills: ['foo'] }));
  await expect(captureAgentProviderSkillFile('/registered-project', 'selected', name, authorized, deps)).rejects.toThrow(name.endsWith('.') || name.endsWith(' ') ? 'agent_provider_skills_invalid' : 'agent_provider_skills_managed');
  expect(fsp.writeFile).not.toHaveBeenCalled(); expect(fsp.rename).not.toHaveBeenCalled();
  expect(await real.readFile(path.join(folder, 'foo', 'SKILL.md'), 'utf8')).toBe('Retained managed bytes');
});
it('marks an actual Foo directory managed when an ordinary root retains a lowercase foo manifest', async () => {
  await real.mkdir(path.join(folder, 'Foo')); await real.writeFile(path.join(folder, 'Foo', 'SKILL.md'), 'Retained managed bytes');
  await real.writeFile(path.join(folder, '.clubhouse-managed-skills.json'), JSON.stringify({ skills: ['foo'] }));
  const list = await captureAgentProviderSkills('/registered-project', 'selected', authorized, deps);
  try { expect(list.rows.find(row => row.name === 'Foo')).toEqual({ name: 'Foo', managed: true }); }
  finally { await list.close(); }
  await expect(captureAgentProviderSkillFile('/registered-project', 'selected', 'Foo', authorized, deps)).rejects.toThrow('agent_provider_skills_managed');
  expect(fsp.writeFile).not.toHaveBeenCalled(); expect(fsp.rename).not.toHaveBeenCalled();
});
it('keeps exact-name ordinary editing available with an unrelated retained manifest', async () => {
  await real.writeFile(path.join(folder, '.clubhouse-managed-skills.json'), JSON.stringify({ skills: ['old-managed'] }));
  const source = await capture(), effect = vi.fn();
  try {
    expect(await source.replace('Exact ordinary edit', effect)).toBe(true); expect(effect).toHaveBeenCalledOnce();
    expect(await real.readFile(file, 'utf8')).toBe('Exact ordinary edit');
  } finally { await source.close(); }
});
it('requires the exact actual directory-entry spelling instead of resolving an alias', async () => {
  await expect(captureAgentProviderSkillFile('/registered-project', 'selected', 'REVIEW', authorized, deps)).rejects.toThrow('agent_provider_skills_name_changed');
  expect(fsp.writeFile).not.toHaveBeenCalled(); expect(fsp.rename).not.toHaveBeenCalled();
  expect(await real.readFile(file, 'utf8')).toContain('Original');
});
it('retires a captured directory name after a case-only rename before publication or write', async () => {
  const source = await capture(), effect = vi.fn(), parent = path.dirname(file);
  try {
    await real.rename(parent, parent + '-moving'); await real.rename(parent + '-moving', path.join(folder, 'Review'));
    expect(() => source.publicationCurrent()).toThrow(); await expect(source.replace('Never', effect)).rejects.toThrow();
    expect(effect).not.toHaveBeenCalled(); expect(fsp.writeFile).not.toHaveBeenCalled(); expect(fsp.rename).not.toHaveBeenCalled();
    expect(await real.readFile(path.join(folder, 'Review', 'SKILL.md'), 'utf8')).toContain('Original');
  } finally { await source.close(); }
});
it('refuses an external hard-linked file before returning its contents or writing', async () => {
  await real.writeFile(external, 'External private bytes'); await real.unlink(file); await real.link(external, file);
  await expect(capture()).rejects.toThrow('agent_provider_skills_unavailable');
  expect(fsp.writeFile).not.toHaveBeenCalled(); expect(fsp.rename).not.toHaveBeenCalled();
  expect(await real.readFile(external, 'utf8')).toBe('External private bytes');
});
it('retires a file hard-linked after capture before final publication or replacement', async () => {
  const source = await capture(), effect = vi.fn();
  try {
    await real.link(file, external);
    expect(() => source.publicationCurrent()).toThrow(); await expect(source.replace('Never', effect)).rejects.toThrow();
    expect(effect).not.toHaveBeenCalled(); expect(fsp.writeFile).not.toHaveBeenCalled(); expect(fsp.rename).not.toHaveBeenCalled();
    expect(await real.readFile(external, 'utf8')).toBe(source.content);
  } finally { await source.close(); }
});
it.skipIf(process.platform === 'win32')('refuses a linked manifest without treating its folders as ordinary', async () => {
  const other = path.join(root, 'manifest'); await real.writeFile(other, JSON.stringify({ skills: [] }));
  await real.symlink(other, path.join(folder, '.clubhouse-managed-skills.json'));
  await expect(capture()).rejects.toThrow(); expect(fsp.writeFile).not.toHaveBeenCalled();
  expect(await real.readFile(file, 'utf8')).toContain('Original');
});
it.each(['missing', 'oversize', 'invalid-utf8'] as const)('never edits a %s primary as a complete supported file', async kind => {
  if (kind === 'missing') await real.unlink(file);
  if (kind === 'oversize') await real.writeFile(file, 'x'.repeat(PROVIDER_SKILL_TEXT_BYTES + 1));
  if (kind === 'invalid-utf8') await real.writeFile(file, Buffer.from([0xff, 0x61]));
  await expect(capture()).rejects.toThrow(); expect(fsp.writeFile).not.toHaveBeenCalled();
});
it.skipIf(process.platform === 'win32')('refuses a linked primary and linked ancestor without reading the foreign bytes', async () => {
  const outside = path.join(root, 'private'); await real.writeFile(outside, 'Never read through a link');
  await real.unlink(file); await real.symlink(outside, file); await expect(capture()).rejects.toThrow();
  await real.unlink(file); await real.rmdir(path.dirname(file)); await real.symlink(root, path.dirname(file));
  await expect(capture()).rejects.toThrow();
});
it.each(['../outside', 'a/b', 'a\\b', '/absolute', '.', '..', 'a:device', 'a\u0000b'])('refuses non-name input %j before resolving a target', async name => {
  await expect(captureAgentProviderSkillFile('/registered-project', 'selected', name, authorized, deps)).rejects.toThrow('agent_provider_skills_invalid');
  expect(deps.capture).not.toHaveBeenCalled();
});
it('refuses retirement after the private stage write and leaves the primary unchanged', async () => {
  const source = await capture(), effect = vi.fn();
  vi.mocked(fsp.writeFile).mockImplementationOnce(async (...args) => { await real.writeFile(...args); live = false; });
  try {
    await expect(source.replace('Never', effect)).rejects.toThrow('authorization_retired');
    expect(effect).not.toHaveBeenCalled(); expect(fsp.rename).not.toHaveBeenCalled();
    expect(await real.readFile(file, 'utf8')).toContain('Original'); expect(await real.readdir(path.dirname(file))).toEqual(['SKILL.md']);
  } finally { await source.close(); }
});
it('does not signal effect before observing staged-file drift', async () => {
  const source = await capture(), effect = vi.fn(); let calls = 0;
  vi.mocked(deps.running).mockImplementation(() => {
    if (++calls === 2) { const temp = fs.readdirSync(path.dirname(file)).find(name => name.endsWith('.tmp')); if (temp) fs.writeFileSync(path.join(path.dirname(file), temp), 'Changed stage'); }
    return false;
  });
  try { await expect(source.replace('Never', effect)).rejects.toThrow('agent_provider_skills_changed'); expect(effect).not.toHaveBeenCalled(); expect(fsp.rename).not.toHaveBeenCalled(); }
  finally { await source.close(); }
});
it('checks the staged bytes even when they changed before the post-write metadata capture', async () => {
  const source = await capture(), effect = vi.fn();
  vi.mocked(fsp.writeFile).mockImplementationOnce(async (...args) => { await real.writeFile(...args); await real.writeFile(args[0], 'Unexpected staged bytes'); });
  try {
    await expect(source.replace('Never', effect)).rejects.toThrow('agent_provider_skills_changed');
    expect(effect).not.toHaveBeenCalled(); expect(fsp.rename).not.toHaveBeenCalled(); expect(await real.readFile(file, 'utf8')).toContain('Original');
  } finally { await source.close(); }
});

const target = { projectId: 'project', agentId: 'selected', name: 'review' };
function host() {
  return createAnnexAgentProviderSkills({ projects: async () => ({ readable: true, projects: [{ id: 'project', path: '/registered-project' }] }) as never,
    capture: (project, agent, name, current) => captureAgentProviderSkillFile(project, agent, name, current, deps),
    inventory: (project, agent, current) => captureAgentProviderSkills(project, agent, current, deps) });
}
async function submit(h: ReturnType<typeof host>, admission: { operation: string; admission: string }) {
  let work: Promise<void> | undefined;
  await h.operations.submit('original owner', { operation: admission.operation, admission: admission.admission }, authorized, value => { work = value; }); await work;
  return h.operations.status('original owner', admission.operation, authorized);
}
it('connects real disposable files to the existing review/receipt engine without retaining skill text in outcomes', async () => {
  const h = host();
  try {
    const list = await h.inventory({ projectId: 'project', agentId: 'selected' }, 'original owner', authorized);
    expect(list.data.rows).toEqual([{ name: 'review', managed: false }]); list.assertRecoveryCurrent();
    const view = await h.read(target, 'original owner', authorized);
    const proposed = { target, revision: view.data.revision, content: 'Human skill edit' };
    const review = await h.operations.admit('original owner', proposed, authorized);
    expect(review.data.summary.content).toBe(proposed.content); review.assertRecoveryCurrent();
    const receipt = await submit(h, review.data);
    expect(receipt).toMatchObject({ applied: true, state: 'settled', subject: target, result: { saved: true } });
    expect(await real.readFile(file, 'utf8')).toBe(proposed.content);
    expect(JSON.stringify(receipt)).not.toContain(proposed.content);
    expect(await h.operations.submit('original owner', { operation: review.data.operation, admission: review.data.admission }, authorized)).toEqual(receipt);
    expect(fsp.rename).toHaveBeenCalledOnce();
  } finally { h.operations.close(); }
});
it.each(['renewed-owner', 'different-file'] as const)('cannot reuse a read revision for %s', async change => {
  const h = host();
  try {
    const view = await h.read(target, 'original owner', authorized);
    if (change === 'different-file') { await real.mkdir(path.join(folder, 'second')); await real.writeFile(path.join(folder, 'second', 'SKILL.md'), view.data.content); }
    await expect(h.operations.admit(change === 'renewed-owner' ? 'renewed owner' : 'original owner', { target: change === 'different-file' ? { ...target, name: 'second' } : target,
      revision: view.data.revision, content: 'Never' }, authorized)).rejects.toThrow('agent_provider_skills_stale');
    expect(fsp.rename).not.toHaveBeenCalled(); expect(await real.readFile(file, 'utf8')).toBe(view.data.content);
  } finally { h.operations.close(); }
});
it('retains an unknown receipt after a dispatched rename error, using GET-only status without another effect', async () => {
  const h = host();
  try {
    const view = await h.read(target, 'original owner', authorized);
    const review = await h.operations.admit('original owner', { target, revision: view.data.revision, content: 'Unknown edit' }, authorized);
    vi.mocked(fsp.rename).mockImplementationOnce(async (...args) => { await real.rename(...args); throw new Error('PRIVATE_FAILURE_DETAIL'); });
    const receipt = await submit(h, review.data);
    expect(receipt).toMatchObject({ applied: null, error: 'agent_provider_skills_outcome_unknown' });
    expect(h.operations.status('original owner', review.data.operation, authorized)).toEqual(receipt);
    expect(await h.operations.submit('original owner', { operation: review.data.operation, admission: review.data.admission }, authorized)).toEqual(receipt);
    expect(fsp.rename).toHaveBeenCalledOnce(); expect(JSON.stringify(receipt)).not.toContain('PRIVATE_FAILURE_DETAIL');
    expect(await real.readFile(file, 'utf8')).toBe('Unknown edit');
  } finally { h.operations.close(); }
});
