import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionView } from '../../../shared/actions';
import type { GroupProject } from '../../../shared/group-project-types';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { useGroupProjectStore } from '../../stores/groupProjectStore';
import { GroupProjectActionsSection } from './GroupProjectActionsSection';

const GP_ID = 'gp_actions_test';

function makeProject(overrides: Partial<GroupProject> = {}): GroupProject {
  return {
    id: GP_ID,
    name: 'Release Hub',
    description: 'Release coordination',
    instructions: '',
    createdAt: '2026-11-15T00:00:00Z',
    scope: { level: 'app', reach: 'local' },
    metadata: {},
    ...overrides,
  };
}

function makeAction(id: string, overrides: Partial<ActionView> = {}): ActionView {
  return {
    id,
    name: `Action ${id}`,
    trigger: { kind: 'schedule', preset: 'daily', cron: '0 9 * * *', missed: 'skip' },
    steps: [{ kind: 'group_post', topic: 'general', text: 'Daily check-in' }],
    overlap: 'skip',
    owner: { kind: 'group_project', groupProjectId: GP_ID },
    enabled: true,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    running: false,
    ...overrides,
  };
}

describe('GroupProjectActionsSection', () => {
  beforeEach(() => {
    useGroupProjectStore.setState({ projects: [makeProject()], loaded: true, loadError: null });
    useAnnexClientStore.setState({ satellites: [] });
    window.clubhouse.groupProject.list = vi.fn(async () => useGroupProjectStore.getState().projects);
    window.clubhouse.actions.list = vi.fn(async () => []);
    window.clubhouse.actions.setEnabled = vi.fn(async (id: string, enabled: boolean) => makeAction(id, { enabled }));
    window.clubhouse.actions.history = vi.fn(async () => []);
    window.clubhouse.actions.create = vi.fn(async (input) => makeAction('created', { name: input.name || 'Created' }));
    window.clubhouse.actions.update = vi.fn(async (id, input) => makeAction(id, { name: input.name || 'Updated' }));
    window.clubhouse.actions.runNow = vi.fn(async () => ({ runId: 'run_1' }));
    window.clubhouse.actions.onChanged = vi.fn(() => () => {});
  });

  describe('local / host group project', () => {
    it('shows loading state before the first read resolves and never claims empty prematurely', () => {
      window.clubhouse.actions.list = vi.fn(() => new Promise<ActionView[]>(() => {}));
      render(<GroupProjectActionsSection groupProjectId={GP_ID} />);

      expect(screen.getByText('These run on this computer and stay with the group project.')).toBeInTheDocument();
      expect(screen.getByText('Loading Actions...')).toBeInTheDocument();
      expect(screen.queryByText('No Actions yet.')).toBeNull();
    });

    it('shows empty state when no actions are owned by this group project', async () => {
      window.clubhouse.actions.list = vi.fn(async () => [
        makeAction('user-owned', { owner: { kind: 'user' } }),
        makeAction('other-gp', { owner: { kind: 'group_project', groupProjectId: 'gp_other' } }),
        makeAction('agent-owned', { owner: { kind: 'agent', agentId: 'a1' } }),
      ]);
      render(<GroupProjectActionsSection groupProjectId={GP_ID} />);

      expect(await screen.findByText('No Actions yet.')).toBeInTheDocument();
      expect(screen.queryByRole('list', { name: 'Group project Actions' })).toBeNull();
      expect(screen.getByRole('button', { name: 'New action' })).toBeInTheDocument();
    });

    it('surfaces load errors with a Retry button that reloads the list', async () => {
      window.clubhouse.actions.list = vi.fn()
        .mockRejectedValueOnce(new Error('IPC store offline'))
        .mockResolvedValueOnce([makeAction('a1', { name: 'Nightly summary' })]);

      render(<GroupProjectActionsSection groupProjectId={GP_ID} />);

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent('Could not load Actions. IPC store offline');
      expect(screen.queryByText('Loading Actions...')).toBeNull();

      fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));

      expect(await screen.findByText('Nightly summary')).toBeInTheDocument();
      expect(screen.queryByRole('alert')).toBeNull();
      expect(window.clubhouse.actions.list).toHaveBeenCalledTimes(2);
    });

    it('renders only actions owned by this group project, toggles enabled state, and reports toggle errors inline', async () => {
      const ownedOn = makeAction('a1', { name: 'Morning digest', enabled: true, running: true });
      const ownedOff = makeAction('a2', { name: 'Paused check', enabled: false, offReason: 'Paused by user' });
      const otherGroup = makeAction('a3', { name: 'Other group action', owner: { kind: 'group_project', groupProjectId: 'gp_other' } });
      window.clubhouse.actions.list = vi.fn(async () => [ownedOn, ownedOff, otherGroup]);
      window.clubhouse.actions.setEnabled = vi.fn()
        .mockResolvedValueOnce({ ...ownedOn, enabled: false })
        .mockRejectedValueOnce(new Error('Cannot re-enable right now'));

      render(<GroupProjectActionsSection groupProjectId={GP_ID} />);

      const list = await screen.findByRole('list', { name: 'Group project Actions' });
      const rows = within(list).getAllByTestId('group-project-action-row');
      expect(rows).toHaveLength(2);
      expect(rows[0]).toHaveTextContent('Morning digest');
      expect(rows[0]).toHaveTextContent('On, running now');
      expect(rows[1]).toHaveTextContent('Paused check');
      expect(rows[1]).toHaveTextContent('Paused by user');
      expect(screen.queryByText('Other group action')).toBeNull();

      fireEvent.click(screen.getByRole('switch', { name: 'Morning digest on or off' }));
      await waitFor(() => expect(window.clubhouse.actions.setEnabled).toHaveBeenCalledWith('a1', false));

      fireEvent.click(screen.getByRole('switch', { name: 'Paused check on or off' }));
      expect(await within(rows[1]).findByRole('alert')).toHaveTextContent('Cannot re-enable right now');
      expect(within(rows[0]).queryByRole('alert')).toBeNull();
    });

    it('opens ActionCard on row click, supports Run now, and transitions cleanly into ActionForm on Edit', async () => {
      const owned = makeAction('a1', { name: 'Morning digest' });
      window.clubhouse.actions.list = vi.fn(async () => [owned]);

      render(<GroupProjectActionsSection groupProjectId={GP_ID} />);

      fireEvent.click(await screen.findByText('Morning digest'));
      const card = await screen.findByTestId('action-card');
      expect(card).toHaveTextContent('Morning digest');

      fireEvent.click(within(card).getByRole('button', { name: 'Run now' }));
      await waitFor(() => expect(window.clubhouse.actions.runNow).toHaveBeenCalledWith('a1'));

      fireEvent.click(within(card).getByRole('button', { name: 'Edit' }));
      expect(screen.queryByTestId('action-card')).toBeNull();
      const form = await screen.findByTestId('action-form');
      expect(within(form).getByLabelText('Name')).toHaveValue('Morning digest');

      fireEvent.click(within(form).getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.queryByTestId('action-form')).toBeNull());
    });

    it('opens a new action form pre-associated with this group project and refreshes on onChanged events', async () => {
      let notifyChanged: (() => void) | undefined;
      let items: ActionView[] = [];
      window.clubhouse.actions.list = vi.fn(async () => items);
      window.clubhouse.actions.onChanged = vi.fn((cb: () => void) => {
        notifyChanged = cb;
        return () => {};
      });

      render(<GroupProjectActionsSection groupProjectId={GP_ID} />);
      expect(await screen.findByText('No Actions yet.')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'New action' }));
      const form = await screen.findByTestId('action-form');
      expect(within(form).getByLabelText('Owner')).toHaveValue(GP_ID);
      fireEvent.click(within(form).getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.queryByTestId('action-form')).toBeNull());

      items = [makeAction('a_new', { name: 'Added remotely' })];
      await act(async () => { notifyChanged?.(); });
      expect(await screen.findByText('Added remotely')).toBeInTheDocument();
    });
  });

  describe('replica (read-only host summaries)', () => {
    const replicaProject = makeProject({
      hostName: 'Studio Mac',
      scope: { level: 'app', reach: 'network' },
      network: { role: 'replica', state: 'online', waitingWrites: 0, refusals: [] },
    });

    it('shows read-only host notice and empty message without calling local actions.list', () => {
      useGroupProjectStore.setState({ projects: [replicaProject], loaded: true, loadError: null });
      render(<GroupProjectActionsSection groupProjectId={GP_ID} />);

      expect(screen.getByText('Runs on Studio Mac. Edit them there.')).toBeInTheDocument();
      expect(screen.getByText('Studio Mac hasn’t shared these Actions with this computer yet.')).toBeInTheDocument();
      expect(window.clubhouse.actions.list).not.toHaveBeenCalled();
      expect(screen.queryByRole('button', { name: 'New action' })).toBeNull();
      expect(screen.queryByRole('switch')).toBeNull();
    });

    it('falls back to generic host phrasing when hostName is absent on a replica', () => {
      useGroupProjectStore.setState({
        projects: [{ ...replicaProject, hostName: undefined }],
        loaded: true,
        loadError: null,
      });
      render(<GroupProjectActionsSection groupProjectId={GP_ID} />);

      expect(screen.getByText('Runs on the computer that holds it. Edit them there.')).toBeInTheDocument();
      expect(screen.getByText('the computer that holds it hasn’t shared these Actions with this computer yet.')).toBeInTheDocument();
    });

    it('renders shared summaries for this group project only, shows (off) for disabled entries, and ignores malformed data', () => {
      useGroupProjectStore.setState({ projects: [replicaProject], loaded: true, loadError: null });
      useAnnexClientStore.setState({
        satellites: [
          {
            id: 'sat-1',
            alias: 'Studio Mac',
            snapshot: {
              groupProjectActions: [
                { id: 'r1', groupProjectId: GP_ID, name: 'Daily digest', enabled: true, description: 'Every day at 9:00 AM' },
                { id: 'r2', groupProjectId: GP_ID, name: 'Weekend sweep', enabled: false },
                { id: 'r3', groupProjectId: 'gp_other', name: 'Other project action', enabled: true, description: 'Should not appear' },
                null,
                { id: 'r4', groupProjectId: GP_ID, enabled: true }, // missing non-string name
              ],
            },
          },
          {
            id: 'sat-2',
            alias: 'Office Mac',
            snapshot: { groupProjectActions: 'not-an-array' },
          },
        ],
      } as never);

      render(<GroupProjectActionsSection groupProjectId={GP_ID} />);

      const list = screen.getByRole('list', { name: 'Group project Actions on Studio Mac' });
      const items = within(list).getAllByRole('listitem');
      expect(items).toHaveLength(2);
      expect(items[0]).toHaveTextContent('Daily digest');
      expect(items[0]).toHaveTextContent('Every day at 9:00 AM');
      expect(items[0].textContent).not.toContain('(off)');
      expect(items[1]).toHaveTextContent('Weekend sweep (off)');
      expect(screen.queryByText('Other project action')).toBeNull();
      expect(within(list).queryByRole('button')).toBeNull();
      expect(within(list).queryByRole('switch')).toBeNull();
    });
  });
});
