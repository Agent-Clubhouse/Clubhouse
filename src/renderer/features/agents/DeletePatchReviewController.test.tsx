/** Mounted controller child with inert command/read/native-Save ports. No real dialog, transport or deletion. */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { createHash, webcrypto } from 'node:crypto';
import { DeletePatchReviewController, type DeletePatchControllerFiles } from './DeletePatchReviewController';
import { DeletePatchControllerSession, type DeletePatchControllerPort } from './delete-patch-controller';
import { deletePatchPreviewFixture, deletePatchOutcomeFixture } from '../../../shared/__test-utils__/delete-patch-fixture';
import type { DeletePatchOutcome, DeletePatchPreview } from '../../../shared/delete-patch-command';
const current = () => true, choices = { helpers: 'dispose' as const, force: true };
const data = { 'plain-patch': Buffer.from('hi'), 'exact-restore': Buffer.from('abc') };
function fixture(hostSkew = 0) {
  let id = 0, original!: DeletePatchPreview;
  const commands: DeletePatchControllerPort = {
    prepare: vi.fn(async (_selection, commandId) => {
      original = deletePatchPreviewFixture(commandId, Date.now() + hostSkew + 300_000);
      for (const [format, field] of [['plain-patch', 'plain'], ['exact-restore', 'exact']] as const) original.outputs[0][field].sha256 = createHash('sha256').update(data[format]).digest('hex');
      return structuredClone(original);
    }),
    submit: vi.fn(async preview => deletePatchOutcomeFixture(preview)), status: vi.fn(async preview => deletePatchOutcomeFixture(preview)),
  };
  const files: DeletePatchControllerFiles = {
    read: vi.fn(async (id, offset, length) => {
      const output = deletePatchOutcomeFixture(original).artifacts.find(item => item.artifact.id === id)!;
      const bytes = data[output.format].subarray(offset, offset + length); return { artifact: output.artifact, offset, data: bytes.toString('base64'), eof: offset + bytes.length === output.artifact.bytes };
    }), save: vi.fn(async () => ({ state: 'cancelled' })),
  };
  const session = new DeletePatchControllerSession({ projectId: 'host-project', agentId: 'original' }, () => performance.now(), () => `intent-${++id}`);
  return { commands, files, session, original: () => original };
}
beforeEach(() => { Object.defineProperty(crypto, 'subtle', { configurable: true, value: webcrypto.subtle }); });
function ui(value: ReturnType<typeof fixture>, hostLifetime = 'A', hostName = 'Desktop A') { return <DeletePatchReviewController {...value} hostLifetime={hostLifetime} hostName={hostName} choices={choices} current={current} />; }
it('requires separate review, deletion and Save clicks; cancelling Save preserves refs without repeating deletion', async () => {
  const value = fixture(); render(ui(value)); expect(value.commands.prepare).not.toHaveBeenCalled(); expect(value.commands.submit).not.toHaveBeenCalled(); expect(value.files.save).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'Prepare host review' })).toHaveAttribute('data-kind', 'ghost');
  fireEvent.click(screen.getByRole('button', { name: 'Prepare host review' })); await screen.findByLabelText('Deletion batch review');
  expect(screen.getByRole('button', { name: 'Submit reviewed deletion' })).toHaveAttribute('data-kind', 'danger-solid');
  expect(document.querySelector('time')).toHaveAttribute('dateTime', new Date(value.original().expiresAt).toISOString()); expect(value.commands.submit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Submit reviewed deletion' })); await screen.findByText(/Deletion outcome: completed/);
  await screen.findByText(/Previously retained references/); expect(value.files.read).not.toHaveBeenCalled(); expect(value.files.save).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Save plain patch' })); await screen.findByText(/Save cancelled/);
  expect(value.files.read).not.toHaveBeenCalled(); // Main verifies/downloads only after the native picker; renderer supplies the original ref alone.
  expect(value.files.save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: '22222222-2222-4222-8222-222222222222' }));
  expect(value.commands.submit).toHaveBeenCalledOnce(); expect(value.session.getSnapshot().records[0].outcome?.artifacts).toHaveLength(2);
  fireEvent.click(screen.getByRole('button', { name: 'Check original outcome' })); await waitFor(() => expect(value.commands.status).toHaveBeenCalledOnce()); expect(value.files.save).toHaveBeenCalledOnce();
});
it('unknown/expired receipt needs an explicit GET, then a fresh review sends nothing until its separate new submission', async () => {
  const value = fixture(); vi.mocked(value.commands.submit).mockRejectedValueOnce(new Error('inert lost response'));
  vi.mocked(value.commands.status).mockResolvedValueOnce({ state: 'unknown', artifacts: [], reason: 'delete_patch_review_unknown_or_expired' });
  render(ui(value)); fireEvent.click(screen.getByRole('button', { name: 'Prepare host review' })); await screen.findByLabelText('Deletion batch review');
  fireEvent.click(screen.getByRole('button', { name: 'Submit reviewed deletion' })); await screen.findByText(/Deletion outcome: unknown/);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Check original outcome' })).toBeEnabled());
  expect(screen.getByRole('button', { name: 'Prepare a separate new review' })).toBeDisabled(); expect(screen.getByRole('button', { name: 'Submit reviewed deletion' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Check original outcome' })); await waitFor(() => expect(screen.getByRole('button', { name: 'Prepare a separate new review' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: 'Prepare a separate new review' })); await waitFor(() => expect(value.commands.prepare).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Submit reviewed deletion' })).toBeEnabled()); expect(value.commands.submit).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('button', { name: 'Submit reviewed deletion' })); await screen.findByText(/Deletion outcome: completed/);
  expect(vi.mocked(value.commands.submit).mock.calls.map(([preview]) => preview.commandId)).toEqual(['intent-1', 'intent-2']); expect(value.files.save).not.toHaveBeenCalled();
});
it('mounted A→B→A ignores old completion/finally while the newer intent stays busy and unknown after remount', async () => {
  const one = deferred<DeletePatchOutcome>(), two = deferred<DeletePatchOutcome>(), a = fixture(), b = fixture();
  vi.mocked(a.commands.submit).mockReturnValueOnce(one.promise).mockReturnValueOnce(two.promise);
  const view = render(ui(a)); fireEvent.click(screen.getByRole('button', { name: 'Prepare host review' })); await screen.findByLabelText('Deletion batch review');
  const original = structuredClone(a.original()); fireEvent.click(screen.getByRole('button', { name: 'Submit reviewed deletion' })); await waitFor(() => expect(a.commands.submit).toHaveBeenCalledOnce());
  view.rerender(ui(b, 'B', 'Desktop B')); expect(screen.queryByLabelText('Deletion batch review')).toBeNull();
  view.rerender(ui(a)); await screen.findByText(/Deletion outcome: unknown/);
  vi.mocked(a.commands.status).mockResolvedValueOnce({ state: 'unknown', artifacts: [] }); fireEvent.click(screen.getByRole('button', { name: 'Check original outcome' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Prepare a separate new review' })).toBeEnabled()); fireEvent.click(screen.getByRole('button', { name: 'Prepare a separate new review' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Submit reviewed deletion' })).toBeEnabled()); const next = structuredClone(a.original());
  fireEvent.click(screen.getByRole('button', { name: 'Submit reviewed deletion' })); await waitFor(() => expect(a.commands.submit).toHaveBeenCalledTimes(2));
  await act(async () => one.resolve(deletePatchOutcomeFixture(original))); expect(screen.getByRole('button', { name: 'Check original outcome' })).toBeDisabled(); expect(screen.queryByText(/Deletion outcome: completed/)).toBeNull();
  view.unmount(); render(ui(a)); await screen.findByText(/Deletion outcome: unknown/); await act(async () => two.resolve(deletePatchOutcomeFixture(next)));
  expect(screen.queryByText(/Deletion outcome: completed/)).toBeNull(); fireEvent.click(screen.getByRole('button', { name: 'Check original outcome' })); await screen.findByText(/Deletion outcome: completed/);
  expect(vi.mocked(a.commands.status).mock.calls.at(-1)![0].commandId).toBe('intent-2'); expect(a.commands.submit).toHaveBeenCalledTimes(2);
});
function deferred<T>() { let resolve!: (value: T) => void; return { promise: new Promise<T>(done => { resolve = done; }), resolve: (value: T) => resolve(value) }; }

it.each([-86400000, 86400000])('mounted original review expires and stays expired across rerender/remount with host skew %i', async skew => {
  vi.useFakeTimers(); vi.setSystemTime(1_800_000_000_000);
  try {
    const value = fixture(skew), view = render(ui(value, 'clock-view'));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Prepare host review' })); });
    expect(screen.getByRole('button', { name: 'Submit reviewed deletion' })).toBeEnabled(); const originalExpiry = value.original().expiresAt;
    vi.setSystemTime(Date.now() - 2 * skew); view.rerender(ui(value, 'clock-view'));
    expect(screen.getByRole('button', { name: 'Submit reviewed deletion' })).toBeEnabled();
    await act(() => vi.advanceTimersByTimeAsync(300000)); expect(screen.getByRole('button', { name: 'Submit reviewed deletion' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Prepare a separate new review' })).toBeEnabled();
    view.unmount(); render(ui(value, 'clock-remount')); expect(screen.getByRole('button', { name: 'Submit reviewed deletion' })).toBeDisabled();
    expect(value.original().expiresAt).toBe(originalExpiry); expect(value.commands.prepare).toHaveBeenCalledOnce(); expect(value.commands.submit).not.toHaveBeenCalled(); expect(value.commands.status).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});
