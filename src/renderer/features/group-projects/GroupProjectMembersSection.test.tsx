import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AutoJoinPreview, GroupProjectMembershipView } from '../../../shared/group-project-types';
import { useGroupProjectStore } from '../../stores/groupProjectStore';
import { GroupProjectMembersSection } from './GroupProjectMembersSection';

const view = (extra: Partial<GroupProjectMembershipView> = {}): GroupProjectMembershipView => ({
  groupProjectId: 'gp1',
  managed: true,
  autoJoin: true,
  members: [
    { agentId: 'lead', name: 'lead', kind: 'durable', via: 'auto', projectId: 'p', projectName: 'Alpha' },
    { agentId: 'h1', name: 'h1', kind: 'helper', via: 'explicit', projectId: 'p', projectName: 'Alpha' },
  ],
  excluded: [{ agentId: 'dev', name: 'dev', excludedAt: '2026-11-13T00:00:00Z' }],
  ...extra,
});

describe('GroupProjectMembersSection', () => {
  beforeEach(() => {
    vi.spyOn(window.clubhouse.groupProject, 'listMembers').mockResolvedValue(view());
  });

  it('lists members with how they joined, and the exclusions', async () => {
    render(<GroupProjectMembersSection groupProjectId="gp1" />);
    const members = await screen.findByRole('list', { name: 'Members' });
    expect(members).toHaveTextContent('lead');
    expect(members).toHaveTextContent('Agent, joined by being in scope, Alpha');
    expect(members).toHaveTextContent('Helper, added, Alpha');
    expect(screen.getByRole('list', { name: 'Excluded agents' })).toHaveTextContent('dev');
  });

  it('excludes a durable agent, removes a helper, and includes an excluded agent again', async () => {
    const exclude = vi.spyOn(window.clubhouse.groupProject, 'excludeMember').mockResolvedValue(view());
    const add = vi.spyOn(window.clubhouse.groupProject, 'addMember').mockResolvedValue(view());
    render(<GroupProjectMembersSection groupProjectId="gp1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Exclude lead' }));
    expect(exclude).toHaveBeenCalledWith('gp1', 'lead');
    await act(async () => undefined);
    fireEvent.click(screen.getByRole('button', { name: 'Remove h1' }));
    expect(exclude).toHaveBeenCalledWith('gp1', 'h1');
    await act(async () => undefined);
    fireEvent.click(screen.getByRole('button', { name: 'Include dev again' }));
    expect(add).toHaveBeenCalledWith('gp1', 'dev');
  });

  it('shows remote exclusion labels and restores only the selected qualified identity', async () => {
    const laptop = 'durable_builder@bb:bb:bb:bb:bb:bb:bb:bb:bb:bb:bb:bb:bb:bb:bb:bb';
    const desktop = 'durable_builder@cc:cc:cc:cc:cc:cc:cc:cc:cc:cc:cc:cc:cc:cc:cc:cc';
    const excluded = [
      { agentId: laptop, name: 'Builder (Laptop)', excludedAt: '2026-12-01' },
      { agentId: desktop, name: 'Builder (Desktop)', excludedAt: '2026-12-01' },
      { agentId: 'builder', name: 'Builder', excludedAt: '2026-12-01' },
      { agentId: 'durable_unknown@offline', name: 'Unavailable agent (Travel Mac)', excludedAt: '2026-12-01' },
    ];
    vi.mocked(window.clubhouse.groupProject.listMembers).mockResolvedValue(view({ excluded }));
    const add = vi.spyOn(window.clubhouse.groupProject, 'addMember').mockResolvedValue(view({ excluded: excluded.filter((entry) => entry.agentId !== desktop) }));
    render(<GroupProjectMembersSection groupProjectId="gp1" />);
    const list = await screen.findByRole('list', { name: 'Excluded agents' });
    expect(list).toHaveTextContent('Builder (Laptop)');
    expect(list).toHaveTextContent('Builder (Desktop)');
    expect(list).toHaveTextContent('Unavailable agent (Travel Mac)');
    expect(list).not.toHaveTextContent('durable_');
    fireEvent.click(screen.getByRole('button', { name: 'Include Builder (Desktop) again' }));
    await waitFor(() => expect(add).toHaveBeenCalledExactlyOnceWith('gp1', desktop));
    expect(screen.getByRole('button', { name: 'Include Builder (Laptop) again' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Include Builder again' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Include Builder (Desktop) again' })).not.toBeInTheDocument();
  });

  it('shows the one-time offer with who would join, and answers it', async () => {
    vi.mocked(window.clubhouse.groupProject.listMembers).mockResolvedValue(view({
      autoJoin: false,
      autoJoinOffer: { state: 'pending', wouldJoin: [{ agentId: 'qa', name: 'qa', kind: 'durable', via: 'auto' }] },
    }));
    const answer = vi.spyOn(window.clubhouse.groupProject, 'answerAutoJoinOffer').mockResolvedValue(view());
    render(<GroupProjectMembersSection groupProjectId="gp1" />);
    expect(await screen.findByText('Include every agent in scope? 1 would join: qa.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Include every agent in scope' }));
    expect(answer).toHaveBeenCalledWith('gp1', true);
    expect(await screen.findByRole('list', { name: 'Members' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Include every agent in scope' })).not.toBeInTheDocument();
  });

  it('reloads when its membership changes, and reports a failed change without losing the list', async () => {
    let changed: ((id: string) => void) | undefined;
    vi.spyOn(window.clubhouse.groupProject, 'onMembershipChanged').mockImplementation((fn) => { changed = fn; return () => undefined; });
    vi.spyOn(window.clubhouse.groupProject, 'excludeMember').mockRejectedValue(new Error('Disk unavailable'));
    render(<GroupProjectMembersSection groupProjectId="gp1" />);
    await screen.findByRole('list', { name: 'Members' });
    vi.mocked(window.clubhouse.groupProject.listMembers).mockResolvedValue(view({ members: [] }));
    await act(async () => { changed?.('gp1'); });
    expect(screen.getByText('No members.')).toBeInTheDocument();

    vi.mocked(window.clubhouse.groupProject.listMembers).mockResolvedValue(view());
    await act(async () => { changed?.('gp1'); });
    fireEvent.click(screen.getByRole('button', { name: 'Exclude lead' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Disk unavailable. This may or may not have applied. Review membership.');
    expect(screen.getByRole('alert')).not.toHaveTextContent(/not changed/i);
    expect(screen.getByRole('list', { name: 'Members' })).toHaveTextContent('lead');
  });

  it('after a failed change, reads membership again so the list shows what was recorded, without retrying', async () => {
    const exclude = vi.spyOn(window.clubhouse.groupProject, 'excludeMember').mockRejectedValue(new Error('Reply lost'));
    render(<GroupProjectMembersSection groupProjectId="gp1" />);
    await screen.findByRole('list', { name: 'Members' });
    const reads = vi.mocked(window.clubhouse.groupProject.listMembers);
    reads.mockClear();
    // The write landed before the reply failed: the record no longer lists the member.
    reads.mockResolvedValue(view({ members: [] }));
    fireEvent.click(screen.getByRole('button', { name: 'Exclude lead' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Reply lost. This may or may not have applied. Review membership.');
    await waitFor(() => expect(screen.getByText('No members.')).toBeInTheDocument());
    expect(reads).toHaveBeenCalledTimes(1);
    expect(reads).toHaveBeenCalledWith('gp1');
    expect(exclude).toHaveBeenCalledTimes(1);
  });

  it('does not double the punctuation when the error already ends a sentence', async () => {
    vi.spyOn(window.clubhouse.groupProject, 'excludeMember').mockRejectedValue(new Error('Disk is full.'));
    render(<GroupProjectMembersSection groupProjectId="gp1" />);
    await screen.findByRole('list', { name: 'Members' });
    fireEvent.click(screen.getByRole('button', { name: 'Exclude lead' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Disk is full. This may or may not have applied. Review membership.');
  });

  it('says so when the refresh after a failure fails too, and claims no rollback', async () => {
    vi.spyOn(window.clubhouse.groupProject, 'excludeMember').mockRejectedValue(new Error('Reply lost'));
    render(<GroupProjectMembersSection groupProjectId="gp1" />);
    await screen.findByRole('list', { name: 'Members' });
    const reads = vi.mocked(window.clubhouse.groupProject.listMembers);
    reads.mockClear();
    reads.mockRejectedValue(new Error('Offline'));
    fireEvent.click(screen.getByRole('button', { name: 'Exclude lead' }));
    const alert = await screen.findByRole('alert');
    await waitFor(() => expect(alert).toHaveTextContent('The list could not be read again, so it may be out of date.'));
    expect(alert).toHaveTextContent('This may or may not have applied. Review membership.');
    expect(alert).not.toHaveTextContent(/not changed|rolled back/i);
    expect(reads).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('list', { name: 'Members' })).toHaveTextContent('lead');
    expect(screen.getByRole('button', { name: 'Exclude lead' })).toBeEnabled();
  });

  describe('outcomes of changes made on a copy (#3550)', () => {
    const since = '2026-11-16T10:00:00.000Z';
    const queued = { id: 'w1', groupProjectId: 'gp1', op: 'membership', section: 'members' as const, author: { label: 'membership' }, since, outcome: { status: 'queued' as const, waitingFor: 'Studio Mac', since } };

    beforeEach(() => { useGroupProjectStore.setState({ operations: {} }); });

    it('shows a membership change that only waits as waiting for the host, with the list unchanged', async () => {
      vi.spyOn(window.clubhouse.groupProject, 'excludeMember').mockResolvedValue(view());
      vi.spyOn(window.clubhouse.groupProject, 'getOperations').mockResolvedValue({ operations: [queued], omittedQueued: 0 });
      render(<GroupProjectMembersSection groupProjectId="gp1" />);
      expect(await screen.findByText(/Membership change: Waiting for Studio Mac since/)).toBeInTheDocument();
      expect(screen.getByRole('list', { name: 'Members' })).toHaveTextContent('lead');
      expect(screen.queryByText(/saved/i)).toBeNull();
    });

    it('shows Applied, and a later refusal with its reason', async () => {
      const get = vi.spyOn(window.clubhouse.groupProject, 'getOperations')
        .mockResolvedValue({ operations: [{ ...queued, outcome: { status: 'applied' }, settledAt: since }], omittedQueued: 0 });
      render(<GroupProjectMembersSection groupProjectId="gp1" />);
      expect(await screen.findByText('Membership change: Applied')).toBeInTheDocument();
      get.mockResolvedValue({ operations: [{ ...queued, outcome: { status: 'refused', reason: 'Studio Mac left your network.' }, settledAt: since }], omittedQueued: 0 });
      await act(async () => { await useGroupProjectStore.getState().loadOperations('gp1'); });
      expect(screen.getByText('Membership change: Refused: Studio Mac left your network.')).toBeInTheDocument();
    });

    it('shows nothing for a group whose changes are not forwarded', async () => {
      render(<GroupProjectMembersSection groupProjectId="gp1" />);
      await screen.findByRole('list', { name: 'Members' });
      expect(screen.queryByTestId('group-operation-status')).toBeNull();
    });
  });
});


const automaticMembership = { scope: { level: 'project' as const, projectId: 'p', reach: 'network' as const }, projectName: 'Alpha', editable: true };

describe('automatic membership and lost-link review', () => {
  beforeEach(() => {
    vi.spyOn(window.clubhouse.groupProject, 'listMembers').mockResolvedValue(view({ automaticMembership, includeLinkedComputers: true }));
  });

  it('previews toggle changes before applying and explains that off keeps members', async () => {
    const set = vi.spyOn(window.clubhouse.groupProject, 'setAutomaticMembership').mockResolvedValue(view({ automaticMembership, autoJoin: false }));
    render(<GroupProjectMembersSection groupProjectId="gp1" />);
    fireEvent.click(await screen.findByLabelText('Start with every agent in Alpha'));
    const review = await screen.findByRole('region', { name: 'Automatic membership review' });
    expect(review).toHaveTextContent('Current members stay');
    expect(set).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Apply automatic membership' }));
    await waitFor(() => expect(set).toHaveBeenCalledWith('gp1', { autoJoin: false, includeLinkedComputers: true }));
    expect(screen.getByRole('list', { name: 'Members' })).toHaveTextContent('lead');
  });

  it('explains that turning linked computers off keeps members and stops only future linked joins', async () => {
    render(<GroupProjectMembersSection groupProjectId="gp1" />);
    fireEvent.click(await screen.findByLabelText('Include linked computers'));
    const review = await screen.findByRole('region', { name: 'Automatic membership review' });
    expect(review).toHaveTextContent('Current members stay. Agents on linked computers stop joining automatically. Agents in this project on this computer keep joining.');
  });

  it('requires the pending unlink review before a toggle change can be applied', async () => {
    vi.mocked(window.clubhouse.groupProject.listMembers).mockResolvedValue(view({ automaticMembership, includeLinkedComputers: true,
      coverageLeaving: [{ agentId: 'remote@machine', name: 'Remote', kind: 'durable', via: 'auto' }],
    }));
    const set = vi.spyOn(window.clubhouse.groupProject, 'setAutomaticMembership');
    render(<GroupProjectMembersSection groupProjectId="gp1" />);
    fireEvent.click(await screen.findByLabelText('Start with every agent in Alpha'));
    expect(await screen.findByRole('region', { name: 'Automatic membership review' })).toHaveTextContent('Review who leaves the unlinked project copy before changing automatic membership.');
    expect(screen.getByRole('button', { name: 'Apply automatic membership' })).toBeDisabled();
    expect(set).not.toHaveBeenCalled();
  });

  it('previews enabling linked computers with exclusions and can cancel without mutation', async () => {
    vi.mocked(window.clubhouse.groupProject.listMembers).mockResolvedValue(view({ automaticMembership, includeLinkedComputers: false }));
    const preview = vi.spyOn(window.clubhouse.groupProject, 'previewAutoJoin').mockResolvedValue({ wouldJoin: [{ agentId: 'remote', name: 'Remote', kind: 'durable', via: 'auto', projectName: 'Alpha on Laptop' }], unreadableProjects: [] });
    const set = vi.spyOn(window.clubhouse.groupProject, 'setAutomaticMembership');
    render(<GroupProjectMembersSection groupProjectId="gp1" />);
    fireEvent.click(await screen.findByLabelText('Include linked computers'));
    expect(await screen.findByRole('region', { name: 'Automatic membership review' })).toHaveTextContent('Remote (Alpha on Laptop)');
    expect(preview).toHaveBeenCalledWith(automaticMembership.scope, { autoJoin: true, includeLinkedComputers: true, excluded: ['dev'] });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(set).not.toHaveBeenCalled();
  });

  it('disables controls on replicas and has no controls on an app group', async () => {
    vi.mocked(window.clubhouse.groupProject.listMembers).mockResolvedValue(view({ automaticMembership: { ...automaticMembership, editable: false } }));
    const { unmount } = render(<GroupProjectMembersSection groupProjectId="gp1" />);
    expect(await screen.findByLabelText('Start with every agent in Alpha')).toBeDisabled();
    expect(screen.getByLabelText('Include linked computers')).toBeDisabled();
    expect(screen.getByText('Only the computer that holds this group project can change automatic membership.')).toBeInTheDocument();
    unmount();
    vi.mocked(window.clubhouse.groupProject.listMembers).mockResolvedValue(view());
    render(<GroupProjectMembersSection groupProjectId="gp1" />);
    await screen.findByRole('list', { name: 'Members' });
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  });

  it('ignores a preview that finishes after switching groups', async () => {
    let resolve!: (preview: AutoJoinPreview) => void;
    vi.mocked(window.clubhouse.groupProject.listMembers).mockImplementation(async (id) => view({ groupProjectId: id, automaticMembership, includeLinkedComputers: false }));
    vi.spyOn(window.clubhouse.groupProject, 'previewAutoJoin').mockImplementation(() => new Promise((done) => { resolve = done; }));
    const { rerender } = render(<GroupProjectMembersSection groupProjectId="gp1" />);
    fireEvent.click(await screen.findByLabelText('Include linked computers'));
    rerender(<GroupProjectMembersSection groupProjectId="gp2" />);
    await screen.findByRole('list', { name: 'Members' });
    await act(async () => resolve({ wouldJoin: [{ agentId: 'remote', name: 'Remote', kind: 'durable', via: 'auto' }], unreadableProjects: [] }));
    expect(screen.queryByRole('region', { name: 'Automatic membership review' })).not.toBeInTheDocument();
  });

  it('lists lost-link members, confirms exact addresses, and requires another review after refusal', async () => {
    const leaving = [{ agentId: 'remote@machine', name: 'Remote', kind: 'durable' as const, via: 'auto' as const, projectName: 'Alpha on Laptop' }];
    vi.mocked(window.clubhouse.groupProject.listMembers).mockResolvedValue(view({ automaticMembership, coverageLeaving: leaving }));
    const confirm = vi.spyOn(window.clubhouse.groupProject, 'confirmUnlinkedMembers').mockRejectedValue(new Error('The members who would leave have changed. Review the change again.'));
    render(<GroupProjectMembersSection groupProjectId="gp1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Review linked membership' }));
    expect(screen.getByRole('region', { name: 'Linked membership review' })).toHaveTextContent('Remote (Alpha on Laptop)');
    expect(confirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Apply and remove 1' }));
    await waitFor(() => expect(confirm).toHaveBeenCalledWith('gp1', ['remote@machine']));
    expect(await screen.findByRole('alert')).toHaveTextContent('This may or may not have applied. Review membership.');
    expect(screen.queryByRole('region', { name: 'Linked membership review' })).not.toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'Members' })).toHaveTextContent('lead');
  });
});

describe('coverage in Members (#3549)', () => {
  const coverage = {
    groupProjectId: 'gp1', scoped: true, complete: false, localUnknown: false,
    copies: [
      { machine: 'a', projectId: 'p', name: 'Alpha', thisComputer: true, state: 'verified' as const },
      { machine: 'b', projectId: 'r', name: 'Alpha on Laptop', thisComputer: false, state: 'unknown' as const },
    ],
    repositoryMatches: [{ projectId: 'p-other', name: 'Alpha clone' }],
  };

  it('says what the group covers, what is not verified, and offers a link without including the match', async () => {
    vi.spyOn(window.clubhouse.groupProject, 'listMembers').mockResolvedValue(view());
    const read = vi.spyOn(window.clubhouse.groupProject, 'getCoverage').mockResolvedValue([coverage]);
    render(<GroupProjectMembersSection groupProjectId="gp1" />);
    const summary = await screen.findByTestId('coverage-summary');
    expect(read).toHaveBeenCalledWith('gp1');
    expect(summary).toHaveTextContent('Covers Alpha.');
    expect(summary).toHaveTextContent('Coverage not verified on this computer: Alpha on Laptop.');
    expect(screen.getByRole('button', { name: 'Offer to link Alpha clone' })).toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'Members' })).not.toHaveTextContent('Alpha clone');
  });

  it('shows no coverage for an app-wide group', async () => {
    vi.spyOn(window.clubhouse.groupProject, 'listMembers').mockResolvedValue(view());
    vi.spyOn(window.clubhouse.groupProject, 'getCoverage').mockResolvedValue([{ ...coverage, scoped: false, copies: [], repositoryMatches: [] }]);
    render(<GroupProjectMembersSection groupProjectId="gp1" />);
    await screen.findByRole('list', { name: 'Members' });
    expect(screen.queryByTestId('coverage-summary')).not.toBeInTheDocument();
  });
});

describe('GroupProjectMembersSection remote host paths (#4677)', () => {
  it('routes add, exclude, automatic membership and confirm-unlinked through annexClient when satelliteId is provided', async () => {
    const leaving = [{ agentId: 'remote@machine', name: 'Remote', kind: 'durable' as const, via: 'auto' as const, projectName: 'Alpha on Laptop' }];
    vi.spyOn(window.clubhouse.groupProject, 'listMembers').mockResolvedValue(view({
      automaticMembership,
      includeLinkedComputers: true,
      coverageLeaving: leaving,
    }));
    const add = vi.spyOn(window.clubhouse.annexClient, 'gpAddMember').mockResolvedValue(view({ automaticMembership }));
    const exclude = vi.spyOn(window.clubhouse.annexClient, 'gpExcludeMember').mockResolvedValue(view({ automaticMembership }));
    const confirm = vi.spyOn(window.clubhouse.annexClient, 'gpConfirmUnlinkedMembers').mockResolvedValue(view({ automaticMembership, coverageLeaving: [] }));
    const setAuto = vi.spyOn(window.clubhouse.annexClient, 'gpSetAutomaticMembership').mockResolvedValue(view({ automaticMembership, autoJoin: false }));

    const { rerender } = render(<GroupProjectMembersSection groupProjectId="gp1" satelliteId="sat-fp" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Exclude lead' }));
    await waitFor(() => expect(exclude).toHaveBeenCalledWith('sat-fp', 'gp1', 'lead'));

    fireEvent.click(screen.getByRole('button', { name: 'Include dev again' }));
    await waitFor(() => expect(add).toHaveBeenCalledWith('sat-fp', 'gp1', 'dev'));

    // Re-render with pending unlinked leaving members and verify explicit confirm click routes remotely.
    vi.mocked(window.clubhouse.groupProject.listMembers).mockResolvedValue(view({ automaticMembership, coverageLeaving: leaving }));
    rerender(<GroupProjectMembersSection groupProjectId="gp2" satelliteId="sat-fp" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Review linked membership' }));
    expect(confirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Apply and remove 1' }));
    await waitFor(() => expect(confirm).toHaveBeenCalledWith('sat-fp', 'gp2', ['remote@machine']));

    // Re-render without coverageLeaving so automatic membership apply button is enabled.
    vi.mocked(window.clubhouse.groupProject.listMembers).mockResolvedValue(view({ automaticMembership, includeLinkedComputers: true }));
    rerender(<GroupProjectMembersSection groupProjectId="gp3" satelliteId="sat-fp" />);
    fireEvent.click(await screen.findByLabelText('Start with every agent in Alpha'));
    fireEvent.click(await screen.findByRole('button', { name: 'Apply automatic membership' }));
    await waitFor(() => expect(setAuto).toHaveBeenCalledWith('sat-fp', 'gp3', { autoJoin: false, includeLinkedComputers: true }));
  });

  it('resets state and discards stale load and act replies when satelliteId changes for the same groupProjectId', async () => {
    let resolveExcludeA!: (result: GroupProjectMembershipView) => void;
    let resolveLoadA!: (result: GroupProjectMembershipView) => void;
    const listMembers = vi.spyOn(window.clubhouse.groupProject, 'listMembers')
      .mockResolvedValueOnce(view())
      .mockResolvedValueOnce(view({
        members: [{ agentId: 'nova', name: 'nova', kind: 'durable', via: 'auto', projectId: 'p', projectName: 'Beta' }],
        excluded: [],
      }))
      .mockImplementationOnce(() => new Promise((res) => { resolveLoadA = res; }))
      .mockResolvedValueOnce(view({
        members: [{ agentId: 'orion', name: 'orion', kind: 'durable', via: 'auto', projectId: 'p', projectName: 'Gamma' }],
        excluded: [],
      }));
    const exclude = vi.spyOn(window.clubhouse.annexClient, 'gpExcludeMember')
      .mockImplementationOnce(() => new Promise((res) => { resolveExcludeA = res; }));

    const { rerender } = render(<GroupProjectMembersSection groupProjectId="gp1" satelliteId="sat-a" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Exclude lead' }));
    await waitFor(() => expect(exclude).toHaveBeenCalledWith('sat-a', 'gp1', 'lead'));

    // Switch satellite for the same groupProjectId while sat-a exclude is still pending.
    rerender(<GroupProjectMembersSection groupProjectId="gp1" satelliteId="sat-b" />);
    expect(await screen.findByRole('list', { name: 'Members' })).toHaveTextContent('nova');
    expect(screen.getByRole('button', { name: 'Exclude nova' })).toBeEnabled();

    // Late exclude completion from sat-a must not overwrite sat-b's view.
    await act(async () => {
      resolveExcludeA(view({
        members: [{ agentId: 'stale', name: 'stale-from-a', kind: 'durable', via: 'explicit' }],
        excluded: [],
      }));
    });
    expect(screen.getByRole('list', { name: 'Members' })).toHaveTextContent('nova');
    expect(screen.getByRole('list', { name: 'Members' })).not.toHaveTextContent('stale-from-a');

    // Stale listMembers completion from sat-a must also be ignored after switching to sat-c.
    rerender(<GroupProjectMembersSection groupProjectId="gp1" satelliteId="sat-a" />);
    await waitFor(() => expect(listMembers).toHaveBeenCalledTimes(3));
    rerender(<GroupProjectMembersSection groupProjectId="gp1" satelliteId="sat-c" />);
    expect(await screen.findByRole('list', { name: 'Members' })).toHaveTextContent('orion');
    await act(async () => {
      resolveLoadA(view({
        members: [{ agentId: 'ghost', name: 'ghost-load-a', kind: 'durable', via: 'explicit' }],
        excluded: [],
      }));
    });
    expect(screen.getByRole('list', { name: 'Members' })).toHaveTextContent('orion');
    expect(screen.getByRole('list', { name: 'Members' })).not.toHaveTextContent('ghost-load-a');
  });

  it('guards reviewAutomatic, setReview, and setUnlinkReview against satelliteId changes for the same groupProjectId', async () => {
    const leaving = [{ agentId: 'remote@machine', name: 'Remote', kind: 'durable' as const, via: 'auto' as const, projectName: 'Alpha on Laptop' }];
    let resolvePreviewA!: (preview: AutoJoinPreview) => void;
    let resolveSetAutoA!: (result: GroupProjectMembershipView) => void;
    let resolveConfirmA!: (result: GroupProjectMembershipView) => void;

    const listMembers = vi.spyOn(window.clubhouse.groupProject, 'listMembers')
      .mockResolvedValue(view({ automaticMembership, includeLinkedComputers: false }));
    const emptyCoverage = {
      groupProjectId: 'gp1',
      scoped: true,
      complete: true,
      localUnknown: false,
      copies: [],
      repositoryMatches: [],
    };
    const previewAutoJoin = vi.spyOn(window.clubhouse.groupProject, 'previewAutoJoin')
      .mockImplementationOnce(() => new Promise((res) => { resolvePreviewA = res; }))
      .mockResolvedValue({ coverage: emptyCoverage, wouldJoin: [], unreadableProjects: [] });
    vi.spyOn(window.clubhouse.annexClient, 'gpSetAutomaticMembership')
      .mockImplementationOnce(() => new Promise((res) => { resolveSetAutoA = res; }));
    vi.spyOn(window.clubhouse.annexClient, 'gpConfirmUnlinkedMembers')
      .mockImplementationOnce(() => new Promise((res) => { resolveConfirmA = res; }));

    // 1) Stale reviewAutomatic preview from sat-a must not open review on sat-b.
    const { rerender } = render(<GroupProjectMembersSection groupProjectId="gp1" satelliteId="sat-a" />);
    fireEvent.click(await screen.findByLabelText('Include linked computers'));
    await waitFor(() => expect(previewAutoJoin).toHaveBeenCalledTimes(1));

    rerender(<GroupProjectMembersSection groupProjectId="gp1" satelliteId="sat-b" />);
    await screen.findByRole('list', { name: 'Members' });
    await act(async () => {
      resolvePreviewA({ coverage: emptyCoverage, wouldJoin: [{ agentId: 'late', name: 'Late', kind: 'durable', via: 'auto' }], unreadableProjects: [] });
    });
    expect(screen.queryByRole('region', { name: 'Automatic membership review' })).not.toBeInTheDocument();

    // 2) Stale setAutomaticMembership completion from sat-b must not clear review open on sat-c.
    fireEvent.click(screen.getByLabelText('Start with every agent in Alpha'));
    fireEvent.click(await screen.findByRole('button', { name: 'Apply automatic membership' }));

    rerender(<GroupProjectMembersSection groupProjectId="gp1" satelliteId="sat-c" />);
    fireEvent.click(await screen.findByLabelText('Start with every agent in Alpha'));
    expect(await screen.findByRole('region', { name: 'Automatic membership review' })).toBeInTheDocument();

    await act(async () => {
      resolveSetAutoA(view({ automaticMembership, autoJoin: false, members: [] }));
    });
    expect(screen.getByRole('region', { name: 'Automatic membership review' })).toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'Members' })).toHaveTextContent('lead');

    // 3) Stale confirmUnlinkedMembers completion from sat-d must not clear unlinkReview or reload sat-e.
    listMembers.mockResolvedValue(view({ automaticMembership, coverageLeaving: leaving }));
    rerender(<GroupProjectMembersSection groupProjectId="gp1" satelliteId="sat-d" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Review linked membership' }));
    fireEvent.click(screen.getByRole('button', { name: 'Apply and remove 1' }));

    rerender(<GroupProjectMembersSection groupProjectId="gp1" satelliteId="sat-e" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Review linked membership' }));
    expect(screen.getByRole('region', { name: 'Linked membership review' })).toBeInTheDocument();
    const loadsBeforeResolve = listMembers.mock.calls.length;

    await act(async () => {
      resolveConfirmA(view({ automaticMembership, coverageLeaving: [], members: [] }));
    });
    expect(screen.getByRole('region', { name: 'Linked membership review' })).toBeInTheDocument();
    expect(listMembers).toHaveBeenCalledTimes(loadsBeforeResolve);
  });
});
