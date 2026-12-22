import { StrictMode } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectSettings } from './ProjectSettings';
import { resetHandoffPolicyDraftsForTesting } from './RemoteHandoffProjectSettings';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { namespacedProjectId, useRemoteProjectStore } from '../../stores/remoteProjectStore';
import { HANDOFF_TRANSFER_DEFAULTS } from '../../../shared/handoff-manifest';
import type { HandoffPolicyOutcome, HandoffPolicyView } from '../../../shared/remote-handoff-policy';
const project = (host: string) => namespacedProjectId(host, 'same-project');
let nextId: number;
const view = (): HandoffPolicyView => ({ feature: 'project-handoff-policy', projectId: 'same-project', projectName: 'Same', bounds: HANDOFF_TRANSFER_DEFAULTS, notSecretPaths: [], historyActionIds: [],
  intent: { epoch: '00000000-0000-4000-8000-000000000001', id: `00000000-0000-4000-8000-${String(++nextId).padStart(12, '0')}` } });
function deferred<T>() { let resolve!: (v: T) => void; let reject!: (e: Error) => void; const promise = new Promise<T>((a, b) => { resolve = a; reject = b; }); return { resolve, reject, promise }; }
beforeEach(() => {
  resetHandoffPolicyDraftsForTesting(); nextId = 0;
  useAnnexClientStore.setState({ satellites: ['a', 'b'].map(host => ({ fingerprint: host, alias: host.toUpperCase(), connectionGeneration: 1 })) as never });
  useRemoteProjectStore.setState({ satelliteProjects: Object.fromEntries(['a', 'b'].map(host => [host, [{ id: project(host), name: 'Same', path: '__remote__', remote: true, satelliteId: host, satelliteName: host.toUpperCase() }]])) });
  window.clubhouse.annexClient.handoffPolicyRead = vi.fn(async () => view());
  window.clubhouse.annexClient.handoffPolicySubmit = vi.fn(async () => ({ state: 'completed' }));
  window.clubhouse.annexClient.handoffPolicyStatus = vi.fn(async () => ({ state: 'unknown' }));
  window.clubhouse.annexClient.actionsHistory = vi.fn(async () => []);
  window.clubhouse.project.setHandoffTransferBounds = vi.fn();
  window.clubhouse.project.setHandoffSecretSettings = vi.fn();
});
const save = () => {
  const input = screen.getByLabelText('Remote handoff total MiB') as HTMLInputElement;
  if (input.value === '1024') fireEvent.change(input, { target: { value: '2000' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save transfer limits on A' }));
};
it('uses the normal ProjectSettings entry for same-name remote projects and never calls local policy writers', async () => {
  const mounted = render(<ProjectSettings projectId={project('a')} />);
  await screen.findByLabelText('Remote handoff total MiB');
  fireEvent.change(screen.getByLabelText('Remote handoff total MiB'), { target: { value: '2000' } }); save();
  await screen.findByText(/Save outcome: completed/);
  expect(window.clubhouse.annexClient.handoffPolicySubmit).toHaveBeenCalledWith('a', expect.any(Object), expect.objectContaining({ kind: 'bounds' }));
  mounted.rerender(<ProjectSettings projectId={project('b')} />);
  await screen.findByRole('button', { name: 'Save transfer limits on B' });
  expect(window.clubhouse.annexClient.handoffPolicyRead).toHaveBeenLastCalledWith('b', 'same-project');
  expect(window.clubhouse.project.setHandoffTransferBounds).not.toHaveBeenCalled();
  expect(window.clubhouse.project.setHandoffSecretSettings).not.toHaveBeenCalled();
});
it('retains dirty draft on disconnect; status and fresh review send nothing, only separate human Save gets a new ID', async () => {
  vi.mocked(window.clubhouse.annexClient.handoffPolicySubmit).mockRejectedValueOnce(new Error('offline'));
  const mounted = render(<ProjectSettings projectId={project('a')} />);
  fireEvent.change(await screen.findByLabelText('Remote handoff total MiB'), { target: { value: '2222' } }); save(); save();
  await screen.findByText(/save outcome is unknown/);
  mounted.unmount(); render(<ProjectSettings projectId={project('a')} />);
  expect(screen.getByLabelText('Remote handoff total MiB')).toHaveValue(2222);
  fireEvent.click(screen.getByText('Check original save status'));
  await waitFor(() => expect(window.clubhouse.annexClient.handoffPolicyStatus).toHaveBeenCalledOnce());
  await waitFor(() => expect(screen.getByText('Read current host policy for a new save')).toBeEnabled());
  fireEvent.click(screen.getByText('Read current host policy for a new save'));
  await screen.findByText(/Current host policy read/);
  expect(window.clubhouse.annexClient.handoffPolicySubmit).toHaveBeenCalledTimes(1);
  expect(screen.getByLabelText('Remote handoff total MiB')).toHaveValue(2222);
  save(); await screen.findByText(/Save outcome: completed/);
  const calls = vi.mocked(window.clubhouse.annexClient.handoffPolicySubmit).mock.calls;
  expect(calls).toHaveLength(2); expect(calls[0][1].id).not.toBe(calls[1][1].id);
});
it('keeps intent 2 unknown after A→B→A while late intent 1 replies/finally arrive; recovers 2 only by its own GET', async () => {
  const first = deferred<HandoffPolicyOutcome>(), second = deferred<HandoffPolicyOutcome>();
  vi.mocked(window.clubhouse.annexClient.handoffPolicySubmit).mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise);
  const mounted = render(<ProjectSettings projectId={project('a')} />);
  await screen.findByLabelText('Remote handoff total MiB'); save();
  const old = vi.mocked(window.clubhouse.annexClient.handoffPolicySubmit).mock.calls[0][1];
  mounted.rerender(<ProjectSettings projectId={project('b')} />);
  await screen.findByRole('button', { name: 'Save transfer limits on B' });
  mounted.rerender(<ProjectSettings projectId={project('a')} />);
  vi.mocked(window.clubhouse.annexClient.handoffPolicyStatus).mockResolvedValueOnce({ state: 'completed' });
  fireEvent.click(await screen.findByText('Check original save status'));
  await screen.findByText(/Save outcome: completed/);
  fireEvent.click(screen.getByText('Read current host policy for a new save'));
  await screen.findByText(/Current host policy read/); save();
  const current = vi.mocked(window.clubhouse.annexClient.handoffPolicySubmit).mock.calls[1][1];
  expect(current.id).not.toBe(old.id);
  await act(async () => first.resolve({ state: 'completed' }));
  expect(screen.queryByText(/Save outcome: completed/)).not.toBeInTheDocument();
  expect(screen.getByText('Check original save status')).toBeDisabled();
  await act(async () => second.reject(new Error('offline')));
  mounted.unmount(); render(<ProjectSettings projectId={project('a')} />);
  expect(screen.getByText(/Save outcome: unknown/)).toBeInTheDocument();
  fireEvent.click(screen.getByText('Check original save status'));
  await waitFor(() => expect(window.clubhouse.annexClient.handoffPolicyStatus).toHaveBeenLastCalledWith('a', current));
  expect(window.clubhouse.annexClient.handoffPolicySubmit).toHaveBeenCalledTimes(2);
});
it('withholds a stale host read and leaves the new selected project intact', async () => {
  const old = deferred<HandoffPolicyView>();
  vi.mocked(window.clubhouse.annexClient.handoffPolicyRead).mockImplementationOnce(() => old.promise);
  const mounted = render(<ProjectSettings projectId={project('a')} />);
  mounted.rerender(<ProjectSettings projectId={project('b')} />);
  await screen.findByRole('button', { name: 'Save transfer limits on B' });
  await act(async () => old.resolve({ ...view(), notSecretPaths: ['old-host.txt'] }));
  expect(screen.getByLabelText('Remote confirmed non-secret paths')).toHaveValue('');
  expect(window.clubhouse.annexClient.handoffPolicySubmit).not.toHaveBeenCalled();
});
it('keeps sanitized host exception history read-only and confirms exact paths only on a separate human click', async () => {
  vi.mocked(window.clubhouse.annexClient.handoffPolicyRead).mockResolvedValueOnce({ ...view(), historyActionIds: ['handoff-secret:fixture'] });
  vi.mocked(window.clubhouse.annexClient.actionsHistory).mockResolvedValueOnce([{ id: 'receipt', reason: 'Person confirmed non-secret paths.', steps: [{ detail: 'fixtures/[redacted].txt' }] }] as never);
  render(<ProjectSettings projectId={project('a')} />);
  await screen.findByLabelText('Remote confirmed non-secret paths');
  fireEvent.click(screen.getByText('View exception history on A'));
  await screen.findByText('fixtures/[redacted].txt');
  expect(window.clubhouse.annexClient.actionsHistory).toHaveBeenCalledWith('a', 'handoff-secret:fixture');
  expect(window.clubhouse.annexClient.handoffPolicySubmit).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.getByLabelText('Remote confirmed non-secret paths')).toBeEnabled());
  fireEvent.change(screen.getByLabelText('Remote confirmed non-secret paths'), { target: { value: 'fixture.txt' } });
  fireEvent.click(screen.getByText('Confirm non-secret paths on A'));
  await screen.findByText(/Save outcome: completed/);
  expect(window.clubhouse.annexClient.handoffPolicySubmit).toHaveBeenCalledExactlyOnceWith('a', expect.any(Object), { kind: 'not-secret', paths: ['fixture.txt'] });
});
it('shows an unavailable old/offline host without enabling or dispatching a save', async () => {
  vi.mocked(window.clubhouse.annexClient.handoffPolicyRead).mockRejectedValueOnce(new Error('unsupported'));
  render(<ProjectSettings projectId={project('a')} />);
  expect(await screen.findByRole('alert')).toHaveTextContent('host may be offline or need an update');
  expect(window.clubhouse.annexClient.handoffPolicySubmit).not.toHaveBeenCalled();
  expect(window.clubhouse.project.setHandoffSecretSettings).not.toHaveBeenCalled();
});

describe('kept drafts and receipts (#5148)', () => {
  const numbered = (n: number) => namespacedProjectId('a', `p${n}`);
  const total = () => screen.getByLabelText('Remote handoff total MiB');
  const client = () => window.clubhouse.annexClient;
  /** The host's policy with its own transfer limit. */
  const hostView = (totalMiB: number): HandoffPolicyView => ({ ...view(), bounds: { ...HANDOFF_TRANSFER_DEFAULTS, totalBytes: totalMiB * 1024 ** 2 } });
  const edit = (value: string) => fireEvent.change(total(), { target: { value } });

  beforeEach(() => {
    useRemoteProjectStore.setState({ satelliteProjects: { a: Array.from({ length: 20 }, (_, i) => ({
      id: numbered(i + 1), name: `Project ${i + 1}`, path: '__remote__', remote: true, satelliteId: 'a', satelliteName: 'A',
    })) } as never });
  });

  /** Open a project and wait for its first read. */
  async function open(n: number) {
    const mounted = render(<ProjectSettings projectId={numbered(n)} />);
    await waitFor(() => expect(total()).toBeInTheDocument());
    return mounted;
  }
  async function keepDraft(n: number) {
    const mounted = await open(n);
    edit(String(2000 + n));
    mounted.unmount();
  }
  /** Save, and leave with whatever the host answered. Resolves to the save's intent. */
  async function keepReceipt(n: number, outcome: HandoffPolicyOutcome | 'lost') {
    if (outcome === 'lost') vi.mocked(client().handoffPolicySubmit).mockRejectedValueOnce(new Error('offline'));
    else vi.mocked(client().handoffPolicySubmit).mockResolvedValueOnce(outcome);
    const mounted = await open(n);
    edit(String(2000 + n));
    fireEvent.click(screen.getByText('Save transfer limits on A'));
    await waitFor(() => expect(screen.getByText('Check original save status')).toBeEnabled());
    mounted.unmount();
    return vi.mocked(client().handoffPolicySubmit).mock.lastCall![1];
  }
  const notice = () => screen.queryByLabelText('Projects with kept handoff changes');

  it('opens any number of projects that are only looked at', async () => {
    for (let n = 1; n <= 19; n++) (await open(n)).unmount();
    await open(20);
    expect(client().handoffPolicyRead).toHaveBeenCalledTimes(20);
    expect(notice()).not.toBeInTheDocument();
    edit('2000');
    expect(total()).toHaveValue(2000);
  });

  it('opens any number of projects whose read fails', async () => {
    vi.mocked(client().handoffPolicyRead).mockRejectedValue(new Error('offline'));
    for (let n = 1; n <= 20; n++) {
      const mounted = render(<ProjectSettings projectId={numbered(n)} />);
      expect(await screen.findByRole('alert')).toHaveTextContent('Could not read handoff settings on A');
      mounted.unmount();
    }
    vi.mocked(client().handoffPolicyRead).mockImplementation(async () => view());
    await open(20);
    edit('2000');
    expect(total()).toHaveValue(2000);
    expect(notice()).not.toBeInTheDocument();
  });

  it('keeps only edited projects when React mounts each view twice', async () => {
    for (let n = 1; n <= 17; n++) {
      const mounted = render(<StrictMode><ProjectSettings projectId={numbered(n)} /></StrictMode>);
      await waitFor(() => expect(total()).toBeInTheDocument());
      if (n === 17) edit('2017');
      mounted.unmount();
    }
    render(<StrictMode><ProjectSettings projectId={numbered(17)} /></StrictMode>);
    expect(total()).toHaveValue(2017);
    expect(notice()).not.toBeInTheDocument();
  });

  it.each([
    ['typing the saved value back', () => edit('1024')],
    ['discarding it', () => fireEvent.click(screen.getByRole('button', { name: 'Discard unsaved changes' }))],
  ])('keeps an edited draft until %s, which frees its place', async (_, undo) => {
    for (let n = 1; n <= 16; n++) await keepDraft(n);
    const blocked = await open(17);
    expect(notice()).toBeInTheDocument();
    blocked.unmount();

    const kept = render(<ProjectSettings projectId={numbered(3)} />);
    expect(total()).toHaveValue(2003);
    await waitFor(() => expect(total()).toBeEnabled());
    undo();
    expect(total()).toHaveValue(1024);
    expect(screen.queryByRole('button', { name: 'Discard unsaved changes' })).not.toBeInTheDocument();
    kept.unmount();

    await open(17);
    expect(notice()).not.toBeInTheDocument();
    edit('2017');
    expect(total()).toHaveValue(2017);
  });

  it('blocks a 17th project without losing any kept draft or receipt', async () => {
    const intents = new Map<number, unknown>();
    for (let n = 1; n <= 8; n++) await keepDraft(n);
    for (let n = 9; n <= 12; n++) intents.set(n, await keepReceipt(n, 'lost'));
    for (let n = 13; n <= 14; n++) intents.set(n, await keepReceipt(n, { state: 'pending' }));
    for (let n = 15; n <= 16; n++) intents.set(n, await keepReceipt(n, { state: 'completed' }));

    const blocked = await open(17);
    expect(total()).toHaveValue(1024);
    expect(total()).toBeDisabled();
    expect(within(notice()!).getAllByRole('listitem').map(item => item.textContent)).toEqual([
      ...[1, 2, 3, 4, 5, 6, 7, 8].map(n => `Project ${n} on A: unsaved changes`),
      ...[9, 10, 11, 12, 13, 14].map(n => `Project ${n} on A: save with no known outcome`),
      ...[15, 16].map(n => `Project ${n} on A: save record`),
    ]);
    expect(screen.getByRole('alert')).toHaveTextContent(/select Discard unsaved changes.*until Clubhouse restarts/);
    edit('3000');
    expect(total()).toHaveValue(1024);
    expect(screen.getByRole('button', { name: 'Save transfer limits on A' })).toBeDisabled();
    blocked.unmount();

    for (let n = 1; n <= 16; n++) {
      const mounted = render(<ProjectSettings projectId={numbered(n)} />);
      expect(total()).toHaveValue(2000 + n);
      expect(notice()).not.toBeInTheDocument();
      if (n > 8) {
        expect(screen.queryByText('Discard unsaved changes')).not.toBeInTheDocument();
        fireEvent.click(screen.getByText('Check original save status'));
        expect(client().handoffPolicyStatus).toHaveBeenLastCalledWith('a', intents.get(n));
      }
      await waitFor(() => expect(screen.getByText(n > 8 ? 'Check original save status' : 'Reload host policy')).toBeEnabled());
      mounted.unmount();
    }
    expect(client().handoffPolicySubmit).toHaveBeenCalledTimes(8);
  });

  it('lets an untouched draft follow the host, and keeps an edited one', async () => {
    vi.mocked(client().handoffPolicyRead).mockImplementation(async () => hostView(3000));
    vi.mocked(client().handoffPolicyRead).mockResolvedValueOnce(hostView(1024));
    await open(1);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Reload host policy' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Reload host policy' }));
    await waitFor(() => expect(total()).toHaveValue(3000));
    expect(screen.queryByRole('button', { name: 'Discard unsaved changes' })).not.toBeInTheDocument();
    await waitFor(() => expect(total()).toBeEnabled());
    edit('4000');
    vi.mocked(client().handoffPolicyRead).mockImplementation(async () => hostView(5000));
    fireEvent.click(screen.getByRole('button', { name: 'Reload host policy' }));
    await screen.findByText(/Current limits on A: 5000 MiB total/);
    expect(total()).toHaveValue(4000);
  });

  it('shows the kept draft when a second view of the project starts an edit', async () => {
    const first = render(<ProjectSettings projectId={numbered(1)} />), second = render(<ProjectSettings projectId={numbered(1)} />);
    const field = (mounted: typeof first) => within(mounted.container).getByLabelText('Remote handoff total MiB');
    await waitFor(() => { expect(field(first)).toBeEnabled(); expect(field(second)).toBeEnabled(); });
    fireEvent.change(field(first), { target: { value: '2000' } });
    fireEvent.change(field(second), { target: { value: '3000' } });
    expect(field(second)).toHaveValue(2000);
    expect(within(second.container).getByRole('status')).toHaveTextContent('from another view');
  });

  it('never drops a prior save whose outcome is not known', async () => {
    vi.mocked(client().handoffPolicySubmit).mockRejectedValue(new Error('offline'));
    await open(1);
    const next = () => screen.getByText('Read current host policy for a new save');
    const saveAgain = async () => {
      await waitFor(() => expect(total()).toBeEnabled());
      edit('2000');
      fireEvent.click(screen.getByText('Save transfer limits on A'));
      await waitFor(() => expect(next()).toBeEnabled());
    };
    const prior = () => [...screen.getByLabelText('Prior handoff policy saves').children];
    for (let n = 1; n <= 16; n++) {
      await saveAgain();
      fireEvent.click(next());
      await waitFor(() => expect(prior()).toHaveLength(n));
    }
    await saveAgain();
    const reads = vi.mocked(client().handoffPolicyRead).mock.calls.length;
    fireEvent.click(next());
    expect(screen.getByRole('alert')).toHaveTextContent('16 prior saves with no known outcome');
    expect(client().handoffPolicyRead).toHaveBeenCalledTimes(reads);
    expect(prior()).toHaveLength(16);

    // Once one is known to have finished, it makes room for the newest.
    const intents = vi.mocked(client().handoffPolicySubmit).mock.calls.map(call => call[1].id);
    vi.mocked(client().handoffPolicyStatus).mockResolvedValueOnce({ state: 'completed' });
    fireEvent.click(screen.getByRole('button', { name: `Check prior save ${intents[4]}` }));
    await waitFor(() => expect(next()).toBeEnabled());
    fireEvent.click(next());
    await waitFor(() => expect(client().handoffPolicyRead).toHaveBeenCalledTimes(reads + 1));
    await waitFor(() => expect(prior().map(item => item.textContent)).toEqual(
      intents.filter((_, i) => i !== 4).map(id => expect.stringContaining(`Save ${id}: unknown`))));
  });
});
