import { StrictMode } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { CheckpointControls, clearCheckpointIntentsForTesting } from './RemoteCheckpointControls';
import type { CheckpointChange, CheckpointReceipt, CheckpointView } from '../../../../shared/remote-checkpoint-operation';

const target = { projectId: 'project', agentId: 'agent' };
type Client = typeof window.clubhouse.annexClient;
let api: { read: Client['checkpointRead']; review: Client['checkpointReview']; submit: Client['checkpointSubmit']; status: Client['checkpointOutcome'] }, view: CheckpointView, operation: number;
const result = { reverted: ['src/a.ts', 'src/b.ts'], conflicts: [] as string[], skipped: [] as string[], undoable: true };
const receipt = (id: string, extra = {}): CheckpointReceipt => ({ operation: id, subject: target, state: 'settled', applied: true, result, ...extra });
const props = (extra = {}) => ({ host: 'host', target, generation: 'first', connected: true, ...extra });
const begin = async () => fireEvent.click(await screen.findByRole('button', { name: 'Revert last turn…' }));
const confirm = async () => fireEvent.click(await screen.findByRole('button', { name: 'Revert', exact: true }));
beforeEach(() => {
  clearCheckpointIntentsForTesting(); operation = 0;
  view = { version: 1, target, revision: 'a'.repeat(64), turn: { sessionId: 'session-1', turnId: 'turn-1', shared: true, undoable: true }, canRevert: true, canUndo: true };
  api = {
    read: vi.fn(async () => view),
    review: vi.fn(async (_host, change: CheckpointChange) => ({ operation: `00000000-0000-4000-8000-${String(++operation).padStart(12, '0')}`, admission: 'c'.repeat(64), summary: { action: change.action, turnId: view.turn!.turnId, force: change.force === true, shared: view.turn!.shared, files: 2 } })),
    submit: vi.fn(async (_host, _target, admission) => receipt(admission.operation)),
    status: vi.fn(async (_host, _target, id) => receipt(id)),
  };
  Object.assign(window.clubhouse.annexClient, { checkpointRead: api.read, checkpointReview: api.review, checkpointSubmit: api.submit, checkpointOutcome: api.status });
});

it('reviews once, confirms the host shared-turn summary, and submits once before displaying actual result paths', async () => {
  const changed = vi.fn();
  render(<CheckpointControls {...props({ onChanged: changed })} />);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Revert last turn…' })).toBeEnabled());
  await begin();
  expect(await screen.findByText(/Restore 2 files to before the last turn/)).toBeInTheDocument();
  expect(screen.getByText(/Another agent was working in this folder/)).toBeInTheDocument();
  expect(api.review).toHaveBeenCalledExactlyOnceWith('host', { target, revision: 'a'.repeat(64), action: 'revert' });
  expect(api.submit).not.toHaveBeenCalled();
  const yes = screen.getByRole('button', { name: 'Revert', exact: true });
  fireEvent.click(yes); fireEvent.click(yes);
  expect(await screen.findByText('Reverted 2 files on the host.')).toBeInTheDocument();
  expect(screen.getByText('Restored: src/a.ts, src/b.ts.')).toBeInTheDocument();
  expect(api.submit).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(api.read).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(changed).toHaveBeenCalledOnce());
});

it('loads usable controls after StrictMode replay and ignores the retired initial read', async () => {
  let finish!: (value: CheckpointView) => void;
  vi.mocked(api.read).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  render(<StrictMode><CheckpointControls {...props()} /></StrictMode>);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Revert last turn…' })).toBeEnabled());
  expect(api.read).toHaveBeenCalledTimes(2);
  await act(async () => finish({ ...view, canRevert: false, canUndo: false }));
  expect(screen.getByRole('button', { name: 'Revert last turn…' })).toBeEnabled();
  await begin(); await confirm();
  expect(await screen.findByText('Reverted 2 files on the host.')).toBeInTheDocument();
  expect(api.review).toHaveBeenCalledOnce();
  expect(api.submit).toHaveBeenCalledOnce();
});

it('keeps Undo as one human click with a review and confirmed host result', async () => {
  render(<CheckpointControls {...props()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Undo revert' }));
  expect(await screen.findByText('Undid the revert: restored 2 files on the host.')).toBeInTheDocument();
  expect(api.review).toHaveBeenCalledWith('host', { target, revision: view.revision, action: 'undo' });
  expect(api.submit).toHaveBeenCalledOnce();
  expect(screen.queryByTestId('remote-checkpoint-confirm')).not.toBeInTheDocument();
});

it('shows conflict and skipped arrays, and requires a fresh review and explicit confirmation before force', async () => {
  vi.mocked(api.submit).mockImplementationOnce(async (_host, _target, admission) => {
    view = { ...view, revision: 'b'.repeat(64) };
    return receipt(admission.operation, { result: { reverted: ['kept.ts'], conflicts: ['changed.ts'], skipped: ['large.bin'], undoable: true } });
  });
  render(<CheckpointControls {...props()} />);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Revert last turn…' })).toBeEnabled());
  await begin(); await confirm();
  expect(await screen.findByText(/Changed since the turn and left alone: changed.ts/)).toBeInTheDocument();
  expect(screen.getByText('Could not be backed up and left alone: large.bin.')).toBeInTheDocument();
  const force = await screen.findByRole('button', { name: 'Overwrite those too…' });
  await waitFor(() => expect(force).toBeEnabled());
  fireEvent.click(force);
  await screen.findByRole('button', { name: 'Overwrite', exact: true });
  const confirmation = within(screen.getByTestId('remote-checkpoint-confirm'));
  expect(confirmation.getByText(/Overwrite the 1 previously conflicting file as part of this force revert/)).toBeInTheDocument();
  expect(confirmation.getByText('Previously conflicting: changed.ts.')).toBeInTheDocument();
  expect(confirmation.getByText(/The host review covers 2 files in this checkpoint/)).toHaveTextContent('Force can overwrite current edits across that reviewed scope.');
  expect(confirmation.queryByText(/Force revert 2 checkpoint files/)).not.toBeInTheDocument();
  expect(api.review).toHaveBeenLastCalledWith('host', { target, revision: 'b'.repeat(64), action: 'revert', force: true });
  expect(api.submit).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'Overwrite', exact: true }));
  await waitFor(() => expect(api.submit).toHaveBeenCalledTimes(2));
});

it('does not offer force from an old conflict when another session reuses the same turn id', async () => {
  vi.mocked(api.submit).mockImplementationOnce(async (_host, _target, admission) => receipt(admission.operation, { result: { reverted: [], conflicts: ['old-conflict.ts'], skipped: [] } }));
  render(<CheckpointControls {...props()} />);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Revert last turn…' })).toBeEnabled());
  await begin(); await confirm();
  await screen.findByRole('button', { name: 'Overwrite those too…' });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Read checkpoint state' })).toBeEnabled());
  view = { ...view, revision: 'b'.repeat(64), turn: { ...view.turn!, sessionId: 'new-session' } };
  fireEvent.click(screen.getByRole('button', { name: 'Read checkpoint state' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Overwrite those too…' })).not.toBeInTheDocument());
  expect(api.review).toHaveBeenCalledOnce();
  expect(api.submit).toHaveBeenCalledOnce();
});

it('shows a review refusal without submitting or leaking host paths', async () => {
  vi.mocked(api.review).mockRejectedValueOnce(new Error('checkpoint_stale at /private/host-path'));
  render(<CheckpointControls {...props()} />);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Revert last turn…' })).toBeEnabled());
  await begin();
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent('changed on the host');
  expect(alert).not.toHaveTextContent('/private');
  expect(api.submit).not.toHaveBeenCalled();
});

it('cancels reviewed work without a submit', async () => {
  render(<CheckpointControls {...props()} />);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Revert last turn…' })).toBeEnabled());
  await begin();
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
  expect(await screen.findByText('Checkpoint change canceled. Nothing was submitted.')).toBeInTheDocument();
  expect(api.submit).not.toHaveBeenCalled();
});

it('never resubmits after a lost reply, including after remount, and recovers the exact original outcome with GET', async () => {
  vi.mocked(api.submit).mockRejectedValueOnce(new Error('reply lost'));
  const first = render(<CheckpointControls {...props()} />);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Revert last turn…' })).toBeEnabled());
  await begin(); await confirm();
  expect(await screen.findByRole('alert')).toHaveTextContent('will not be submitted again');
  expect(screen.getByRole('button', { name: 'Revert last turn…' })).toBeDisabled();
  first.unmount();
  render(<CheckpointControls {...props()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Check original checkpoint outcome' }));
  expect(await screen.findByText('Reverted 2 files on the host.')).toBeInTheDocument();
  expect(api.status).toHaveBeenCalledWith('host', target, '00000000-0000-4000-8000-000000000001');
  expect(api.review).toHaveBeenCalledTimes(1);
  expect(api.submit).toHaveBeenCalledTimes(1);
});

it('reports a settled host refusal and an unavailable original outcome without another POST', async () => {
  vi.mocked(api.submit).mockImplementationOnce(async (_host, _target, admission) => ({ operation: admission.operation, subject: target, state: 'settled', applied: false, error: 'checkpoint_busy' }));
  render(<CheckpointControls {...props()} />);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Revert last turn…' })).toBeEnabled());
  await begin(); await confirm();
  expect(await screen.findByText(/host did not apply the checkpoint change/)).toBeInTheDocument();
  expect(screen.queryByTestId('remote-checkpoint-result')).not.toBeInTheDocument();
  await waitFor(() => expect(screen.getByRole('button', { name: 'Revert last turn…' })).toBeEnabled());
  vi.mocked(api.submit).mockRejectedValueOnce(new Error('outcome lost'));
  await begin(); await confirm();
  await screen.findByRole('alert');
  vi.mocked(api.status).mockRejectedValueOnce(new Error('host offline'));
  fireEvent.click(screen.getByRole('button', { name: 'Check original checkpoint outcome' }));
  expect(await screen.findByText('The original checkpoint outcome is unavailable. Nothing was submitted again.')).toBeInTheDocument();
  expect(api.submit).toHaveBeenCalledTimes(2);
});

it('withholds a stale-generation confirmation and late review without submitting', async () => {
  let finish!: (admission: Awaited<ReturnType<Client['checkpointReview']>>) => void;
  vi.mocked(api.review).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const rendered = render(<CheckpointControls {...props()} />);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Revert last turn…' })).toBeEnabled());
  await begin();
  rendered.rerender(<CheckpointControls {...props({ generation: 'second' })} />);
  await act(async () => finish({ operation: '00000000-0000-4000-8000-000000000001', admission: 'c'.repeat(64), summary: { action: 'revert', turnId: 'turn-1', force: false, shared: true, files: 2 } }));
  expect(screen.queryByTestId('remote-checkpoint-confirm')).not.toBeInTheDocument();
  expect(api.submit).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.getByRole('button', { name: 'Revert last turn…' })).toBeEnabled());
  await begin();
  await screen.findByRole('button', { name: 'Revert', exact: true });
  rendered.rerender(<CheckpointControls {...props({ generation: 'third' })} />);
  expect(screen.queryByTestId('remote-checkpoint-confirm')).not.toBeInTheDocument();
  expect(api.submit).not.toHaveBeenCalled();
});

it('keeps a late submitted result from crossing an unmount and recovers by the original GET only', async () => {
  let finish!: (value: CheckpointReceipt) => void;
  vi.mocked(api.submit).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const mounted = render(<CheckpointControls {...props()} />);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Revert last turn…' })).toBeEnabled());
  await begin(); await confirm();
  await waitFor(() => expect(api.submit).toHaveBeenCalledOnce());
  mounted.unmount();
  render(<CheckpointControls {...props()} />);
  await act(async () => finish(receipt('00000000-0000-4000-8000-000000000001')));
  expect(screen.queryByTestId('remote-checkpoint-result')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Revert last turn…' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Check original checkpoint outcome' }));
  expect(await screen.findByText('Reverted 2 files on the host.')).toBeInTheDocument();
  expect(api.submit).toHaveBeenCalledOnce();
  expect(api.review).toHaveBeenCalledOnce();
});

it('rejects a mismatched submit receipt and asks only for the original operation outcome', async () => {
  vi.mocked(api.submit).mockResolvedValueOnce(receipt('00000000-0000-4000-8000-000000000099'));
  render(<CheckpointControls {...props()} />);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Revert last turn…' })).toBeEnabled());
  await begin(); await confirm();
  expect(await screen.findByRole('alert')).toHaveTextContent('will not be submitted again');
  expect(screen.queryByTestId('remote-checkpoint-result')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Check original checkpoint outcome' }));
  expect(await screen.findByText('Reverted 2 files on the host.')).toBeInTheDocument();
  expect(api.status).toHaveBeenCalledWith('host', target, '00000000-0000-4000-8000-000000000001');
  expect(api.submit).toHaveBeenCalledOnce();
});

it('disables unavailable or malformed older-host capabilities instead of falling back locally', async () => {
  vi.mocked(api.read).mockRejectedValueOnce(new Error('404'));
  render(<CheckpointControls {...props()} />);
  expect(await screen.findByRole('alert')).toHaveTextContent('Checkpoint controls are unavailable');
  expect(screen.getByRole('button', { name: 'Revert last turn…' })).toBeDisabled();
  vi.mocked(api.read).mockResolvedValueOnce({ ...view, version: 2 } as never);
  fireEvent.click(screen.getByRole('button', { name: 'Read checkpoint state' }));
  await waitFor(() => expect(api.read).toHaveBeenCalledTimes(2));
  expect(screen.getByRole('button', { name: 'Revert last turn…' })).toBeDisabled();
  expect(api.review).not.toHaveBeenCalled();
});
