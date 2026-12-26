import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import type { DurableAgentConfig } from '../../shared/types';
import type { OrchestratorProvider } from '../orchestrators';

const factMocks = vi.hoisted(() => ({
  captureDisplayProvider: vi.fn(),
  readRuntimeModeForDisplay: vi.fn(),
  resolveChatDriver: vi.fn(),
  peekProjectsChecked: vi.fn(),
  peekDurableConfigsChecked: vi.fn(),
}));

vi.mock('./display-provider', () => ({
  captureDisplayProvider: factMocks.captureDisplayProvider,
}));
vi.mock('./chat-runtime-settings', () => ({
  readRuntimeModeForDisplay: factMocks.readRuntimeModeForDisplay,
}));
vi.mock('./agent-runtime/chat-drivers', () => ({
  resolveChatDriver: factMocks.resolveChatDriver,
}));
vi.mock('./project-store', () => ({
  peekProjectsChecked: factMocks.peekProjectsChecked,
  projectRegistryMutationState: vi.fn(() => ({ generation: 1, pending: false })),
}));
vi.mock('./agent-config', () => ({
  peekDurableConfigsChecked: factMocks.peekDurableConfigsChecked,
  peekCachedDurableConfig: vi.fn(() => undefined),
  readDurableRegistrationLease: vi.fn(async () => undefined),
}));

import { MobileControlError } from './mobile-control';
import {
  MobileExecutionPolicies,
  type MobileExecutionPolicyDeps,
  namesExecutionPolicy,
  policyUpdates,
} from './mobile-execution-policy';

function makeAgent(overrides: Partial<DurableAgentConfig> = {}): DurableAgentConfig {
  return {
    id: 'durable_agent_1',
    name: 'Agent One',
    color: 'indigo',
    createdAt: '2026-01-01T00:00:00.000Z',
    orchestrator: 'codex-cli',
    sandbox: 'read-only',
    approvalPolicy: 'on-request',
    access: 'ask',
    ...overrides,
  };
}

function makeDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

function makeDeps(
  projectPath: string,
  agent: DurableAgentConfig,
  overrides: Partial<MobileExecutionPolicyDeps> = {},
) {
  let currentGeneration = { generation: 1, pending: false };
  let registrationCurrent = true;
  let witnessCurrent = true;
  let cachedRow: DurableAgentConfig | undefined = structuredClone(agent);
  const closeSpy = vi.fn(async () => {});

  const deps: Partial<MobileExecutionPolicyDeps> = {
    projects: vi.fn(async () => ({
      readable: true,
      projects: [
        { id: 'proj-other', name: 'Other', path: '/other', addedAt: '2026-01-01T00:00:00.000Z' },
        { id: 'proj-1', name: 'Proj', path: projectPath, addedAt: '2026-01-01T00:00:00.000Z' },
      ],
    })),
    generation: vi.fn(() => currentGeneration),
    primary: vi.fn(async () => ({ readable: true, agents: [structuredClone(agent)] })),
    cached: vi.fn(() => cachedRow),
    witness: vi.fn(() => ({ current: () => witnessCurrent })),
    registration: vi.fn(async () => ({ isCurrent: () => registrationCurrent, close: closeSpy })),
    settings: vi.fn(() => () => {}) as unknown as MobileExecutionPolicyDeps['settings'],
    facts: vi.fn(() => () => {}) as unknown as MobileExecutionPolicyDeps['facts'],
    ...overrides,
  };

  return {
    deps,
    closeSpy,
    setGeneration: (next: { generation: number; pending: boolean }) => { currentGeneration = next; },
    setRegistrationCurrent: (v: boolean) => { registrationCurrent = v; },
    setWitnessCurrent: (v: boolean) => { witnessCurrent = v; },
    setCached: (v: DurableAgentConfig | undefined) => { cachedRow = v; },
  };
}

function expectMobileError(fn: () => unknown, code: string, statusCode = 409): MobileControlError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(MobileControlError);
    const mobileErr = err as MobileControlError;
    expect(mobileErr.code).toBe(code);
    expect(mobileErr.statusCode).toBe(statusCode);
    return mobileErr;
  }
  throw new Error(`Expected MobileControlError(${code}) to be thrown`);
}

describe('mobile-execution-policy', () => {
  const tempDirs: string[] = [];

  function mkTempDir(): string {
    const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'mep-test-')));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    vi.useRealTimers();
    while (tempDirs.length) removeTestTempDirSync(tempDirs.pop()!);
  });

  describe('namesExecutionPolicy', () => {
    it('detects sandbox or approvalPolicy presence including null clears', () => {
      expect(namesExecutionPolicy({})).toBe(false);
      expect(namesExecutionPolicy({ sandbox: 'read-only' })).toBe(true);
      expect(namesExecutionPolicy({ sandbox: null })).toBe(true);
      expect(namesExecutionPolicy({ approvalPolicy: 'never' })).toBe(true);
      expect(namesExecutionPolicy({ approvalPolicy: null })).toBe(true);
    });
  });

  describe('policyUpdates', () => {
    const codexTerminal = { provider: 'codex-cli', runtime: 'terminal' as const };
    const codexChat = { provider: 'codex-cli', runtime: 'chat' as const };
    const codexHeadless = { provider: 'codex-cli', runtime: 'headless' as const };

    it('returns only explicitly named axes and allows null clears on any provider/runtime', () => {
      const original = makeAgent({ sandbox: 'read-only', approvalPolicy: 'never' });
      expect(policyUpdates(original, { agentId: original.id }, codexTerminal)).toEqual({});
      expect(policyUpdates(original, { agentId: original.id, sandbox: null }, { provider: 'claude-code', runtime: 'chat' })).toEqual({ sandbox: null });
      expect(policyUpdates(original, { agentId: original.id, approvalPolicy: null }, { provider: 'claude-code', runtime: 'terminal' })).toEqual({ approvalPolicy: null });
      expect(policyUpdates(original, { agentId: original.id, sandbox: 'workspace-write' }, codexTerminal)).toEqual({ sandbox: 'workspace-write' });
      expect(policyUpdates(original, { agentId: original.id, sandbox: null, approvalPolicy: 'never' }, codexChat)).toEqual({ sandbox: null, approvalPolicy: 'never' });
    });

    it('rejects corrupt stored policies even when clearing or making no policy change', () => {
      const nullStored = makeAgent({ sandbox: null as unknown as DurableAgentConfig['sandbox'] });
      expect(() => policyUpdates(nullStored, { agentId: nullStored.id }, codexTerminal)).toThrow('Saved execution policies cannot be null');

      const badStored = makeAgent({ approvalPolicy: 'bogus' as DurableAgentConfig['approvalPolicy'] });
      expect(() => policyUpdates(badStored, { agentId: badStored.id, approvalPolicy: null }, codexTerminal)).toThrow('Unknown approval policy');
    });

    it('validates the merged effective policy against provider/runtime, unknown sandbox values, and CLI version floor', () => {
      // Original has untrusted approval; adding sandbox on terminal fails with specific reason detail
      const originalUntrusted = makeAgent({ sandbox: undefined, approvalPolicy: 'untrusted' });
      const err = expectMobileError(
        () => policyUpdates(originalUntrusted, { agentId: originalUntrusted.id, sandbox: 'workspace-write' }, codexTerminal),
        'execution_policy_unavailable',
        409,
      );
      expect(err.detail).toContain('Untrusted-command approval requires chat');

      // Unknown sandbox in command fails even when original.sandbox is valid
      const badSandboxErr = expectMobileError(
        () => policyUpdates(makeAgent(), { agentId: 'a', sandbox: 'bogus' as DurableAgentConfig['sandbox'], approvalPolicy: 'never' }, codexChat),
        'execution_policy_unavailable',
        409,
      );
      expect(badSandboxErr.detail).toBe('Unknown sandbox policy');

      // Clearing untrusted while setting sandbox on terminal succeeds
      expect(policyUpdates(originalUntrusted, { agentId: originalUntrusted.id, sandbox: 'workspace-write', approvalPolicy: null }, codexTerminal)).toEqual({
        sandbox: 'workspace-write',
        approvalPolicy: null,
      });

      // Headless refuses on-request approval
      expectMobileError(
        () => policyUpdates(makeAgent(), { agentId: 'a', approvalPolicy: 'on-request' }, codexHeadless),
        'execution_policy_unavailable',
        409,
      );

      // CLI version boundary: 0.162.9 fails, 0.163.0 passes
      expectMobileError(
        () => policyUpdates(makeAgent(), { agentId: 'a', sandbox: 'workspace-write' }, { ...codexChat, cliVersion: '0.162.9' }),
        'execution_policy_cli_unavailable',
        409,
      );
      expect(policyUpdates(makeAgent(), { agentId: 'a', sandbox: 'workspace-write' }, { ...codexChat, cliVersion: '0.163.0' })).toEqual({ sandbox: 'workspace-write' });
    });
  });

  describe('MobileExecutionPolicies issue / take / guard / release lifecycle', () => {
    const project = { id: 'proj-1', path: '/proj-1' };
    const facts = { provider: 'codex-cli', runtime: 'terminal' as const };
    let now = 1_000;
    let ledger: MobileExecutionPolicies;

    beforeEach(() => {
      now = 1_000;
    });

    afterEach(() => {
      ledger?.clear();
    });

    it('issues an opaque handle, commits once via precondition.prepare + check, clears idle timer, and closes lease once on release', async () => {
      vi.useFakeTimers();
      const agent = makeAgent();
      const ctx = makeDeps(project.path, agent);
      ledger = new MobileExecutionPolicies(ctx.deps, () => now);
      const auth = vi.fn();

      const id = await ledger.issue(project, agent, facts, 'owner-1', auth);
      expect(id).toMatch(/^[0-9a-f]{48}$/);
      expect(vi.getTimerCount()).toBe(1);
      expect(ctx.deps.witness).toHaveBeenCalledWith(expect.objectContaining({ project: expect.objectContaining({ id: 'proj-1' }) }));

      const commit = ledger.take(id, project, agent, 'owner-1');
      expect(commit.accepted()).toBe(false);
      expect(commit.original).toEqual(agent);
      expect(commit.facts).toEqual(facts);

      // Busy handle cannot be taken concurrently
      expectMobileError(() => ledger.take(id, project, agent, 'owner-1'), 'execution_policy_stale', 409);

      await commit.precondition.prepare();
      commit.precondition.check(agent);
      expect(commit.accepted()).toBe(true);

      // Re-checking or re-preparing after consumption fails
      await expect(commit.precondition.prepare()).rejects.toThrow('execution_policy_stale');
      expectMobileError(() => commit.precondition.check(agent), 'execution_policy_stale', 409);

      expect(ctx.closeSpy).not.toHaveBeenCalled();
      await commit.release();
      // Calling release a second time must not double-close registration
      await commit.release();
      expect(ctx.closeSpy).toHaveBeenCalledTimes(1);
      // No entries remain, so prune timer must not be rescheduled
      expect(vi.getTimerCount()).toBe(0);

      // Spent handle cannot be taken again
      expectMobileError(() => ledger.take(id, project, agent, 'owner-1'), 'execution_policy_stale', 409);
    });

    it('unrefs the prune timer, replaces timer on subsequent issues, and clears timer & entries on clear()', async () => {
      const unref = vi.fn();
      const realSetTimeout = globalThis.setTimeout;
      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: (...args: unknown[]) => void, ms?: number) => {
        const handle = realSetTimeout(fn, ms);
        handle.unref = () => {
          unref();
          return handle;
        };
        return handle;
      }) as typeof setTimeout);
      const agent = makeAgent();
      const ctx = makeDeps(project.path, agent);
      ledger = new MobileExecutionPolicies(ctx.deps, () => now);
      try {
        await ledger.issue(project, agent, facts, 'owner-unref', () => {});
        expect(unref).toHaveBeenCalled();
      } finally {
        ledger.clear();
        setTimeoutSpy.mockRestore();
      }

      vi.useFakeTimers();
      ledger = new MobileExecutionPolicies(ctx.deps, () => now);
      for (let i = 0; i < 16; i++) {
        await ledger.issue(project, agent, facts, `p-${i}`, () => {}, 'owner-clear');
      }
      // Multiple issues must replace the single prune timer, never accumulate timers
      expect(vi.getTimerCount()).toBe(1);

      ledger.clear();
      expect(vi.getTimerCount()).toBe(0);
      // After clear(), entries map is empty so owner-clear can issue again
      await expect(ledger.issue(project, agent, facts, 'p-after', () => {}, 'owner-clear')).resolves.toMatch(/^[0-9a-f]{48}$/);
    });

    it('keeps handle usable after unconsumed release, does NOT prune busy expired handles until release, and closes on expiry during take', async () => {
      vi.useFakeTimers();
      const agent = makeAgent();
      const ctx = makeDeps(project.path, agent);
      ledger = new MobileExecutionPolicies(ctx.deps, () => now);

      const id = await ledger.issue(project, agent, facts, 'owner-1', () => {});
      const first = ledger.take(id, project, agent, 'owner-1');
      await first.release();
      expect(ctx.closeSpy).not.toHaveBeenCalled();

      // Still valid at expiry - 1ms
      now = 1_000 + 10 * 60_000 - 1;
      const second = ledger.take(id, project, agent, 'owner-1');
      // Advance past expiry and trigger prune() via timer while handle is still busy -> MUST NOT prune or close
      now = 1_000 + 10 * 60_000;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(ctx.closeSpy).not.toHaveBeenCalled();
      // Busy expired entry still rejects concurrent take and precondition checks
      expectMobileError(() => ledger.take(id, project, agent, 'owner-1'), 'execution_policy_stale', 409);
      await expect(second.precondition.prepare()).rejects.toThrow('execution_policy_stale');
      expectMobileError(() => second.precondition.check(agent), 'execution_policy_stale', 409);
      await second.release();
      expect(ctx.closeSpy).toHaveBeenCalledTimes(1);

      // Expiry during take() triggers prune() and closes the registration lease
      const id2 = await ledger.issue(project, agent, facts, 'owner-1', () => {});
      now += 10 * 60_000;
      expectMobileError(() => ledger.take(id2, project, agent, 'owner-1'), 'execution_policy_stale', 409);
      expect(ctx.closeSpy).toHaveBeenCalledTimes(2);
    });

    it('rejects take when monotonic clock reaches exact expiry after prune passes', async () => {
      const agent = makeAgent();
      const ctx = makeDeps(project.path, agent);
      const times = [1_000, 1_000, 600_999, 601_000];
      let idx = 0;
      ledger = new MobileExecutionPolicies(ctx.deps, () => times[Math.min(idx++, times.length - 1)]);

      // issue() calls now() twice: L109 (sets expires = 601_000) and L110 prune (1_000 < 601_000)
      const id = await ledger.issue(project, agent, facts, 'owner-edge', () => {});
      // take() calls now() in prune() -> 600_999 (not pruned), then in L120 check -> 601_000 (exact expiry!)
      expectMobileError(() => ledger.take(id, project, agent, 'owner-edge'), 'execution_policy_stale', 409);
    });

    it('enforces current() at every issue checkpoint and falls back to primary row when cache is empty', async () => {
      const agent = makeAgent();

      // Immediate current() refusal before touching generation or projects
      const c0 = makeDeps(project.path, agent);
      ledger = new MobileExecutionPolicies(c0.deps, () => now);
      await expect(ledger.issue(project, agent, facts, 'o', () => { throw new Error('auth0'); })).rejects.toThrow('auth0');
      expect(c0.deps.generation).not.toHaveBeenCalled();
      expect(c0.deps.projects).not.toHaveBeenCalled();

      // current() revoked during projects() must stop before primary()
      let allow1 = true;
      const c1 = makeDeps(project.path, agent, {
        projects: vi.fn(async () => {
          allow1 = false;
          return { readable: true, projects: [{ id: 'proj-1', name: 'P', path: project.path, addedAt: '2026-01-01T00:00:00.000Z' }] };
        }),
      });
      ledger = new MobileExecutionPolicies(c1.deps, () => now);
      await expect(ledger.issue(project, agent, facts, 'o', () => { if (!allow1) throw new Error('auth1'); })).rejects.toThrow('auth1');
      expect(c1.deps.primary).not.toHaveBeenCalled();

      // current() revoked during primary() must stop before witness()/registration()
      let allow2 = true;
      const c2 = makeDeps(project.path, agent, {
        primary: vi.fn(async () => {
          allow2 = false;
          return { readable: true, agents: [structuredClone(agent)] };
        }),
      });
      ledger = new MobileExecutionPolicies(c2.deps, () => now);
      await expect(ledger.issue(project, agent, facts, 'o', () => { if (!allow2) throw new Error('auth2'); })).rejects.toThrow('auth2');
      expect(c2.deps.witness).not.toHaveBeenCalled();
      expect(c2.deps.registration).not.toHaveBeenCalled();

      // Empty cache falls back to primary row[0] and succeeds
      const c3 = makeDeps(project.path, agent);
      c3.setCached(undefined);
      ledger = new MobileExecutionPolicies(c3.deps, () => now);
      await expect(ledger.issue(project, agent, facts, 'o', () => {})).resolves.toMatch(/^[0-9a-f]{48}$/);
    });

    it('rejects issue on pending generation, unreadable/duplicate/mismatched registry or primary, invalid stored policy, disposed agent, or missing registration', async () => {
      const agent = makeAgent();

      // Pending generation fails immediately before projects()
      const c1 = makeDeps(project.path, agent);
      c1.setGeneration({ generation: 1, pending: true });
      ledger = new MobileExecutionPolicies(c1.deps, () => now);
      await expect(ledger.issue(project, agent, facts, 'o', () => {})).rejects.toThrow('execution_policy_stale');
      expect(c1.deps.projects).not.toHaveBeenCalled();

      // Unreadable project registry WITH a matching project row must still fail closed
      const c2 = makeDeps(project.path, agent, {
        projects: vi.fn(async () => ({
          readable: false,
          projects: [{ id: 'proj-1', name: 'Proj', path: project.path, addedAt: '2026-01-01T00:00:00.000Z' }],
        })),
      });
      ledger = new MobileExecutionPolicies(c2.deps, () => now);
      await expect(ledger.issue(project, agent, facts, 'o', () => {})).rejects.toThrow('execution_policy_stale');

      // Duplicate project ID or mismatched path
      const c3 = makeDeps(project.path, agent, {
        projects: vi.fn(async () => ({
          readable: true,
          projects: [
            { id: 'proj-1', name: 'A', path: project.path, addedAt: '2026-01-01T00:00:00.000Z' },
            { id: 'proj-1', name: 'B', path: project.path, addedAt: '2026-01-01T00:00:00.000Z' },
          ],
        })),
      });
      ledger = new MobileExecutionPolicies(c3.deps, () => now);
      await expect(ledger.issue(project, agent, facts, 'o', () => {})).rejects.toThrow('execution_policy_stale');

      const c4 = makeDeps(project.path, agent, {
        projects: vi.fn(async () => ({
          readable: true,
          projects: [{ id: 'proj-1', name: 'A', path: '/other-path', addedAt: '2026-01-01T00:00:00.000Z' }],
        })),
      });
      ledger = new MobileExecutionPolicies(c4.deps, () => now);
      await expect(ledger.issue(project, agent, facts, 'o', () => {})).rejects.toThrow('execution_policy_stale');

      // Unreadable primary WITH matching single row
      const cUnreadablePrimary = makeDeps(project.path, agent, {
        primary: vi.fn(async () => ({ readable: false, agents: [structuredClone(agent)] })),
      });
      ledger = new MobileExecutionPolicies(cUnreadablePrimary.deps, () => now);
      await expect(ledger.issue(project, agent, facts, 'o', () => {})).rejects.toThrow('execution_policy_stale');

      // Duplicate rows in primary
      const cDupRow = makeDeps(project.path, agent, {
        primary: vi.fn(async () => ({ readable: true, agents: [structuredClone(agent), structuredClone(agent)] })),
      });
      ledger = new MobileExecutionPolicies(cDupRow.deps, () => now);
      await expect(ledger.issue(project, agent, facts, 'o', () => {})).rejects.toThrow('execution_policy_stale');

      // Mismatched createdAt
      const cCreatedAtMismatch = makeDeps(project.path, agent, {
        primary: vi.fn(async () => ({ readable: true, agents: [makeAgent({ createdAt: '2026-05-05T00:00:00.000Z' })] })),
      });
      ledger = new MobileExecutionPolicies(cCreatedAtMismatch.deps, () => now);
      await expect(ledger.issue(project, agent, facts, 'o', () => {})).rejects.toThrow('execution_policy_stale');

      // Disposed agent / missing createdAt
      const disposed = makeAgent({ disposedAt: '2026-02-01T00:00:00.000Z' });
      ledger = new MobileExecutionPolicies(makeDeps(project.path, disposed).deps, () => now);
      await expect(ledger.issue(project, disposed, facts, 'o', () => {})).rejects.toThrow('execution_policy_stale');

      const noCreatedAt = makeAgent({ createdAt: undefined });
      ledger = new MobileExecutionPolicies(makeDeps(project.path, noCreatedAt).deps, () => now);
      await expect(ledger.issue(project, noCreatedAt, facts, 'o', () => {})).rejects.toThrow('execution_policy_stale');

      // Corrupt stored policy rejected during issue
      const corruptPolicy = makeAgent({ sandbox: null as unknown as DurableAgentConfig['sandbox'] });
      ledger = new MobileExecutionPolicies(makeDeps(project.path, corruptPolicy).deps, () => now);
      await expect(ledger.issue(project, corruptPolicy, facts, 'o', () => {})).rejects.toThrow('Saved execution policies cannot be null');

      // Selected diverges from cached/primary
      ledger = new MobileExecutionPolicies(makeDeps(project.path, agent).deps, () => now);
      await expect(ledger.issue(project, { ...agent, name: 'Different' }, facts, 'o', () => {})).rejects.toThrow('execution_policy_stale');

      // Missing registration lease
      const c8 = makeDeps(project.path, agent, { registration: vi.fn(async () => undefined) });
      ledger = new MobileExecutionPolicies(c8.deps, () => now);
      await expect(ledger.issue(project, agent, facts, 'o', () => {})).rejects.toThrow('execution_policy_stale');
    });

    it('closes registration lease if post-registration guard fails during issue', async () => {
      const agent = makeAgent();
      const ctx = makeDeps(project.path, agent);
      ctx.setWitnessCurrent(false);
      ledger = new MobileExecutionPolicies(ctx.deps, () => now);

      await expect(ledger.issue(project, agent, facts, 'o', () => {})).rejects.toThrow('execution_policy_stale');
      expect(ctx.closeSpy).toHaveBeenCalledTimes(1);
    });

    it('enforces guard checks on take, precondition.prepare, and precondition.check across every fence', async () => {
      const agent = makeAgent();
      let settingsOk = true;
      let factsOk = true;
      let authOk = true;
      const ctx = makeDeps(project.path, agent, {
        settings: vi.fn(() => () => { if (!settingsOk) throw new MobileControlError('execution_policy_stale', 409); }) as unknown as MobileExecutionPolicyDeps['settings'],
        facts: vi.fn(() => () => { if (!factsOk) throw new MobileControlError('execution_policy_stale', 409); }) as unknown as MobileExecutionPolicyDeps['facts'],
      });
      ledger = new MobileExecutionPolicies(ctx.deps, () => now);

      const id = await ledger.issue(project, agent, facts, 'owner-1', () => {
        if (!authOk) throw new Error('pairing revoked');
      });

      expectMobileError(() => ledger.take(undefined, project, agent, 'owner-1'), 'execution_policy_stale', 409);
      expectMobileError(() => ledger.take(id, project, agent, 'wrong-owner'), 'execution_policy_stale', 409);
      expectMobileError(() => ledger.take(id, { ...project, id: 'other' }, agent, 'owner-1'), 'execution_policy_stale', 409);
      expectMobileError(() => ledger.take(id, { ...project, path: '/other' }, agent, 'owner-1'), 'execution_policy_stale', 409);
      expectMobileError(() => ledger.take(id, project, { ...agent, name: 'Changed' }, 'owner-1'), 'execution_policy_stale', 409);

      // Auth revoked after issue
      authOk = false;
      expect(() => ledger.take(id, project, agent, 'owner-1')).toThrow('pairing revoked');
      authOk = true;

      // Generation pending (same generation number) and generation changed
      ctx.setGeneration({ generation: 1, pending: true });
      expectMobileError(() => ledger.take(id, project, agent, 'owner-1'), 'execution_policy_stale', 409);
      ctx.setGeneration({ generation: 2, pending: false });
      expectMobileError(() => ledger.take(id, project, agent, 'owner-1'), 'execution_policy_stale', 409);
      ctx.setGeneration({ generation: 1, pending: false });

      // Registration, witness, settings, facts, cache checks
      ctx.setRegistrationCurrent(false);
      expectMobileError(() => ledger.take(id, project, agent, 'owner-1'), 'execution_policy_stale', 409);
      ctx.setRegistrationCurrent(true);

      ctx.setWitnessCurrent(false);
      expectMobileError(() => ledger.take(id, project, agent, 'owner-1'), 'execution_policy_stale', 409);
      ctx.setWitnessCurrent(true);

      settingsOk = false;
      expectMobileError(() => ledger.take(id, project, agent, 'owner-1'), 'execution_policy_stale', 409);
      settingsOk = true;

      factsOk = false;
      expectMobileError(() => ledger.take(id, project, agent, 'owner-1'), 'execution_policy_stale', 409);
      factsOk = true;

      ctx.setCached({ ...agent, model: 'new-model' });
      expectMobileError(() => ledger.take(id, project, agent, 'owner-1'), 'execution_policy_stale', 409);
      ctx.setCached(undefined);

      // Guard runs again inside commit.assertAuthorized(), precondition.prepare(), and precondition.check()
      const commit = ledger.take(id, project, agent, 'owner-1');
      expect(() => commit.assertAuthorized()).not.toThrow();
      authOk = false;
      expect(() => commit.assertAuthorized()).toThrow('pairing revoked');
      authOk = true;

      ctx.setWitnessCurrent(false);
      await expect(commit.precondition.prepare()).rejects.toThrow('execution_policy_stale');
      ctx.setWitnessCurrent(true);

      await commit.precondition.prepare();
      ctx.setWitnessCurrent(false);
      expectMobileError(() => commit.precondition.check(agent), 'execution_policy_stale', 409);
      ctx.setWitnessCurrent(true);

      expectMobileError(() => commit.precondition.check({ ...agent, name: 'Drifted' }), 'execution_policy_stale', 409);

      // clear() sets active = false, which fails guard even on an already-taken handle
      ledger.clear();
      await expect(commit.precondition.prepare()).rejects.toThrow('execution_policy_stale');
      await commit.release();
      expect(ctx.closeSpy).toHaveBeenCalledTimes(1);
    });

    it('enforces per-owner (16) and global (128) bounds for stored & in-flight preparations, deletes consumed entries, and prunes on issue/timer', async () => {
      vi.useFakeTimers();
      const agent = makeAgent();
      const ctx = makeDeps(project.path, agent);
      ledger = new MobileExecutionPolicies(ctx.deps, () => now);

      // Fill 16 slots for owner-A; 17th rejected immediately BEFORE any async project lookup
      const ownerAIds: string[] = [];
      for (let i = 0; i < 16; i++) {
        ownerAIds.push(await ledger.issue(project, agent, facts, `pair-${i}`, () => {}, 'owner-A'));
      }
      vi.mocked(ctx.deps.projects!).mockClear();
      await expect(ledger.issue(project, agent, facts, 'pair-16', () => {}, 'owner-A')).rejects.toThrow('execution_policy_busy');
      expect(ctx.deps.projects).not.toHaveBeenCalled();

      // Consuming one entry deletes it from the map and frees capacity immediately
      const taken = ledger.take(ownerAIds[0], project, agent, 'pair-0');
      await taken.precondition.prepare();
      taken.precondition.check(agent);
      await taken.release();
      await expect(ledger.issue(project, agent, facts, 'pair-replaced', () => {}, 'owner-A')).resolves.toMatch(/^[0-9a-f]{48}$/);

      // Advancing past TTL without firing the 60s timer still frees capacity via issue()'s upfront prune()
      now += 10 * 60_000;
      const reclaimed = await ledger.issue(project, agent, facts, 'pair-reclaimed', () => {}, 'owner-A');
      expect(reclaimed).toMatch(/^[0-9a-f]{48}$/);

      // Fire 60s timer after TTL expires to confirm background timer prune closes the remaining entry
      now += 10 * 60_000;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(vi.getTimerCount()).toBe(0);

      // Global 128 bound across distinct owners (sequentially exercises preparing++ / preparing--)
      for (let i = 0; i < 128; i++) {
        await ledger.issue(project, agent, facts, `global-${i}`, () => {}, `cap-${Math.floor(i / 8)}`);
      }
      await expect(ledger.issue(project, agent, facts, 'global-128', () => {}, 'cap-extra')).rejects.toThrow('execution_policy_busy');
      ledger.clear();

      // In-flight preparing count enforces BOTH global (128) and per-owner (16) limits and preserves remaining > 0 on partial finish
      const gateAll = makeDeferred<void>();
      const gateFirst = makeDeferred<void>();
      let callCount = 0;
      const gatedDeps = makeDeps(project.path, agent, {
        projects: vi.fn(async () => {
          const n = callCount++;
          await (n === 0 ? gateFirst.promise : gateAll.promise);
          return { readable: true, projects: [{ id: 'proj-1', name: 'P', path: project.path, addedAt: '2026-01-01T00:00:00.000Z' }] };
        }),
      });
      ledger = new MobileExecutionPolicies(gatedDeps.deps, () => now);

      // Start 2 concurrent for owner-X; let first finish while second remains in-flight (remaining = 1)
      const pFirst = ledger.issue(project, agent, facts, 'x-0', () => {}, 'owner-X');
      const pSecond = ledger.issue(project, agent, facts, 'x-1', () => {}, 'owner-X');
      gateFirst.resolve();
      await pFirst;
      // Now owner-X has 1 stored + 1 in-flight = 2; adding 14 more reaches 16, 15th must reject immediately before projects()
      const restOwnerX = Array.from({ length: 14 }, (_, i) => ledger.issue(project, agent, facts, `x-${i + 2}`, () => {}, 'owner-X'));
      let xOverflowRejected = false;
      const xOverflow = ledger.issue(project, agent, facts, 'x-overflow', () => {}, 'owner-X').catch((err) => {
        xOverflowRejected = true;
        return err;
      });
      await Promise.resolve();

      // Fill remaining 112 global in-flight slots across other owners (total 128); 129th must reject immediately before projects()
      const others = Array.from({ length: 112 }, (_, i) => ledger.issue(project, agent, facts, `g-${i}`, () => {}, `other-${Math.floor(i / 8)}`));
      let gOverflowRejected = false;
      const gOverflow = ledger.issue(project, agent, facts, 'g-overflow', () => {}, 'other-overflow').catch((err) => {
        gOverflowRejected = true;
        return err;
      });
      await Promise.resolve();

      gateAll.resolve();
      expect(xOverflowRejected).toBe(true);
      expect(await xOverflow).toBeInstanceOf(MobileControlError);
      expect(((await xOverflow) as MobileControlError).code).toBe('execution_policy_busy');
      expect(gOverflowRejected).toBe(true);
      expect(await gOverflow).toBeInstanceOf(MobileControlError);
      expect(((await gOverflow) as MobileControlError).code).toBe('execution_policy_busy');
      await Promise.all([pSecond, ...restOwnerX, ...others]);
    });

    it('default deps use strict peeks, settings fence detects file changes, and facts fence validates provider, runtime, driver, and receipt', async () => {
      const root = mkTempDir();
      fs.mkdirSync(path.join(root, '.clubhouse'), { recursive: true });
      const settingsPath = path.join(root, '.clubhouse', 'settings.json');
      const agent = makeAgent({ runtimeMode: 'chat' });

      // Exercise default projects() and primary() strict flags
      factMocks.peekProjectsChecked.mockResolvedValue({
        readable: true,
        projects: [{ id: 'proj-1', name: 'Proj', path: root, addedAt: '2026-01-01T00:00:00.000Z' }],
      });
      factMocks.peekDurableConfigsChecked.mockResolvedValue({
        readable: true,
        agents: [structuredClone(agent)],
      });

      let receiptOk = true;
      let providerState: 'ok' | 'unavailable' = 'ok';
      let providerValue = 'codex-cli';
      let providerObj: OrchestratorProvider | undefined = { id: 'codex-cli' } as OrchestratorProvider;
      let runtimeState: 'ok' | 'unavailable' = 'ok';
      let runtimeMode: 'chat' | 'terminal' = 'chat';
      let driverAvailable: unknown = { id: 'codex_app_server' };

      factMocks.captureDisplayProvider.mockImplementation(() => ({
        selection: providerState === 'ok' ? { state: 'ok', value: providerValue, inputs: [] } : { state: 'unavailable', inputs: [] },
        provider: providerObj,
        receipt: { current: () => receiptOk },
        matchesTarget: () => true,
      }));
      factMocks.readRuntimeModeForDisplay.mockImplementation((_provider: string, override?: unknown) => {
        if (runtimeState !== 'ok') return { state: 'unavailable', inputs: [] };
        // Respect agent runtimeMode override when set (so omitting target.agent.runtimeMode changes resolved mode)
        const mode = override === 'terminal' ? 'terminal' : override === 'chat' ? runtimeMode : 'terminal';
        return { state: 'ok', value: { mode, driver: 'codex_app_server' }, inputs: [] };
      });
      factMocks.resolveChatDriver.mockImplementation(() => driverAvailable);

      const baseOverrides = makeDeps(root, agent);
      // Keep only generation/cached/witness/registration mocked so default projects, primary, settings, and facts execute
      ledger = new MobileExecutionPolicies({
        generation: baseOverrides.deps.generation,
        cached: baseOverrides.deps.cached,
        witness: baseOverrides.deps.witness,
        registration: baseOverrides.deps.registration,
      }, () => now);

      // Happy path: chat mode with available chat driver forwards target.agent.runtimeMode override
      const id = await ledger.issue({ id: 'proj-1', path: root }, agent, { provider: 'codex-cli', runtime: 'chat' }, 'o1', () => {});
      expect(factMocks.peekProjectsChecked).toHaveBeenCalledWith({ strict: true });
      expect(factMocks.peekDurableConfigsChecked).toHaveBeenCalledWith(root, { strict: true });
      expect(factMocks.readRuntimeModeForDisplay).toHaveBeenCalledWith('codex-cli', 'chat');

      // Receipt invalidated -> take fails
      receiptOk = false;
      expectMobileError(() => ledger.take(id, { id: 'proj-1', path: root }, agent, 'o1'), 'execution_policy_stale', 409);
      receiptOk = true;

      // Runtime mode flips from chat to terminal -> take fails
      runtimeMode = 'terminal';
      expectMobileError(() => ledger.take(id, { id: 'proj-1', path: root }, agent, 'o1'), 'execution_policy_stale', 409);
      runtimeMode = 'chat';

      // Driver disappears (mode=chat without driver resolves to terminal) -> take fails, while terminal issue succeeds
      driverAvailable = undefined;
      expectMobileError(() => ledger.take(id, { id: 'proj-1', path: root }, agent, 'o1'), 'execution_policy_stale', 409);
      await expect(ledger.issue({ id: 'proj-1', path: root }, agent, { provider: 'codex-cli', runtime: 'terminal' }, 'o1', () => {})).resolves.toMatch(/^[0-9a-f]{48}$/);
      driverAvailable = { id: 'codex_app_server' };

      // Terminal mode with driver still resolves to terminal (not chat) and fails before acquiring registration lease
      runtimeMode = 'terminal';
      vi.mocked(baseOverrides.deps.registration!).mockClear();
      await expect(ledger.issue({ id: 'proj-1', path: root }, agent, { provider: 'codex-cli', runtime: 'chat' }, 'o1', () => {})).rejects.toThrow('execution_policy_stale');
      expect(baseOverrides.deps.registration).not.toHaveBeenCalled();
      await expect(ledger.issue({ id: 'proj-1', path: root }, agent, { provider: 'codex-cli', runtime: 'terminal' }, 'o1', () => {})).resolves.toMatch(/^[0-9a-f]{48}$/);
      runtimeMode = 'chat';

      // Provider selection unavailable / missing provider / provider mismatch / runtime read unavailable
      providerState = 'unavailable';
      await expect(ledger.issue({ id: 'proj-1', path: root }, agent, { provider: 'codex-cli', runtime: 'chat' }, 'o1', () => {})).rejects.toThrow('execution_policy_stale');
      providerState = 'ok';

      providerObj = undefined;
      await expect(ledger.issue({ id: 'proj-1', path: root }, agent, { provider: 'codex-cli', runtime: 'chat' }, 'o1', () => {})).rejects.toThrow('execution_policy_stale');
      providerObj = { id: 'codex-cli' } as OrchestratorProvider;

      providerValue = 'claude-code';
      await expect(ledger.issue({ id: 'proj-1', path: root }, agent, { provider: 'codex-cli', runtime: 'chat' }, 'o1', () => {})).rejects.toThrow('execution_policy_stale');
      providerValue = 'codex-cli';

      runtimeState = 'unavailable';
      await expect(ledger.issue({ id: 'proj-1', path: root }, agent, { provider: 'codex-cli', runtime: 'chat' }, 'o1', () => {})).rejects.toThrow('execution_policy_stale');
      runtimeState = 'ok';

      // Settings file creation, valid-to-different-valid content change, and corruption all invalidate handle
      const c1 = ledger.take(id, { id: 'proj-1', path: root }, agent, 'o1');
      await c1.release();
      fs.writeFileSync(settingsPath, JSON.stringify({ theme: 'dark' }), 'utf8');
      expectMobileError(() => ledger.take(id, { id: 'proj-1', path: root }, agent, 'o1'), 'execution_policy_stale', 409);

      const id2 = await ledger.issue({ id: 'proj-1', path: root }, agent, { provider: 'codex-cli', runtime: 'chat' }, 'o1', () => {});
      // Replacing with another valid same-length settings JSON must still invalidate the hash fence
      fs.writeFileSync(settingsPath, JSON.stringify({ theme: 'blue' }), 'utf8');
      expectMobileError(() => ledger.take(id2, { id: 'proj-1', path: root }, agent, 'o1'), 'execution_policy_stale', 409);

      const id3 = await ledger.issue({ id: 'proj-1', path: root }, agent, { provider: 'codex-cli', runtime: 'chat' }, 'o1', () => {});
      fs.writeFileSync(settingsPath, '{corrupt', 'utf8');
      expectMobileError(() => ledger.take(id3, { id: 'proj-1', path: root }, agent, 'o1'), 'execution_policy_stale', 409);
      await expect(ledger.issue({ id: 'proj-1', path: root }, agent, { provider: 'codex-cli', runtime: 'chat' }, 'o1', () => {})).rejects.toThrow('execution_policy_stale');
    });
  });
});
