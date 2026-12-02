import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { createHash, webcrypto } from 'crypto';
import { RetainedDeletePatches, type RetainedDeletePatchPort } from './RetainedDeletePatches';
import type { LocalDeletePatchEntry } from '../../../shared/delete-patch-recovery';
const data = Buffer.from('approved retained patch\n');
const entry: LocalDeletePatchEntry = { artifact: { id: '11111111-1111-4111-8111-111111111111', bytes: data.length, sha256: createHash('sha256').update(data).digest('hex'), expiresAt: Date.now() + 86400000 },
  output: { format: 'plain-patch', target: { projectId: 'registered project', agentId: 'original agent' } } };
function port(): RetainedDeletePatchPort {
  return { list: vi.fn(async () => [structuredClone(entry)]), read: vi.fn(async () => ({ artifact: entry.artifact, data: data.toString('base64'), offset: 0, eof: true })), save: vi.fn(async () => ({ state: 'saved' })) };
}
function deferred<T>() { let resolve!: (value: T) => void; return { promise: new Promise<T>(done => { resolve = done; }), resolve: (value: T) => resolve(value) }; }
beforeEach(() => { Object.defineProperty(crypto, 'subtle', { configurable: true, value: webcrypto.subtle }); });
it('lists retained host files without reading or saving and describes independent outcomes', async () => {
  const api = port(); render(<RetainedDeletePatches hostLifetime="original host" port={api} />);
  await screen.findByRole('button', { name: 'Save plain patch' });
  expect(api.read).not.toHaveBeenCalled(); expect(api.save).not.toHaveBeenCalled();
  expect(screen.getByText(/Fetching does not mean saved/)).toBeInTheDocument();
  expect(screen.getByText(/staged\/working split/)).toBeInTheDocument();
  expect(screen.queryByText('Saved on this computer.')).toBeNull();
});
it.each(['saved', 'cancelled', 'failed', 'unknown'] as const)('requires a separate human click and distinguishes controller Save %s from host availability', async state => {
  const api = port(); vi.mocked(api.save).mockResolvedValue({ state });
  render(<RetainedDeletePatches hostLifetime="original host" port={api} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Save plain patch' }));
  const message = state === 'saved' ? 'Saved on this computer.' : state === 'cancelled' ? /Save cancelled/ : state === 'failed' ? /Save failed/ : /Save outcome is unknown/;
  await screen.findByText(message);
  expect(api.read).toHaveBeenCalledOnce(); expect(api.save).toHaveBeenCalledOnce();
  expect(Buffer.from(vi.mocked(api.save).mock.calls[0][0])).toEqual(data);
  expect(vi.mocked(api.save).mock.calls[0][1]).toBe(`${entry.artifact.id}.patch`);
  fireEvent.click(screen.getByRole('button', { name: 'Refresh retained files' }));
  await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));
  expect(api.save).toHaveBeenCalledOnce();
  if (state !== 'saved') expect(screen.queryByText('Saved on this computer.')).toBeNull();
});
it('does not open Save for failed or corrupted reads', async () => {
  const api = port(); vi.mocked(api.read).mockRejectedValue(new Error('private host path must not leak'));
  render(<RetainedDeletePatches hostLifetime="original host" port={api} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Save plain patch' }));
  await screen.findByText(/file could not be saved/); expect(api.save).not.toHaveBeenCalled();
  expect(screen.queryByText(/private host path/)).toBeNull();
});
it('retires a late read across A→B→A and never opens its stale Save', async () => {
  const old = port(), pending = deferred<Awaited<ReturnType<RetainedDeletePatchPort['read']>>>();
  vi.mocked(old.read).mockReturnValueOnce(pending.promise);
  const view = render(<RetainedDeletePatches hostLifetime="A" port={old} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Save plain patch' }));
  await waitFor(() => expect(old.read).toHaveBeenCalledOnce());
  const b = port(); view.rerender(<RetainedDeletePatches hostLifetime="B" port={b} />);
  await screen.findByRole('button', { name: 'Save plain patch' });
  const newer = port(); view.rerender(<RetainedDeletePatches hostLifetime="A" port={newer} />);
  await screen.findByRole('button', { name: 'Save plain patch' });
  await act(async () => pending.resolve({ artifact: entry.artifact, data: data.toString('base64'), offset: 0, eof: true }));
  expect(old.save).not.toHaveBeenCalled(); expect(newer.save).not.toHaveBeenCalled();
  expect(vi.mocked(old.read).mock.calls[0][3].aborted).toBe(true);
});
it('keeps the new Save busy while an old host Save result arrives, without claiming its completion', async () => {
  const old = port(), oldSave = deferred<{ state: 'saved' }>(); vi.mocked(old.save).mockReturnValueOnce(oldSave.promise);
  const view = render(<RetainedDeletePatches hostLifetime="A" port={old} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Save plain patch' })); await waitFor(() => expect(old.save).toHaveBeenCalledOnce());
  view.rerender(<RetainedDeletePatches hostLifetime="B" port={port()} />); await screen.findByRole('button', { name: 'Save plain patch' });
  const newer = port(), newSave = deferred<{ state: 'unknown' }>(); vi.mocked(newer.save).mockReturnValueOnce(newSave.promise);
  view.rerender(<RetainedDeletePatches hostLifetime="A" port={newer} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Save plain patch' })); await waitFor(() => expect(newer.save).toHaveBeenCalledOnce());
  await act(async () => oldSave.resolve({ state: 'saved' }));
  expect(screen.queryByText('Saved on this computer.')).toBeNull(); expect(screen.getByRole('button', { name: 'Save plain patch' })).toBeDisabled();
  await act(async () => newSave.resolve({ state: 'unknown' })); await screen.findByText(/Save outcome is unknown/);
  expect(newer.save).toHaveBeenCalledOnce(); expect(screen.getByRole('button', { name: 'Save plain patch' })).toBeEnabled();
});
it('ignores a retired host list and presents missing data honestly', async () => {
  const old = port(), list = deferred<LocalDeletePatchEntry[]>(); vi.mocked(old.list).mockReturnValueOnce(list.promise);
  const view = render(<RetainedDeletePatches hostLifetime="A" port={old} />);
  const b = port(); vi.mocked(b.list).mockResolvedValue([]); view.rerender(<RetainedDeletePatches hostLifetime="B" port={b} />);
  await screen.findByText('No retained recovery files are currently available.');
  await act(async () => list.resolve([entry])); expect(screen.queryByRole('button', { name: 'Save plain patch' })).toBeNull();
  expect(old.save).not.toHaveBeenCalled(); expect(b.save).not.toHaveBeenCalled();
});
it('admits only one Save while a read or Save is pending and never resubmits on refresh', async () => {
  const api = port(), pending = deferred<Awaited<ReturnType<RetainedDeletePatchPort['read']>>>(); vi.mocked(api.read).mockReturnValueOnce(pending.promise);
  render(<RetainedDeletePatches hostLifetime="original host" port={api} />);
  const save = await screen.findByRole('button', { name: 'Save plain patch' });
  act(() => { fireEvent.click(save); fireEvent.click(save); });
  expect(api.read).toHaveBeenCalledOnce(); expect(api.save).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'Refresh retained files' })).toBeDisabled();
  await act(async () => pending.resolve({ artifact: entry.artifact, data: data.toString('base64'), offset: 0, eof: true }));
  await screen.findByText('Saved on this computer.'); expect(api.save).toHaveBeenCalledOnce();
});
