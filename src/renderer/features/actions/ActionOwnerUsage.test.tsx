import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionOwnerUsage } from '../../../shared/actions';
import type { RemoteActionsCatalog } from '../../../shared/remote-actions';
import { useAgentStore } from '../../stores/agentStore';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { useGroupProjectStore } from '../../stores/groupProjectStore';
import { useDispatcherStore } from '../dispatcher/dispatcherStore';
import { ActionOwnerUsage as ActionOwnerUsageView } from './ActionOwnerUsage';
import { RemoteActionsSurface } from './ActionsSurface';

describe('ActionOwnerUsage', () => {
  beforeEach(() => {
    useAgentStore.setState({ agents: {} });
    useGroupProjectStore.setState({ projects: [], loaded: true, loadError: null });
    useDispatcherStore.setState({ state: null });
    useAnnexClientStore.setState({ satellites: [] });
    window.clubhouse.actions.usage = vi.fn(async () => []);
    window.clubhouse.actions.onChanged = vi.fn(() => () => {});
  });

  it('shows loading indicator before usage arrives without showing empty state', () => {
    window.clubhouse.actions.usage = vi.fn(() => new Promise<ActionOwnerUsage[]>(() => {}));
    render(<ActionOwnerUsageView onOpen={vi.fn()} />);

    expect(screen.getByTestId('actions-owner-usage')).toHaveTextContent('Recent runs by owner');
    expect(screen.getByText('Loading recent runs.')).toBeInTheDocument();
    expect(screen.queryByText('No actions or recent runs.')).toBeNull();
  });

  it('shows empty state when usage returns no owner groups', async () => {
    render(<ActionOwnerUsageView onOpen={vi.fn()} />);

    expect(await screen.findByText('No actions or recent runs.')).toBeInTheDocument();
    expect(screen.queryByTestId('actions-owner')).toBeNull();
  });

  it('renders owner breakdown for user, dispatcher, named/missing agents, group project, app, and unknown owners', async () => {
    useAgentStore.setState({
      agents: {
        'agent-known': { id: 'agent-known', projectId: 'p1', name: 'release-lead', kind: 'durable', status: 'sleeping', color: 'teal' },
      },
    });
    useGroupProjectStore.setState({
      projects: [{ id: 'gp-1', name: 'Release Squad', description: '', instructions: '', createdAt: '', metadata: {} }],
      loaded: true,
      loadError: null,
    });
    useDispatcherStore.setState({
      state: { config: { name: 'Atlas' } } as never,
    });

    const groups: ActionOwnerUsage[] = [
      {
        owner: { kind: 'user' },
        actions: [{ id: 'a-user', name: 'Morning plan' }],
        runs24h: 1,
        failures24h: 1,
        runs7d: 1,
        failures7d: 1,
      },
      {
        owner: { kind: 'dispatcher' },
        actions: [
          { id: 'a-disp-1', name: 'Follow up req_abc123' },
          { id: 'a-disp-2', name: 'req_xyz789' },
        ],
        runs24h: 0,
        failures24h: 0,
        runs7d: 4,
        failures7d: 2,
      },
      {
        owner: { kind: 'agent', agentId: 'agent-known' },
        actions: [{ id: 'a-agent', name: 'Check PRs' }],
        runs24h: 3,
        failures24h: 0,
        runs7d: 12,
        failures7d: 1,
      },
      {
        owner: { kind: 'agent', agentId: 'agent-gone' },
        actions: [],
        runs24h: 0,
        failures24h: 0,
        runs7d: 2,
        failures7d: 0,
      },
      {
        owner: { kind: 'group_project', groupProjectId: 'gp-1' },
        actions: [{ id: 'a-gp', name: 'Board digest' }],
        runs24h: 2,
        failures24h: 1,
        runs7d: 5,
        failures7d: 3,
      },
      {
        owner: { kind: 'app' },
        actions: [],
        runs24h: 0,
        failures24h: 0,
        runs7d: 0,
        failures7d: 0,
      },
      {
        owner: undefined,
        actions: [],
        runs24h: 0,
        failures24h: 0,
        runs7d: 1,
        failures7d: 0,
      },
    ];
    window.clubhouse.actions.usage = vi.fn(async () => groups);
    const onOpen = vi.fn();

    render(<ActionOwnerUsageView onOpen={onOpen} />);

    const cards = await screen.findAllByTestId('actions-owner');
    expect(cards).toHaveLength(7);

    // User: singular 1 run / 1 failure formatting
    expect(cards[0]).toHaveTextContent('You');
    expect(cards[0]).toHaveTextContent('Last 24 hours: 1 recent run, 1 failure.');
    expect(cards[0]).toHaveTextContent('Last 7 days: 1 recent run, 1 failure.');

    // Dispatcher: custom name + request ID cleanup in actionTitle
    expect(cards[1]).toHaveTextContent('Atlas');
    expect(cards[1]).toHaveTextContent('Last 24 hours: 0 recent runs, 0 failures.');
    expect(cards[1]).toHaveTextContent('Last 7 days: 4 recent runs, 2 failures.');
    expect(within(cards[1]).getByRole('button', { name: 'Follow up' })).toBeInTheDocument();
    expect(within(cards[1]).getByRole('button', { name: 'Request follow-up' })).toBeInTheDocument();

    // Known agent vs deleted/missing agent fallback
    expect(cards[2]).toHaveTextContent('release-lead');
    expect(cards[3]).toHaveTextContent('Agent agent-gone');
    expect(cards[3]).toHaveTextContent('No saved actions.');

    // Group project, app, and unknown owner
    expect(cards[4]).toHaveTextContent('Release Squad');
    expect(cards[5]).toHaveTextContent('Clubhouse');
    expect(cards[5]).toHaveTextContent('No saved actions.');
    expect(cards[6]).toHaveTextContent('Unknown owner');

    // No NaN or undefined strings anywhere in rendered output
    const rootText = screen.getByTestId('actions-owner-usage').textContent ?? '';
    expect(rootText).not.toContain('NaN');
    expect(rootText).not.toContain('undefined');

    // Clicking an action opens it with its exact id
    fireEvent.click(within(cards[0]).getByRole('button', { name: 'Morning plan' }));
    fireEvent.click(within(cards[4]).getByRole('button', { name: 'Board digest' }));
    expect(onOpen).toHaveBeenNthCalledWith(1, 'a-user');
    expect(onOpen).toHaveBeenNthCalledWith(2, 'a-gp');
  });

  it('uses fallback owner names when dispatcher and group project names are not configured', async () => {
    window.clubhouse.actions.usage = vi.fn(async (): Promise<ActionOwnerUsage[]> => [
      { owner: { kind: 'dispatcher' }, actions: [], runs24h: 0, failures24h: 0, runs7d: 0, failures7d: 0 },
      { owner: { kind: 'group_project', groupProjectId: 'gp-missing' }, actions: [], runs24h: 0, failures24h: 0, runs7d: 0, failures7d: 0 },
    ]);

    render(<ActionOwnerUsageView onOpen={vi.fn()} />);

    const cards = await screen.findAllByTestId('actions-owner');
    expect(cards[0]).toHaveTextContent('Dispatcher');
    expect(cards[1]).toHaveTextContent('A group project');
  });

  it('shows an error alert and retries on Try again', async () => {
    window.clubhouse.actions.usage = vi.fn()
      .mockRejectedValueOnce(new Error('Usage read timed out'))
      .mockResolvedValueOnce([
        { owner: { kind: 'user' }, actions: [{ id: 'a1', name: 'Recovered' }], runs24h: 1, failures24h: 0, runs7d: 1, failures7d: 0 },
      ]);

    render(<ActionOwnerUsageView onOpen={vi.fn()} />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Usage read timed out');
    expect(screen.queryByText('Loading recent runs.')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('button', { name: 'Recovered' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('refreshes on onChanged broadcasts, polls every 60 seconds, and clears the interval on unmount', async () => {
    vi.useFakeTimers();
    try {
      let notifyChanged: (() => void) | undefined;
      window.clubhouse.actions.usage = vi.fn(async () => []);
      window.clubhouse.actions.onChanged = vi.fn((cb: () => void) => {
        notifyChanged = cb;
        return () => {};
      });

      const { unmount } = render(<ActionOwnerUsageView onOpen={vi.fn()} />);
      await act(async () => { await Promise.resolve(); });
      expect(window.clubhouse.actions.usage).toHaveBeenCalledTimes(1);

      await act(async () => { notifyChanged?.(); await Promise.resolve(); });
      expect(window.clubhouse.actions.usage).toHaveBeenCalledTimes(2);

      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(window.clubhouse.actions.usage).toHaveBeenCalledTimes(3);

      unmount();
      await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
      expect(window.clubhouse.actions.usage).toHaveBeenCalledTimes(3);
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it('resolves remote host owner names when mounted inside RemoteActionsSurface', async () => {
    const host = `host-${crypto.randomUUID()}`;
    useAnnexClientStore.setState({
      satellites: [{ id: 'sat-u', fingerprint: host, alias: 'Build Box', state: 'connected', connectionGeneration: 1 }],
    } as never);
    const catalog: RemoteActionsCatalog = {
      actions: [],
      usage: [
        { owner: { kind: 'agent', agentId: 'remote-ag' }, actions: [{ id: 'ra1', name: 'Remote build' }], runs24h: 2, failures24h: 0, runs7d: 6, failures7d: 1 },
      ],
      context: {
        projects: [],
        agents: [{ id: 'remote-ag', name: 'Host Builder', projectId: 'rp1' }],
        groupProjects: [],
        devices: [],
        orchestrators: [],
      },
    };
    window.clubhouse.annexClient.actionsCatalog = vi.fn(async () => catalog);

    render(
      <RemoteActionsSurface host={host} label="Build Box">
        <ActionOwnerUsageView onOpen={vi.fn()} />
      </RemoteActionsSurface>,
    );

    const card = await screen.findByTestId('actions-owner');
    await waitFor(() => expect(card).toHaveTextContent('Host Builder'));
    expect(within(card).getByRole('button', { name: 'Remote build' })).toBeInTheDocument();
  });
});
