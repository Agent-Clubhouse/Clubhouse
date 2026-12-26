import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setImmediate } from 'node:timers/promises';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { AGENT_INSTRUCTIONS, AGENT_INSTRUCTIONS_LIMITS } from '../../shared/remote-agent-instructions';
import type { OrchestratorProvider } from '../orchestrators/types';
import { isAgentRunning } from './agent-system';
import { agentTransitionBusy } from './agent-transition';
import { captureAgentInstructionsFile, createAnnexAgentInstructions } from './annex-agent-instructions-host';
import { HostOperationError } from './annex-host-operations';
import * as witnesses from './instruction-display-witness';
import { peekProjectsChecked } from './project-store';
import { auditChanged, projectAuditTarget } from './settings-audit';

const captureTarget = vi.hoisted(() => vi.fn());
vi.mock('./agent-instructions-target', () => ({ captureAgentInstructionsTarget: captureTarget }));
vi.mock('./agent-system', () => ({ isAgentRunning: vi.fn() }));
vi.mock('./project-store', () => ({ peekProjectsChecked: vi.fn() }));
vi.mock('./settings-audit', () => ({ auditChanged: vi.fn(), projectAuditTarget: vi.fn(() => 'audit-id') }));
vi.mock('fs', async original => ({ ...await original<typeof import('fs')>() }));

const target = { projectId: 'project', agentId: 'agent' };
const relative = path.join('.github', 'instructions.md');
const unavailable = 'agent_instructions_unavailable';
const running = 'agent_instructions_agent_running';
const limit = AGENT_INSTRUCTIONS_LIMITS.textBytes;

function setup() {
  const projectPath = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'instructions-')));
  onTestFinished(() => removeTestTempDirSync(projectPath));
  const root = path.join(projectPath, 'worktree');
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'old');
  const project = { id: target.projectId, name: 'Project', path: projectPath };
  const inspect = vi.fn(async (dir: string) => fs.readFileSync(path.join(dir, relative), 'utf8'));
  const replace = vi.fn<NonNullable<OrchestratorProvider['replaceInstructionsIfUnchanged']>>().mockResolvedValue(true);
  const provider = {
    id: 'copilot-cli', instructionsPathOf: vi.fn((dir: string) => path.join(dir, relative)),
    inspectInstructions: inspect, replaceInstructionsIfUnchanged: replace,
  };
  const native = {
    root, project, agent: { id: target.agentId, name: 'Agent' }, provider, scope: 'agent-worktree',
    current: vi.fn(), publicationCurrent: vi.fn(), close: vi.fn(async () => {}),
  };
  captureTarget.mockResolvedValue(native);
  vi.mocked(isAgentRunning).mockReturnValue(false);
  const authorized = vi.fn();
  const capture = () => captureAgentInstructionsFile(projectPath, target.agentId, authorized);
  async function open() {
    const source = await capture();
    onTestFinished(source.close);
    return source;
  }
  return { projectPath, root, file, inspect, replace, native, authorized, capture, open };
}

describe('captureAgentInstructionsFile', () => {
  it('checks authority on both sides of acquiring a target and revalidates after inspection', async () => {
    const { projectPath, root, inspect, native, authorized, open } = setup();
    const events: string[] = [];
    authorized.mockImplementation(() => events.push('authorize'));
    captureTarget.mockImplementation(async () => { events.push('acquire'); return native; });
    native.current.mockImplementation(() => events.push('current'));
    inspect.mockImplementationOnce(async () => { events.push('inspect'); return 'old'; });
    const source = await open();
    expect(captureTarget).toHaveBeenCalledExactlyOnceWith(projectPath, target.agentId);
    expect(native.provider.instructionsPathOf).toHaveBeenCalledWith(root);
    expect(inspect).toHaveBeenCalledWith(root);
    expect(events).toEqual(['authorize', 'acquire', 'authorize', 'current', 'inspect', 'authorize', 'current']);
    expect(isAgentRunning).toHaveBeenCalledWith(target.agentId);
    expect(source).toMatchObject({
      projectId: 'project', content: 'old', relative, provider: 'copilot-cli', scope: 'agent-worktree', editable: true,
    });
    expect(native.close).not.toHaveBeenCalled();
  });

  it('never acquires a target without authority', async () => {
    const { authorized, capture } = setup();
    authorized.mockImplementation(() => { throw new Error('revoked'); });
    await expect(capture()).rejects.toThrow('revoked');
    expect(captureTarget).not.toHaveBeenCalled();
  });

  it('waits for the lease to close before propagating an inspection failure', async () => {
    const { inspect, native, capture } = setup();
    const error = new Error('provider failed');
    let closed = false;
    native.close.mockImplementation(async () => { await setImmediate(); closed = true; });
    inspect.mockRejectedValueOnce(error);
    await expect(capture()).rejects.toBe(error);
    expect(closed).toBe(true);
    expect(native.close).toHaveBeenCalledOnce();
  });

  it('refuses revocation while acquiring the lease before accessing the file', async () => {
    const { native, authorized, capture } = setup();
    captureTarget.mockImplementationOnce(async () => {
      authorized.mockImplementation(() => { throw new Error('revoked'); });
      return native;
    });
    await expect(capture()).rejects.toThrow('revoked');
    expect(native.provider.instructionsPathOf).not.toHaveBeenCalled();
    expect(native.close).toHaveBeenCalledOnce();
  });

  it('never inspects or creates a missing primary file', async () => {
    const { file, inspect, native, capture } = setup();
    fs.unlinkSync(file);
    await expect(capture()).rejects.toMatchObject({ code: 'ENOENT' });
    expect(inspect).not.toHaveBeenCalled();
    expect(fs.existsSync(file)).toBe(false);
    expect(native.close).toHaveBeenCalledOnce();
  });

  it.each(['directory', 'link', 'oversized'])('rejects a %s at the host stat check before inspection', async kind => {
    const { file, native, inspect, capture } = setup();
    // Isolate the host check from the earlier witness, which also refuses links and directories.
    vi.spyOn(witnesses, 'captureInstructionDisplayWitness').mockReturnValue({ current: () => true });
    if (kind === 'oversized') fs.writeFileSync(file, 'x'.repeat(limit + 1));
    if (kind === 'directory') {
      fs.unlinkSync(file);
      fs.mkdirSync(file);
    }
    if (kind === 'link') {
      const lstat = fs.lstatSync;
      vi.spyOn(fs, 'lstatSync').mockImplementation((name, options) => {
        const stat = lstat(name, options);
        if (name === file) stat.isSymbolicLink = () => true;
        return stat;
      });
    }
    await expect(capture()).rejects.toThrow(unavailable);
    expect(inspect).not.toHaveBeenCalled();
    expect(native.close).toHaveBeenCalledOnce();
  });

  it('allows the exact byte limit but refuses invalid or oversized inspected text', async () => {
    const { file, inspect, native, capture } = setup();
    const full = 'é'.repeat(limit / 2);
    fs.writeFileSync(file, full);
    const source = await capture();
    expect(source.content).toBe(full);
    await source.close();
    expect(native.close).toHaveBeenCalledOnce();
    for (const content of [full + 'x', '\ud800']) {
      inspect.mockResolvedValueOnce(content);
      await expect(capture()).rejects.toThrow(unavailable);
    }
    expect(native.close).toHaveBeenCalledTimes(3);
  });

  it('checks parent identity independently of the display witness after inspection', async () => {
    const { file, inspect, native, capture } = setup();
    vi.spyOn(witnesses, 'captureInstructionDisplayWitness').mockReturnValue({ current: () => true });
    inspect.mockImplementationOnce(async () => {
      fs.renameSync(path.dirname(file), path.dirname(file) + '-old');
      return 'old';
    });
    await expect(capture()).rejects.toThrow(unavailable);
    expect(native.close).toHaveBeenCalledOnce();
  });

  it('closes instead of publishing text if the file changes during inspection', async () => {
    const { file, inspect, native, capture } = setup();
    inspect.mockImplementationOnce(async () => {
      fs.appendFileSync(file, ' changed');
      return 'old';
    });
    await expect(capture()).rejects.toThrow(unavailable);
    expect(native.close).toHaveBeenCalledOnce();
  });

  it('uses the live lease for current and the publication check after close, both bound to file and authority', async () => {
    const { native, file, authorized, capture } = setup();
    const source = await capture();
    native.current.mockImplementation(() => { throw new Error('expired'); });
    expect(source.current).toThrow('expired');
    await source.close();
    source.publicationCurrent();
    expect(native.publicationCurrent).toHaveBeenCalledOnce();
    authorized.mockImplementation(() => { throw new Error('revoked'); });
    expect(source.current).toThrow('revoked');
    expect(source.publicationCurrent).toThrow('revoked');

    authorized.mockReset();
    native.current.mockReset();
    fs.appendFileSync(file, ' changed');
    expect(source.current).toThrow(unavailable);
    expect(source.publicationCurrent).toThrow(unavailable);
  });

  it('binds the revision to the target metadata and the actual inspected text', async () => {
    const { native, inspect, capture } = setup();
    const revision = async () => {
      const source = await capture();
      await source.close();
      return source.revision;
    };
    const original = await revision();
    expect(original).toMatch(/^[a-f0-9]{64}$/);
    expect(await revision()).toBe(original);
    inspect.mockResolvedValueOnce('new');
    expect(await revision()).not.toBe(original);
    for (const change of [
      { project: { ...native.project, name: 'Renamed' } },
      { agent: { ...native.agent, name: 'Other' } },
      { provider: { ...native.provider, id: 'other' } },
      { scope: 'shared-project-root' },
    ]) {
      captureTarget.mockResolvedValueOnce({ ...native, ...change });
      expect(await revision(), Object.keys(change)[0]).not.toBe(original);
    }
  });

  it('binds the provider-relative path even for identical file and parent metadata', async () => {
    const { file, native, open } = setup();
    const original = (await open()).revision;
    const other = path.join(path.dirname(file), 'other.md');
    native.provider.instructionsPathOf.mockReturnValue(other);
    // Two names for the same stat record without requiring filesystem link privileges.
    const lstat = fs.lstatSync;
    vi.spyOn(fs, 'lstatSync').mockImplementation((name, options) => lstat(name === other ? file : name, options));
    expect((await open()).revision).not.toBe(original);
  });

  it.each(['parent', 'dev', 'ino', 'size', 'mode', 'mtimeNs', 'ctimeNs'] as const)('binds %s independently of unchanged bytes', async field => {
    const { file, open } = setup();
    const original = (await open()).revision;
    const entry = field === 'parent' ? path.dirname(file) : file;
    const changed = fs.lstatSync(entry, { bigint: true });
    changed[field === 'parent' ? 'ino' : field] += 1n;
    const lstat = fs.lstatSync;
    vi.spyOn(fs, 'lstatSync').mockImplementation((name, options) => name === entry ? changed : lstat(name, options));
    expect((await open()).revision).not.toBe(original);
  });
});

describe('instruction replacement', () => {
  it('refuses invalid text or a provider without a conditional writer before auditing', async () => {
    const { native, replace, open } = setup();
    const source = await open();
    for (const invalid of ['\ud800', 'é'.repeat(limit / 2 + 1)]) {
      await expect(source.replace(invalid, vi.fn())).rejects.toThrow(unavailable);
    }
    Reflect.deleteProperty(native.provider, 'replaceInstructionsIfUnchanged');
    await expect(source.replace('new', vi.fn())).rejects.toThrow(unavailable);
    expect(auditChanged).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });

  it('keeps a running agent readable and rechecks the agent and source before audit', async () => {
    const { open, native, replace } = setup();
    vi.mocked(isAgentRunning).mockReturnValue(true);
    const source = await open();
    expect(source.editable).toBe(false);
    await expect(source.replace('new', vi.fn())).rejects.toThrow(running);
    vi.mocked(isAgentRunning).mockReturnValue(false);
    native.current.mockImplementation(() => { throw new Error('expired'); });
    await expect(source.replace('new', vi.fn())).rejects.toThrow('expired');
    expect(auditChanged).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });

  it('holds the agent transition through audit and conditional write, fencing only the final replace', async () => {
    const { open, root, replace } = setup();
    const source = await open();
    const fence = vi.fn();
    const events: string[] = [];
    vi.mocked(auditChanged).mockImplementation(async () => {
      expect(agentTransitionBusy(target.agentId)).toBe(true);
      await setImmediate();
      events.push('audited');
    });
    replace.mockImplementation(async (_, _old, _next, guard) => {
      expect(agentTransitionBusy(target.agentId)).toBe(true);
      events.push('writing');
      await guard.prepare();
      guard.check('temporary-write');
      expect(fence).not.toHaveBeenCalled();
      guard.check('replace');
      expect(fence).toHaveBeenCalledOnce();
      return false;
    });
    expect(await source.replace('new', fence)).toBe(false);
    expect(events).toEqual(['audited', 'writing']);
    expect(projectAuditTarget).toHaveBeenCalledWith(root);
    expect(auditChanged).toHaveBeenCalledExactlyOnceWith('agent', 'agent.instructions', 'audit-id');
    expect(replace).toHaveBeenCalledExactlyOnceWith(root, 'old', 'new', expect.any(Object));
    expect(agentTransitionBusy(target.agentId)).toBe(false);
  });

  it.each(['prepare', 'temporary-write', 'replace'] as const)('blocks an agent starting at %s before the fence', async stage => {
    const { open, replace } = setup();
    const source = await open();
    const fence = vi.fn();
    replace.mockImplementation(async (_, _old, _next, guard) => {
      vi.mocked(isAgentRunning).mockImplementation(id => id === target.agentId);
      if (stage === 'prepare') await guard.prepare();
      else guard.check(stage);
      return true;
    });
    await expect(source.replace('new', fence)).rejects.toThrow(running);
    expect(fence).not.toHaveBeenCalled();
    expect(agentTransitionBusy(target.agentId)).toBe(false);
  });
});

describe('createAnnexAgentInstructions', () => {
  it('uses the registered project and native capture by default and rejects review while running', async () => {
    const { native, projectPath, authorized } = setup();
    vi.mocked(peekProjectsChecked).mockResolvedValue({ readable: true, projects: [native.project] });
    vi.mocked(isAgentRunning).mockReturnValue(true);
    const { read, operations } = createAnnexAgentInstructions();
    onTestFinished(operations.close);
    const { data } = await read(target, 'owner', authorized);
    expect(peekProjectsChecked).toHaveBeenCalledWith({ strict: true });
    expect(captureTarget).toHaveBeenCalledWith(projectPath, target.agentId);
    expect(AGENT_INSTRUCTIONS.isView(data, target)).toBe(true);
    expect(data).toMatchObject({ editable: false, reason: 'agent_running', content: 'old' });
    await expect(operations.admit('owner', { target, revision: data.revision, content: 'new' }, authorized)).rejects.toThrow(running);
  });

  it.each(['saved', 'stale', 'revoked'])('uses the overrides and fences the reviewed write (%s)', async outcome => {
    const { native, projectPath, authorized } = setup();
    const projects = vi.fn(async () => ({ readable: true, projects: [native.project] }));
    const replace = vi.fn(async (_next: string, beforeReplace: () => void) => {
      if (outcome === 'stale') return false;
      if (outcome === 'revoked') authorized.mockImplementation(() => { throw new HostOperationError('agent_instructions_authorization_revoked'); });
      beforeReplace();
      return true;
    });
    const capture = vi.fn(async (...args: Parameters<typeof captureAgentInstructionsFile>) =>
      ({ ...await captureAgentInstructionsFile(...args), replace }));
    const { read, operations } = createAnnexAgentInstructions({ projects, capture });
    onTestFinished(operations.close);
    const { data } = await read(target, 'owner', authorized);
    expect(capture).toHaveBeenCalledWith(projectPath, target.agentId, authorized);
    expect(peekProjectsChecked).not.toHaveBeenCalled();
    const review = await operations.admit('owner', { target, revision: data.revision, content: 'new' }, authorized);
    expect(review.data.summary.content).toBe('new');
    expect(replace).not.toHaveBeenCalled();
    const { operation, admission } = review.data;
    let work: Promise<void>;
    await operations.submit('owner', { operation, admission }, authorized, task => { work = task; });
    await work;
    const receipt = operations.status('owner', operation, vi.fn());
    expect(replace).toHaveBeenCalledExactlyOnceWith('new', expect.any(Function));
    if (outcome === 'saved') expect(receipt).toMatchObject({ applied: true, result: { saved: true } });
    if (outcome === 'stale') expect(receipt).toMatchObject({ applied: false, error: 'agent_instructions_stale' });
    if (outcome === 'revoked') expect(receipt).toMatchObject({ applied: false, error: 'agent_instructions_authorization_revoked' });
    expect(native.close).toHaveBeenCalledTimes(3);
  });
});
