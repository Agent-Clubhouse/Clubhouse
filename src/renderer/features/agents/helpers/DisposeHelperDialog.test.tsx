import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as path from 'path';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Agent, HelperDisposeChecks } from '../../../../shared/types';
import { useAgentStore } from '../../../stores/agentStore';
import { useToastStore } from '../../../stores/toastStore';
import { DisposeHelperDialog, type DisposeHelperTarget } from './DisposeHelperDialog';

const PROJECT = path.join('/work', 'proj');
const helper: DisposeHelperTarget = {
  id: 'h1', name: 'impl-ipc', projectId: 'p1', worktreePath: path.join(PROJECT, '.clubhouse', 'agents', 'impl-ipc'), status: 'sleeping',
};

let checks: HelperDisposeChecks;
let order: string[];

function setRail(status: Agent['status']) {
  useAgentStore.setState({ agents: { h1: { id: 'h1', projectId: 'p1', name: 'impl-ipc', kind: 'durable', status, color: 'teal' } } } as never);
}

beforeEach(() => {
  checks = { dirty: 0, unpushed: 0, unmerged: 0 };
  order = [];
  setRail('sleeping');
  window.clubhouse.agent.getDisposeChecks = vi.fn(async () => checks);
  window.clubhouse.agent.killAgent = vi.fn(async () => { order.push('kill'); });
  window.clubhouse.agent.disposeHelper = vi.fn(async () => { order.push('dispose'); return { ok: true, message: 'Deleted' }; });
  window.clubhouse.agent.reportDisposeDecision = vi.fn(async () => ({ ok: true, delivered: true, message: 'Reported' }));
});

afterEach(() => {
  useAgentStore.setState({ agents: {} } as never);
});

function renderDialog(props: Partial<Parameters<typeof DisposeHelperDialog>[0]> = {}) {
  const onClose = vi.fn();
  const onDisposed = vi.fn();
  const onDeclined = vi.fn();
  render(<DisposeHelperDialog helper={helper} projectPath={PROJECT} onClose={onClose} onDisposed={onDisposed} onDeclined={onDeclined} {...props} />);
  return { onClose, onDisposed, onDeclined };
}

describe('Delete helper dialog (#2232)', () => {
  it('deletes a clean helper with Delete as the main action', async () => {
    const { onClose, onDisposed } = renderDialog();
    const dialog = screen.getByTestId('dispose-helper-dialog');
    expect(dialog).toHaveTextContent('Delete impl-ipc?');
    expect(dialog).toHaveTextContent(path.join('.clubhouse', 'agents', 'impl-ipc'));
    const list = await screen.findByTestId('dispose-checks');
    expect(list).toHaveTextContent('No uncommitted files');
    expect(list).toHaveTextContent('Merged into the base branch');
    const confirm = screen.getByTestId('dispose-confirm');
    expect(confirm).toHaveTextContent(/^Delete$/);
    // Asleep: nothing to stop, so no Just sleep.
    expect(screen.queryByTestId('dispose-sleep')).not.toBeInTheDocument();

    fireEvent.click(confirm);
    await waitFor(() => expect(onDisposed).toHaveBeenCalled());
    // What the user saw goes with it, so main can tell if more is at risk after a stop.
    expect(window.clubhouse.agent.disposeHelper).toHaveBeenCalledWith(PROJECT, 'h1', undefined, { dirty: 0, unpushed: 0, unmerged: 0 });
    expect(window.clubhouse.agent.killAgent).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
    expect(useAgentStore.getState().agents.h1).toBeUndefined();
  });

  it('leaves stopping a running helper to main', async () => {
    setRail('running');
    renderDialog();
    await screen.findByTestId('dispose-checks');
    expect(screen.getByTestId('dispose-sleep')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('dispose-confirm'));
    await waitFor(() => expect(order).toEqual(['dispose']));
    expect(window.clubhouse.agent.killAgent).not.toHaveBeenCalled();
  });

  it('shows the new list and asks again when more is at risk after the stop', async () => {
    checks = { dirty: 1, unpushed: 0, unmerged: 0 };
    window.clubhouse.agent.disposeHelper = vi.fn(async () => ({
      ok: false, changed: true, stopped: true, message: 'impl-ipc saved more work before it stopped', checks: { dirty: 1, unpushed: 3, unmerged: 3 },
    }));
    const { onClose } = renderDialog();
    await screen.findByTestId('dispose-checks');
    fireEvent.click(screen.getByTestId('dispose-confirm'));
    expect(await screen.findByTestId('dispose-error')).toHaveTextContent(
      'impl-ipc saved more work before it stopped. Review what would be lost and confirm again. impl-ipc is stopped.',
    );
    expect(screen.getByTestId('dispose-checks')).toHaveTextContent('3 commits not pushed');
    expect(window.clubhouse.agent.disposeHelper).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    // Confirming again sends the new list as what the user saw.
    fireEvent.click(screen.getByTestId('dispose-confirm'));
    await waitFor(() => expect(window.clubhouse.agent.disposeHelper).toHaveBeenLastCalledWith(PROJECT, 'h1', true, { dirty: 1, unpushed: 3, unmerged: 3 }));
  });

  it('lists work at risk and forces only with Delete everything', async () => {
    checks = { dirty: 3, unpushed: 2, unmerged: 4 };
    renderDialog();
    const list = await screen.findByTestId('dispose-checks');
    const lines = within(list).getAllByRole('listitem');
    expect(lines[0]).toHaveTextContent('3 files not committed');
    expect(lines[0]).toHaveAttribute('data-check', 'risk');
    expect(lines[1]).toHaveTextContent('2 commits not pushed');
    expect(list).toHaveTextContent('4 commits not merged into the base branch');
    expect(screen.getByTestId('dispose-risk-note')).toHaveTextContent('to the Trash, where you can restore files. Changes that were only staged');
    const confirm = screen.getByTestId('dispose-confirm');
    expect(confirm).toHaveTextContent('Delete everything, including unsaved work');
    fireEvent.click(confirm);
    await waitFor(() => expect(window.clubhouse.agent.disposeHelper).toHaveBeenCalledWith(PROJECT, 'h1', true, { dirty: 3, unpushed: 2, unmerged: 4 }));
  });

  it('never offers force when a check couldn\'t run', async () => {
    checks = { dirty: 0, unpushed: 0, unmerged: null, error: 'couldn\'t check, its remote has never been fetched' };
    renderDialog();
    const list = await screen.findByTestId('dispose-checks');
    expect(list).toHaveTextContent('Couldn’t be checked because its remote has never been fetched');
    expect(screen.queryByTestId('dispose-confirm')).not.toBeInTheDocument();
    expect(screen.getByTestId('dispose-blocked-note')).toBeInTheDocument();
    // Nothing moves until the check runs.
    expect(screen.getByTestId('dispose-helper-dialog')).not.toHaveTextContent('Trash');

    // Check again runs the checks once more; once they pass, Dispose is back.
    checks = { dirty: 0, unpushed: 0, unmerged: 0 };
    fireEvent.click(screen.getByTestId('dispose-recheck'));
    await waitFor(() => expect(screen.getByTestId('dispose-confirm')).toHaveTextContent(/^Delete$/));
    expect(window.clubhouse.agent.getDisposeChecks).toHaveBeenCalledTimes(2);
  });

  it('still offers to delete everything when a check couldn\'t run but the folder can be moved', async () => {
    checks = { dirty: 0, unpushed: 0, unmerged: null, error: 'couldn\'t check, git failed', canDeleteAll: true };
    renderDialog();
    await screen.findByTestId('dispose-checks');
    expect(screen.getByTestId('dispose-blocked-note')).toHaveTextContent('Some files could not be listed. Everything in this folder will be deleted.');
    fireEvent.click(screen.getByRole('button', { name: 'Delete everything, including unsaved work' }));
    await waitFor(() => expect(window.clubhouse.agent.disposeHelper).toHaveBeenCalledWith(PROJECT, 'h1', true, checks));
  });

  it('erases only after the Trash refuses and a second, delayed confirmation', async () => {
    window.clubhouse.agent.disposeHelper = vi.fn()
      .mockResolvedValueOnce({ ok: false, message: 'Not moved to the Trash.', trashFailed: true })
      .mockResolvedValueOnce({ ok: true, message: 'Deleted' }) as never;
    const { onClose } = renderDialog();
    await screen.findByTestId('dispose-checks');
    fireEvent.click(screen.getByTestId('dispose-confirm'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Not moved to the Trash.');
    fireEvent.click(screen.getByRole('button', { name: 'Delete permanently\u2026' }));
    const final = screen.getByRole('button', { name: 'Delete permanently' });
    fireEvent.click(final);
    expect(window.clubhouse.agent.disposeHelper).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(final).toBeEnabled(), { timeout: 3000 });
    fireEvent.click(final);
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(window.clubhouse.agent.disposeHelper).toHaveBeenLastCalledWith(PROJECT, 'h1', undefined, { dirty: 0, unpushed: 0, unmerged: 0 }, true);
  });

  it.each([
    ['refuses', () => Promise.resolve({ ok: false, message: 'impl-ipc is changing state. Try again.' }), 'impl-ipc is changing state. Try again.'],
    ['fails', () => Promise.reject(new Error('Error invoking remote method')), 'Some files may already be gone.'],
  ])('says so when the permanent delete itself %s', async (_how, answer, text) => {
    window.clubhouse.agent.disposeHelper = vi.fn()
      .mockResolvedValueOnce({ ok: false, message: 'Not moved to the Trash.', trashFailed: true })
      .mockImplementationOnce(answer) as never;
    const { onClose } = renderDialog();
    await screen.findByTestId('dispose-checks');
    fireEvent.click(screen.getByTestId('dispose-confirm'));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete permanently\u2026' }));
    const final = screen.getByRole('button', { name: 'Delete permanently' });
    await waitFor(() => expect(final).toBeEnabled(), { timeout: 3000 });
    fireEvent.click(final);
    const error = await screen.findByTestId('dispose-error');
    expect(error).toHaveTextContent(text);
    // Erasing can stop part way.
    expect(error).not.toHaveTextContent('Nothing was deleted');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('lists an unfinished Git operation as work that would be lost', async () => {
    checks = { dirty: 0, unpushed: 0, unmerged: 0, unfinished: 'rebase' };
    renderDialog();
    const list = await screen.findByTestId('dispose-checks');
    expect(list).toHaveTextContent('Unfinished rebase');
    expect(list).not.toHaveTextContent('No uncommitted files');
    fireEvent.click(screen.getByRole('button', { name: 'Delete everything, including unsaved work' }));
    await waitFor(() => expect(window.clubhouse.agent.disposeHelper).toHaveBeenCalledWith(PROJECT, 'h1', true, checks));
  });

  it('tells the person about a commit the delete could not keep', async () => {
    useToastStore.setState({ toasts: [] });
    window.clubhouse.agent.disposeHelper = vi.fn(async () => ({ ok: true, message: 'Deleted', commitWarning: 'Its commit abc is on no branch.' }));
    const { onClose } = renderDialog();
    await screen.findByTestId('dispose-checks');
    fireEvent.click(screen.getByTestId('dispose-confirm'));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(useToastStore.getState().toasts).toMatchObject([{ message: 'impl-ipc was deleted. Its commit abc is on no branch.', sticky: true }]);
  });

  it('keeps git\'s output out of the dialog text and in the tooltip', async () => {
    const raw = 'Command failed: git show-ref --verify refs/heads/impl-ipc/work\nfatal: not a git repository';
    checks = { dirty: 0, unpushed: 0, unmerged: null, error: `couldn't check, ${raw}` };
    renderDialog();
    const list = await screen.findByTestId('dispose-checks');
    expect(list).toHaveTextContent('Couldn’t be checked because git couldn’t read its folder');
    expect(list).not.toHaveTextContent('fatal');
    expect(within(list).getByText('Couldn’t be checked because git couldn’t read its folder')).toHaveAttribute('title', raw);
  });

  it('says a refused delete couldn\'t be checked without repeating git\'s output', async () => {
    const raw = 'Command failed: git status\nfatal: not a git repository';
    window.clubhouse.agent.disposeHelper = vi.fn(async () => ({
      ok: false, message: `impl-ipc wasn't deleted (couldn't check, ${raw})`, checks: { dirty: 0, unpushed: 0, unmerged: null, error: `couldn't check, ${raw}` },
    }));
    renderDialog();
    await screen.findByTestId('dispose-checks');
    fireEvent.click(screen.getByTestId('dispose-confirm'));
    const error = await screen.findByTestId('dispose-error');
    expect(error).toHaveTextContent('impl-ipc wasn’t deleted because it couldn’t be checked. Nothing was deleted.');
    expect(error).not.toHaveTextContent('fatal');
  });

  it('keeps the dialog open with main\'s reason when main refuses', async () => {
    window.clubhouse.agent.disposeHelper = vi.fn(async () => ({
      ok: false, message: 'impl-ipc has work that deleting would lose', checks: { dirty: 1, unpushed: 0, unmerged: 0 },
    }));
    const { onClose } = renderDialog();
    await screen.findByTestId('dispose-checks');
    fireEvent.click(screen.getByTestId('dispose-confirm'));
    expect(await screen.findByTestId('dispose-error')).toHaveTextContent('impl-ipc has work that deleting would lose. Nothing was deleted.');
    expect(screen.getByTestId('dispose-checks')).toHaveTextContent('1 file not committed');
    expect(screen.getByTestId('dispose-confirm')).toHaveTextContent('Delete everything, including unsaved work');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('Just sleep stops the helper and keeps everything', async () => {
    setRail('running');
    const { onClose } = renderDialog();
    await screen.findByTestId('dispose-checks');
    fireEvent.click(screen.getByTestId('dispose-sleep'));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(window.clubhouse.agent.killAgent).toHaveBeenCalled();
    expect(window.clubhouse.agent.disposeHelper).not.toHaveBeenCalled();
  });

  it('answers an orchestrator\'s request with Decline (#2251)', async () => {
    checks = { dirty: 2, unpushed: 0, unmerged: 0 };
    const { onDeclined, onClose } = renderDialog({ requestedBy: 'epic-lead' });
    expect(await screen.findByTestId('dispose-checks')).toBeInTheDocument();
    expect(screen.getByTestId('dispose-helper-dialog')).toHaveTextContent('epic-lead asked to delete impl-ipc, but it has work that would be lost.');
    fireEvent.click(screen.getByTestId('dispose-cancel'));
    expect(screen.getByTestId('dispose-cancel')).toHaveTextContent('Decline');
    expect(onDeclined).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });
});

describe('Delete requests from Needs you (#2229)', () => {
  it('opens the confirmation for the request being reviewed and dismisses it on decline', async () => {
    const { useHelperDisposeRequestStore } = await import('../../../stores/helperDisposeRequestStore');
    const { HelperDisposeRequestDialog } = await import('./HelperDisposeRequestDialog');
    useHelperDisposeRequestStore.setState({ requests: {}, reviewing: null });
    useHelperDisposeRequestStore.getState().add({
      projectPath: PROJECT, orchestratorId: 'lead', helperId: 'h1', helperName: 'impl-ipc', checks: { dirty: 0, unpushed: 0, unmerged: 0 }, forceRequested: false,
    }, 'epic-lead');
    render(<HelperDisposeRequestDialog />);
    expect(screen.queryByTestId('dispose-helper-dialog')).not.toBeInTheDocument();

    act(() => { useHelperDisposeRequestStore.getState().review('h1'); });
    const dialog = await screen.findByTestId('dispose-helper-dialog');
    expect(dialog).toHaveTextContent('epic-lead asked to delete impl-ipc.');
    await screen.findByTestId('dispose-checks');
    fireEvent.click(screen.getByTestId('dispose-cancel'));
    await waitFor(() => expect(screen.queryByTestId('dispose-helper-dialog')).not.toBeInTheDocument());
    expect(useHelperDisposeRequestStore.getState().requests).toEqual({});
    expect(window.clubhouse.agent.disposeHelper).not.toHaveBeenCalled();
    // The orchestrator hears the answer.
    await waitFor(() => expect(window.clubhouse.agent.reportDisposeDecision).toHaveBeenCalledWith(PROJECT, 'h1', 'declined'));
  });

  it('deletes on accept and clears the request', async () => {
    const { useHelperDisposeRequestStore } = await import('../../../stores/helperDisposeRequestStore');
    const { HelperDisposeRequestDialog } = await import('./HelperDisposeRequestDialog');
    useHelperDisposeRequestStore.setState({ requests: {}, reviewing: null });
    useHelperDisposeRequestStore.getState().add({
      projectPath: PROJECT, orchestratorId: 'lead', helperId: 'h1', helperName: 'impl-ipc', checks: { dirty: 0, unpushed: 0, unmerged: 0 }, forceRequested: false,
    }, 'epic-lead');
    useHelperDisposeRequestStore.getState().review('h1');
    render(<HelperDisposeRequestDialog />);
    await screen.findByTestId('dispose-checks');
    fireEvent.click(screen.getByTestId('dispose-confirm'));
    await waitFor(() => expect(window.clubhouse.agent.disposeHelper).toHaveBeenCalledWith(PROJECT, 'h1', undefined, { dirty: 0, unpushed: 0, unmerged: 0 }));
    await waitFor(() => expect(useHelperDisposeRequestStore.getState().requests).toEqual({}));
    await waitFor(() => expect(window.clubhouse.agent.reportDisposeDecision).toHaveBeenCalledWith(PROJECT, 'h1', 'disposed'));
  });
});
