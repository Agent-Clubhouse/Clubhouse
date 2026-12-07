import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as annexClientStore from '../../stores/annexClientStore';
import { useNetworkSidebarStore } from '../../chrome/sidebar/networkSidebarStore';
import { useRemoteProjectStore } from '../../stores/remoteProjectStore';
import { useProjectStore } from '../../stores/projectStore';
import { useGroupProjectStore } from '../../stores/groupProjectStore';
import { CreateGroupProjectForm as CreateGroupProject } from './CreateGroupProjectForm';

const scope = { level: 'project' as const, projectId: 'atlas', reach: 'network' as const };
const preview = { wouldJoin: [
  { agentId: 'ada', name: 'Ada', kind: 'durable' as const, via: 'auto' as const, projectName: 'Atlas' },
  { agentId: 'bea@computer', name: 'Bea', kind: 'durable' as const, via: 'auto' as const, projectName: 'Atlas on Laptop' },
], unreadableProjects: [] };

beforeEach(() => {
  useRemoteProjectStore.setState({ satelliteProjects: {}, remoteAgents: {} });
  useProjectStore.setState({ projects: [{ id: 'atlas', name: 'Atlas', path: '/atlas' }] });
  vi.spyOn(window.clubhouse.groupProject, 'scopeOptions').mockResolvedValue({ network: { available: true } });
  vi.spyOn(window.clubhouse.groupProject, 'previewAutoJoin').mockImplementation(async (s, options) => ({
    ...preview, wouldJoin: s.level === 'project' && options?.autoJoin !== false
      ? preview.wouldJoin.filter((a) => !a.agentId.includes('@') || options?.includeLinkedComputers) : [],
  }));
});

async function chooseProject() {
  fireEvent.change(screen.getByLabelText('Covers'), { target: { value: 'project:atlas' } });
  await waitFor(() => expect(screen.getByRole('radio', { name: 'Network' })).toBeEnabled());
  fireEvent.click(screen.getByRole('radio', { name: 'Network' }));
  await screen.findByText('2 agents will join now.');
}

describe('starting membership controls', () => {
  it('starts app groups empty without toggles', async () => {
    const create = vi.spyOn(window.clubhouse.groupProject, 'create').mockResolvedValue({ id: 'gp-new', name: 'Group' });
    render(<CreateGroupProject />);
    await screen.findByText('0 agents will join now.');
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('New group project name'), { target: { value: 'Group' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create group project' }));
    await waitFor(() => expect(create).toHaveBeenCalledWith('Group', { scope: { level: 'app', reach: 'local' }, membership: { autoJoin: false, includeLinkedComputers: false, excluded: [] } }));
  });

  it('keeps project defaults and creation and close callbacks from the navigation form', async () => {
    const project = { id: 'gp-new', name: 'Group' };
    const create = vi.spyOn(window.clubhouse.groupProject, 'create').mockResolvedValue(project);
    const onCreated = vi.fn();
    const onCancel = vi.fn();
    render(<CreateGroupProject defaultScope={scope} onCreated={onCreated} onCancel={onCancel} />);
    await screen.findByText('2 agents will join now.');
    expect(screen.getByLabelText('Start with every agent in Atlas')).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(create).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('New group project name'), { target: { value: 'Group' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create group project' }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledExactlyOnceWith(project));
    expect(create).toHaveBeenCalledExactlyOnceWith('Group', { scope, membership: { autoJoin: true, includeLinkedComputers: true, excluded: [] } });
  });

  it('defaults project membership on, previews linked agents and sends exclusions with the one create request', async () => {
    const create = vi.spyOn(window.clubhouse.groupProject, 'create').mockResolvedValue({ id: 'gp-new', name: 'Group' });
    render(<CreateGroupProject />);
    await chooseProject();
    expect(screen.getByLabelText('Start with every agent in Atlas')).toBeChecked();
    expect(screen.getByLabelText('Include linked computers')).toBeChecked();
    fireEvent.click(screen.getByLabelText('Bea (Atlas on Laptop)'));
    expect(screen.getByText('1 agent will join now.')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('New group project name'), { target: { value: 'Group' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create group project' }));
    await waitFor(() => expect(create).toHaveBeenCalledExactlyOnceWith('Group', { scope, membership: { autoJoin: true, includeLinkedComputers: true, excluded: ['bea@computer'] } }));
  });

  it('refreshes preview for both toggles and keeps unchecked agents excluded across toggling', async () => {
    render(<CreateGroupProject />);
    await chooseProject();
    fireEvent.click(screen.getByLabelText('Ada (Atlas)'));
    fireEvent.click(screen.getByLabelText('Include linked computers'));
    await screen.findByText('0 agents will join now.');
    fireEvent.click(screen.getByLabelText('Include linked computers'));
    await screen.findByText('1 agent will join now.');
    expect(screen.getByLabelText('Ada (Atlas)')).not.toBeChecked();
    fireEvent.click(screen.getByLabelText('Start with every agent in Atlas'));
    await screen.findByText('0 agents will join now.');
    expect(screen.getByLabelText('Include linked computers')).toBeDisabled();
    fireEvent.click(screen.getByLabelText('Start with every agent in Atlas'));
    await screen.findByText('1 agent will join now.');
    expect(screen.getByLabelText('Ada (Atlas)')).not.toBeChecked();
  });

  it('includes and excludes the whole set while retaining individual overrides in the create request (#3661)', async () => {
    const create = vi.spyOn(window.clubhouse.groupProject, 'create').mockResolvedValue({ id: 'gp-new', name: 'Group' });
    render(<CreateGroupProject />);
    await chooseProject();
    fireEvent.click(screen.getByRole('button', { name: 'Exclude all' }));
    expect(screen.getByLabelText('Ada (Atlas)')).not.toBeChecked();
    expect(screen.getByLabelText('Bea (Atlas on Laptop)')).not.toBeChecked();
    fireEvent.click(screen.getByLabelText('Ada (Atlas)'));
    expect(screen.getByText('1 agent will join now.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Include all' }));
    expect(screen.getByLabelText('Bea (Atlas on Laptop)')).toBeChecked();
    fireEvent.click(screen.getByLabelText('Ada (Atlas)'));
    fireEvent.change(screen.getByLabelText('New group project name'), { target: { value: 'Group' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create group project' }));
    await waitFor(() => expect(create).toHaveBeenCalledWith('Group', expect.objectContaining({ membership: expect.objectContaining({ excluded: ['ada'] }) })));
  });

  it('shows unavailable linked inventory as unknown and refreshes when membership changes', async () => {
    let changed!: (id: string) => void;
    vi.spyOn(window.clubhouse.groupProject, 'onMembershipChanged').mockImplementation((fn) => { changed = fn; return () => {}; });
    render(<CreateGroupProject />);
    await chooseProject();
    vi.mocked(window.clubhouse.groupProject.previewAutoJoin).mockResolvedValue({ wouldJoin: [], unreadableProjects: [{ projectId: 'remote', name: 'Atlas on Laptop' }] });
    await act(async () => changed('gp'));
    expect(await screen.findByRole('list', { name: 'Projects with unconfirmed agents' })).toHaveTextContent('Atlas on Laptop: The agent list has not synced yet.');
  });

  it('refreshes remote inventory on snapshots, connection changes and links before a group exists (#3661)', async () => {
    let snapshot!: (machine: string) => void;
    let computers!: (satellites: unknown[]) => void;
    vi.spyOn(annexClientStore, 'onSatelliteSnapshot').mockImplementation((fn) => { snapshot = fn; return () => {}; });
    vi.spyOn(window.clubhouse.annexClient, 'onSatellitesChanged').mockImplementation((fn) => { computers = fn; return () => {}; });
    render(<CreateGroupProject defaultScope={scope} />);
    await screen.findByText('2 agents will join now.');
    vi.mocked(window.clubhouse.groupProject.previewAutoJoin).mockResolvedValue({ wouldJoin: [], unreadableProjects: [] });
    await act(async () => computers([]));
    expect(await screen.findByText('0 agents will join now.')).toBeInTheDocument();
    vi.mocked(window.clubhouse.groupProject.previewAutoJoin).mockResolvedValue(preview);
    await act(async () => snapshot('computer'));
    expect(await screen.findByLabelText('Bea (Atlas on Laptop)')).toBeChecked();
    vi.mocked(window.clubhouse.groupProject.previewAutoJoin).mockResolvedValue({ wouldJoin: [preview.wouldJoin[0]], unreadableProjects: [] });
    await act(async () => useNetworkSidebarStore.setState({ links: [] }));
    expect(screen.getByText('1 agent will join now.')).toBeInTheDocument();
    expect(screen.queryByLabelText('Bea (Atlas on Laptop)')).not.toBeInTheDocument();
  });

  it('coalesces the notifications produced by one satellite snapshot into one preview read (#3661 QA)', async () => {
    let snapshot!: (machine: string) => void;
    let computers!: (satellites: unknown[]) => void;
    let membership!: (id: string) => void;
    vi.spyOn(annexClientStore, 'onSatelliteSnapshot').mockImplementation((fn) => { snapshot = fn; return () => {}; });
    vi.spyOn(window.clubhouse.annexClient, 'onSatellitesChanged').mockImplementation((fn) => { computers = fn; return () => {}; });
    vi.spyOn(window.clubhouse.groupProject, 'onMembershipChanged').mockImplementation((fn) => { membership = fn; return () => {}; });
    render(<CreateGroupProject defaultScope={scope} />);
    await screen.findByText('2 agents will join now.');
    const read = vi.mocked(window.clubhouse.groupProject.previewAutoJoin);
    read.mockClear();

    // annex-client emits both events for every accepted snapshot. The main
    // membership watcher also announces each existing group for that snapshot.
    await act(async () => {
      computers([]);
      snapshot('computer');
      for (let group = 0; group < 10; group++) membership(`gp-${group}`);
    });
    await waitFor(() => expect(read).toHaveBeenCalled());
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('previews coverage from the same read: a linked copy covered, an unchecked one not verified, a repository match offered', async () => {
    let changed!: (id: string) => void;
    vi.spyOn(window.clubhouse.groupProject, 'onMembershipChanged').mockImplementation((fn) => { changed = fn; return () => {}; });
    render(<CreateGroupProject />);
    await chooseProject();
    vi.mocked(window.clubhouse.groupProject.previewAutoJoin).mockResolvedValue({
      coverage: {
        groupProjectId: 'preview', scoped: true, complete: false, localUnknown: false,
        copies: [
          { machine: 'a', projectId: 'p', name: 'Atlas', thisComputer: true, state: 'verified' },
          { machine: 'b', projectId: 'r', name: 'Atlas on Laptop', thisComputer: false, state: 'unknown' },
        ],
        repositoryMatches: [{ projectId: 'p-clone', name: 'Atlas clone' }],
      },
      wouldJoin: [], unreadableProjects: [],
    });
    await act(async () => changed('gp'));
    const summary = await screen.findByTestId('coverage-summary');
    expect(summary).toHaveTextContent('Covers Atlas.');
    expect(summary).toHaveTextContent('Coverage not verified on this computer: Atlas on Laptop.');
    expect(screen.getByRole('button', { name: 'Offer to link Atlas clone' })).toBeInTheDocument();
  });
});

describe('choosing the host (#3547)', () => {
  const studio = 'bb:bb';
  const hosts = [
    { machine: null, name: 'This computer', state: 'online' as const },
    { machine: studio, name: 'Studio', state: 'online' as const },
    { machine: 'cc:cc', name: 'Harbor', state: 'offline' as const, reason: 'Harbor is offline.' },
    { machine: 'dd:dd', name: 'Attic', state: 'needs_update' as const, reason: 'Attic needs a Clubhouse update to host group projects created here.' },
  ];
  const base = { requestId: 'rc_1', host: studio, hostName: 'Studio' };
  const options = { scope: { level: 'app', reach: 'network' }, membership: { autoJoin: false, includeLinkedComputers: false, excluded: [] } };

  beforeEach(() => {
    vi.spyOn(window.clubhouse.groupProject, 'createHosts').mockResolvedValue(hosts);
  });
  const hostRadio = (name: string | RegExp) => within(screen.getByRole('group', { name: 'Computer' })).getByRole('radio', { name });

  async function onStudio(name = 'Launch') {
    render(<CreateGroupProject defaultScope={{ level: 'app', reach: 'network' }} onCreated={created} />);
    await screen.findByText('0 agents will join now.');
    await waitFor(() => expect(hostRadio('Studio')).toBeEnabled());
    fireEvent.click(hostRadio('Studio'));
    fireEvent.change(screen.getByLabelText('New group project name'), { target: { value: name } });
  }
  const created = vi.fn();
  beforeEach(() => created.mockReset());

  it('offers only with network reach, defaults to this computer, and explains computers that can\'t be chosen', async () => {
    render(<CreateGroupProject />);
    await screen.findByText('0 agents will join now.');
    expect(screen.queryByRole('group', { name: 'Computer' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: 'Network' }));
    await waitFor(() => expect(hostRadio('This computer')).toBeChecked());
    expect(hostRadio(/Harbor/)).toBeDisabled();
    expect(screen.getByText('Harbor is offline.')).toBeInTheDocument();
    expect(hostRadio(/Attic/)).toBeDisabled();
    expect(screen.getByText(/Attic needs a Clubhouse update/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create group project' })).toBeInTheDocument();
  });

  it('waits for approval on the host, asks again with the same id, and opens the copy once created', async () => {
    const createOnHost = vi.spyOn(window.clubhouse.groupProject, 'createOnHost')
      .mockResolvedValueOnce({ ...base, status: 'waiting', expiresAt: '2026-11-16T12:00:00.000Z' })
      .mockResolvedValueOnce({ ...base, status: 'created', groupProjectId: 'gp_1', project: { id: 'gp_1', name: 'Launch' } as never });
    const local = vi.spyOn(window.clubhouse.groupProject, 'create');
    await onStudio();
    fireEvent.click(screen.getByRole('button', { name: 'Create on Studio' }));
    expect(await screen.findByText(/Waiting for approval on Studio\. A person there approves it in Needs you\. Nothing has been created yet\./)).toBeInTheDocument();
    expect(createOnHost).toHaveBeenCalledWith(studio, 'Launch', options, undefined);
    expect(screen.getByLabelText('New group project name')).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Check now' }));
    await waitFor(() => expect(created).toHaveBeenCalledWith({ id: 'gp_1', name: 'Launch' }));
    expect(createOnHost).toHaveBeenLastCalledWith(studio, 'Launch', options, 'rc_1');
    expect(screen.getByText('Created on Studio. Open it from the list.')).toBeInTheDocument();
    expect(local).not.toHaveBeenCalled();
  });

  it('asks the host again on its own while approval waits', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const createOnHost = vi.spyOn(window.clubhouse.groupProject, 'createOnHost').mockResolvedValue({ ...base, status: 'waiting', expiresAt: '2026-11-16T12:00:00.000Z' });
      await onStudio();
      fireEvent.click(screen.getByRole('button', { name: 'Create on Studio' }));
      await screen.findByText(/Waiting for approval on Studio/);
      await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
      expect(createOnHost).toHaveBeenLastCalledWith(studio, 'Launch', options, 'rc_1');
      expect(createOnHost).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it('a check that fails while approval waits keeps the request and the lock, and says it may still be approved', async () => {
    const createOnHost = vi.spyOn(window.clubhouse.groupProject, 'createOnHost')
      .mockResolvedValueOnce({ ...base, status: 'waiting', expiresAt: '2026-11-16T12:00:00.000Z' })
      .mockResolvedValueOnce({ ...base, status: 'unreachable', reason: 'Studio didn\'t answer.' })
      .mockResolvedValueOnce({ ...base, status: 'declined', reason: 'A person there declined it. Nothing was created.' });
    await onStudio();
    fireEvent.click(screen.getByRole('button', { name: 'Create on Studio' }));
    await screen.findByText(/Waiting for approval on Studio/);
    expect(screen.getByText(/Closing this form stops checking/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Check now' }));
    expect(await screen.findByText(/Couldn't check just now\. Studio didn't answer\. The request still stands and may be approved/)).toBeInTheDocument();
    expect(screen.getByText(/Waiting for approval on Studio/)).toBeInTheDocument();
    expect(screen.getByLabelText('New group project name')).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Check now' }));
    expect(await screen.findByText('Declined. A person there declined it. Nothing was created.')).toBeInTheDocument();
    expect(createOnHost).toHaveBeenLastCalledWith(studio, 'Launch', options, 'rc_1');
    expect(screen.getByLabelText('New group project name')).toBeEnabled();
  });

  it('an unreachable host offers Retry with the same id, or this computer instead', async () => {
    const createOnHost = vi.spyOn(window.clubhouse.groupProject, 'createOnHost')
      .mockResolvedValue({ ...base, status: 'unreachable', reason: 'Studio is offline. Nothing was created and nothing is queued.' });
    await onStudio();
    fireEvent.click(screen.getByRole('button', { name: 'Create on Studio' }));
    expect(await screen.findByText('Not created. Studio is offline. Nothing was created and nothing is queued.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(createOnHost).toHaveBeenLastCalledWith(studio, 'Launch', options, 'rc_1'));
    fireEvent.click(screen.getByRole('button', { name: 'Create on this computer instead' }));
    expect(hostRadio('This computer')).toBeChecked();
    expect(screen.getByRole('button', { name: 'Create group project' })).toBeInTheDocument();
  });

  it('a changed draft is a new request, not a retry of the old id', async () => {
    const createOnHost = vi.spyOn(window.clubhouse.groupProject, 'createOnHost')
      .mockResolvedValue({ ...base, status: 'unreachable', reason: 'Studio didn\'t answer.' });
    await onStudio();
    fireEvent.click(screen.getByRole('button', { name: 'Create on Studio' }));
    await screen.findByText(/Studio didn't answer/);
    fireEvent.change(screen.getByLabelText('New group project name'), { target: { value: 'Renamed' } });
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Create on Studio' }));
    await waitFor(() => expect(createOnHost).toHaveBeenLastCalledWith(studio, 'Renamed', options, undefined));
  });

  it.each([
    ['declined', 'Declined.', 'A person there declined it. Nothing was created.'],
    ['expired', 'Expired.', 'Nobody answered the approval in time. Nothing was created. Ask again.'],
    ['refused', 'Refused.', 'That project isn\'t linked to a project on this computer. Link them first. Nothing was created.'],
    ['unsupported', 'Not available.', 'Studio needs a Clubhouse update to host group projects created here. Nothing was created.'],
  ] as const)('shows %s plainly, with a new request or this computer next', async (status, label, reason) => {
    vi.spyOn(window.clubhouse.groupProject, 'createOnHost').mockResolvedValue({ ...base, status, reason });
    await onStudio();
    fireEvent.click(screen.getByRole('button', { name: 'Create on Studio' }));
    expect(await screen.findByText(`${label} ${reason}`)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Start a new request' }));
    expect(screen.queryByText(`${label} ${reason}`)).not.toBeInTheDocument();
    expect(hostRadio('Studio')).toBeChecked();
    expect(created).not.toHaveBeenCalled();
  });

  it('busy keeps the request id for Retry', async () => {
    const createOnHost = vi.spyOn(window.clubhouse.groupProject, 'createOnHost')
      .mockResolvedValue({ ...base, status: 'busy', reason: 'Too many approvals are waiting on this computer.' });
    await onStudio();
    fireEvent.click(screen.getByRole('button', { name: 'Create on Studio' }));
    await screen.findByText(/Too many approvals/);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(createOnHost).toHaveBeenLastCalledWith(studio, 'Launch', options, 'rc_1'));
  });

  it('shows when the computers can\'t be listed, with Check again', async () => {
    vi.mocked(window.clubhouse.groupProject.createHosts).mockRejectedValueOnce(new Error('Annex is restarting'));
    render(<CreateGroupProject defaultScope={{ level: 'app', reach: 'network' }} />);
    expect(await screen.findByText(/Could not list your computers: Annex is restarting/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(hostRadio('Studio')).toBeEnabled());
  });

  describe('an outcome that isn\'t known (#5094)', () => {
    const noAnswer = 'Studio didn\'t answer. It may or may not have the request; Retry is safe and can\'t create two.';
    const MISSING = 'That create request is no longer saved here. Start a new one.';
    const unknownRegion = () => screen.getByTestId('create-outcome-unknown');
    const send = () => fireEvent.click(screen.getByRole('button', { name: 'Create on Studio' }));

    it('says so, keeps Create off, and checks again with the same id until Start over', async () => {
      const createOnHost = vi.spyOn(window.clubhouse.groupProject, 'createOnHost')
        .mockResolvedValueOnce({ ...base, status: 'unreachable', reason: noAnswer, maybeCreated: true } as never)
        .mockResolvedValueOnce({ ...base, status: 'unreachable', reason: 'Studio is offline. Nothing was created and nothing is queued.' })
        .mockResolvedValue({ ...base, requestId: 'rc_2', status: 'waiting', expiresAt: '2026-11-16T12:00:00.000Z' });
      await onStudio();
      send();
      expect(await screen.findByText(`Outcome unknown. Studio may have created it. ${noAnswer}`)).toBeInTheDocument();
      expect(screen.queryByText(/^Not created/)).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Create on Studio' })).toBeDisabled();
      expect(screen.getByLabelText('New group project name')).toBeDisabled();
      expect(within(unknownRegion()).queryByRole('button', { name: 'Create on this computer instead' })).not.toBeInTheDocument();
      fireEvent.submit(screen.getByLabelText('New group project name').closest('form')!);
      expect(createOnHost).toHaveBeenCalledTimes(1);

      // A check that couldn't reach the host says nothing about what the first send did.
      fireEvent.click(within(unknownRegion()).getByRole('button', { name: 'Check again' }));
      expect(await screen.findByText(/Couldn't check just now\. Studio is offline\./)).toBeInTheDocument();
      expect(createOnHost).toHaveBeenLastCalledWith(studio, 'Launch', options, 'rc_1');
      expect(screen.getByRole('button', { name: 'Create on Studio' })).toBeDisabled();

      fireEvent.click(within(unknownRegion()).getByRole('button', { name: 'Start over' }));
      expect(screen.queryByText(/Outcome unknown/)).not.toBeInTheDocument();
      send();
      await waitFor(() => expect(createOnHost).toHaveBeenLastCalledWith(studio, 'Launch', options, undefined));
    });

    it('stops checking a waiting request that is no longer saved, and says so', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const createOnHost = vi.spyOn(window.clubhouse.groupProject, 'createOnHost')
          .mockResolvedValueOnce({ ...base, status: 'waiting', expiresAt: '2026-11-16T12:00:00.000Z' })
          .mockRejectedValue(new Error(`Error invoking remote method 'group-project:create-on-host': Error: ${MISSING}`));
        await onStudio();
        send();
        await screen.findByText(/Waiting for approval on Studio/);
        await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
        await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
        expect(createOnHost).toHaveBeenCalledTimes(2);
        expect(unknownRegion()).toHaveTextContent('This create request is no longer saved here, so it can\'t be checked.');
        expect(within(unknownRegion()).queryByRole('button', { name: 'Check again' })).not.toBeInTheDocument();
        expect(screen.queryByText(/Waiting for approval/)).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Create on Studio' })).toBeDisabled();
      } finally { vi.useRealTimers(); }
    });

    describe('through a paired desktop', () => {
      const viaSatellite = async (failure: string) => {
        vi.spyOn(window.clubhouse.annexClient, 'gpCreateHosts').mockResolvedValue(hosts);
        const create = vi.spyOn(window.clubhouse.annexClient, 'gpCreateOnHost').mockRejectedValue(new Error(failure));
        render(<CreateGroupProject satelliteId="sat-1" defaultScope={{ level: 'app', reach: 'network' }} />);
        await screen.findByText('0 agents will join now.');
        await waitFor(() => expect(hostRadio('Studio')).toBeEnabled());
        fireEvent.click(hostRadio('Studio'));
        fireEvent.change(screen.getByLabelText('New group project name'), { target: { value: 'Launch' } });
        send();
        return create;
      };

      it.each([
        ['the host may have committed it', 'HTTP 409: {"error":"group_write_outcome_unknown","committed":true}'],
        ['the connection dropped', 'socket hang up'],
      ])('when %s, says the outcome is unknown and keeps Create off', async (_name, failure) => {
        await viaSatellite(failure);
        expect(await screen.findByTestId('create-outcome-unknown')).toHaveTextContent('This form can\'t check it.');
        expect(screen.queryByText(/^Not created/)).not.toBeInTheDocument();
        expect(within(unknownRegion()).queryByRole('button', { name: 'Check again' })).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Create on Studio' })).toBeDisabled();
      });

      it('says Not created. when the desktop refused it outright', async () => {
        await viaSatellite('HTTP 400: {"error":"invalid_body"}');
        expect(await screen.findByText('Not created. HTTP 400: {"error":"invalid_body"}')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Create on Studio' })).toBeEnabled();
      });
    });
  });
});

describe('a create on this computer that fails (#5094)', () => {
  const submitLaunch = async () => {
    render(<CreateGroupProject />);
    await screen.findByText('0 agents will join now.');
    fireEvent.change(screen.getByLabelText('New group project name'), { target: { value: 'Launch' } });
    vi.spyOn(window.clubhouse.groupProject, 'create').mockRejectedValue(new Error('EACCES'));
    fireEvent.click(screen.getByRole('button', { name: 'Create group project' }));
  };
  const record = (createdAt: string) => ({ id: 'gp_partial', name: 'Launch', description: '', instructions: '', createdAt, metadata: {} });

  beforeEach(() => useGroupProjectStore.setState({ projects: [], loaded: true, loadError: null }));

  it('shows the group project that was made before the failure', async () => {
    vi.spyOn(window.clubhouse.groupProject, 'list').mockImplementation(async () => [record(new Date().toISOString())]);
    await submitLaunch();
    expect(await screen.findByText('Launch was created, but setting it up didn\'t finish. EACCES')).toBeInTheDocument();
    expect(screen.queryByText(/^Not created/)).not.toBeInTheDocument();
    expect(useGroupProjectStore.getState().projects.map((p) => p.id)).toEqual(['gp_partial']);
    expect(screen.getByLabelText('New group project name')).toHaveValue('');
  });

  it('says Not created. when no new one exists, an older namesake aside', async () => {
    vi.spyOn(window.clubhouse.groupProject, 'list').mockResolvedValue([record('2026-01-01T00:00:00.000Z')]);
    await submitLaunch();
    expect(await screen.findByText('Not created. EACCES')).toBeInTheDocument();
    expect(screen.getByLabelText('New group project name')).toHaveValue('Launch');
  });

  it('says the outcome is unknown when the list can\'t be read', async () => {
    vi.spyOn(window.clubhouse.groupProject, 'list').mockRejectedValue(new Error('registry unreadable'));
    await submitLaunch();
    expect(await screen.findByText('Outcome unknown. The group project list couldn\'t be read, so look for Launch there before creating it again. EACCES')).toBeInTheDocument();
  });
});

describe('coverage preview for another host (#3547, #3568)', () => {
  it('says what this computer sees, and that the host verifies, only when another computer is chosen', async () => {
    vi.spyOn(window.clubhouse.groupProject, 'createHosts').mockResolvedValue([
      { machine: null, name: 'This computer', state: 'online' }, { machine: 'bb:bb', name: 'Studio', state: 'online' },
    ]);
    vi.mocked(window.clubhouse.groupProject.previewAutoJoin).mockResolvedValue({
      wouldJoin: [], unreadableProjects: [],
      coverage: { groupProjectId: 'preview', scoped: true, complete: true, localUnknown: false, repositoryMatches: [],
        copies: [{ machine: 'a', projectId: 'atlas', name: 'Atlas', thisComputer: true, state: 'verified' }] },
    } as never);
    render(<CreateGroupProject defaultScope={scope} />);
    expect(await screen.findByText('Covers Atlas.')).toBeInTheDocument();
    const host = within(await screen.findByRole('group', { name: 'Computer' }));
    await waitFor(() => expect(host.getByRole('radio', { name: 'Studio' })).toBeEnabled());
    fireEvent.click(host.getByRole('radio', { name: 'Studio' }));
    expect(screen.getByText('As seen from this computer, it covers Atlas.')).toBeInTheDocument();
    expect(screen.getByText('The computer that holds the group verifies its coverage when the group is created.')).toBeInTheDocument();
    fireEvent.click(host.getByRole('radio', { name: 'This computer' }));
    expect(screen.getByText('Covers Atlas.')).toBeInTheDocument();
  });
});

describe('synced sidebar inventory in the create preview (#3661)', () => {
  const remoteId = 'remote||laptop||proj_1771095672646_hidden';
  const coverage = { groupProjectId: 'preview', scoped: true, complete: false, localUnknown: false, repositoryMatches: [], copies: [
    { machine: 'self', projectId: 'atlas', name: 'Atlas', thisComputer: true, state: 'verified' as const },
    { machine: 'laptop', projectId: 'proj_1771095672646_hidden', name: 'proj_1771095672646_hidden on a linked computer', thisComputer: false, state: 'unknown' as const },
  ] };

  it('resolves project names, labels both computers, and shows cached agents separately without counting or selecting them', async () => {
    useRemoteProjectStore.setState({
      satelliteProjects: { laptop: [{ id: remoteId, name: 'Atlas copy', displayName: 'Remote Atlas', path: '__remote__', remote: true, satelliteId: 'laptop', satelliteName: 'Laptop' }] },
      remoteAgents: {
        cached: { id: 'remote||laptop||cached', name: 'Cached Bea', kind: 'durable', projectId: remoteId } as never,
        helper: { id: 'remote||laptop||helper', name: 'Helper', kind: 'durable', parentAgentId: 'cached', projectId: remoteId } as never,
        quick: { id: 'remote||laptop||quick', name: 'Quick', kind: 'quick', projectId: remoteId } as never,
        disposed: { id: 'remote||laptop||disposed', name: 'Disposed', kind: 'durable', disposedAt: '2026-01-01', projectId: remoteId } as never,
      },
    });
    vi.mocked(window.clubhouse.groupProject.previewAutoJoin).mockResolvedValue({
      coverage, wouldJoin: [{ ...preview.wouldJoin[0], projectId: 'atlas' }],
      unreadableProjects: [{ projectId: 'laptop/proj_1771095672646_hidden', name: 'proj_1771095672646_hidden on a linked computer', reason: 'Laptop is offline.' }],
    });
    const create = vi.spyOn(window.clubhouse.groupProject, 'create').mockResolvedValue({ id: 'gp-new', name: 'Group' });
    render(<CreateGroupProject defaultScope={scope} />);
    const ada = await screen.findByRole('checkbox', { name: 'Ada (Atlas on this computer)' });
    expect(ada).toBeChecked();
    expect(screen.getByRole('option', { name: 'Atlas on this computer' })).toHaveProperty('selected', true);
    expect(screen.getByLabelText('Start with every agent in Atlas on this computer')).toBeChecked();
    const saved = screen.getByRole('list', { name: 'Last seen agents' });
    expect(within(saved).getAllByRole('listitem')).toHaveLength(1);
    expect(saved).toHaveTextContent("Cached Bea (Remote Atlas on Laptop). Last seen on Laptop; can't confirm right now.");
    expect(within(saved).queryByRole('checkbox')).not.toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'Projects with unconfirmed agents' })).toHaveTextContent('Remote Atlas on Laptop: Laptop is offline.');
    expect(screen.getByText('1 agent will join now.')).toBeInTheDocument();
    expect(screen.queryByText(/proj_1771095672646_hidden/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Exclude all' }));
    expect(ada).not.toBeChecked();
    fireEvent.change(screen.getByLabelText('New group project name'), { target: { value: 'Group' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create group project' }));
    await waitFor(() => expect(create).toHaveBeenCalledWith('Group', expect.objectContaining({ membership: expect.objectContaining({ excluded: ['ada'] }) })));
  });

  it('keeps a single computer unqualified', async () => {
    vi.mocked(window.clubhouse.groupProject.previewAutoJoin).mockResolvedValue({
      wouldJoin: [{ ...preview.wouldJoin[0], projectId: 'atlas' }], unreadableProjects: [],
    });
    render(<CreateGroupProject defaultScope={scope} />);
    expect(await screen.findByRole('checkbox', { name: 'Ada (Atlas)' })).toBeChecked();
    expect(screen.getByRole('option', { name: 'Atlas' })).toHaveProperty('selected', true);
  });

  it('never exposes internal ids even when neither inventory has a name', async () => {
    vi.mocked(window.clubhouse.groupProject.previewAutoJoin).mockResolvedValue({ coverage,
      wouldJoin: [], unreadableProjects: [{ projectId: 'laptop/proj_1771095672646_hidden', name: 'proj_1771095672646_hidden on a linked computer' }],
    });
    render(<CreateGroupProject defaultScope={scope} />);
    const unknown = await screen.findByRole('list', { name: 'Projects with unconfirmed agents' });
    expect(unknown).toHaveTextContent('Linked project: The agent list has not synced yet.');
    expect(screen.queryByText(/proj_1771095672646_hidden/)).not.toBeInTheDocument();
  });
});

it('uses a plain project label throughout the form when a local project name is an internal id (#3661)', async () => {
  useProjectStore.setState({ projects: [{ id: 'atlas', name: 'proj_1771095672646_hidden', path: '/atlas' }] });
  vi.mocked(window.clubhouse.groupProject.previewAutoJoin).mockResolvedValue({
    wouldJoin: [{ ...preview.wouldJoin[0], projectId: 'atlas', projectName: 'proj_1771095672646_hidden' }], unreadableProjects: [],
  });
  render(<CreateGroupProject defaultScope={scope} />);
  expect(await screen.findByRole('checkbox', { name: 'Ada (This project)' })).toBeChecked();
  expect(screen.getByRole('option', { name: 'This project' })).toHaveProperty('selected', true);
  expect(screen.getByLabelText('Start with every agent in This project')).toBeChecked();
  expect(screen.queryByText(/proj_1771095672646_hidden/)).not.toBeInTheDocument();
});

it('routes createHosts and createOnHost through annexClient when satelliteId is provided (#4677)', async () => {
  const REMOTE_FP = 'aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99';
  vi.mocked(window.clubhouse.groupProject.scopeOptions).mockResolvedValue({ network: { available: true } });
  const gpCreateHosts = vi.spyOn(window.clubhouse.annexClient, 'gpCreateHosts').mockResolvedValue([
    { machine: null, name: 'This computer', state: 'online' },
    { machine: REMOTE_FP, name: 'Studio', state: 'online' },
  ]);
  const gpCreateOnHost = vi.spyOn(window.clubhouse.annexClient, 'gpCreateOnHost').mockResolvedValue({
    requestId: 'rc_ui1',
    host: REMOTE_FP,
    hostName: 'Studio',
    status: 'created',
    groupProjectId: 'gp_remote_ui',
    project: null,
  });

  render(<CreateGroupProject defaultScope={{ level: 'app', reach: 'network' }} satelliteId="sat-fp" />);
  await waitFor(() => expect(gpCreateHosts).toHaveBeenCalledWith('sat-fp'));
  const hostRadio = await screen.findByLabelText(/Studio/);
  fireEvent.click(hostRadio);
  fireEvent.change(screen.getByLabelText('New group project name'), { target: { value: 'Remote Squad' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create on Studio' }));
  await waitFor(() => expect(gpCreateOnHost).toHaveBeenCalledWith(
    'sat-fp',
    REMOTE_FP,
    'Remote Squad',
    {
      scope: { level: 'app', reach: 'network' },
      membership: { autoJoin: false, includeLinkedComputers: false, excluded: [] },
    },
  ));
});

describe('satelliteId change and disconnect race guards (#4677)', () => {
  const FP_A = 'aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:01';
  const FP_B = 'aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:02';

  it('discards stale loadHosts completions and errors after satelliteId changes', async () => {
    let resolveA!: (hosts: { machine: string | null; name: string; state: 'online' }[]) => void;
    let rejectA!: (err: Error) => void;
    const gpCreateHosts = vi.spyOn(window.clubhouse.annexClient, 'gpCreateHosts')
      .mockImplementationOnce(() => new Promise((res) => { resolveA = res; }))
      .mockResolvedValueOnce([
        { machine: null, name: 'This computer', state: 'online' },
        { machine: FP_B, name: 'Harbor', state: 'online' },
      ])
      .mockImplementationOnce(() => new Promise((_, rej) => { rejectA = rej; }))
      .mockResolvedValueOnce([
        { machine: null, name: 'This computer', state: 'online' },
        { machine: FP_B, name: 'Beacon', state: 'online' },
      ]);

    const { rerender } = render(<CreateGroupProject defaultScope={{ level: 'app', reach: 'network' }} satelliteId="sat-a" />);
    await waitFor(() => expect(gpCreateHosts).toHaveBeenCalledWith('sat-a'));

    rerender(<CreateGroupProject defaultScope={{ level: 'app', reach: 'network' }} satelliteId="sat-b" />);
    expect(await screen.findByLabelText(/Harbor/)).toBeInTheDocument();

    // Late resolution from sat-a must be discarded.
    await act(async () => {
      resolveA([
        { machine: null, name: 'This computer', state: 'online' },
        { machine: FP_A, name: 'Studio', state: 'online' },
      ]);
    });
    expect(screen.getByLabelText(/Harbor/)).toBeInTheDocument();
    expect(screen.queryByLabelText(/Studio/)).not.toBeInTheDocument();

    // Switch back to sat-a (pending rejection) then to sat-c: late rejection from sat-a must not set hostsError.
    rerender(<CreateGroupProject defaultScope={{ level: 'app', reach: 'network' }} satelliteId="sat-a" />);
    await waitFor(() => expect(gpCreateHosts).toHaveBeenCalledTimes(3));
    rerender(<CreateGroupProject defaultScope={{ level: 'app', reach: 'network' }} satelliteId="sat-c" />);
    expect(await screen.findByLabelText(/Beacon/)).toBeInTheDocument();

    await act(async () => { rejectA(new Error('sat-a disconnected')); });
    expect(screen.getByLabelText(/Beacon/)).toBeInTheDocument();
    expect(screen.queryByText(/sat-a disconnected/)).not.toBeInTheDocument();
  });

  it('discards stale sendRemote completions, never calls onCreated for wrong target, and unlocks new target', async () => {
    let resolveCreateA!: (outcome: {
      requestId: string; host: string; hostName: string; status: 'created'; groupProjectId: string; project: { id: string; name: string };
    }) => void;
    const onCreated = vi.fn();
    vi.spyOn(window.clubhouse.annexClient, 'gpCreateHosts').mockImplementation(async (sat) => (
      sat === 'sat-a'
        ? [{ machine: null, name: 'This computer', state: 'online' }, { machine: FP_A, name: 'Studio', state: 'online' }]
        : [{ machine: null, name: 'This computer', state: 'online' }, { machine: FP_B, name: 'Harbor', state: 'online' }]
    ));
    const gpCreateOnHost = vi.spyOn(window.clubhouse.annexClient, 'gpCreateOnHost')
      .mockImplementationOnce(() => new Promise((res) => { resolveCreateA = res as never; }))
      .mockResolvedValueOnce({
        requestId: 'rc_b',
        host: FP_B,
        hostName: 'Harbor',
        status: 'created',
        groupProjectId: 'gp_b',
        project: { id: 'gp_b', name: 'Squad B' } as never,
      });

    const { rerender } = render(
      <CreateGroupProject defaultScope={{ level: 'app', reach: 'network' }} satelliteId="sat-a" onCreated={onCreated} />,
    );
    fireEvent.click(await screen.findByLabelText(/Studio/));
    fireEvent.change(screen.getByLabelText('New group project name'), { target: { value: 'Squad A' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create on Studio' }));
    await waitFor(() => expect(gpCreateOnHost).toHaveBeenCalledTimes(1));

    // Switch satellite while sat-a create is still in flight.
    rerender(<CreateGroupProject defaultScope={{ level: 'app', reach: 'network' }} satelliteId="sat-b" onCreated={onCreated} />);
    const harbor = await screen.findByLabelText(/Harbor/);
    expect(screen.getByLabelText('New group project name')).toBeEnabled();

    // Resolve stale sat-a create: must be ignored, must not call onCreated, must not show Studio created.
    await act(async () => {
      resolveCreateA({
        requestId: 'rc_a',
        host: FP_A,
        hostName: 'Studio',
        status: 'created',
        groupProjectId: 'gp_a',
        project: { id: 'gp_a', name: 'Squad A' },
      });
    });
    expect(onCreated).not.toHaveBeenCalled();
    expect(screen.queryByText(/Created on Studio/)).not.toBeInTheDocument();

    // New target must be able to submit immediately without being stuck on pending/creating.
    fireEvent.click(harbor);
    fireEvent.change(screen.getByLabelText('New group project name'), { target: { value: 'Squad B' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create on Harbor' }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledExactlyOnceWith({ id: 'gp_b', name: 'Squad B' }));
    expect(gpCreateOnHost).toHaveBeenLastCalledWith(
      'sat-b',
      FP_B,
      'Squad B',
      {
        scope: { level: 'app', reach: 'network' },
        membership: { autoJoin: false, includeLinkedComputers: false, excluded: [] },
      },
    );
  });

  it('stops waitingId approval polling and resets remote state when satelliteId changes', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.spyOn(window.clubhouse.annexClient, 'gpCreateHosts').mockImplementation(async (sat) => (
        sat === 'sat-a'
          ? [{ machine: null, name: 'This computer', state: 'online' }, { machine: FP_A, name: 'Studio', state: 'online' }]
          : [{ machine: null, name: 'This computer', state: 'online' }, { machine: FP_B, name: 'Harbor', state: 'online' }]
      ));
      const gpCreateOnHost = vi.spyOn(window.clubhouse.annexClient, 'gpCreateOnHost').mockResolvedValue({
        requestId: 'rc_wait_old',
        host: FP_A,
        hostName: 'Studio',
        status: 'waiting',
        expiresAt: '2026-11-16T12:00:00.000Z',
      });

      const { rerender } = render(<CreateGroupProject defaultScope={{ level: 'app', reach: 'network' }} satelliteId="sat-a" />);
      fireEvent.click(await screen.findByLabelText(/Studio/));
      fireEvent.change(screen.getByLabelText('New group project name'), { target: { value: 'Waiting Squad' } });
      fireEvent.click(screen.getByRole('button', { name: 'Create on Studio' }));
      expect(await screen.findByText(/Waiting for approval on Studio/)).toBeInTheDocument();
      expect(gpCreateOnHost).toHaveBeenCalledTimes(1);

      // Switch to sat-b while waiting for approval on sat-a.
      rerender(<CreateGroupProject defaultScope={{ level: 'app', reach: 'network' }} satelliteId="sat-b" />);
      expect(await screen.findByLabelText(/Harbor/)).toBeInTheDocument();
      expect(screen.queryByText(/Waiting for approval on Studio/)).not.toBeInTheDocument();

      // Advance past multiple poll intervals: sat-b must never be polled with sat-a's waitingId/draft.
      await act(async () => { await vi.advanceTimersByTimeAsync(35_000); });
      expect(gpCreateOnHost).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
