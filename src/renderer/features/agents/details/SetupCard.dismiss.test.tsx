import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent } from '../../../../shared/types';
import type { ManagedAgentSetup, ManagedAgentStatus } from '../../../../shared/managed-agents-types';
import { useAgentDetailsStore } from './detailsStore';
import { SetupCard } from './SetupCard';

/**
 * A Dismiss that failed may still have applied (#5354). The card reads the status once more, for the
 * agent on screen only, and shows what is recorded. It never retries and never claims a rollback.
 */

const agentA: Agent = { id: 'a1', projectId: 'p1', name: 'scout', kind: 'durable', status: 'running', color: 'teal', orchestrator: 'claude-code' };
const agentB: Agent = { ...agentA, id: 'b1', name: 'rover' };
const setup: ManagedAgentSetup = { version: 1, blocks: [], skills: [], mcps: [] };
const m = () => window.clubhouse.managed;
const BACKUP = '~/.clubhouse/managed-agents/before-managed/a1';

const status = (migrated: boolean): ManagedAgentStatus => ({
  managed: true, running: true, waiting: false, changes: [], cliChanged: false,
  ...(migrated ? { migrated: { from: 'clubhouse-mode', backup: BACKUP } } : {}),
}) as ManagedAgentStatus;
const ok = (value: ManagedAgentStatus) => ({ ok: true, value }) as never;

function card(agent: Agent) {
  return <SetupCard agent={agent} projectPath="/work/proj" setup={setup} runsOn="Claude Code" />;
}

/** Status answers per agent, in order; the last answer repeats. A function answer runs per read. */
function answers(byAgent: Record<string, Array<ManagedAgentStatus | (() => Promise<unknown>)>>) {
  const reads: Record<string, number> = {};
  return vi.spyOn(m(), 'status').mockImplementation((async (_path: string, id: string) => {
    const list = byAgent[id];
    const i = Math.min(reads[id] ?? 0, list.length - 1);
    reads[id] = (reads[id] ?? 0) + 1;
    const next = list[i];
    return typeof next === 'function' ? next() : ok(next);
  }) as never);
}

const clickDismiss = async () => { await act(async () => { fireEvent.click(screen.getByTestId('details-setup-migrated-dismiss')); }); };

beforeEach(() => {
  vi.restoreAllMocks();
  useAgentDetailsStore.setState({ open: true, settingsOpen: true, focus: null });
  vi.spyOn(m(), 'listTemplates').mockResolvedValue({ ok: true, value: [] } as never);
  vi.spyOn(m(), 'listParts').mockResolvedValue({ ok: true, value: [] } as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Setup card after a failed Dismiss (#5354)', () => {
  it('hides the notice and shows no error when the re-read says it was dismissed', async () => {
    // The first read is the card's own; the second is the one after the failure.
    const read = answers({ a1: [status(true), status(false)] });
    const dismiss = vi.spyOn(m(), 'dismissMigrationNotice').mockRejectedValue(new Error('reply lost'));
    render(card(agentA));
    await screen.findByTestId('details-setup-migrated');
    await clickDismiss();
    await waitFor(() => expect(screen.queryByTestId('details-setup-migrated')).toBeNull());
    expect(screen.queryByTestId('details-setup-migrated-error')).toBeNull();
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('keeps the notice and shows the error when the re-read says it is still there', async () => {
    answers({ a1: [status(true)] });
    const dismiss = vi.spyOn(m(), 'dismissMigrationNotice').mockResolvedValue({ ok: false, code: 'failed', message: 'Disk is full.' } as never);
    render(card(agentA));
    await screen.findByTestId('details-setup-migrated');
    await clickDismiss();
    expect(await screen.findByTestId('details-setup-migrated-error')).toHaveTextContent('Disk is full.');
    expect(screen.getByTestId('details-setup-migrated')).toBeTruthy();
    expect(screen.getByTestId('details-setup-migrated-dismiss')).not.toBeDisabled();
    expect(dismiss).toHaveBeenCalledTimes(1);
  });

  it('says the notice may be out of date when the re-read fails too', async () => {
    const read = answers({ a1: [status(true), async () => { throw new Error('offline'); }] });
    vi.spyOn(m(), 'dismissMigrationNotice').mockResolvedValue({ ok: false, code: 'failed', message: 'Disk is full.' } as never);
    render(card(agentA));
    await screen.findByTestId('details-setup-migrated');
    await clickDismiss();
    expect(await screen.findByTestId('details-setup-migrated-error')).toHaveTextContent("Disk is full. Couldn't refresh, so this notice may be out of date.");
    expect(read).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('details-setup-migrated-dismiss')).not.toBeDisabled();
  });

  it('does not paint a failed Dismiss onto the next agent, or read for it', async () => {
    let fail!: (err: Error) => void;
    const read = answers({ a1: [status(true)], b1: [status(true)] });
    vi.spyOn(m(), 'dismissMigrationNotice').mockImplementation(() => new Promise((_, reject) => { fail = reject; }) as never);
    const view = render(card(agentA));
    await screen.findByTestId('details-setup-migrated');
    await clickDismiss();
    expect(screen.getByTestId('details-setup-migrated-dismiss')).toBeDisabled();
    view.rerender(card(agentB));
    await waitFor(() => expect(read).toHaveBeenCalledWith('/work/proj', 'b1'));
    await screen.findByTestId('details-setup-migrated');
    const readsBefore = read.mock.calls.length;
    await act(async () => { fail(new Error('late')); });
    expect(screen.queryByTestId('details-setup-migrated-error')).toBeNull();
    expect(screen.getByTestId('details-setup-migrated-dismiss')).not.toBeDisabled();
    expect(read.mock.calls.length).toBe(readsBefore);
  });

  it('does not paint a re-read that finishes after the agent changed', async () => {
    let finish!: (value: unknown) => void;
    // a1's second read waits; b1 still has its notice.
    answers({ a1: [status(true), () => new Promise((resolve) => { finish = resolve; })], b1: [status(true)] });
    vi.spyOn(m(), 'dismissMigrationNotice').mockResolvedValue({ ok: false, code: 'failed', message: 'Disk is full.' } as never);
    const view = render(card(agentA));
    await screen.findByTestId('details-setup-migrated');
    await clickDismiss();
    await waitFor(() => expect(finish).toBeTypeOf('function'));
    view.rerender(card(agentB));
    await screen.findByTestId('details-setup-migrated');
    await act(async () => { finish(ok(status(false))); });
    // a1's "gone" answer is not b1's.
    expect(screen.getByTestId('details-setup-migrated')).toBeTruthy();
    expect(screen.queryByTestId('details-setup-migrated-error')).toBeNull();
    expect(screen.getByTestId('details-setup-migrated-dismiss')).not.toBeDisabled();
  });

  it('does not paint a failed re-read onto the next agent', async () => {
    let fail!: (err: Error) => void;
    answers({ a1: [status(true), () => new Promise((_, reject) => { fail = reject; })], b1: [status(true)] });
    vi.spyOn(m(), 'dismissMigrationNotice').mockResolvedValue({ ok: false, code: 'failed', message: 'Disk is full.' } as never);
    const view = render(card(agentA));
    await screen.findByTestId('details-setup-migrated');
    await clickDismiss();
    await waitFor(() => expect(fail).toBeTypeOf('function'));
    view.rerender(card(agentB));
    await screen.findByTestId('details-setup-migrated');
    await act(async () => { fail(new Error('offline')); });
    expect(screen.queryByTestId('details-setup-migrated-error')).toBeNull();
  });

  it('shows nothing stale when the agent comes back after a dismiss was left in flight', async () => {
    let fail!: (err: Error) => void;
    answers({ a1: [status(true)], b1: [status(true)] });
    vi.spyOn(m(), 'dismissMigrationNotice').mockImplementation(() => new Promise((_, reject) => { fail = reject; }) as never);
    const view = render(card(agentA));
    await screen.findByTestId('details-setup-migrated');
    await clickDismiss();
    view.rerender(card(agentB));
    await screen.findByTestId('details-setup-migrated');
    view.rerender(card(agentA));
    await screen.findByTestId('details-setup-migrated');
    await act(async () => { fail(new Error('late')); });
    expect(screen.queryByTestId('details-setup-migrated-error')).toBeNull();
    expect(screen.getByTestId('details-setup-migrated-dismiss')).not.toBeDisabled();
  });

  it('ends quietly when the card goes away mid re-read', async () => {
    let finish!: (value: unknown) => void;
    answers({ a1: [status(true), () => new Promise((resolve) => { finish = resolve; })] });
    const dismiss = vi.spyOn(m(), 'dismissMigrationNotice').mockResolvedValue({ ok: false, code: 'failed', message: 'Disk is full.' } as never);
    const view = render(card(agentA));
    await screen.findByTestId('details-setup-migrated');
    await clickDismiss();
    await waitFor(() => expect(finish).toBeTypeOf('function'));
    view.unmount();
    await act(async () => { finish(ok(status(false))); });
    // Vitest fails the run on an unhandled rejection or a thrown error, so reaching here is the check.
    expect(dismiss).toHaveBeenCalledTimes(1);
  });
});
