import * as pty from 'node-pty';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig } from '../../shared/types';

// Use the real review, delete, helper cascade, stop, and PTY code with fake records and processes.
vi.mock('node-pty', () => ({ spawn: vi.fn() }));
// Give validateSpawnCwd a synthetic directory, as in pty-manager.test.ts.
vi.mock('fs/promises', async (importOriginal) => ({
  ...await importOriginal<typeof import('fs/promises')>(),
  realpath: async (cwd: string) => cwd,
  stat: async () => ({ isDirectory: () => true }),
}));
vi.mock('./agent-config', () => ({ getDurableConfig: vi.fn(), deleteForce: vi.fn(), resolveHelpersForDelete: vi.fn() }));
vi.mock('./agent-system', async () => ({
  killAgent: (await import('./agent-stop')).killAgent,
  isAgentRunning: (await import('./pty-manager')).isRunning,
}));
vi.mock('./agent-registry', () => ({
  agentRegistry: { getAllRegistrations: () => new Map(), get: () => undefined },
  resolveOrchestrator: async () => ({ getExitCommand: () => '/exit\r' }),
}));
vi.mock('./agent-running', async () => ({ isAgentRunning: (await import('./pty-manager')).isRunning }));
vi.mock('./agent-runtime', () => ({ isChatAgent: () => false }));
vi.mock('./agent-runtime/chat-spawn', () => ({ cancelChatStart: async () => false }));
vi.mock('./agent-runtime/sleep-reason', () => ({ noteKillRequest: vi.fn() }));
vi.mock('./headless-manager', () => ({ isHeadless: () => false }));
vi.mock('./helper-index', () => ({ listHelpersEverywhere: vi.fn() }));
vi.mock('./dispatcher/dispatcher-service', () => ({ isDispatcherPath: () => false, isDispatcherIdentityAgentId: () => false }));

import { deleteForce, getDurableConfig, resolveHelpersForDelete } from './agent-config';
import { deleteAgent } from './agent-delete';
import { killAgent } from './agent-stop';
import { withDeleteReview, type DeleteReviewProgress } from './delete-review-guard';
import { listHelpersEverywhere } from './helper-index';
import { isRunning, isStopping, kill, resize, spawn } from './pty-manager';

const lead: DurableAgentConfig = { id: 'agent_lead', name: 'Lead', color: 'indigo', createdAt: 'x' };
const helper: DurableAgentConfig = { id: 'agent_helper', name: 'Scout', color: 'blue', createdAt: 'x', parentAgentId: lead.id };
const EXPIRED = 'This batch approval expired.';
const EXIT = '/exit\r';
const EOF = '\x04';
const STOP_STEPS = [EXIT, EOF, 'SIGTERM', 'kill'];

async function startTerminal(agentId: string, cwd: string) {
  const steps: string[] = [];
  const process = {
    pid: 4242,
    onData: vi.fn(),
    onExit: vi.fn<(callback: (event: { exitCode: number }) => void) => void>(),
    resize: vi.fn(),
    write: (input: string) => { steps.push(input); },
    kill: (signal?: string) => { steps.push(signal ?? 'kill'); },
  };
  const onExit = vi.fn();
  vi.mocked(pty.spawn).mockReturnValueOnce(process as unknown as pty.IPty);
  await spawn(agentId, cwd, 'fixture-cli', [], undefined, onExit);
  resize(agentId, 120, 30);
  steps.length = 0;
  return { steps, onExit, exit: (exitCode: number) => process.onExit.mock.calls[0][0]({ exitCode }) };
}

describe('force-quit during a reviewed delete (#6824)', () => {
  const project = '/fixture/delete-force-quit';
  let terminal: Awaited<ReturnType<typeof startTerminal>>;
  const progress = new Set<DeleteReviewProgress>();

  const reviewedDelete = (validFor: number, disposeHelpers = false) => {
    const until = Date.now() + validFor;
    const assertApproved = () => { if (Date.now() >= until) throw new Error(EXPIRED); };
    return withDeleteReview(async () => assertApproved(), () => deleteAgent(project, lead.id, {
      mode: 'force', ...(disposeHelpers && { helpers: 'dispose' }),
    }), undefined, assertApproved, { force: false, progress });
  };

  beforeEach(async () => {
    vi.mocked(getDurableConfig).mockResolvedValue({ ...lead, worktreePath: project });
    vi.mocked(deleteForce).mockResolvedValue({ ok: true, message: 'Deleted' });
    vi.mocked(listHelpersEverywhere).mockResolvedValue([]);
    progress.clear();
    terminal = await startTerminal(lead.id, project);
    vi.useFakeTimers();
  });

  afterEach(() => {
    kill(lead.id);
    kill(helper.id);
    vi.useRealTimers();
  });

  // Given a live terminal and a current delete approval
  // When the CLI ignores the exit command, EOF and SIGTERM
  // Then the final kill finishes the stop and the delete can proceed
  it('runs every step while the approval holds', async () => {
    const deleting = reviewedDelete(20_000);
    await vi.advanceTimersByTimeAsync(9_000);

    await expect(deleting).resolves.toMatchObject({ ok: true, deleted: true });
    expect(terminal.steps).toEqual(STOP_STEPS);
    expect(isRunning(lead.id)).toBe(false);
    expect(progress).toEqual(new Set(['stopped']));
    expect(deleteForce).toHaveBeenCalledExactlyOnceWith(project, lead.id);
  });

  const expiryCases = [
    { step: 'EOF', at: 3_000, allowed: [EXIT] },
    { step: 'SIGTERM', at: 6_000, allowed: [EXIT, EOF] },
    { step: 'the final kill', at: 9_000, allowed: [EXIT, EOF, 'SIGTERM'] },
  ];

  // Given a reviewed delete that has submitted the terminal stop
  // When approval expires before EOF, SIGTERM or the final kill
  // Then the delete reports the refusal, drops the remaining steps and clears the stopping state
  it.each(expiryCases)('withdraws the stop when approval expires before $step', async ({ at, allowed }) => {
    const done = vi.fn();
    void reviewedDelete(at).then(done, done);
    await vi.advanceTimersByTimeAsync(0);
    expect(terminal.steps).toEqual([EXIT]);
    expect(isStopping(lead.id)).toBe(true);

    await vi.advanceTimersByTimeAsync(at);
    expect(terminal.steps).toEqual(allowed);
    expect(done).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      ok: false, stopFailed: 'stop_failed', message: expect.stringContaining(EXPIRED),
    }));

    await vi.advanceTimersByTimeAsync(12_000);
    expect(terminal.steps).toEqual(allowed);
    expect(isRunning(lead.id)).toBe(true);
    expect(isStopping(lead.id)).toBe(false);
    expect(progress.size).toBe(0);
    expect(deleteForce).not.toHaveBeenCalled();
  });

  // Given a parent delete that is stopping a running helper first
  // When approval expires at the helper's SIGTERM step
  // Then the cascade reports the refusal and leaves both agents and their records in place
  it('withdraws a running helper’s force-quit and reports why', async () => {
    const scout = await startTerminal(helper.id, project);
    vi.mocked(listHelpersEverywhere).mockResolvedValue([{ projectPath: project, config: helper }]);
    vi.mocked(resolveHelpersForDelete).mockResolvedValue({ ok: true, message: 'Checked' });

    const done = vi.fn();
    void reviewedDelete(6_000, true).then(done, done);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(scout.steps).toEqual([EXIT, EOF]);
    expect(done).toHaveBeenCalledExactlyOnceWith(new Error(EXPIRED));

    await vi.advanceTimersByTimeAsync(12_000);
    expect(scout.steps).toEqual([EXIT, EOF]);
    expect(isRunning(helper.id)).toBe(true);
    expect(isStopping(helper.id)).toBe(false);
    expect(terminal.steps).toEqual([]);
    expect(isRunning(lead.id)).toBe(true);
    expect(resolveHelpersForDelete).toHaveBeenCalledExactlyOnceWith(project, lead.id, 'dispose', { dryRun: true, force: undefined });
    expect(progress.size).toBe(0);
    expect(deleteForce).not.toHaveBeenCalled();
  });

  // Given SIGTERM was sent with current approval
  // When approval expires before the final kill and the CLI later reports its exit
  // Then Clubhouse still records that exit as caused by a stop
  it('preserves the exit classification after an authorized SIGTERM', async () => {
    const done = vi.fn();
    void reviewedDelete(9_000).then(done, done);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(terminal.steps).toEqual([EXIT, EOF, 'SIGTERM']);
    expect(isStopping(lead.id)).toBe(false);

    terminal.exit(143);
    expect(terminal.onExit).toHaveBeenCalledExactlyOnceWith(lead.id, 143, '', true);
  });

  // Given a reviewed stop is waiting for its first follow-up
  // When a person stops the same agent and the delete approval expires
  // Then the same stop sequence finishes and the delete reports the expired approval
  it('lets a later unrestricted stop finish the pending sequence', async () => {
    const deleting = reviewedDelete(3_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(isStopping(lead.id)).toBe(true);
    await killAgent(lead.id, project);
    await vi.advanceTimersByTimeAsync(8_000);

    expect(terminal.steps).toEqual(STOP_STEPS);
    expect(isRunning(lead.id)).toBe(false);
    await expect(deleting).resolves.toMatchObject({ ok: false, message: EXPIRED });
    expect(deleteForce).not.toHaveBeenCalled();
  });

  // Given a stop outside a delete with a precondition on its initial submission
  // When that precondition would refuse after submission
  // Then the existing follow-up steps still run to completion
  it('keeps an ordinary stop’s follow-ups unrestricted', async () => {
    const until = Date.now() + 3_000;
    const beforeStop = vi.fn(() => { if (Date.now() >= until) throw new Error('Stop preparation expired.'); });
    const stopping = killAgent(lead.id, project, undefined, 'user', { waitForExit: true, throwOnFailure: true, beforeStop });
    await vi.advanceTimersByTimeAsync(9_000);

    await expect(stopping).resolves.toBeUndefined();
    expect(beforeStop).toHaveBeenCalled();
    expect(terminal.steps).toEqual(STOP_STEPS);
    expect(isRunning(lead.id)).toBe(false);
  });

  // Given an unrestricted terminal stop has started
  // When a reviewed delete joins that stop and its approval expires
  // Then the original stop finishes and the delete reports the expired approval
  it('keeps an already unrestricted stop running when a reviewed delete joins it', async () => {
    await killAgent(lead.id, project);
    const deleting = reviewedDelete(3_000);
    await vi.advanceTimersByTimeAsync(9_000);

    expect(terminal.steps).toEqual(STOP_STEPS);
    expect(isRunning(lead.id)).toBe(false);
    await expect(deleting).resolves.toMatchObject({ ok: false, message: EXPIRED });
    expect(deleteForce).not.toHaveBeenCalled();
  });

  // Given an expired review whose terminal stop was withdrawn
  // When the delete is retried with fresh approval
  // Then a new stop runs with that approval and the delete completes
  it('starts a fresh stop after a refused attempt', async () => {
    const done = vi.fn();
    void reviewedDelete(3_000).then(done, done);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(terminal.steps).toEqual([EXIT]);
    expect(done).toHaveBeenCalledOnce();

    const retry = reviewedDelete(20_000);
    await vi.advanceTimersByTimeAsync(9_000);
    await expect(retry).resolves.toMatchObject({ ok: true, deleted: true });
    expect(terminal.steps).toEqual([EXIT, ...STOP_STEPS]);
    expect(deleteForce).toHaveBeenCalledOnce();
  });
});
