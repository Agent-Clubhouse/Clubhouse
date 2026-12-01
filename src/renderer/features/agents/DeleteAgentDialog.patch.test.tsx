/** Normal dialog/store/preload entry with inert host IPC/native Save. No real command, peer or file effect. */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { DeleteAgentDialog } from './DeleteAgentDialog';
import { useAgentStore } from '../../stores/agentStore';
import { useProjectStore } from '../../stores/projectStore';
import { useRemoteProjectStore, namespacedAgentId, namespacedProjectId } from '../../stores/remoteProjectStore';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { deletePatchPreviewFixture, deletePatchOutcomeFixture } from '../../../shared/__test-utils__/delete-patch-fixture';
import type { DeletePatchOutcome, DeletePatchPreview } from '../../../shared/delete-patch-command';
const host = 'patch-normal-host', id = namespacedAgentId(host, 'original'); let clock = 0;
const previews = new Map<string, DeletePatchPreview>();
function deferred<T>() { let resolve!: (v: T) => void; return { promise: new Promise<T>(done => { resolve = done; }), resolve: (v: T) => resolve(v) }; }
const bridge = () => window.clubhouse.annexClient;
beforeEach(() => {
  vi.clearAllMocks(); previews.clear(); vi.spyOn(performance, 'now').mockReturnValue(++clock * (24 * 60 * 60_000 + 1));
  useProjectStore.setState({ projects: [], activeProjectId: null });
  useAgentStore.setState({ agents: {}, deleteDialogAgent: id, closeDeleteDialog: vi.fn(), executeDelete: vi.fn() });
  useRemoteProjectStore.setState({ remoteAgents: { [id]: { id, projectId: namespacedProjectId(host, 'host-project'), name: 'Original', kind: 'durable', status: 'sleeping', color: 'blue', worktreePath: '/host/worktree' } } as never });
  useAnnexClientStore.setState({ satellites: [{ id: host, alias: 'Host A', state: 'connected', connectionGeneration: 7 }] as never,
    requestWorktreeStatus: vi.fn(async () => ({ isValid: true, branch: 'original', uncommittedFiles: [{ path: 'draft', status: 'M', staged: false }], unpushedCommits: [], hasRemote: false })), sendAgentDeleteDurable: vi.fn() });
  vi.mocked(bridge().deletePatchSupport).mockResolvedValue({ supported: true });
  vi.mocked(bridge().deletePatchPrepare).mockImplementation(async (_host, selection, commandId) => {
    const preview = deletePatchPreviewFixture(commandId); preview.selection = { ...selection }; Object.assign(preview.deleteReview.items[0], { helpers: selection.helpers, force: selection.force }); previews.set(commandId, preview); return structuredClone(preview);
  });
  vi.mocked(bridge().deletePatchSubmit).mockImplementation(async (_host, commandId) => deletePatchOutcomeFixture(previews.get(commandId)!));
  vi.mocked(bridge().deletePatchStatus).mockImplementation(async (_host, commandId) => deletePatchOutcomeFixture(previews.get(commandId)!));
  vi.mocked(bridge().deletePatchSave).mockResolvedValue({ state: 'cancelled' });
});
async function openPatch() { const button = await screen.findByRole('button', { name: 'Save as patch' }); await waitFor(() => expect(button).toBeEnabled()); fireEvent.click(button); await screen.findByRole('button', { name: 'Prepare host review' }); }
async function prepare() { fireEvent.click(screen.getByRole('button', { name: 'Prepare host review' })); await screen.findByLabelText('Deletion batch review'); }
it('unsupported or disabled host renders only the existing remote dialog, with no patch controls', async () => {
  vi.mocked(bridge().deletePatchSupport).mockResolvedValue({ supported: false, reason: 'update_selected_host' }); render(<DeleteAgentDialog />);
  await screen.findByText('Force delete'); await waitFor(() => expect(bridge().deletePatchSupport).toHaveBeenCalledExactlyOnceWith(host));
  expect(screen.queryByRole('button', { name: 'Save as patch' })).toBeNull(); expect(screen.queryByLabelText(/Retained-patch deletion/)).toBeNull();
  expect(screen.queryByText(/Checking save-patch|Update Host A/)).toBeNull(); expect(screen.getByText('Force delete').closest('button')).toBeEnabled();
  expect(bridge().deletePatchPrepare).not.toHaveBeenCalled(); expect(bridge().deletePatchSubmit).not.toHaveBeenCalled(); expect(useAnnexClientStore.getState().sendAgentDeleteDurable).not.toHaveBeenCalled();
});
it('uses the normal selected-host dialog, explicit helper/force review, one separate submit and reference-only native Save', async () => {
  render(<DeleteAgentDialog />); await openPatch();
  expect(screen.getByText('Force delete').closest('button')).toBeDisabled(); fireEvent.change(screen.getByLabelText('Patch helper choice'), { target: { value: 'dispose' } }); fireEvent.click(screen.getByRole('checkbox', { name: /Allow reviewed dirty/ })); await prepare();
  const intent = vi.mocked(bridge().deletePatchPrepare).mock.calls[0][2]; expect(bridge().deletePatchPrepare).toHaveBeenCalledExactlyOnceWith(host, { projectId: 'host-project', agentId: 'original', helpers: 'dispose', force: true }, intent);
  expect(bridge().deletePatchSubmit).not.toHaveBeenCalled(); fireEvent.click(screen.getByRole('button', { name: 'Submit reviewed deletion' })); await screen.findByText(/Deletion outcome: completed/);
  expect(bridge().deletePatchSubmit).toHaveBeenCalledExactlyOnceWith(host, intent); expect(screen.getByRole('button', { name: 'Submit reviewed deletion' })).toBeDisabled();
  fireEvent.click(await screen.findByRole('button', { name: 'Save plain patch' })); await screen.findByText(/Save cancelled/);
  expect(bridge().deletePatchSave).toHaveBeenCalledExactlyOnceWith(host, intent, expect.objectContaining({ id: '22222222-2222-4222-8222-222222222222' })); expect(bridge().deletePatchRead).not.toHaveBeenCalled();
  expect(useAnnexClientStore.getState().sendAgentDeleteDurable).not.toHaveBeenCalled(); expect(useAgentStore.getState().executeDelete).not.toHaveBeenCalled(); expect(useAgentStore.getState().closeDeleteDialog).not.toHaveBeenCalled();
});
it('lost submission remains status-only after remount; unknown GET then new review never sends until its separate click', async () => {
  vi.mocked(bridge().deletePatchSubmit).mockRejectedValueOnce(new Error('lost after dispatch')); vi.mocked(bridge().deletePatchStatus).mockResolvedValueOnce({ state: 'unknown', artifacts: [], reason: 'delete_patch_review_unknown_or_expired' });
  const view = render(<DeleteAgentDialog />); await openPatch(); await prepare(); fireEvent.click(screen.getByRole('button', { name: 'Submit reviewed deletion' })); await screen.findByText(/Deletion outcome: unknown/); const oldId = vi.mocked(bridge().deletePatchSubmit).mock.calls[0][1];
  view.unmount(); render(<DeleteAgentDialog />); await screen.findByText(/Deletion outcome: unknown/); expect(bridge().deletePatchSubmit).toHaveBeenCalledOnce();
  await waitFor(() => expect(screen.getByRole('button', { name: 'Check original outcome' })).toBeEnabled()); fireEvent.click(screen.getByRole('button', { name: 'Check original outcome' })); await waitFor(() => expect(screen.getByRole('button', { name: 'Prepare a separate new review' })).toBeEnabled()); expect(bridge().deletePatchStatus).toHaveBeenCalledExactlyOnceWith(host, oldId);
  fireEvent.click(screen.getByRole('button', { name: 'Prepare a separate new review' })); await waitFor(() => expect(bridge().deletePatchPrepare).toHaveBeenCalledTimes(2)); await waitFor(() => expect(screen.getByRole('button', { name: 'Submit reviewed deletion' })).toBeEnabled());
  expect(bridge().deletePatchSubmit).toHaveBeenCalledOnce(); const next = vi.mocked(bridge().deletePatchPrepare).mock.calls[1][2]; expect(next).not.toBe(oldId); fireEvent.click(screen.getByRole('button', { name: 'Submit reviewed deletion' })); await screen.findByText(/Deletion outcome: completed/); expect(vi.mocked(bridge().deletePatchSubmit).mock.calls.map(call => call[1])).toEqual([oldId, next]);
});
it('normal A-B-A selection ignores late old completion/finally while the newer lost intent recovers only by its own GET', async () => {
  const one = deferred<DeletePatchOutcome>(), two = deferred<DeletePatchOutcome>(); vi.mocked(bridge().deletePatchSubmit).mockReturnValueOnce(one.promise).mockReturnValueOnce(two.promise); vi.mocked(bridge().deletePatchStatus).mockResolvedValueOnce({ state: 'unknown', artifacts: [] });
  const view = render(<DeleteAgentDialog />); await openPatch(); await prepare(); fireEvent.click(screen.getByRole('button', { name: 'Submit reviewed deletion' })); await waitFor(() => expect(bridge().deletePatchSubmit).toHaveBeenCalledOnce()); const oldId = vi.mocked(bridge().deletePatchSubmit).mock.calls[0][1];
  const other = namespacedAgentId('patch-host-b', 'other');
  act(() => {
    useAnnexClientStore.setState(state => ({ satellites: [...state.satellites, { id: 'patch-host-b', alias: 'Host B', state: 'connected', connectionGeneration: 7 } as never] }));
    useRemoteProjectStore.setState(state => ({ remoteAgents: { ...state.remoteAgents, [other]: { id: other, projectId: namespacedProjectId('patch-host-b', 'host-project'), name: 'Other', kind: 'durable', worktreePath: '/other/worktree' } as never } }));
    useAgentStore.setState({ deleteDialogAgent: other });
  });
  await screen.findByText('Delete Other on Host B?'); expect(screen.queryByLabelText('Deletion batch review')).toBeNull(); act(() => useAgentStore.setState({ deleteDialogAgent: id })); await screen.findByText(/Deletion outcome: unknown/);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Check original outcome' })).toBeEnabled()); fireEvent.click(screen.getByRole('button', { name: 'Check original outcome' })); await waitFor(() => expect(screen.getByRole('button', { name: 'Prepare a separate new review' })).toBeEnabled()); fireEvent.click(screen.getByRole('button', { name: 'Prepare a separate new review' })); await waitFor(() => expect(screen.getByRole('button', { name: 'Submit reviewed deletion' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: 'Submit reviewed deletion' })); await waitFor(() => expect(bridge().deletePatchSubmit).toHaveBeenCalledTimes(2)); const nextId = vi.mocked(bridge().deletePatchSubmit).mock.calls[1][1];
  await act(async () => { one.resolve(deletePatchOutcomeFixture(previews.get(oldId)!)); }); expect(screen.queryByText(/Deletion outcome: completed/)).toBeNull(); expect(screen.getByRole('button', { name: 'Check original outcome' })).toBeDisabled();
  view.unmount(); render(<DeleteAgentDialog />); await screen.findByText(/Deletion outcome: unknown/); expect(bridge().deletePatchSubmit).toHaveBeenCalledTimes(2); await waitFor(() => expect(screen.getByRole('button', { name: 'Check original outcome' })).toBeEnabled()); fireEvent.click(screen.getByRole('button', { name: 'Check original outcome' })); await screen.findByText(/Deletion outcome: completed/);
  expect(vi.mocked(bridge().deletePatchStatus).mock.calls.map(call => call[1])).toEqual([oldId, nextId]); expect(bridge().deletePatchSubmit).toHaveBeenCalledTimes(2); await act(async () => { two.resolve(deletePatchOutcomeFixture(previews.get(nextId)!)); });
});
it('late support from a retired selected host cannot mount patch controls on its successor', async () => {
  const pending = deferred<{ supported: boolean }>(); vi.mocked(bridge().deletePatchSupport).mockReturnValueOnce(pending.promise); render(<DeleteAgentDialog />);
  await waitFor(() => expect(bridge().deletePatchSupport).toHaveBeenCalledOnce()); expect(screen.queryByRole('button', { name: 'Save as patch' })).toBeNull();
  vi.mocked(bridge().deletePatchSupport).mockResolvedValue({ supported: false, reason: 'unavailable' }); act(() => useAnnexClientStore.setState(state => ({ satellites: state.satellites.map(sat => ({ ...sat, connectionGeneration: 8 })) })));
  await waitFor(() => expect(bridge().deletePatchSupport).toHaveBeenCalledTimes(2)); await act(async () => { pending.resolve({ supported: true }); });
  expect(screen.queryByRole('button', { name: 'Save as patch' })).toBeNull(); expect(bridge().deletePatchPrepare).not.toHaveBeenCalled(); expect(bridge().deletePatchSubmit).not.toHaveBeenCalled();
});
it('an already pending legacy deletion blocks a different retained-patch intent', async () => {
  const pending = deferred<{ ok: boolean; message: string }>(); useAnnexClientStore.setState({ sendAgentDeleteDurable: vi.fn(() => pending.promise) }); render(<DeleteAgentDialog />);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Save as patch' })).toBeEnabled()); fireEvent.click(screen.getByText('Force delete'));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Save as patch' })).toBeNull()); expect(bridge().deletePatchPrepare).not.toHaveBeenCalled(); expect(bridge().deletePatchSubmit).not.toHaveBeenCalled();
  await act(async () => { pending.resolve({ ok: false, message: 'inert refused stop' }); });
});
