import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ConnectableAgent } from '../../../shared/dispatcher-settings-page';
import { useAgentStore } from '../../stores/agentStore';
import { useProjectStore } from '../../stores/projectStore';
import { useUIStore } from '../../stores/uiStore';
import { useAgentDetailsStore } from '../agents/details/detailsStore';
import { ConnectedAgentsSection, openAgentDispatcherCard } from './DispatcherConnectedAgents';

const AGENT_WEB_LEAD: ConnectableAgent = {
  projectId: 'proj-web',
  projectPath: '/repos/web',
  projectName: 'webapp',
  agentId: 'lead',
  name: 'web-lead',
  connected: true,
  purpose: 'Checkout and billing',
};

const AGENT_WEB_API: ConnectableAgent = {
  projectId: 'proj-web',
  projectPath: '/repos/web',
  projectName: 'webapp',
  agentId: 'api',
  name: 'api-worker',
  connected: false,
};

const AGENT_MOBILE_LEAD: ConnectableAgent = {
  projectId: 'proj-mobile',
  projectPath: '/repos/mobile',
  projectName: 'mobile-app',
  agentId: 'lead',
  name: 'mobile-lead',
  connected: true,
};

beforeEach(() => {
  useAgentDetailsStore.setState({ open: false, focus: null });
  useProjectStore.setState({
    projects: [
      { id: 'proj-web', name: 'webapp', path: '/repos/web' },
      { id: 'proj-mobile', name: 'mobile-app', path: '/repos/mobile' },
    ],
    activeProjectId: null,
  });
  useAgentStore.setState({
    agents: {},
    activeAgentId: null,
    agentSettingsOpenFor: null,
  });
  useUIStore.setState({ explorerTab: 'settings', dispatcherOpen: false });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('openAgentDispatcherCard', () => {
  it('activates the project and agent, switches explorer to agents, and reveals the dispatcher card', () => {
    useUIStore.setState({ dispatcherOpen: true });

    openAgentDispatcherCard({ projectId: 'proj-web', agentId: 'lead' });

    expect(useUIStore.getState().dispatcherOpen).toBe(false);
    expect(useProjectStore.getState().activeProjectId).toBe('proj-web');
    expect(useAgentStore.getState().activeAgentId).toBe('lead');
    expect(useUIStore.getState().explorerTab).toBe('agents');
    expect(useAgentDetailsStore.getState().open).toBe(true);
    expect(useAgentDetailsStore.getState().focus).toMatchObject({
      agentId: 'lead',
      card: 'dispatcher',
    });
  });
});

describe('ConnectedAgentsSection', () => {
  it('shows a loading status while reading and then renders the empty state when there are no agents', async () => {
    let resolveList!: (rows: ConnectableAgent[]) => void;
    window.clubhouse.dispatcher.listConnectableAgents = vi.fn(
      () => new Promise<ConnectableAgent[]>((resolve) => { resolveList = resolve; }),
    );

    render(<ConnectedAgentsSection dispatcherName="Rosie" />);

    expect(screen.getByRole('heading', { name: 'Connected agents' })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Loading');
    expect(screen.queryByTestId('dispatcher-agents')).toBeNull();
    expect(screen.getByText(/Rosie can message, wake and check on the agents connected here/)).toBeVisible();

    await act(async () => {
      resolveList([]);
    });

    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByTestId('dispatcher-agents-empty')).toHaveTextContent(
      'No agents yet. Agents you add to your projects show here.',
    );
  });

  it('lists agents across projects with distinct keys, summaries, counts, and Card navigation', async () => {
    window.clubhouse.dispatcher.listConnectableAgents = vi.fn(async () => [
      AGENT_WEB_LEAD,
      AGENT_WEB_API,
      AGENT_MOBILE_LEAD,
    ]);

    render(<ConnectedAgentsSection dispatcherName="Rosie" />);

    const list = await screen.findByRole('list', { name: 'Connected agents' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(3);
    expect(screen.getByText('2 of 3')).toBeInTheDocument();

    // Connected with purpose vs connected without purpose vs disconnected
    const webLeadSwitch = screen.getByRole('switch', { name: 'Connect web-lead in webapp to Rosie' });
    const webApiSwitch = screen.getByRole('switch', { name: 'Connect api-worker in webapp to Rosie' });
    const mobileLeadSwitch = screen.getByRole('switch', { name: 'Connect mobile-lead in mobile-app to Rosie' });

    expect(webLeadSwitch).toHaveAttribute('aria-checked', 'true');
    expect(webApiSwitch).toHaveAttribute('aria-checked', 'false');
    expect(mobileLeadSwitch).toHaveAttribute('aria-checked', 'true');

    const leadSummaries = screen.getAllByTestId('dispatcher-agent-lead-summary');
    expect(leadSummaries.map((el) => el.textContent)).toEqual(['Checkout and billing', 'Connected']);
    expect(screen.getByTestId('dispatcher-agent-api-summary')).toHaveTextContent('Not connected');

    // Clicking Card navigates to that agent and opens its Dispatcher card.
    fireEvent.click(screen.getByRole('button', { name: 'Open the card for mobile-lead in mobile-app' }));
    expect(useProjectStore.getState().activeProjectId).toBe('proj-mobile');
    expect(useAgentStore.getState().activeAgentId).toBe('lead');
    expect(useAgentDetailsStore.getState().open).toBe(true);
    expect(useAgentDetailsStore.getState().focus).toMatchObject({ agentId: 'lead', card: 'dispatcher' });
  });

  it('optimistically toggles connection, disables while saving, persists via setOrchestrationPolicy, and reloads', async () => {
    let currentRows: ConnectableAgent[] = [AGENT_WEB_LEAD, AGENT_WEB_API];
    const listMock = vi.fn(async () => currentRows);
    let resolveSave!: (res: { ok: boolean; message?: string }) => void;
    const setPolicyMock = vi.fn(
      () => new Promise<{ ok: boolean; message?: string }>((resolve) => { resolveSave = resolve; }),
    );
    window.clubhouse.dispatcher.listConnectableAgents = listMock;
    window.clubhouse.agent.setOrchestrationPolicy = setPolicyMock as never;

    render(<ConnectedAgentsSection dispatcherName="Rosie" />);

    const apiSwitch = await screen.findByRole('switch', { name: 'Connect api-worker in webapp to Rosie' });
    expect(apiSwitch).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText('1 of 2')).toBeInTheDocument();

    fireEvent.click(apiSwitch);

    // Immediately reflects pending state and disables toggle while IPC is in flight.
    expect(apiSwitch).toHaveAttribute('aria-checked', 'true');
    expect(apiSwitch).toBeDisabled();
    expect(screen.getByTestId('dispatcher-agent-api-summary')).toHaveTextContent('Connected');
    expect(setPolicyMock).toHaveBeenCalledWith('/repos/web', 'api', { connectToDispatcher: true });

    currentRows = [AGENT_WEB_LEAD, { ...AGENT_WEB_API, connected: true, purpose: 'API endpoints' }];
    await act(async () => {
      resolveSave({ ok: true });
    });

    await waitFor(() => expect(apiSwitch).toBeEnabled());
    expect(screen.getByTestId('dispatcher-agent-api-summary')).toHaveTextContent('API endpoints');
    expect(screen.getByText('2 of 2')).toBeInTheDocument();
    expect(listMock).toHaveBeenCalledTimes(2);
  });

  it('reverts the switch and shows an alert on refused saves (custom and fallback messages) and rejected IPC calls', async () => {
    window.clubhouse.dispatcher.listConnectableAgents = vi.fn(async () => [AGENT_WEB_LEAD, AGENT_WEB_API]);
    const setPolicyMock = vi.fn()
      .mockResolvedValueOnce({ ok: false, message: 'Project orchestration is disabled.' })
      .mockResolvedValueOnce({ ok: false })
      .mockRejectedValueOnce(new Error("Error invoking remote method 'agent:set-policy': Error: Permission denied"));
    window.clubhouse.agent.setOrchestrationPolicy = setPolicyMock as never;

    render(<ConnectedAgentsSection dispatcherName="Rosie" />);

    const leadRow = await screen.findByTestId('dispatcher-agent-lead');
    const leadSwitch = within(leadRow).getByRole('switch');

    // 1) Refused with explicit message
    await act(async () => {
      fireEvent.click(leadSwitch);
    });
    expect(within(leadRow).getByRole('alert')).toHaveTextContent('Project orchestration is disabled.');
    expect(leadSwitch).toHaveAttribute('aria-checked', 'true');
    expect(within(screen.getByTestId('dispatcher-agent-api')).queryByRole('alert')).toBeNull();

    // 2) Refused without message falls back to default copy
    await act(async () => {
      fireEvent.click(leadSwitch);
    });
    expect(within(leadRow).getByRole('alert')).toHaveTextContent('Couldn’t save. Try again.');
    expect(leadSwitch).toHaveAttribute('aria-checked', 'true');

    // 3) Rejected IPC strips Electron prefix
    await act(async () => {
      fireEvent.click(leadSwitch);
    });
    expect(within(leadRow).getByRole('alert')).toHaveTextContent('Couldn’t save. Permission denied');
    expect(leadSwitch).toHaveAttribute('aria-checked', 'true');
  });

  it('shows a stripped error message with Retry when the initial list fails, and recovers on Retry', async () => {
    const listMock = vi.fn()
      .mockRejectedValueOnce(new Error("Error invoking remote method 'dispatcher:list': Error: Store unavailable"))
      .mockResolvedValueOnce([AGENT_WEB_LEAD]);
    window.clubhouse.dispatcher.listConnectableAgents = listMock;

    render(<ConnectedAgentsSection dispatcherName="Rosie" />);

    const alert = await screen.findByTestId('dispatcher-agents-error');
    expect(alert).toHaveAttribute('role', 'alert');
    expect(alert).toHaveTextContent('Couldn’t list your agents. Store unavailable');

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    });

    expect(await screen.findByRole('list', { name: 'Connected agents' })).toBeInTheDocument();
    expect(screen.queryByTestId('dispatcher-agents-error')).toBeNull();
    expect(listMock).toHaveBeenCalledTimes(2);
  });

  it('reloads on agent config and card change events and unsubscribes on unmount', async () => {
    let rows: ConnectableAgent[] = [AGENT_WEB_LEAD];
    let onConfigs: (() => void) | undefined;
    let onCard: ((agentId: string) => void) | undefined;
    const offConfigs = vi.fn();
    const offCard = vi.fn();

    window.clubhouse.dispatcher.listConnectableAgents = vi.fn(async () => rows);
    window.clubhouse.agent.onConfigsChanged = vi.fn((cb: () => void) => {
      onConfigs = cb;
      return offConfigs;
    }) as never;
    window.clubhouse.dispatcher.onAgentCardChanged = vi.fn((cb: (agentId: string) => void) => {
      onCard = cb;
      return offCard;
    }) as never;

    const { unmount } = render(<ConnectedAgentsSection dispatcherName="Rosie" />);
    expect(await screen.findByTestId('dispatcher-agent-lead-summary')).toHaveTextContent('Checkout and billing');

    // Card update event reloads and reflects the new purpose.
    rows = [{ ...AGENT_WEB_LEAD, purpose: 'Payments and refunds' }];
    await act(async () => {
      onCard?.('lead');
    });
    await waitFor(() => {
      expect(screen.getByTestId('dispatcher-agent-lead-summary')).toHaveTextContent('Payments and refunds');
    });

    // Config change event reloads and reflects a newly added agent.
    rows = [{ ...AGENT_WEB_LEAD, purpose: 'Payments and refunds' }, AGENT_WEB_API];
    await act(async () => {
      onConfigs?.();
    });
    await waitFor(() => {
      expect(screen.getByTestId('dispatcher-agent-api')).toBeInTheDocument();
    });
    expect(screen.getByText('1 of 2')).toBeInTheDocument();

    unmount();
    expect(offConfigs).toHaveBeenCalledTimes(1);
    expect(offCard).toHaveBeenCalledTimes(1);
  });
});
