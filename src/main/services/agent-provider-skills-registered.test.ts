/** Actual disposable registered project/agent/provider files; no live runtime, CLI or app startup. */
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
const fixture = vi.hoisted(() => ({ home: '', running: false, deny: vi.fn(() => { throw new Error('External operation outside registered skill fixture'); }) }));
vi.mock('electron', () => ({ app: { getPath: () => fixture.home, isPackaged: false, on: vi.fn(), once: vi.fn() } }));
vi.mock('child_process', () => ({ exec: fixture.deny, execSync: fixture.deny, execFile: fixture.deny, execFileSync: fixture.deny, spawn: fixture.deny }));
vi.mock('fs', async original => ({ ...await original<typeof import('fs')>(), watch: vi.fn() }));
vi.mock('fs/promises', async original => { const actual = await original<typeof import('fs/promises')>(); return { ...actual, writeFile: vi.fn(actual.writeFile) }; });
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./agent-system', async () => ({ resolveOrchestrator: vi.fn(async (_project: string, id?: string) => (await import('../orchestrators')).getProvider(id ?? 'claude-code')), isAgentRunning: () => fixture.running }));
import { registerBuiltinProviders } from '../orchestrators';
import { clearAgentConfigCache, getDurableConfig } from './agent-config';
import { captureAgentProviderSkills, captureAgentProviderSkillFile } from './agent-provider-skills-files';
import { createAnnexAgentProviderSkills } from './annex-agent-provider-skills-host';
import { HumanPairingLifetimes } from './annex-human-pairing';
import type { AnnexPeer } from '../../shared/types';

let root: string, worktree: string, primary: string, file: string, row: Record<string, unknown>;
const target = { projectId: 'project', agentId: 'selected', name: 'review' };
beforeEach(async () => {
  fixture.home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'registered-skills-')));
  root = path.join(fixture.home, 'project'); worktree = path.join(root, 'agent'); primary = path.join(root, '.clubhouse', 'agents.json');
  file = path.join(worktree, '.agents', 'skills', 'review', 'SKILL.md');
  await fs.mkdir(path.dirname(primary), { recursive: true }); await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.mkdir(path.join(fixture.home, '.clubhouse-dev'));
  row = { id: 'selected', name: 'Named human agent', color: 'indigo', createdAt: '2026-01-01', orchestrator: 'codex-cli', worktreePath: worktree };
  await fs.writeFile(primary, JSON.stringify([row]));
  await fs.writeFile(path.join(fixture.home, '.clubhouse-dev', 'projects.json'), JSON.stringify({ version: 1, projects: [{ id: 'project', name: 'Project', path: root, orchestrator: 'claude-code', addedAt: '2026-01-01' }] }));
  await fs.writeFile(file, 'Selected Codex skill');
  await fs.mkdir(path.join(worktree, '.claude', 'skills', 'foreign'), { recursive: true });
  await fs.writeFile(path.join(worktree, '.claude', 'skills', 'foreign', 'SKILL.md'), 'Unselected Claude skill');
  fixture.running = false; clearAgentConfigCache(); registerBuiltinProviders(); await getDurableConfig(root, 'selected');
});
afterEach(async () => { clearAgentConfigCache(); await fs.rm(fixture.home, { recursive: true, force: true }); expect(fixture.deny).not.toHaveBeenCalled(); });

it('the real registered target supplies override/root and bridge persistence, not the project default or a caller path', async () => {
  const current = () => {}, inventory = await captureAgentProviderSkills(root, 'selected', current);
  expect(inventory.rows).toEqual([{ name: 'review', managed: false }]); expect(inventory.provider).toBe('codex-cli'); await inventory.close();
  const host = createAnnexAgentProviderSkills();
  try {
    const read = await host.read(target, 'original paired requester', current);
    expect(read.data.content).toBe('Selected Codex skill');
    const review = await host.operations.admit('original paired requester', { target, revision: read.data.revision, content: 'Explicit human file edit' }, current);
    let work: Promise<void> | undefined;
    await host.operations.submit('original paired requester', { operation: review.data.operation, admission: review.data.admission }, current, promise => { work = promise; }); await work;
    expect(host.operations.status('original paired requester', review.data.operation, current)).toMatchObject({ state: 'settled', applied: true });
    expect(await fs.readFile(file, 'utf8')).toBe('Explicit human file edit');
    expect(await fs.readFile(path.join(worktree, '.claude', 'skills', 'foreign', 'SKILL.md'), 'utf8')).toBe('Unselected Claude skill');
  } finally { host.operations.close(); }
});
it.each(['incarnation', 'provider', 'root', 'managed', 'disposed'] as const)('real primary %s drift retires publication and replacement with zero change', async kind => {
  const source = await captureAgentProviderSkillFile(root, 'selected', 'review', () => {}), effect = vi.fn();
  try {
    if (kind === 'incarnation') row.createdAt = 'same-id replacement';
    if (kind === 'provider') row.orchestrator = 'claude-code';
    if (kind === 'root') row.worktreePath = root;
    if (kind === 'managed') row.managed = { templateId: 'not-ordinary' };
    if (kind === 'disposed') row.disposedAt = 'now';
    await fs.writeFile(primary, JSON.stringify([row]));
    expect(() => source.publicationCurrent()).toThrow();
    await expect(source.replace('Never', effect)).rejects.toThrow(); expect(effect).not.toHaveBeenCalled();
    expect(await fs.readFile(file, 'utf8')).toBe('Selected Codex skill');
  } finally { await source.close(); }
});
it('actual same-scalar human renewal retires original source and reviewed owner without a file write', async () => {
  const peer: AnnexPeer = { fingerprint: 'human', publicKey: 'synthetic-public', tlsCertificateFingerprint: 'same-pin', role: 'controller', kind: 'mobile', pairedAt: 'same-time', lastSeen: '', alias: 'Human', color: 'indigo', icon: 'phone' };
  const lifetimes = new HumanPairingLifetimes(() => ({ peer, session: true }), value => JSON.stringify([value.tlsCertificateFingerprint, value.role, value.pairedAt]));
  const original = lifetimes.capture('human'), current = () => { if (!original.current()) throw new Error('authorization_revoked'); };
  const host = createAnnexAgentProviderSkills();
  try {
    const read = await host.read(target, original.key, current);
    const proposal = { target, revision: read.data.revision, content: 'Never after renewal' };
    lifetimes.renew('human');
    expect(() => read.assertRecoveryCurrent()).toThrow('authorization_revoked');
    await expect(host.operations.admit(original.key, proposal, current)).rejects.toThrow();
    await expect(host.operations.admit(lifetimes.capture('human').key, proposal, () => {})).rejects.toThrow('agent_provider_skills_stale');
    expect(await fs.readFile(file, 'utf8')).toBe('Selected Codex skill');
  } finally { host.operations.close(); }
});
it.each([
  ['agent-worktree', 'foo', 'Foo'], ['shared-project-root', 'foo', 'Foo'],
  ['agent-worktree', 'Foo', 'Foo'], ['shared-project-root', 'Foo', 'Foo'],
  ['agent-worktree', 'foo', 'foo.'], ['shared-project-root', 'foo', 'foo.'],
] as const)('an ordinary %s with retained manifest entry foo refuses actual %s requested as %s without writes', async (scope, entry, requested) => {
  const selectedRoot = scope === 'agent-worktree' ? worktree : root;
  if (scope === 'shared-project-root') { row.worktreePath = root; await fs.writeFile(primary, JSON.stringify([row])); clearAgentConfigCache(); await getDurableConfig(root, 'selected'); }
  const folder = path.join(selectedRoot, '.agents', 'skills');
  await fs.mkdir(path.join(folder, entry), { recursive: true });
  await fs.writeFile(path.join(folder, entry, 'SKILL.md'), 'Retained managed file');
  await fs.writeFile(path.join(folder, '.clubhouse-managed-skills.json'), JSON.stringify({ skills: ['foo'] }));
  const writes = vi.mocked(fs.writeFile); writes.mockClear();
  try {
    await expect(captureAgentProviderSkillFile(root, 'selected', requested, () => {})).rejects.toThrow(requested.endsWith('.') ? 'agent_provider_skills_invalid' : 'agent_provider_skills_managed');
    expect(writes).not.toHaveBeenCalled();
    expect(await fs.readFile(path.join(folder, entry, 'SKILL.md'), 'utf8')).toBe('Retained managed file');
    expect(await fs.readdir(path.join(folder, entry))).toEqual(['SKILL.md']);
  } finally { writes.mockClear(); }
});
