import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLUBHOUSE_MCP_PART_ID, type ManagedPartSummary } from '../../../shared/managed-agents-types';
import { defaultRemoteMcpInput, type RemoteMcpServerView } from '../../../shared/remote-mcp';
import type { BuilderTarget } from '../managed/ManagedBuilder';
import { UnifiedMcpServers } from './UnifiedMcpServers';

const remoteView = (change: Partial<RemoteMcpServerView> = {}): RemoteMcpServerView => ({
  ...defaultRemoteMcpInput(),
  id: 's1',
  name: 'Tracker',
  url: 'https://tracker.example/mcp',
  status: 'not_connected',
  signingIn: false,
  toolCount: 0,
  allowedToolCount: 0,
  ...change,
});

const CLUBHOUSE_PART: ManagedPartSummary = {
  id: CLUBHOUSE_MCP_PART_ID,
  kind: 'mcp',
  name: 'Clubhouse',
  description: 'Built-in bridge',
  builtin: true,
  revision: 1,
  updatedAt: '2026-01-01T00:00:00Z',
  usedBy: [],
  templates: [],
  preview: 'Built-in',
};

const PLAYWRIGHT_PART: ManagedPartSummary = {
  id: 'part-playwright',
  kind: 'mcp',
  name: 'Playwright',
  description: 'Local browser automation',
  builtin: false,
  revision: 1,
  updatedAt: '2026-01-01T00:00:00Z',
  usedBy: [
    { projectPath: '/proj', projectName: 'App', agentId: 'agent-1', agentName: 'web', color: 'indigo', running: false },
    { projectPath: '/proj', projectName: 'App', agentId: 'agent-2', agentName: 'api', color: 'emerald', running: false },
  ],
  templates: [],
  preview: 'npx @playwright/mcp',
  droppedEnvValues: ['API_TOKEN'],
};

const PROJECT_PART: ManagedPartSummary = {
  id: 'part-repo-db',
  kind: 'mcp',
  name: 'Repo DB',
  description: 'Project database MCP',
  builtin: false,
  revision: 1,
  updatedAt: '2026-01-01T00:00:00Z',
  usedBy: [],
  templates: [],
  preview: 'node db-mcp.js',
  project: { projectId: 'p1', projectName: 'App' },
};

let remoteServers: RemoteMcpServerView[];
let remoteChanged: (agentId: string) => void;
let managedParts: ManagedPartSummary[];
let managedSetup: { version: 1; blocks: string[]; skills: string[]; mcps: string[] };

const remoteApi = {
  list: vi.fn(async () => remoteServers),
  save: vi.fn(async () => remoteView()),
  remove: vi.fn(async () => {}),
  signIn: vi.fn(async () => remoteView()),
  cancelSignIn: vi.fn(async () => {}),
  disconnect: vi.fn(async () => {}),
  onChanged: vi.fn((callback: (agentId: string) => void) => {
    remoteChanged = callback;
    return () => {};
  }),
};

const managedApi = {
  getSetup: vi.fn(async () => ({ ok: true as const, value: managedSetup })),
  saveSetup: vi.fn(async (_projectPath: string, _agentId: string, next: { mcps: string[] }) => {
    managedSetup = { ...managedSetup, mcps: next.mcps };
    return { ok: true as const, value: undefined };
  }),
  listParts: vi.fn(async () => ({ ok: true as const, value: managedParts })),
  projectParts: vi.fn(async () => ({ ok: true as const, value: { projectId: 'p1', projectName: 'App', items: [], gone: [], notes: [] } })),
  forkPart: vi.fn(async () => ({ ok: true as const, value: { id: 'forked-1' } })),
  onChanged: vi.fn(() => () => {}),
};

const MANAGED_TARGET: BuilderTarget = {
  kind: 'agent',
  agent: { projectPath: '/proj', agentId: 'agent-1', agentName: 'web', providerId: 'claude-code' },
};

beforeEach(() => {
  remoteServers = [];
  managedParts = [PLAYWRIGHT_PART, CLUBHOUSE_PART, PROJECT_PART];
  managedSetup = { version: 1, blocks: [], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID] };
  vi.clearAllMocks();
  (window as unknown as { clubhouse: unknown }).clubhouse = {
    ...window.clubhouse,
    remoteMcp: remoteApi,
    managed: { ...window.clubhouse?.managed, ...managedApi },
  };
});

afterEach(cleanup);

const click = async (name: string) => {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name }));
  });
};

describe('UnifiedMcpServers', () => {
  describe('managed agent', () => {
    it('shows local/shared MCP parts and remote OAuth servers in one unified list with crisp badges', async () => {
      remoteServers = [
        remoteView({
          id: 's1',
          name: 'Linear',
          url: 'https://mcp.linear.app/sse',
          status: 'connected',
          toolAccess: 'read',
          toolCount: 6,
          allowedToolCount: 4,
          wake: { ...defaultRemoteMcpInput().wake, enabled: true },
        }),
        remoteView({
          id: 's2',
          name: 'GitHub Remote',
          url: 'https://mcp.github.example/mcp',
          status: 'reconnect_needed',
        }),
      ];

      const { container } = render(
        <UnifiedMcpServers agentId="agent-1" agentName="web" managedTarget={MANAGED_TARGET} />,
      );

      await waitFor(() => expect(screen.getByTestId('remote-mcp-server-s1')).toBeInTheDocument());
      await waitFor(() => expect(screen.getByTestId('managed-part-toggle-part-playwright')).toBeInTheDocument());

      // Never uses uppercase CSS classes (consistent with AgentSettingsView rules).
      expect(container.querySelector('.uppercase')).toBeNull();

      // Built-in Clubhouse is sorted first among local rows and always on.
      const list = screen.getByTestId('unified-mcp-list');
      const items = within(list).getAllByRole('listitem');
      expect(items[0]).toHaveAttribute('data-part-id', CLUBHOUSE_MCP_PART_ID);
      expect(items[0]).toHaveTextContent('Clubhouse');
      expect(items[0]).toHaveTextContent('Local');
      expect(items[0]).toHaveTextContent('Always on');
      expect(screen.getByTestId(`managed-part-toggle-${CLUBHOUSE_MCP_PART_ID}`)).toBeDisabled();

      // Local shared part displays source caption and DroppedEnvNote.
      const playwrightRow = items[1];
      expect(playwrightRow).toHaveTextContent('Playwright');
      expect(playwrightRow).toHaveTextContent('Local');
      expect(playwrightRow).toHaveTextContent('Shared · 2 agents');
      expect(within(playwrightRow).getByTestId('managed-part-dropped-env-part-playwright')).toHaveTextContent('API_TOKEN');

      // Project part displays Project caption.
      expect(items[2]).toHaveTextContent('Repo DB');
      expect(items[2]).toHaveTextContent('Project · App');

      // Remote OAuth rows show crisp badges alongside local rows in the same list.
      const linearRow = screen.getByTestId('remote-mcp-server-s1');
      expect(linearRow).toHaveTextContent('Linear');
      expect(linearRow).toHaveTextContent('Remote OAuth');
      expect(within(linearRow).getByTestId('remote-mcp-status')).toHaveTextContent('Signed in');
      expect(linearRow).toHaveTextContent('Read-only');
      expect(linearRow).toHaveTextContent('Wake polling');
      expect(within(linearRow).getByTestId('remote-mcp-tools-summary')).toHaveTextContent('4 of 6 tools, read only');

      const githubRow = screen.getByTestId('remote-mcp-server-s2');
      expect(within(githubRow).getByTestId('remote-mcp-status')).toHaveTextContent('Reconnect needed');

      // Security separation note clearly states encryption and running-CLI notice.
      expect(screen.getByTestId('unified-mcp-security-note')).toHaveTextContent(/encrypted on this computer/);
      expect(screen.getByTestId('unified-mcp-security-note')).toHaveTextContent(/next start/);
      expect(screen.getByTestId('unified-mcp-add-local')).toBeEnabled();
      expect(screen.getByTestId('unified-mcp-add-remote')).toBeEnabled();

      // Muted badges (Built-in, Read-only, Not signed in) use high-contrast text-ctp-subtext1 (not text-ctp-overlay1).
      expect(within(items[0]).getByTestId('managed-part-source')).toHaveClass('text-ctp-subtext1');
      expect(within(items[0]).getByTestId('managed-part-source')).not.toHaveClass('text-ctp-overlay1');
    });

    it('filters by All / Local / Remote and searches across both kinds', async () => {
      remoteServers = [
        remoteView({ id: 's1', name: 'Linear', url: 'https://mcp.linear.app/mcp', status: 'connected' }),
      ];

      render(<UnifiedMcpServers agentId="agent-1" agentName="web" managedTarget={MANAGED_TARGET} />);
      await waitFor(() => expect(screen.getByTestId('remote-mcp-server-s1')).toBeInTheDocument());
      await waitFor(() => expect(screen.getByTestId('managed-part-toggle-part-playwright')).toBeInTheDocument());

      // Local filter hides remote rows.
      fireEvent.click(screen.getByTestId('unified-mcp-filter-local'));
      expect(screen.getByTestId('unified-mcp-filter-local')).toHaveAttribute('aria-pressed', 'true');
      expect(screen.queryByTestId('remote-mcp-server-s1')).not.toBeInTheDocument();
      expect(screen.getByTestId('managed-part-toggle-part-playwright')).toBeInTheDocument();

      // Remote filter hides local rows.
      fireEvent.click(screen.getByTestId('unified-mcp-filter-remote'));
      expect(screen.getByTestId('unified-mcp-filter-remote')).toHaveAttribute('aria-pressed', 'true');
      expect(screen.getByTestId('remote-mcp-server-s1')).toBeInTheDocument();
      expect(screen.queryByTestId('managed-part-toggle-part-playwright')).not.toBeInTheDocument();

      // All filter restores everything.
      fireEvent.click(screen.getByTestId('unified-mcp-filter-all'));
      expect(screen.getByTestId('remote-mcp-server-s1')).toBeInTheDocument();
      expect(screen.getByTestId('managed-part-toggle-part-playwright')).toBeInTheDocument();

      // Search filters across both local and remote rows.
      const search = screen.getByTestId('unified-mcp-search');
      fireEvent.change(search, { target: { value: 'linear' } });
      expect(screen.getByTestId('remote-mcp-server-s1')).toBeInTheDocument();
      expect(screen.queryByTestId('managed-part-toggle-part-playwright')).not.toBeInTheDocument();

      fireEvent.change(search, { target: { value: 'playwright' } });
      expect(screen.queryByTestId('remote-mcp-server-s1')).not.toBeInTheDocument();
      expect(screen.getByTestId('managed-part-toggle-part-playwright')).toBeInTheDocument();

      fireEvent.change(search, { target: { value: 'nonexistent-xyz' } });
      expect(screen.getByTestId('unified-mcp-empty')).toHaveTextContent('No MCP servers match your search.');
    });

    it('toggles a local managed MCP part and supports full remote OAuth actions', async () => {
      remoteServers = [remoteView({ id: 's1', name: 'Tracker', status: 'not_connected' })];
      render(<UnifiedMcpServers agentId="agent-1" agentName="web" managedTarget={MANAGED_TARGET} />);

      const playwrightToggle = await screen.findByTestId('managed-part-toggle-part-playwright');
      await act(async () => { fireEvent.click(playwrightToggle); });
      expect(managedApi.saveSetup).toHaveBeenCalledWith('/proj', 'agent-1', expect.objectContaining({
        mcps: [CLUBHOUSE_MCP_PART_ID, 'part-playwright'],
      }));

      // Sign in -> signingIn -> Cancel sign-in.
      await click('Sign in');
      expect(remoteApi.signIn).toHaveBeenCalledWith('agent-1', 's1');
      remoteServers = [remoteView({ id: 's1', name: 'Tracker', signingIn: true })];
      await act(async () => { remoteChanged('agent-1'); });
      expect(screen.getByTestId('remote-mcp-status')).toHaveTextContent('Signing in…');
      await click('Cancel sign-in');
      expect(remoteApi.cancelSignIn).toHaveBeenCalledWith('agent-1', 's1');

      // Connected -> Disconnect.
      remoteServers = [remoteView({ id: 's1', name: 'Tracker', status: 'connected', toolCount: 2, allowedToolCount: 2 })];
      await act(async () => { remoteChanged('agent-1'); });
      expect(screen.getByTestId('remote-mcp-status')).toHaveTextContent('Signed in');
      await click('Disconnect');
      expect(remoteApi.disconnect).toHaveBeenCalledWith('agent-1', 's1');

      // Remove asks for confirmation first.
      await click('Remove Tracker');
      expect(remoteApi.remove).not.toHaveBeenCalled();
      await act(async () => { fireEvent.click(screen.getByTestId('confirm-destructive-confirm')); });
      await waitFor(() => expect(remoteApi.remove).toHaveBeenCalledWith('agent-1', 's1'));
    });

    it('adds a new remote OAuth server inline and opens PartDialog for a new local server', async () => {
      render(<UnifiedMcpServers agentId="agent-1" agentName="web" managedTarget={MANAGED_TARGET} />);
      await waitFor(() => expect(screen.getByTestId('unified-mcp-add-remote')).toBeInTheDocument());
      await waitFor(() => expect(screen.getByTestId('unified-mcp-add-local')).toBeEnabled());

      await click('Add local server');
      expect(screen.getByRole('dialog')).toBeInTheDocument();
      await click('Cancel');
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

      await click('Add remote server');
      fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Sentry' } });
      fireEvent.change(screen.getByLabelText('Server address'), { target: { value: 'https://mcp.sentry.dev/mcp' } });
      fireEvent.click(screen.getByRole('switch', { name: 'Read-only tools only' }));
      await click('Save');

      expect(remoteApi.save).toHaveBeenCalledWith('agent-1', null, expect.objectContaining({
        name: 'Sentry',
        url: 'https://mcp.sentry.dev/mcp',
        toolAccess: 'read',
      }));
    });

    it('keeps an active remote edit form mounted across filter and search changes', async () => {
      remoteServers = [remoteView({ id: 's1', name: 'Tracker', url: 'https://tracker.example/mcp', status: 'connected' })];
      render(<UnifiedMcpServers agentId="agent-1" agentName="web" managedTarget={MANAGED_TARGET} />);
      await waitFor(() => expect(screen.getByTestId('remote-mcp-server-s1')).toBeInTheDocument());

      await click('Edit Tracker');
      const nameInput = screen.getByLabelText('Name') as HTMLInputElement;
      fireEvent.change(nameInput, { target: { value: 'Tracker Draft' } });

      // Switching to Local filter or typing a non-matching search must not unmount the active edit form.
      fireEvent.click(screen.getByTestId('unified-mcp-filter-local'));
      expect(screen.getByTestId('remote-mcp-form')).toBeInTheDocument();
      expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Tracker Draft');

      fireEvent.change(screen.getByTestId('unified-mcp-search'), { target: { value: 'zzzz-no-match' } });
      expect(screen.getByTestId('remote-mcp-form')).toBeInTheDocument();
      expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Tracker Draft');
      expect(screen.queryByTestId('unified-mcp-empty')).not.toBeInTheDocument();
    });

    it('retries loading setup as well as MCP parts when setup load fails', async () => {
      managedApi.getSetup
        .mockResolvedValueOnce({ ok: false as const, code: 'failed' as const, message: 'Disk busy.' } as never)
        .mockResolvedValue({ ok: true as const, value: managedSetup });

      render(<UnifiedMcpServers agentId="agent-1" agentName="web" managedTarget={MANAGED_TARGET} />);
      expect(await screen.findByText('Disk busy.')).toBeInTheDocument();
      expect(managedApi.getSetup).toHaveBeenCalledTimes(1);

      await click('Retry');
      await waitFor(() => expect(managedApi.getSetup).toHaveBeenCalledTimes(2));
      expect(await screen.findByTestId('managed-part-toggle-part-playwright')).toBeInTheDocument();
    });
  });

  describe('loading and error states', () => {
    it('does not show a false empty state while remote servers are loading or when remote load fails', async () => {
      let resolveList!: (rows: RemoteMcpServerView[]) => void;
      remoteApi.list.mockImplementationOnce(() => new Promise<RemoteMcpServerView[]>((r) => { resolveList = r; }));

      render(<UnifiedMcpServers agentId="agent-1" agentName="plain-agent" />);
      fireEvent.click(screen.getByTestId('unified-mcp-filter-remote'));
      expect(screen.getByTestId('unified-mcp-remote-loading')).toHaveTextContent('Loading remote servers…');
      expect(screen.queryByTestId('unified-mcp-empty')).not.toBeInTheDocument();

      await act(async () => { resolveList([]); });
      expect(await screen.findByTestId('unified-mcp-empty')).toHaveTextContent('No remote OAuth servers yet.');

      cleanup();
      remoteApi.list.mockRejectedValueOnce(new Error('bridge offline'));
      render(<UnifiedMcpServers agentId="agent-1" agentName="plain-agent" />);
      fireEvent.click(screen.getByTestId('unified-mcp-filter-remote'));
      expect(await screen.findByRole('alert')).toHaveTextContent('bridge offline');
      expect(screen.queryByTestId('unified-mcp-empty')).not.toBeInTheDocument();
    });
  });

  describe('plain agent', () => {
    it('shows built-in Local Clubhouse bridge and remote OAuth servers without querying managed APIs', async () => {
      remoteServers = [remoteView({ id: 's1', name: 'Tracker', status: 'not_connected' })];
      render(<UnifiedMcpServers agentId="agent-1" agentName="plain-agent" />);

      await waitFor(() => expect(screen.getByTestId('remote-mcp-server-s1')).toBeInTheDocument());
      expect(managedApi.getSetup).not.toHaveBeenCalled();
      expect(managedApi.listParts).not.toHaveBeenCalled();

      const clubhouse = screen.getByTestId('unified-mcp-row-clubhouse');
      expect(clubhouse).toHaveTextContent('Clubhouse');
      expect(clubhouse).toHaveTextContent('Local');
      expect(clubhouse).toHaveTextContent('Built-in');
      expect(clubhouse).toHaveTextContent('Always on');

      expect(screen.getByTestId('remote-mcp-status')).toHaveTextContent('Not signed in');
      expect(screen.queryByTestId('unified-mcp-add-local')).not.toBeInTheDocument();
      expect(screen.getByTestId('unified-mcp-add-remote')).toBeInTheDocument();
      expect(screen.getByTestId('unified-mcp-security-note')).toHaveTextContent(/plain-agent’s folder/);
    });
  });

  describe('dispatcher mode', () => {
    it('renders MCP servers heading, built-in Clubhouse row, and remote OAuth servers with badges', async () => {
      remoteServers = [
        remoteView({
          id: 'd1',
          name: 'Slack',
          url: 'https://mcp.slack.example/mcp',
          status: 'connected',
          toolAccess: 'read',
          toolCount: 5,
          allowedToolCount: 3,
          wake: { ...defaultRemoteMcpInput().wake, enabled: true },
        }),
      ];

      render(<UnifiedMcpServers mode="dispatcher" agentId="disp" agentName="Rosie" />);
      await waitFor(() => expect(screen.getByTestId('remote-mcp-server-d1')).toBeInTheDocument());

      expect(screen.getByRole('heading', { level: 3, name: 'MCP servers' })).toBeInTheDocument();
      expect(screen.getByTestId('unified-mcp-row-clubhouse')).toHaveTextContent('Always on');
      const slack = screen.getByTestId('remote-mcp-server-d1');
      expect(slack).toHaveTextContent('Remote OAuth');
      expect(within(slack).getByTestId('remote-mcp-status')).toHaveTextContent('Signed in');
      expect(slack).toHaveTextContent('Read-only');
      expect(slack).toHaveTextContent('Wake polling');
      expect(screen.getByTestId('unified-mcp-security-note')).toHaveTextContent(/encrypted on this computer/);
      expect(screen.queryByTestId('unified-mcp-add-local')).not.toBeInTheDocument();
    });
  });
});
