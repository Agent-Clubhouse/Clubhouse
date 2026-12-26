import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import type { DurableAgentConfig } from '../../shared/types';
import type { OrchestratorProvider } from '../orchestrators/types';
import { peekCachedDurableConfig, peekDurableConfigsChecked, readDurableRegistrationLease } from './agent-config';
import { resolveOrchestrator } from './agent-system';
import { captureDisplayProvider, type DisplayProviderSnapshot } from './display-provider';
import { peekProjectsChecked, projectRegistryMutationState } from './project-store';
import { captureReadOnlyAgentTargetWitness } from './read-only-agent-target-witness';
import { captureRegisteredAgentTarget, type RegisteredAgentTargetKind } from './registered-agent-target';

// Keep real paths and directory identities. A writable module facade lets us simulate
// a new device or a redirected path without mounting a volume or creating a symlink.
vi.mock('fs', async original => ({ ...await original<typeof import('fs')>() }));
vi.mock('./project-store', () => ({ peekProjectsChecked: vi.fn(), projectRegistryMutationState: vi.fn() }));
vi.mock('./agent-config', () => ({
  peekDurableConfigsChecked: vi.fn(), peekCachedDurableConfig: vi.fn(), readDurableRegistrationLease: vi.fn(),
}));
vi.mock('./read-only-agent-target-witness', () => ({ captureReadOnlyAgentTargetWitness: vi.fn() }));
vi.mock('./display-provider', () => ({ captureDisplayProvider: vi.fn() }));
vi.mock('./agent-system', () => ({ resolveOrchestrator: vi.fn() }));

const changed = /^skills_target_changed$/;
const kind: RegisteredAgentTargetKind = {
  prefix: 'skills',
  conventions: c => ({ configDir: c.configDir, skillsDir: c.skillsDir }),
};

function fixture() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'target-')));
  onTestFinished(() => removeTestTempDirSync(root));
  const project = { id: 'project', name: 'Project', path: root };
  const worktree = path.resolve(root, 'worktree');
  fs.mkdirSync(worktree);
  const agent: DurableAgentConfig = {
    id: 'selected', name: 'Agent', color: 'blue', createdAt: '2026-01-01', orchestrator: 'codex-cli', mcpIds: ['one'],
  };
  const provider = { id: agent.orchestrator, conventions: { configDir: '.config', skillsDir: 'skills' } } as OrchestratorProvider;
  const receipt = { current: vi.fn(() => true) };
  const selected: DisplayProviderSnapshot = {
    selection: { state: 'ok', value: provider.id, inputs: [] }, provider, receipt, matchesTarget: () => true,
  };
  const witness = { current: vi.fn(() => true) };
  const lease = { isCurrent: vi.fn(() => true), close: vi.fn(async () => {}) };
  vi.mocked(projectRegistryMutationState).mockReturnValue({ generation: 5, pending: false });
  vi.mocked(peekProjectsChecked).mockResolvedValue({ projects: [project], readable: true });
  vi.mocked(peekDurableConfigsChecked).mockResolvedValue({ agents: [agent], readable: true });
  vi.mocked(captureDisplayProvider).mockReturnValue(selected);
  vi.mocked(captureReadOnlyAgentTargetWitness).mockReturnValue(witness);
  vi.mocked(resolveOrchestrator).mockResolvedValue(provider);
  vi.mocked(readDurableRegistrationLease).mockResolvedValue(lease);

  async function capture(policy = kind) {
    const target = await captureRegisteredAgentTarget(policy, root, agent.id);
    onTestFinished(target.close);
    return target;
  }
  return { root, project, worktree, agent, selected, provider, receipt, witness, lease, capture };
}

describe('captureRegisteredAgentTarget', () => {
  it('binds the one exact project and agent, using the project for registration even in a worktree', async () => {
    const { project, root, agent, worktree, provider, capture } = fixture();
    agent.worktreePath = worktree;
    const other = { ...project, path: worktree, id: 'other' };
    vi.mocked(peekProjectsChecked).mockResolvedValue({ projects: [other, project], readable: true });
    vi.mocked(peekDurableConfigsChecked).mockResolvedValue({ agents: [{ ...agent, id: 'other' }, agent], readable: true });
    const target = await capture();
    expect(peekProjectsChecked).toHaveBeenCalledExactlyOnceWith({ strict: true });
    expect(peekDurableConfigsChecked).toHaveBeenCalledExactlyOnceWith(root, { strict: true });
    expect(target.project).toEqual(project);
    expect(target.provider).toBe(provider);
    expect(target.scope).toBe('agent-worktree');
    expect(target.root).toBe(worktree);
    expect(target.agent).toStrictEqual(agent);
    expect(target.agent).not.toBe(agent);
    expect(captureReadOnlyAgentTargetWitness).toHaveBeenCalledWith({ project, agent });
    expect(captureDisplayProvider).toHaveBeenCalledWith({ project, agent });
    expect(resolveOrchestrator).toHaveBeenCalledExactlyOnceWith(root, agent.orchestrator);
    expect(readDurableRegistrationLease).toHaveBeenCalledExactlyOnceWith(root, agent.id, agent.createdAt);
    expect(peekCachedDurableConfig).toHaveBeenCalledWith(root, agent.id);
    agent.mcpIds!.push('after capture');
    expect(target.agent.mcpIds).toEqual(['one']);
  });

  it.each(['implicit', 'explicit'])('recognizes an %s shared root by its canonical path', async mode => {
    const { root, agent, capture } = fixture();
    // Keep the spelling distinct without a symlink. path.join would normalize it.
    if (mode === 'explicit') agent.worktreePath = root + path.sep + '.';
    const target = await capture();
    expect(target.scope).toBe('shared-project-root');
    expect(target.root).toBe(root);
  });

  it('refuses a relative path or pending mutation before reading the registry', async () => {
    const { capture } = fixture();
    await expect(captureRegisteredAgentTarget(kind, 'relative', 'selected')).rejects.toThrow(changed);
    vi.mocked(projectRegistryMutationState).mockReturnValue({ generation: 5, pending: true });
    await expect(capture()).rejects.toThrow(changed);
    expect(peekProjectsChecked).not.toHaveBeenCalled();
  });

  it.each(['unreadable', 'missing', 'duplicate'])('rejects %s project records before reading agents', async problem => {
    const { project, worktree, capture } = fixture();
    const projects = problem === 'missing' ? [{ ...project, path: worktree }]
      : problem === 'duplicate' ? [project, { ...project, id: 'second' }] : [project];
    vi.mocked(peekProjectsChecked).mockResolvedValue({ projects, readable: problem !== 'unreadable' });
    await expect(capture()).rejects.toThrow(changed);
    expect(peekDurableConfigsChecked).not.toHaveBeenCalled();
  });

  it.each(['unreadable', 'missing', 'duplicate'])('rejects %s agent records', async problem => {
    const { agent, capture } = fixture();
    const agents = problem === 'missing' ? [{ ...agent, id: 'other' }]
      : problem === 'duplicate' ? [agent, { ...agent, name: 'Second' }] : [agent];
    vi.mocked(peekDurableConfigsChecked).mockResolvedValue({ agents, readable: problem !== 'unreadable' });
    await expect(capture()).rejects.toThrow(changed);
    expect(captureReadOnlyAgentTargetWitness).not.toHaveBeenCalled();
  });

  it.each([
    { createdAt: undefined }, { createdAt: '' }, { disposedAt: '2026-03-01' },
    { creation: { state: 'failed', startedAt: '2026-01-01' } }, { creation: null },
    { worktreePath: 42 }, { worktreePath: 'relative' }, { worktreePath: '' },
  ])('refuses an invalid primary row with %o', async fields => {
    const { agent, capture } = fixture();
    Object.assign(agent, fields);
    await expect(capture()).rejects.toThrow(changed);
    expect(captureReadOnlyAgentTargetWitness).not.toHaveBeenCalled();
  });

  it('refuses a file in place of a worktree', async () => {
    const { root, agent, capture } = fixture();
    agent.worktreePath = path.resolve(root, 'file');
    fs.writeFileSync(agent.worktreePath, '');
    await expect(capture()).rejects.toThrow(changed);
    expect(captureDisplayProvider).not.toHaveBeenCalled();
  });

  it('propagates each policy refusal with its prefix before leasing', async () => {
    const { agent, worktree, provider, capture } = fixture();
    agent.worktreePath = worktree;
    await expect(capture({ ...kind, refuseAgent: row => row.id === agent.id ? 'agent' : undefined }))
      .rejects.toThrow(/^skills_agent$/);
    await expect(capture({ ...kind, refuseRoot: dir => dir === worktree ? 'folder' : undefined }))
      .rejects.toThrow(/^skills_folder$/);
    await expect(capture({ ...kind, refuseProvider: p => p === provider ? 'provider' : undefined }))
      .rejects.toThrow(/^skills_provider$/);
    expect(readDurableRegistrationLease).not.toHaveBeenCalled();
  });

  it.each(['unavailable', 'missing'])('does not resolve a fallback when the provider is %s', async problem => {
    const { selected, capture } = fixture();
    if (problem === 'unavailable') selected.selection = { state: 'unavailable', inputs: [] };
    else selected.provider = undefined;
    await expect(capture()).rejects.toThrow(changed);
    expect(resolveOrchestrator).not.toHaveBeenCalled();
  });

  it.each(['identity', 'id'])('requires the resolved provider to match by %s', async mismatch => {
    const { selected, provider, capture } = fixture();
    if (mismatch === 'identity') vi.mocked(resolveOrchestrator).mockResolvedValue({ ...provider });
    else selected.selection = { state: 'ok', value: 'other', inputs: [] };
    await expect(capture()).rejects.toThrow(changed);
    expect(readDurableRegistrationLease).not.toHaveBeenCalled();
  });

  it('requires a registration lease', async () => {
    const { capture } = fixture();
    vi.mocked(readDurableRegistrationLease).mockResolvedValue(null);
    await expect(capture()).rejects.toThrow(changed);
  });
});

describe('registered target freshness', () => {
  it.each([
    ['registry pending', () => vi.mocked(projectRegistryMutationState).mockReturnValue({ generation: 5, pending: true })],
    ['registry generation', () => vi.mocked(projectRegistryMutationState).mockReturnValue({ generation: 6, pending: false })],
    ['inventory witness', f => f.witness.current.mockReturnValue(false)],
    ['provider receipt', f => f.receipt.current.mockReturnValue(false)],
    ['selected conventions', f => { f.provider.conventions.skillsDir = 'changed'; }],
    ['cached config', f => vi.mocked(peekCachedDurableConfig).mockReturnValue({ ...f.agent, mcpIds: ['changed'] })],
  ] satisfies [string, (f: ReturnType<typeof fixture>) => void][])('rejects %s drift', async (_, change) => {
    const f = fixture();
    const target = await f.capture();
    change(f);
    expect(target.publicationCurrent).toThrow(changed);
    expect(target.current).toThrow(changed);
  });

  it('accepts an unloaded or deep-equal cache and ignores unrelated conventions', async () => {
    const { capture, provider, agent } = fixture();
    const target = await capture();
    vi.mocked(peekCachedDurableConfig).mockReturnValue(null);
    expect(target.publicationCurrent).not.toThrow();
    const { id, ...fields } = structuredClone(agent);
    vi.mocked(peekCachedDurableConfig).mockReturnValue({ ...fields, id });
    provider.conventions.localSettingsFile = 'unrelated';
    expect(target.current).not.toThrow();
  });

  it('rejects a changed real path even with the original directory intact', async () => {
    const { worktree, capture } = fixture();
    const target = await capture();
    vi.spyOn(fs, 'realpathSync').mockReturnValueOnce(worktree);
    expect(target.publicationCurrent).toThrow(changed);
  });

  it('rejects a device change even with the same inode', async () => {
    const { root, capture } = fixture();
    const target = await capture();
    const stat = fs.lstatSync(root, { bigint: true });
    stat.dev += 1n;
    vi.spyOn(fs, 'lstatSync').mockReturnValueOnce(stat);
    expect(target.publicationCurrent).toThrow(changed);
  });

  it('rejects a replacement directory at the same path', async () => {
    const { agent, worktree, capture } = fixture();
    agent.worktreePath = worktree;
    const target = await capture();
    fs.renameSync(worktree, worktree + '-original');
    fs.mkdirSync(worktree);
    expect(target.publicationCurrent).toThrow(changed);
  });

  it('checks the lease for current but not for publication', async () => {
    const { lease, capture } = fixture();
    const target = await capture();
    lease.isCurrent.mockReturnValue(false);
    expect(target.current).toThrow(changed);
    expect(target.publicationCurrent).not.toThrow();
  });

  it('retires the target immediately and closes the lease only once', async () => {
    const { lease, capture } = fixture();
    const target = await capture();
    const closing = target.close();
    expect(target.current).toThrow(changed);
    await Promise.all([closing, target.close()]);
    expect(lease.close).toHaveBeenCalledOnce();
    expect(target.publicationCurrent).not.toThrow();
  });

  it('rejects an already stale lease before returning the target', async () => {
    const { lease, capture } = fixture();
    lease.isCurrent.mockReturnValue(false);
    await expect(capture()).rejects.toThrow(changed);
    expect(lease.close).toHaveBeenCalledOnce();
  });

  it('closes the lease when the initial check fails and rethrows the original error', async () => {
    const { lease, witness, capture } = fixture();
    const error = new Error('inventory disappeared');
    witness.current.mockImplementation(() => { throw error; });
    await expect(capture()).rejects.toBe(error);
    expect(lease.close).toHaveBeenCalledOnce();
  });
});
