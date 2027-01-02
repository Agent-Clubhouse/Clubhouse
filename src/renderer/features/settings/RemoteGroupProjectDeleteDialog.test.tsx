import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RemoteGroupDeleteProvider, RemoteGroupProjectDeleteDialog, useRemoteGroupDelete } from './RemoteGroupProjectDeleteDialog';
import type { GroupProject } from '../../../shared/group-project-types';
import { GROUP_DELETE_STAGES, type GroupDeleteAdmission } from '../../../shared/remote-group-delete';
const project = { id: 'gp', name: 'Release', host: { machine: 'host' }, hostName: 'Studio' } as GroupProject;
const api = () => window.clubhouse.groupProject;
const summary: GroupDeleteAdmission['summary'] = { version: 1, target: { groupProjectId: 'gp' }, members: [{ address: 'ada', name: 'Original Ada' }], impact: { members: ['Original Ada (ada)'], exclusions: [], canvases: ['Home / Team'], actions: ['Release action'], grants: [], messages: 3, topics: 1, machines: [], incompleteWindows: false } };
const admission: GroupDeleteAdmission = { operation: '00000000-0000-4000-8000-000000000000', admission: 'b'.repeat(64), summary };
beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(api(), 'remoteDeleteRead').mockResolvedValue({ ...summary, revision: 'a'.repeat(64), readProof: 'c'.repeat(64) });
  vi.spyOn(api(), 'remoteDeleteReview').mockResolvedValue(admission);
  vi.spyOn(api(), 'remoteDeleteSubmit').mockRejectedValue(new Error('uncertain'));
  vi.spyOn(api(), 'remoteDeleteOutcome').mockResolvedValue({ operation: admission.operation, subject: summary.target, state: 'settled', applied: null, result: {
    stages: GROUP_DELETE_STAGES.map(stage => ({ stage, state: 'unresolved' })), members: [{ address: 'ada', binding: 'unresolved' }],
  } });
});
async function ready() { await waitFor(() => expect(screen.getByRole('button', { name: 'Delete permanently' })).toBeEnabled()); }
describe('remote group deletion consent and original operation recovery', () => {
  it('shows the same local impact and permanent-delete consent, with no submit until a human click', async () => {
    render(<RemoteGroupProjectDeleteDialog project={project} onClose={() => {}} />); await ready();
    expect(screen.getByText('This permanently deletes the group project and its board. There is no undo.')).toBeInTheDocument();
    expect(screen.getByText('Original Ada (ada)')).toBeInTheDocument(); expect(screen.getByText('Home / Team')).toBeInTheDocument();
    expect(api().remoteDeleteSubmit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Delete permanently' }));
    await screen.findByRole('button', { name: 'Check outcome' });
    expect(screen.queryByRole('button', { name: 'Delete permanently' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Check outcome' }));
    await screen.findByText('Original Ada: binding outcome unknown.');
    expect(api().remoteDeleteSubmit).toHaveBeenCalledTimes(1);
    expect(api().remoteDeleteOutcome).toHaveBeenCalledExactlyOnceWith('host', summary.target, admission.operation);
  });
  it('ignores a delayed impact after navigation and never reviews or submits it', async () => {
    let release!: (v: Awaited<ReturnType<ReturnType<typeof api>['remoteDeleteRead']>>) => void;
    vi.mocked(api().remoteDeleteRead).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const view = render(<RemoteGroupProjectDeleteDialog project={project} onClose={() => {}} />);
    view.unmount();
    await act(async () => release({ ...summary, revision: 'a'.repeat(64), readProof: 'c'.repeat(64) }));
    expect(api().remoteDeleteReview).not.toHaveBeenCalled(); expect(api().remoteDeleteSubmit).not.toHaveBeenCalled();
  });
  it('keeps GET-only lookup and original names when the deleted workspace disappears', async () => {
    function Workspace() { const open = useRemoteGroupDelete(); return <button onClick={() => open!(project)}>Open delete</button>; }
    const tree = (present: boolean) => <RemoteGroupDeleteProvider>{present && <Workspace />}</RemoteGroupDeleteProvider>;
    const view = render(tree(true)); fireEvent.click(screen.getByText('Open delete')); await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Delete permanently' })); await screen.findByRole('button', { name: 'Check outcome' });
    view.rerender(tree(false));
    fireEvent.click(screen.getByRole('button', { name: 'Check outcome' }));
    await screen.findByText('Original Ada: binding outcome unknown.'); expect(api().remoteDeleteSubmit).toHaveBeenCalledTimes(1);
  });
  it('provides a referentially stable context callback across provider re-renders', () => {
    const seen: Array<ReturnType<typeof useRemoteGroupDelete>> = [];
    function Consumer(): null { seen.push(useRemoteGroupDelete()); return null; }
    const view = render(<RemoteGroupDeleteProvider><Consumer /></RemoteGroupDeleteProvider>);
    view.rerender(<RemoteGroupDeleteProvider><Consumer /></RemoteGroupDeleteProvider>);
    expect(seen).toHaveLength(2);
    expect(seen[0]).toBe(seen[1]);
  });
});
