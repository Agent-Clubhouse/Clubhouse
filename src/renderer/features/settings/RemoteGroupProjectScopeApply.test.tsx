import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RemoteGroupProjectScopeApply } from './RemoteGroupProjectScopeApply';
import type { GroupProject } from '../../../shared/group-project-types';
import type { GroupScopeApplyAdmission } from '../../../shared/remote-group-scope-apply';
const project: GroupProject = { id: 'gp_scope', name: 'Scope', createdAt: 'original', description: '', instructions: '', metadata: {}, scope: { level: 'app', reach: 'network' } };
const api = () => window.clubhouse.groupProject;
const summary = { version: 1 as const, target: { groupProjectId: project.id }, scope: { level: 'project' as const, projectId: 'host-project', reach: 'network' as const },
  leaving: [{ address: 'leaver', name: 'Leaving (Original host project)' }], returning: [{ address: 'returner', name: 'Returning (Original label)' }] };
const admission: GroupScopeApplyAdmission = { operation: '00000000-0000-4000-8000-000000000000', admission: 'b'.repeat(64), summary };
beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(api(), 'remoteScopeApplyRead').mockImplementation(async (_host, target, scope) => ({ ...summary, target, scope, saved: project.scope!, revision: 'a'.repeat(64), readProof: 'b'.repeat(64),
    projects: [{ id: 'host-project', name: 'Registered host project' }], options: { network: { available: true } } }));
  vi.spyOn(api(), 'remoteScopeApplyReview').mockResolvedValue(admission);
  vi.spyOn(api(), 'remoteScopeApplySubmit').mockRejectedValue(new Error('uncertain'));
  vi.spyOn(api(), 'remoteScopeApplyOutcome').mockResolvedValue({ operation: admission.operation, subject: summary.target, state: 'settled', applied: null,
    result: { members: [{ address: 'leaver', kind: 'leaving', membership: 'saved', binding: 'unresolved' }, { address: 'returner', kind: 'returning', membership: 'saved', binding: 'not_applicable' }] } });
});
async function review() {
  await waitFor(() => expect(screen.getByLabelText('Covers')).toBeEnabled());
  fireEvent.change(screen.getByLabelText('Covers'), { target: { value: 'project:host-project' } });
  fireEvent.click(screen.getByRole('button', { name: 'Review change' }));
  await screen.findByRole('button', { name: 'Apply and remove 1' });
}
describe('remote scope consent mirrors the local editor', () => {
  it('uses host project options, names both sets with their original labels, and has exactly the local apply/cancel consent', async () => {
    render(<RemoteGroupProjectScopeApply project={project} host="host" />); await review();
    expect(screen.getByText('This member leaves when the scope changes:')).toBeInTheDocument();
    expect(screen.getByText('Leaving (Original host project)')).toBeInTheDocument();
    expect(screen.getByText('This agent, moved out by an earlier scope, can join again:')).toBeInTheDocument();
    expect(screen.getByText('Returning (Original label)')).toBeInTheDocument();
    expect(screen.getAllByRole('button').map(b => b.textContent)).toEqual(['Apply and remove 1', 'Cancel']);
    expect(api().remoteScopeApplySubmit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('region', { name: 'Scope change review' })).toBeNull();
  });
  it('uses Apply scope with no leaving members and invalidates the review after a draft change', async () => {
    vi.mocked(api().remoteScopeApplyReview).mockResolvedValue({ ...admission, summary: { ...summary, leaving: [] } });
    render(<RemoteGroupProjectScopeApply project={project} host="host" />);
    await waitFor(() => expect(screen.getByLabelText('Covers')).toBeEnabled());
    fireEvent.change(screen.getByLabelText('Covers'), { target: { value: 'project:host-project' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review change' }));
    await screen.findByRole('button', { name: 'Apply scope' });
    fireEvent.click(screen.getByLabelText('This computer'));
    expect(screen.queryByRole('button', { name: 'Apply scope' })).toBeNull();
    expect(api().remoteScopeApplySubmit).not.toHaveBeenCalled();
  });
  it.each(['host', 'target', 'window'] as const)('discards a late review after the %s changes', async kind => {
    let release!: (value: GroupScopeApplyAdmission) => void;
    vi.mocked(api().remoteScopeApplyReview).mockImplementation(() => new Promise(resolve => { release = resolve; }));
    const rendered = render(<RemoteGroupProjectScopeApply project={project} host="host" />);
    await waitFor(() => expect(screen.getByLabelText('Covers')).toBeEnabled());
    fireEvent.change(screen.getByLabelText('Covers'), { target: { value: 'project:host-project' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review change' }));
    await waitFor(() => expect(release).toBeTypeOf('function'));
    if (kind === 'window') { rendered.unmount(); render(<RemoteGroupProjectScopeApply project={project} host="host" />); }
    else rendered.rerender(<RemoteGroupProjectScopeApply project={kind === 'target' ? { ...project, id: 'gp_other' } : project} host={kind === 'host' ? 'other-host' : 'host'} />);
    await act(async () => { release(admission); });
    expect(screen.queryByRole('button', { name: 'Apply and remove 1' })).toBeNull();
  });
  it('retains only GET outcome after an uncertain submit and its own reach change, and shows per-member uncertainty', async () => {
    const rendered = render(<RemoteGroupProjectScopeApply project={project} host="host" />); await review();
    fireEvent.click(screen.getByRole('button', { name: 'Apply and remove 1' }));
    await screen.findByRole('alert'); const reads = vi.mocked(api().remoteScopeApplyRead).mock.calls.length;
    rendered.rerender(<RemoteGroupProjectScopeApply project={{ ...project, scope: { level: 'app', reach: 'local' } }} host="host" />);
    fireEvent.click(screen.getByRole('button', { name: 'Check outcome' }));
    await screen.findByText(/Leaving \(Original host project\): membership departure saved; binding outcome unknown/);
    expect(screen.getByText(/Returning \(Original label\): eligible to join again; no automatic join/)).toBeInTheDocument();
    expect(api().remoteScopeApplySubmit).toHaveBeenCalledTimes(1);
    expect(api().remoteScopeApplyOutcome).toHaveBeenCalledWith('host', summary.target, admission.operation);
    expect(api().remoteScopeApplyRead).toHaveBeenCalledTimes(reads);
    expect(screen.queryByRole('button', { name: /Apply/ })).toBeNull();
  });
});
describe('scope options that are loading or could not be read', () => {
  const checking = /Checking whether network reach is available/;
  const failed = 'Could not read scope options from the other computer.';
  it('says it is checking while the read is out, then only that it failed', async () => {
    let refuse!: (error: Error) => void;
    vi.mocked(api().remoteScopeApplyRead).mockImplementation(() => new Promise((_resolve, reject) => { refuse = reject; }));
    render(<RemoteGroupProjectScopeApply project={project} host="host" />);
    expect(screen.getByText(checking)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    await act(async () => { refuse(new Error('offline')); });
    expect(screen.getByRole('alert')).toHaveTextContent(failed);
    expect(screen.queryByText(checking)).toBeNull();
    expect(screen.getByLabelText('Network')).toBeDisabled();
  });
  it('checks again for another host, dropping the earlier failure', async () => {
    vi.mocked(api().remoteScopeApplyRead).mockRejectedValueOnce(new Error('offline'));
    const view = render(<RemoteGroupProjectScopeApply project={project} host="host" />);
    await screen.findByText(failed);
    vi.mocked(api().remoteScopeApplyRead).mockImplementation(() => new Promise(() => {}));
    view.rerender(<RemoteGroupProjectScopeApply project={project} host="other" />);
    expect(screen.getByText(checking)).toBeInTheDocument();
    expect(screen.queryByText(failed)).toBeNull();
  });
});
