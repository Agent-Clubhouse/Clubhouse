import { useToastStore } from '../../stores/toastStore';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { cleanup, render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { isRemoteAgentId, parseNamespacedId } from '../../stores/remoteProjectStore';
import { SleepingAgent } from './SleepingAgent';
import { useAgentStore } from '../../stores/agentStore';
import { useProjectStore } from '../../stores/projectStore';
import { useAgentDetailsStore } from './details/detailsStore';
import type { Agent } from '../../../shared/types';
import { DISPATCHER_PROJECT_ID } from '../../../shared/dispatcher-types';
import { useDispatcherStore } from '../dispatcher/dispatcherStore';
import { rendererLog } from '../../plugins/renderer-logger';
import { useAgentSettingsPages } from './agentSettingsPages';
import { useChatDraftStore } from './chat/useChatSession';

vi.mock('../../plugins/renderer-logger', async (orig) => {
  const actual = await orig<typeof import('../../plugins/renderer-logger')>();
  return { rendererLog: vi.fn(actual.rendererLog) };
});

vi.mock('./SleepingMascots', () => ({
  SleepingMascot: ({ orchestrator, size }: { orchestrator?: string; size?: number }) => (
    <div data-testid="sleeping-mascot" data-orchestrator={orchestrator || ''} data-size={size} />
  ),
}));

vi.mock('../../stores/remoteProjectStore', async (orig) => {
  const actual = await orig<typeof import('../../stores/remoteProjectStore')>();
  return { ...actual, isRemoteAgentId: vi.fn(() => false), parseNamespacedId: vi.fn(actual.parseNamespacedId) };
});

const picker = vi.hoisted(() => ({ props: undefined as undefined | { onResume: (id: string) => void | Promise<void>; onClose: () => void; remoteTarget?: { satelliteId: string; agentId: string; projectId: string } } }));
vi.mock('./SessionPickerDialog', () => ({
  SessionPickerDialog: (props: NonNullable<typeof picker.props>) => {
    picker.props = props;
    return <div data-testid="session-picker-dialog">
      <button data-testid="mock-resume" onClick={() => props.onResume('test-session-123')}>Resume Mock</button>
      <button data-testid="mock-close" onClick={props.onClose}>Close Mock</button>
    </div>;
  },
}));

vi.mock('./SessionNamePromptDialog', () => ({
  SessionNamePromptDialog: ({ onDone }: { onDone: () => void }) => (
    <div data-testid="session-name-prompt-dialog">
      <button data-testid="mock-prompt-done" onClick={onDone}>Done Mock</button>
    </div>
  ),
}));

const baseAgent: Agent = {
  id: 'agent-1',
  projectId: 'proj-1',
  name: 'bold-falcon',
  kind: 'durable',
  status: 'sleeping',
  color: 'indigo',
};

const mockSpawnDurableAgent = vi.fn();

function resetStores(agentOverrides: Partial<Agent> = {}) {
  const agent = { ...baseAgent, ...agentOverrides };
  useAgentStore.setState({
    agents: { [agent.id]: agent },
    spawnDurableAgent: mockSpawnDurableAgent,
  });
  useProjectStore.setState({
    projects: [{ id: 'proj-1', name: 'test-project', path: '/projects/test' }],
    activeProjectId: 'proj-1',
  });
}

/** Wake waits until the last session is known (so it never skips resume by mistake). */
async function waitForReady() {
  await waitFor(() => expect(screen.getByTestId('wake-button')).not.toBeDisabled());
}

async function renderComponent(agentOverrides: Partial<Agent> = {}) {
  const agent = { ...baseAgent, ...agentOverrides };
  resetStores(agentOverrides);
  return await renderSettled(<SleepingAgent agent={agent} />);
}

describe('SleepingAgent', () => {
  beforeEach(() => {
    window.clubhouse.agent.getDurableConfig = vi.fn(async (projectPath, id) => (await window.clubhouse.agent.listDurable(projectPath)).find((c: { id: string }) => c.id === id));
    vi.clearAllMocks();
    mockSpawnDurableAgent.mockResolvedValue(undefined);
    window.clubhouse.agent.listDurable = vi.fn().mockResolvedValue([]);
    window.clubhouse.agent.getSessionSummary = vi.fn().mockResolvedValue(null);
    window.clubhouse.git.info = vi.fn().mockResolvedValue(undefined);
    useAgentStore.setState({ agentIcons: {}, sessionNamePromptFor: null });
  });

  describe('rendering', () => {
    it('greets with one of the greeting lines instead of repeating the name as a heading', async () => {
      await renderComponent();
      const greeting = screen.getByTestId('sleeping-greeting');
      expect(greeting.textContent).toMatch(/\?|\.$/);
      expect(screen.queryByRole('heading', { name: 'bold-falcon' })).toBeNull();
    });

    it('says the agent is sleeping and how to wake it', async () => {
      await renderComponent();
      expect(screen.getByText(/bold-falcon is sleeping\. Give it a task/)).toBeInTheDocument();
    });

    it('shows Sleeping in the toolbar', async () => {
      await renderComponent();
      expect(screen.getByTestId('state-word')).toHaveTextContent('Sleeping');
    });

    it('renders an 88px hero mascot for the provider', async () => {
      await renderComponent({ orchestrator: 'codex-cli' });
      const mascot = screen.getByTestId('sleeping-mascot');
      expect(mascot).toHaveAttribute('data-orchestrator', 'codex-cli');
      expect(mascot).toHaveAttribute('data-size', '88');
    });

    it('leads with the agent icon and moves the mascot onto the composer at 48px', async () => {
      await act(async () => { useAgentStore.setState({ agentIcons: { 'agent-1': 'data:image/png;base64,abc' } }); });
      await renderComponent({ icon: 'custom.png' });
      expect(screen.getByTestId('agent-icon-hero')).toHaveAttribute('src', 'data:image/png;base64,abc');
      expect(screen.getByTestId('sleeping-mascot')).toHaveAttribute('data-size', '48');
    });

    it('leads with the agent emoji when set', async () => {
      await renderComponent({ emoji: '\u{1F680}' });
      expect(screen.getByTestId('agent-icon-hero')).toHaveTextContent('\u{1F680}');
    });

    it('shows the provider glyph and model in the toolbar', async () => {
      await renderComponent({ orchestrator: 'copilot-cli', model: 'gpt-5' });
      expect(screen.getAllByRole('img', { name: 'GitHub Copilot' }).length).toBeGreaterThan(0);
      expect(screen.getAllByText('gpt-5').length).toBeGreaterThan(0);
    });

    it('shows "Session ended" for non-durable agent', async () => {
      await renderComponent({ kind: 'quick', status: 'sleeping' });
      expect(screen.getByText('Session ended')).toBeInTheDocument();
    });
  });

  describe('failed launch', () => {
    it('replaces the greeting with what went wrong', async () => {
      await renderComponent({ status: 'error', errorMessage: 'claude exited with code 1: Not logged in.' });
      expect(screen.getByTestId('sleeping-greeting')).toHaveTextContent("bold-falcon couldn't start");
      expect(screen.getByTestId('launch-error')).toHaveTextContent('claude exited with code 1: Not logged in.');
      expect(screen.getByTestId('state-word')).toHaveTextContent('Error');
    });

    it('falls back to a generic error for the provider', async () => {
      await renderComponent({ status: 'error', orchestrator: 'codex-cli' });
      expect(screen.getByTestId('launch-error')).toHaveTextContent('codex exited before it started.');
    });

    it('offers Retry and Change CLI on the runtime settings page', async () => {
      const openAgentSettings = vi.fn();
      await act(async () => { useAgentStore.setState({ openAgentSettings }); });
      await renderComponent({ status: 'error' });
      expect(screen.getByTestId('wake-button')).toHaveTextContent('Retry');
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Change CLI' })); });
      expect(openAgentSettings).toHaveBeenCalledWith('agent-1');
      expect(useAgentSettingsPages.getState().requestedPage).toEqual({ agentId: 'agent-1', page: 'runtime' });
    });

    it('retries with the newly saved CLI and reset model rather than the failed launch config', async () => {
      const saved = { id: 'agent-1', name: 'bold-falcon', orchestrator: 'codex-cli', model: 'default' };
      window.clubhouse.agent.listDurable = vi.fn().mockResolvedValue([saved]);
      await renderComponent({ status: 'error', orchestrator: 'claude-code', model: 'sonnet' });
      await waitForReady();
      await act(async () => { fireEvent.click(screen.getByTestId('wake-button')); });
      await waitFor(() => expect(mockSpawnDurableAgent).toHaveBeenCalledWith(
        'proj-1', '/projects/test', saved, false, undefined,
      ));
    });
  });

  // #3785: a provider whose failed chat start doesn't open the terminal by itself.
  describe('failed chat start with no implicit terminal (Antigravity)', () => {
    const agy = { status: 'error' as const, orchestrator: 'antigravity-cli', errorMessage: "Antigravity CLI chat didn't start: sign in" };
    const saved = { id: 'agent-1', name: 'bold-falcon', orchestrator: 'antigravity-cli' };

    beforeEach(() => {
      useChatDraftStore.setState({ drafts: {} });
      window.clubhouse.agent.listDurable = vi.fn().mockResolvedValue([saved]);
      window.clubhouse.agent.updateDurableConfig = vi.fn().mockResolvedValue(undefined);
    });

    it('shows the unsent message from the agent\'s chat draft, with Retry chat and Open in terminal', async () => {
      useChatDraftStore.getState().setDraft('agent-1', 'fix the build');
      await renderComponent(agy);
      expect(screen.getByTestId('wake-task-input')).toHaveValue('fix the build');
      expect(screen.getByTestId('wake-button')).toHaveTextContent('Retry chat');
      expect(screen.getByTestId('open-in-terminal-button')).toBeInTheDocument();
      expect(screen.getByTestId('copy-message-button')).toBeInTheDocument();
    });

    it('Retry chat starts with no first message and keeps the draft', async () => {
      useChatDraftStore.getState().setDraft('agent-1', 'fix the build');
      await renderComponent(agy);
      await waitForReady();
      await act(async () => { fireEvent.click(screen.getByTestId('wake-button')); });
      await waitFor(() => expect(mockSpawnDurableAgent).toHaveBeenCalledWith('proj-1', '/projects/test', saved, false, undefined));
      expect(useChatDraftStore.getState().drafts['agent-1']).toBe('fix the build');
    });

    it('typing edits the chat draft itself', async () => {
      await renderComponent(agy);
      await act(async () => { fireEvent.change(screen.getByTestId('wake-task-input'), { target: { value: 'new text' } }); });
      expect(useChatDraftStore.getState().drafts['agent-1']).toBe('new text');
    });

    it('Open in terminal saves the terminal runtime, then starts with no first message, keeping the draft', async () => {
      useChatDraftStore.getState().setDraft('agent-1', 'fix the build');
      await renderComponent(agy);
      await waitForReady();
      await act(async () => { fireEvent.click(screen.getByTestId('open-in-terminal-button')); });
      await waitFor(() => expect(mockSpawnDurableAgent).toHaveBeenCalledWith('proj-1', '/projects/test', saved, false, undefined));
      expect(window.clubhouse.agent.updateDurableConfig).toHaveBeenCalledWith('/projects/test', 'agent-1', { runtimeMode: 'terminal' });
      expect(vi.mocked(window.clubhouse.agent.updateDurableConfig).mock.invocationCallOrder[0]).toBeLessThan(mockSpawnDurableAgent.mock.invocationCallOrder[0]);
      expect(useChatDraftStore.getState().drafts['agent-1']).toBe('fix the build');
    });

    it('a second Open in terminal or Retry during the switch is ignored: one switch, one start', async () => {
      let release!: () => void;
      window.clubhouse.agent.updateDurableConfig = vi.fn(() => new Promise<void>((r) => { release = r; }));
      await renderComponent(agy);
      await waitForReady();
      await act(async () => { fireEvent.click(screen.getByTestId('open-in-terminal-button')); });
      await waitFor(() => expect(window.clubhouse.agent.updateDurableConfig).toHaveBeenCalledTimes(1));
      // Mid-switch: both are disabled, and a click that lands anyway does nothing.
      expect(screen.getByTestId('open-in-terminal-button')).toBeDisabled();
      await act(async () => { fireEvent.click(screen.getByTestId('open-in-terminal-button')); });
      await act(async () => { fireEvent.click(screen.getByTestId('wake-button')); });
      await act(async () => { fireEvent.keyDown(screen.getByTestId('wake-task-input'), { key: 'Enter', metaKey: true }); });
      release();
      await waitFor(() => expect(mockSpawnDurableAgent).toHaveBeenCalledTimes(1));
      await new Promise((r) => setTimeout(r, 20));
      expect(window.clubhouse.agent.updateDurableConfig).toHaveBeenCalledTimes(1);
      expect(mockSpawnDurableAgent).toHaveBeenCalledTimes(1);
    });

    it('two views of the same agent share one reservation: a Retry in the second during the first\'s switch is ignored', async () => {
      let release!: () => void;
      window.clubhouse.agent.updateDurableConfig = vi.fn(() => new Promise<void>((r) => { release = r; }));
      resetStores(agy);
      const agent = { ...baseAgent, ...agy };
      await renderSettled(<><SleepingAgent agent={agent} /><SleepingAgent agent={agent} /></>);
      await waitFor(() => expect(screen.getAllByTestId('wake-button')[1]).not.toBeDisabled());
      await act(async () => { fireEvent.click(screen.getAllByTestId('open-in-terminal-button')[0]); });
      await waitFor(() => expect(window.clubhouse.agent.updateDurableConfig).toHaveBeenCalledTimes(1));
      await act(async () => { fireEvent.click(screen.getAllByTestId('wake-button')[1]); });
      await act(async () => { fireEvent.click(screen.getAllByTestId('open-in-terminal-button')[1]); });
      release();
      await waitFor(() => expect(mockSpawnDurableAgent).toHaveBeenCalledTimes(1));
      await new Promise((r) => setTimeout(r, 20));
      expect(window.clubhouse.agent.updateDurableConfig).toHaveBeenCalledTimes(1);
      expect(mockSpawnDurableAgent).toHaveBeenCalledTimes(1);
    });

    it('a failed switch shows why and starts nothing', async () => {
      window.clubhouse.agent.updateDurableConfig = vi.fn().mockRejectedValue(new Error('disk full'));
      await renderComponent(agy);
      await waitForReady();
      await act(async () => { fireEvent.click(screen.getByTestId('open-in-terminal-button')); });
      await waitFor(() => expect(screen.getByText(/Couldn't switch bold-falcon to the terminal: disk full/)).toBeInTheDocument());
      expect(mockSpawnDurableAgent).not.toHaveBeenCalled();
    });

    it('copies the message only when asked', async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.assign(navigator, { clipboard: { writeText } });
      useChatDraftStore.getState().setDraft('agent-1', 'fix the build');
      await renderComponent(agy);
      await waitForReady();
      await act(async () => { fireEvent.click(screen.getByTestId('open-in-terminal-button')); });
      await waitFor(() => expect(mockSpawnDurableAgent).toHaveBeenCalled());
      expect(writeText).not.toHaveBeenCalled();
      await act(async () => { fireEvent.click(screen.getByTestId('copy-message-button')); });
      expect(writeText).toHaveBeenCalledWith('fix the build');
    });

    it('other providers keep Retry and no terminal button', async () => {
      await renderComponent({ status: 'error', orchestrator: 'copilot-cli' });
      expect(screen.getByTestId('wake-button')).toHaveTextContent(/^Retry$/);
      expect(screen.queryByTestId('open-in-terminal-button')).toBeNull();
    });
  });

  describe('last session', () => {
    it('shows the summary, branch and files touched', async () => {
      window.clubhouse.agent.listDurable = vi.fn().mockResolvedValue([{ id: 'agent-1', name: 'bold-falcon', lastSessionId: 'sess-1' }]);
      window.clubhouse.agent.getSessionSummary = vi.fn().mockResolvedValue({
        summary: 'Triaged the audit into issues.',
        filesModified: ['/wt/docs/a.md', '/wt/src/b.ts', '/wt/c.ts', '/wt/d.ts', '/wt/e.ts'],
        totalDurationMs: 41 * 60_000,
        totalCostUsd: 1.84,
        lastActiveAt: new Date(Date.now() - 3 * 3_600_000).toISOString(),
      });
      window.clubhouse.git.info = vi.fn().mockResolvedValue({ hasGit: true, ahead: 2, remote: 'origin', status: [] });
      await renderComponent({ branch: 'bold-falcon/standby', worktreePath: '/wt' });

      const section = await screen.findByTestId('last-session');
      expect(section).toHaveTextContent('Triaged the audit into issues.');
      expect(section).toHaveTextContent('3h ago · 41m · $1.84');
      expect(screen.getByTestId('last-session-branch')).toHaveTextContent('bold-falcon/standby');
      expect(screen.getByTestId('last-session-branch')).toHaveTextContent('2 commits ahead of origin');
      expect(screen.getByTestId('last-session-branch')).toHaveTextContent('nothing uncommitted');
      expect(screen.getAllByTestId('file-row')).toHaveLength(3);
      expect(section).toHaveTextContent('a.md');
      expect(section).toHaveTextContent('2 more files');
      expect(window.clubhouse.agent.getSessionSummary).toHaveBeenCalledWith('/projects/test', 'agent-1', 'sess-1', undefined);
      expect(screen.getByTestId('sleeping-toolbar')).toHaveTextContent('last active 3h ago');
    });

    it('says why the agent went to sleep, instead of when it was last active (#2104)', async () => {
      window.clubhouse.agent.listDurable = vi.fn().mockResolvedValue([{ id: 'agent-1', name: 'bold-falcon' }]);
      const at = new Date(Date.now() - 5 * 60_000).toISOString();
      await renderComponent({ lastSleep: { reason: 'idle', at, idleMinutes: 30 } });
      expect(screen.getByTestId('sleeping-toolbar')).toHaveTextContent('slept after 30 min idle, 5m ago');
    });

    it('names the agent that put it to sleep (#2104)', async () => {
      window.clubhouse.agent.listDurable = vi.fn().mockResolvedValue([{ id: 'agent-1', name: 'bold-falcon' }]);
      await renderComponent({ lastSleep: { reason: 'agent', at: new Date().toISOString(), by: 'Clubhouse-PM' } });
      expect(screen.getByTestId('sleeping-toolbar')).toHaveTextContent('put to sleep by Clubhouse-PM, just now');
    });

    it('renders the summary as markdown (#2092)', async () => {
      window.clubhouse.agent.listDurable = vi.fn().mockResolvedValue([{ id: 'agent-1', name: 'bold-falcon', lastSessionId: 'sess-1' }]);
      window.clubhouse.agent.getSessionSummary = vi.fn().mockResolvedValue({
        summary: '**Triaged** the audit in `docs/a.md`.',
        filesModified: [],
        totalDurationMs: 0,
        totalCostUsd: 0,
      });
      await renderComponent();
      const section = await screen.findByTestId('last-session');
      expect(section.querySelector('strong')).toHaveTextContent('Triaged');
      expect(section.querySelector('code')).toHaveTextContent('docs/a.md');
    });

    it('is omitted when there is no history and no branch', async () => {
      await renderComponent();
      await waitFor(() => expect(window.clubhouse.agent.listDurable).toHaveBeenCalled());
      expect(screen.queryByTestId('last-session')).toBeNull();
    });
  });

  describe('last session loading (#2277)', () => {
    const durableConfig = { id: 'agent-1', name: 'bold-falcon', lastSessionId: 'sess-1' };
    const pending = () => new Promise<never>(() => {});

    it('enables Wake and resumes before the summary or branch state arrive', async () => {
      window.clubhouse.agent.listDurable = vi.fn().mockResolvedValue([durableConfig]);
      window.clubhouse.agent.getSessionSummary = vi.fn().mockReturnValue(pending());
      window.clubhouse.git.info = vi.fn().mockReturnValue(pending());
      await renderComponent({ branch: 'bold-falcon/standby' });
      await waitForReady();
      expect(await screen.findByTestId('last-session-loading')).toBeInTheDocument();
      await act(async () => { fireEvent.click(screen.getByTestId('wake-button')); });
      await waitFor(() => {
        expect(mockSpawnDurableAgent).toHaveBeenCalledWith('proj-1', '/projects/test', durableConfig, true, undefined);
      });
    });

    it('offers resume in the wake menu while the summary loads', async () => {
      window.clubhouse.agent.listDurable = vi.fn().mockResolvedValue([durableConfig]);
      window.clubhouse.agent.getSessionSummary = vi.fn().mockReturnValue(pending());
      await renderComponent();
      await waitForReady();
      await act(async () => { fireEvent.click(screen.getByTestId('wake-dropdown-toggle')); });
      const menu = await screen.findByTestId('wake-dropdown-menu');
      expect(within(menu).getByText('Wake and resume last session').closest('button')).not.toBeDisabled();
    });

    it('a failed summary still resumes, and drops the loading line', async () => {
      window.clubhouse.agent.listDurable = vi.fn().mockResolvedValue([durableConfig]);
      window.clubhouse.agent.getSessionSummary = vi.fn().mockRejectedValue(new Error('boom'));
      await renderComponent();
      await waitForReady();
      await waitFor(() => expect(screen.queryByTestId('last-session-loading')).toBeNull());
      await act(async () => { fireEvent.click(screen.getByTestId('wake-button')); });
      await waitFor(() => {
        expect(mockSpawnDurableAgent).toHaveBeenCalledWith('proj-1', '/projects/test', durableConfig, true, undefined);
      });
    });

    it('shows the branch state before a slow summary', async () => {
      window.clubhouse.agent.listDurable = vi.fn().mockResolvedValue([durableConfig]);
      window.clubhouse.agent.getSessionSummary = vi.fn().mockReturnValue(pending());
      window.clubhouse.git.info = vi.fn().mockResolvedValue({ hasGit: true, ahead: 1, remote: 'origin', status: [] });
      await renderComponent({ branch: 'bold-falcon/standby' });
      await waitFor(() => expect(screen.getByTestId('last-session-branch')).toHaveTextContent('1 commit ahead of origin'));
      expect(screen.getByTestId('last-session-loading')).toBeInTheDocument();
    });

    it('logs per-stage timing at debug level without session content', async () => {
      window.clubhouse.agent.listDurable = vi.fn().mockResolvedValue([durableConfig]);
      window.clubhouse.agent.getSessionSummary = vi.fn().mockResolvedValue({
        summary: 'SECRET summary text', filesModified: ['/secret/file.ts'], totalDurationMs: 0, totalCostUsd: 0,
      });
      const calls = vi.mocked(rendererLog).mock.calls;
      await renderComponent({ orchestrator: 'copilot-cli' });
      await waitFor(() => expect(calls.some(([,, msg]) => msg === 'Last session timing')).toBe(true));
      const [ns, level,, opts] = calls.find(([,, msg]) => msg === 'Last session timing')!;
      expect(ns).toBe('core:agents');
      expect(level).toBe('debug');
      const meta = opts?.meta ?? {};
      expect(meta).toMatchObject({ provider: 'copilot-cli', hasSession: true, summaryFound: true });
      for (const k of ['configMs', 'summaryMs', 'gitMs', 'totalMs']) expect(typeof meta[k]).toBe('number');
      const logged = JSON.stringify(opts);
      expect(logged).not.toContain('SECRET');
      expect(logged).not.toContain('sess-1');
    });
  });

  describe('wake', () => {
    it('refuses corrupt storage through a strict read before wake can list or spawn (#3686)', async () => {
      window.clubhouse.agent.listDurable = vi.fn().mockResolvedValue([{ id: 'agent-1', name: 'older backup' }]);
      window.clubhouse.agent.getDurableConfig = vi.fn().mockRejectedValue(new Error('Cannot verify the saved execution policy'));
      await renderComponent();
      await waitForReady();
      const reads = vi.mocked(window.clubhouse.agent.listDurable).mock.calls.length;
      await act(async () => { fireEvent.click(screen.getByTestId('wake-button')); });
      expect(await screen.findByText(/Couldn’t wake|Couldn't wake/)).toHaveTextContent('Cannot verify');
      expect(window.clubhouse.agent.getDurableConfig).toHaveBeenCalledWith('/projects/test', 'agent-1', true);
      expect(window.clubhouse.agent.listDurable).toHaveBeenCalledTimes(reads);
      expect(mockSpawnDurableAgent).not.toHaveBeenCalled();
    });

    it('does not render the composer for quick agents', async () => {
      await renderComponent({ kind: 'quick', status: 'sleeping' });
      expect(screen.queryByTestId('wake-button')).toBeNull();
      expect(screen.queryByTestId('wake-composer')).toBeNull();
    });

    it('starts a fresh session when there is no session to resume', async () => {
      const durableConfig = { id: 'agent-1', name: 'bold-falcon' };
      window.clubhouse.agent.listDurable = vi.fn().mockResolvedValue([durableConfig]);
      await renderComponent();
      await waitForReady();
      await act(async () => { fireEvent.click(screen.getByTestId('wake-button')); });
      await waitFor(() => {
        expect(mockSpawnDurableAgent).toHaveBeenCalledWith('proj-1', '/projects/test', durableConfig, false, undefined);
      });
    });

    it('resumes the last session by default when there is one', async () => {
      const durableConfig = { id: 'agent-1', name: 'bold-falcon', lastSessionId: 'sess-1' };
      window.clubhouse.agent.listDurable = vi.fn().mockResolvedValue([durableConfig]);
      await renderComponent();
      await waitFor(() => expect(window.clubhouse.agent.getSessionSummary).toHaveBeenCalled());
      await act(async () => { fireEvent.click(screen.getByTestId('wake-button')); });
      await waitFor(() => {
        expect(mockSpawnDurableAgent).toHaveBeenCalledWith('proj-1', '/projects/test', durableConfig, true, undefined);
      });
    });

    it('wakes with the typed task as the first message (Cmd+Enter)', async () => {
      const durableConfig = { id: 'agent-1', name: 'bold-falcon' };
      window.clubhouse.agent.listDurable = vi.fn().mockResolvedValue([durableConfig]);
      await renderComponent();
      await waitForReady();
      const input = screen.getByTestId('wake-task-input');
      await act(async () => { fireEvent.change(input, { target: { value: '  Fix the flaky test  ' } }); });
      await act(async () => { fireEvent.keyDown(input, { key: 'Enter', metaKey: true }); });
      await waitFor(() => {
        expect(mockSpawnDurableAgent).toHaveBeenCalledWith('proj-1', '/projects/test', durableConfig, false, 'Fix the flaky test');
      });
    });

    it('plain Enter does not wake', async () => {
      await renderComponent();
      const readsAfterMount = vi.mocked(window.clubhouse.agent.listDurable).mock.calls.length;
      expect(readsAfterMount).toBeGreaterThan(0);
      await act(async () => { fireEvent.keyDown(screen.getByTestId('wake-task-input'), { key: 'Enter' }); });
      expect(window.clubhouse.agent.listDurable).toHaveBeenCalledTimes(readsAfterMount);
      expect(mockSpawnDurableAgent).not.toHaveBeenCalled();
    });

    it('does not spawn if config not found', async () => {
      window.clubhouse.agent.listDurable = vi.fn().mockResolvedValue([{ id: 'other-agent', name: 'other' }]);
      await renderComponent();
      await waitForReady();
      // The view reads the configs too (orchestration cards); the wake adds one read.
      const before = vi.mocked(window.clubhouse.agent.listDurable).mock.calls.length;
      await act(async () => { fireEvent.click(screen.getByTestId('wake-button')); });
      await waitFor(() => expect(window.clubhouse.agent.listDurable).toHaveBeenCalledTimes(before + 1));
      expect(mockSpawnDurableAgent).not.toHaveBeenCalled();
    });

    it('waits for the last session before Wake or Cmd+Enter can run', async () => {
      let resolve: (v: unknown) => void = () => {};
      window.clubhouse.agent.listDurable = vi.fn().mockReturnValueOnce(new Promise((r) => { resolve = r; })).mockResolvedValue([{ id: 'agent-1', lastSessionId: 's1' }]);
      await renderComponent();
      expect(screen.getByTestId('wake-button')).toBeDisabled();
      await act(async () => { fireEvent.keyDown(screen.getByTestId('wake-task-input'), { key: 'Enter', metaKey: true }); });
      expect(mockSpawnDurableAgent).not.toHaveBeenCalled();
      resolve([{ id: 'agent-1', lastSessionId: 's1' }]);
      await waitForReady();
    });

    it('shows an error when the agent config is missing', async () => {
      window.clubhouse.agent.listDurable = vi.fn().mockResolvedValue([]);
      await renderComponent();
      await waitForReady();
      await act(async () => { fireEvent.click(screen.getByTestId('wake-button')); });
      expect(await screen.findByTestId('wake-error')).toHaveTextContent("Couldn't find bold-falcon's settings");
    });

    it('shows an error when listDurable throws, and keeps the typed task', async () => {
      window.clubhouse.agent.listDurable = vi.fn().mockResolvedValueOnce([]).mockRejectedValue(new Error('disk on fire'));
      await renderComponent();
      await waitForReady();
      await act(async () => { fireEvent.change(screen.getByTestId('wake-task-input'), { target: { value: 'Ship it' } }); });
      await act(async () => { fireEvent.click(screen.getByTestId('wake-button')); });
      expect(await screen.findByTestId('wake-error')).toHaveTextContent("Couldn't wake bold-falcon: disk on fire");
      expect(screen.getByTestId('wake-task-input')).toHaveValue('Ship it');
    });

    it('keeps the typed task when the spawn fails', async () => {
      window.clubhouse.agent.listDurable = vi.fn().mockResolvedValue([{ id: 'agent-1', name: 'bold-falcon' }]);
      mockSpawnDurableAgent.mockRejectedValue(new Error('not logged in'));
      await renderComponent();
      await waitForReady();
      await act(async () => { fireEvent.change(screen.getByTestId('wake-task-input'), { target: { value: 'Ship it' } }); });
      await act(async () => { fireEvent.click(screen.getByTestId('wake-button')); });
      expect(await screen.findByTestId('wake-error')).toBeInTheDocument();
      expect(screen.getByTestId('wake-task-input')).toHaveValue('Ship it');
    });

    it('clears the typed task after a successful wake', async () => {
      window.clubhouse.agent.listDurable = vi.fn().mockResolvedValue([{ id: 'agent-1', name: 'bold-falcon' }]);
      await renderComponent();
      await waitForReady();
      await act(async () => { fireEvent.change(screen.getByTestId('wake-task-input'), { target: { value: 'Ship it' } }); });
      await act(async () => { fireEvent.click(screen.getByTestId('wake-button')); });
      await waitFor(() => expect(screen.getByTestId('wake-task-input')).toHaveValue(''));
    });

    describe('remote agents', () => {
      const remoteId = 'remote||sat-1||agent-9';
      beforeEach(() => {
        useAnnexClientStore.setState({ satellites: [] });
        window.clubhouse.annexClient.runtimeInfo = vi.fn().mockResolvedValue({ version: 1, agentId: 'agent-9', running: false, chat: false, chatAvailable: true, switchAvailable: true, runtime: 'terminal', nextRuntime: 'chat', sessionId: null });
        vi.mocked(isRemoteAgentId).mockImplementation((id: string) => id === remoteId);
        vi.mocked(parseNamespacedId).mockImplementation((id) => id.startsWith('remote||') ? { satelliteId: id.split('||')[1], agentId: id.split('||')[2] } : null);
      });
      afterEach(() => {
        cleanup();
        vi.mocked(isRemoteAgentId).mockImplementation(() => false);
      });

      it.each(['chat', 'terminal'] as const)('shows the host next wake %s independently of cached runtime and local feature flags', async (nextRuntime) => {
        window.clubhouse.app.getExperimentalSettings = vi.fn().mockResolvedValue({ chat: false });
        window.clubhouse.annexClient.runtimeInfo = vi.fn().mockResolvedValue({ version: 1, agentId: 'agent-9', running: false, chat: false, chatAvailable: true, switchAvailable: true, runtime: 'terminal', nextRuntime, sessionId: null });
        await renderComponent({ id: remoteId, projectId: 'remote||sat-1||proj-1', executionMode: nextRuntime === 'chat' ? 'pty' : 'chat' });
        await waitFor(() => expect(screen.getByTestId('remote-wake-runtime')).toHaveTextContent(`: ${nextRuntime === 'chat' ? 'Chat' : 'CLI'}.`));
        expect(window.clubhouse.annexClient.runtimeInfo).toHaveBeenCalledWith('sat-1', 'agent-9');
        expect(window.clubhouse.agent.getDurableConfig).not.toHaveBeenCalled();
      });

      it('reports unknown runtime for a malformed host version instead of trusting its nextRuntime', async () => {
        window.clubhouse.annexClient.runtimeInfo = vi.fn().mockResolvedValue({ version: 2, agentId: 'agent-9', running: false, chat: false, chatAvailable: true, switchAvailable: true, runtime: 'terminal', nextRuntime: 'chat', sessionId: null });
        await renderComponent({ id: remoteId, projectId: 'remote||sat-1||proj-1' });
        expect(await screen.findByText('Next wake view is unknown. The host could not confirm its runtime setting.')).toBeInTheDocument();
      });

      it('refreshes and rejects a stale runtime read when host generation changes without an intervening rendered disconnect', async () => {
        await act(async () => { useAnnexClientStore.setState({ satellites: [{ id: 'sat-1', alias: 'Studio', state: 'connected', connectionGeneration: 1, snapshotReceipt: 'first' }] as never }); });
        let oldRead!: (value: unknown) => void;
        window.clubhouse.annexClient.runtimeInfo = vi.fn().mockImplementationOnce(() => new Promise((resolve) => { oldRead = resolve; }))
          .mockResolvedValue({ version: 1, agentId: 'agent-9', running: false, chat: false, chatAvailable: true, switchAvailable: true, runtime: 'terminal', nextRuntime: 'terminal', sessionId: null });
        await renderComponent({ id: remoteId, projectId: 'remote||sat-1||proj-1' });
        await waitFor(() => expect(window.clubhouse.annexClient.runtimeInfo).toHaveBeenCalledOnce());
        act(() => useAnnexClientStore.setState({ satellites: [{ id: 'sat-1', alias: 'Studio', state: 'connected', connectionGeneration: 2, snapshotReceipt: 'second' }] as never }));
        await waitFor(() => expect(screen.getByTestId('remote-wake-runtime')).toHaveTextContent('Next wake on Studio: CLI.'));
        await act(async () => oldRead({ version: 1, agentId: 'agent-9', running: false, chat: false, chatAvailable: true, switchAvailable: true, runtime: 'terminal', nextRuntime: 'chat', sessionId: null }));
        expect(screen.getByTestId('remote-wake-runtime')).toHaveTextContent('Next wake on Studio: CLI.');
        expect(window.clubhouse.annexClient.runtimeInfo).toHaveBeenCalledTimes(2);
      });

      it('does not refetch for snapshot object churn and keeps the last view during a same-connection refresh', async () => {
        const connection = { id: 'sat-1', alias: 'Studio', state: 'connected', connectionGeneration: 1, snapshotReceipt: 'first', snapshot: {} };
        await act(async () => { useAnnexClientStore.setState({ satellites: [connection] as never }); });
        await renderComponent({ id: remoteId, projectId: 'remote||sat-1||proj-1' });
        await waitFor(() => expect(screen.getByTestId('remote-wake-runtime')).toHaveTextContent('Next wake on Studio: Chat.'));
        await act(async () => useAnnexClientStore.setState({ satellites: [{ ...connection, snapshot: { unrelated: true } }] as never }));
        expect(window.clubhouse.annexClient.runtimeInfo).toHaveBeenCalledOnce();
        let finish!: (value: unknown) => void;
        window.clubhouse.annexClient.runtimeInfo = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
        act(() => useAnnexClientStore.setState({ satellites: [{ ...connection, snapshotReceipt: 'second' }] as never }));
        await waitFor(() => expect(window.clubhouse.annexClient.runtimeInfo).toHaveBeenCalledOnce());
        expect(screen.getByTestId('remote-wake-runtime')).toHaveTextContent('Next wake on Studio: Chat.');
        expect(screen.queryByText('Checking the host next wake view...')).not.toBeInTheDocument();
        await act(async () => finish({ version: 1, agentId: 'agent-9', running: false, chat: false, chatAvailable: true, switchAvailable: true, runtime: 'terminal', nextRuntime: 'terminal', sessionId: null }));
        expect(screen.getByTestId('remote-wake-runtime')).toHaveTextContent('Next wake on Studio: CLI.');
        let nextConnection!: (value: unknown) => void;
        window.clubhouse.annexClient.runtimeInfo = vi.fn(() => new Promise((resolve) => { nextConnection = resolve; }));
        act(() => useAnnexClientStore.setState({ satellites: [{ ...connection, connectionGeneration: 2, snapshotReceipt: 'third' }] as never }));
        expect(screen.getByTestId('remote-wake-runtime')).toHaveTextContent('Checking the host next wake view...');
        await waitFor(() => expect(window.clubhouse.annexClient.runtimeInfo).toHaveBeenCalledOnce());
        await act(async () => nextConnection({ version: 1, agentId: 'agent-9', running: false, chat: false, chatAvailable: true, switchAvailable: true, runtime: 'terminal', nextRuntime: 'chat', sessionId: null }));
        expect(screen.getByTestId('remote-wake-runtime')).toHaveTextContent('Next wake on Studio: Chat.');
      });

      it('reports unknown next wake view when an older or unreachable host cannot confirm it', async () => {
        window.clubhouse.annexClient.runtimeInfo = vi.fn().mockRejectedValue(new Error('HTTP 404'));
        await renderComponent({ id: remoteId, projectId: 'remote||sat-1||proj-1', executionMode: 'chat' });
        expect(await screen.findByText('Next wake view is unknown. The host could not confirm its runtime setting.')).toBeInTheDocument();
        expect(screen.getByTestId('remote-wake-runtime')).not.toHaveTextContent(': Chat.');
        expect(window.clubhouse.agent.getDurableConfig).not.toHaveBeenCalled();
      });

      it('offers the host session picker and sends the selected session plus draft only to that host', async () => {
        window.clubhouse.annexClient.sessionResume = vi.fn().mockResolvedValue({ version: 1, agentId: 'agent-9', sessionId: 'chosen', resumed: true, started: true });
        await renderComponent({ id: remoteId, projectId: 'remote||sat-1||proj-1' });
        await act(async () => { fireEvent.change(screen.getByTestId('wake-task-input'), { target: { value: 'Continue this task' } }); });
        await act(async () => { fireEvent.click(screen.getByTestId('sessions-button')); });
        expect(picker.props?.remoteTarget).toEqual({ satelliteId: 'sat-1', agentId: 'agent-9', projectId: 'proj-1' });
        await act(async () => { await picker.props!.onResume('chosen'); });
        expect(window.clubhouse.annexClient.sessionResume).toHaveBeenCalledWith('sat-1', 'agent-9', 'chosen', 'Continue this task');
        expect(screen.getByTestId('wake-task-input')).toHaveValue('');
        expect(mockSpawnDurableAgent).not.toHaveBeenCalled();
        expect(window.clubhouse.agent.getDurableConfig).not.toHaveBeenCalled();
      });

      it('reports the host-confirmed fresh start for a blocked selected session', async () => {
        await act(async () => { useToastStore.setState({ toasts: [] }); });
        window.clubhouse.annexClient.sessionResume = vi.fn().mockResolvedValue({ version: 1, agentId: 'agent-9', sessionId: null, resumed: false, started: true });
        await renderComponent({ id: remoteId, projectId: 'remote||sat-1||proj-1' });
        await act(async () => { fireEvent.click(screen.getByTestId('sessions-button')); });
        await act(async () => { await picker.props!.onResume('blocked'); });
        expect(useToastStore.getState().toasts.at(-1)?.message).toContain('host started a fresh session');
      });

      it('retains the picker and draft when the host refuses a selected session', async () => {
        window.clubhouse.annexClient.sessionResume = vi.fn().mockRejectedValue(new Error('Host refused selected session'));
        await renderComponent({ id: remoteId, projectId: 'remote||sat-1||proj-1' });
        await act(async () => { fireEvent.change(screen.getByTestId('wake-task-input'), { target: { value: 'Keep this task' } }); });
        await act(async () => { fireEvent.click(screen.getByTestId('sessions-button')); });
        await act(async () => { await expect(picker.props!.onResume('chosen')).rejects.toThrow('Host refused selected session'); });
        expect(screen.getByTestId('session-picker-dialog')).toBeInTheDocument();
        expect(screen.getByTestId('wake-task-input')).toHaveValue('Keep this task');
        expect(window.clubhouse.agent.getDurableConfig).not.toHaveBeenCalled();
      });

      it('wakes once on a double click, with the task', async () => {
        let resolve: () => void = () => {};
        window.clubhouse.annexClient.agentWake = vi.fn(() => new Promise<void>((r) => { resolve = r; }));
        await renderComponent({ id: remoteId, projectId: 'remote||sat-1||proj-1', hasSession: true });
        await act(async () => { fireEvent.change(screen.getByTestId('wake-task-input'), { target: { value: 'Go' } }); });
        await act(async () => { fireEvent.click(screen.getByTestId('wake-button')); });
        await act(async () => { fireEvent.click(screen.getByTestId('wake-button')); });
        resolve();
        await waitFor(() => expect(screen.getByTestId('wake-task-input')).toHaveValue(''));
        expect(window.clubhouse.annexClient.agentWake).toHaveBeenCalledTimes(1);
        expect(window.clubhouse.annexClient.agentWake).toHaveBeenCalledWith('sat-1', 'agent-9', { resume: true, mission: 'Go' });
      });

      it.each(['new text', 'edit away and back'])('retains a newer unsent draft after remote wake succeeds: %s', async (edit) => {
        let resolve!: () => void;
        window.clubhouse.annexClient.agentWake = vi.fn(() => new Promise<void>((done) => { resolve = done; }));
        await renderComponent({ id: remoteId, projectId: 'remote||sat-1||proj-1' });
        const input = screen.getByTestId('wake-task-input');
        await act(async () => { fireEvent.change(input, { target: { value: 'Original task' } }); });
        await act(async () => { fireEvent.click(screen.getByTestId('wake-button')); });
        await act(async () => { fireEvent.change(input, { target: { value: 'New unsent task' } }); });
        if (edit === 'edit away and back') await act(async () => { fireEvent.change(input, { target: { value: 'Original task' } }); });
        await act(async () => resolve());
        expect(input).toHaveValue(edit === 'new text' ? 'New unsent task' : 'Original task');
        expect(window.clubhouse.annexClient.agentWake).toHaveBeenCalledExactlyOnceWith('sat-1', 'agent-9', { resume: false, mission: 'Original task' });
      });

      it('retains a newer unsent draft after remote wake refuses', async () => {
        let reject!: (error: Error) => void;
        window.clubhouse.annexClient.agentWake = vi.fn(() => new Promise<void>((_done, fail) => { reject = fail; }));
        await renderComponent({ id: remoteId, projectId: 'remote||sat-1||proj-1' });
        const input = screen.getByTestId('wake-task-input');
        await act(async () => { fireEvent.change(input, { target: { value: 'Original task' } }); });
        await act(async () => { fireEvent.click(screen.getByTestId('wake-button')); });
        await act(async () => { fireEvent.change(input, { target: { value: 'New unsent task' } }); });
        await act(async () => reject(new Error('Host refused')));
        expect(input).toHaveValue('New unsent task');
        expect(screen.getByTestId('wake-error')).toHaveTextContent('Host refused');
        expect(window.clubhouse.annexClient.agentWake).toHaveBeenCalledTimes(1);
      });

      it('starts fresh on a satellite that has no session, or does not say (#2028)', async () => {
        window.clubhouse.annexClient.agentWake = vi.fn().mockResolvedValue(undefined);
        await renderComponent({ id: remoteId, projectId: 'remote||sat-1||proj-1', hasSession: false });
        await act(async () => { fireEvent.click(screen.getByTestId('wake-button')); });
        await waitFor(() => expect(window.clubhouse.annexClient.agentWake).toHaveBeenCalledWith('sat-1', 'agent-9', expect.objectContaining({ resume: false })));
        cleanup();
        vi.mocked(window.clubhouse.annexClient.agentWake).mockClear();
        await renderComponent({ id: remoteId, projectId: 'remote||sat-1||proj-1' });
        await act(async () => { fireEvent.click(screen.getByTestId('wake-button')); });
        await waitFor(() => expect(window.clubhouse.annexClient.agentWake).toHaveBeenCalledWith('sat-1', 'agent-9', expect.objectContaining({ resume: false })));
      });

      it('keeps the task and shows an error when the remote wake fails', async () => {
        window.clubhouse.annexClient.agentWake = vi.fn().mockRejectedValue(new Error('satellite offline'));
        await renderComponent({ id: remoteId, projectId: 'remote||sat-1||proj-1' });
        await act(async () => { fireEvent.change(screen.getByTestId('wake-task-input'), { target: { value: 'Go' } }); });
        await act(async () => { fireEvent.click(screen.getByTestId('wake-button')); });
        expect(await screen.findByTestId('wake-error')).toHaveTextContent('satellite offline');
        expect(screen.getByTestId('wake-task-input')).toHaveValue('Go');
      });
    });

    it('does not spawn if project not found', async () => {
      await act(async () => { useProjectStore.setState({ projects: [] }); });
      const agent = { ...baseAgent, kind: 'durable' as const, status: 'sleeping' as const };
      await renderSettled(<SleepingAgent agent={agent} />);
      await act(async () => { fireEvent.click(screen.getByTestId('wake-button')); });
      await new Promise((r) => setTimeout(r, 50));
      expect(window.clubhouse.agent.listDurable).not.toHaveBeenCalled();
    });
  });

  describe('wake menu', () => {
    it('opens from the split toggle and closes on Escape', async () => {
      await renderComponent();
      expect(screen.queryByTestId('wake-dropdown-menu')).toBeNull();
      await act(async () => { fireEvent.click(screen.getByTestId('wake-dropdown-toggle')); });
      expect(screen.getByRole('menu', { name: 'Wake options' })).toBeInTheDocument();
      await act(async () => { fireEvent.keyDown(document, { key: 'Escape' }); });
      expect(screen.queryByTestId('wake-dropdown-menu')).toBeNull();
    });

    it('disables resume when there is no last session', async () => {
      await renderComponent();
      await act(async () => { fireEvent.click(screen.getByTestId('wake-dropdown-toggle')); });
      expect(screen.getByTestId('wake-dropdown-menu-resume')).toHaveAttribute('aria-disabled', 'true');
    });

    it('wakes with a fresh session even when one could resume', async () => {
      const durableConfig = { id: 'agent-1', name: 'bold-falcon', lastSessionId: 'sess-1' };
      window.clubhouse.agent.listDurable = vi.fn().mockResolvedValue([durableConfig]);
      await renderComponent();
      await waitForReady();
      await act(async () => { fireEvent.click(screen.getByTestId('wake-dropdown-toggle')); });
      await act(async () => { fireEvent.click(screen.getByTestId('wake-dropdown-menu-fresh')); });
      await waitFor(() => {
        expect(mockSpawnDurableAgent).toHaveBeenCalledWith('proj-1', '/projects/test', durableConfig, false, undefined);
      });
    });

    it('opens the session picker and resumes the chosen session', async () => {
      const durableConfig = { id: 'agent-1', name: 'bold-falcon' };
      window.clubhouse.agent.listDurable = vi.fn().mockResolvedValue([durableConfig]);
      await renderComponent();
      await act(async () => { fireEvent.click(screen.getByTestId('wake-dropdown-toggle')); });
      await act(async () => { fireEvent.click(screen.getByTestId('wake-dropdown-menu-browse')); });
      await act(async () => { fireEvent.click(screen.getByTestId('mock-resume')); });
      await waitFor(() => {
        expect(mockSpawnDurableAgent).toHaveBeenCalledWith(
          'proj-1', '/projects/test', { ...durableConfig, lastSessionId: 'test-session-123' }, true, undefined,
        );
      });
    });

    it('the toolbar Sessions button opens the session picker', async () => {
      await renderComponent();
      await act(async () => { fireEvent.click(screen.getByTestId('sessions-button')); });
      expect(screen.getByTestId('session-picker-dialog')).toBeInTheDocument();
      await act(async () => { fireEvent.click(screen.getByTestId('mock-close')); });
      expect(screen.queryByTestId('session-picker-dialog')).toBeNull();
    });
  });

  describe('session name prompt', () => {
    it('shows session name prompt when sessionNamePromptFor matches agent', async () => {
      await act(async () => { useAgentStore.setState({ sessionNamePromptFor: 'agent-1', setSessionNamePrompt: vi.fn() }); });
      await renderComponent();
      expect(screen.getByTestId('session-name-prompt-dialog')).toBeInTheDocument();
    });

    it('does not show session name prompt when sessionNamePromptFor does not match', async () => {
      await act(async () => { useAgentStore.setState({ sessionNamePromptFor: 'other-agent', setSessionNamePrompt: vi.fn() }); });
      await renderComponent();
      expect(screen.queryByTestId('session-name-prompt-dialog')).toBeNull();
    });

    it('clears prompt when done', async () => {
      const mockSetSessionNamePrompt = vi.fn();
      await act(async () => { useAgentStore.setState({ sessionNamePromptFor: 'agent-1', setSessionNamePrompt: mockSetSessionNamePrompt }); });
      await renderComponent();
      await act(async () => { fireEvent.click(screen.getByTestId('mock-prompt-done')); });
      expect(mockSetSessionNamePrompt).toHaveBeenCalledWith(null);
    });
  });
});

describe('SleepingAgent details (#2281)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.clubhouse.agent.listDurable = vi.fn().mockResolvedValue([{ id: 'agent-1', lastSessionId: 's1' }]);
    window.clubhouse.agent.getSessionSummary = vi.fn().mockResolvedValue({ summary: 'Did things', filesModified: [], totalDurationMs: 600_000, totalCostUsd: 2.5 });
    window.clubhouse.git.info = vi.fn().mockResolvedValue(undefined);
    useAgentStore.setState({ agentIcons: {}, sessionNamePromptFor: null });
    useAgentDetailsStore.setState({ open: false, settingsOpen: false, focus: null });
  });

  afterEach(() => {

    cleanup(); useAgentDetailsStore.setState({ open: false }); });

  it('has the details toggle in the main pane, sharing the open state with running agents', async () => {
    resetStores();
    await renderSettled(<SleepingAgent agent={baseAgent} details />);
    expect(screen.queryByTestId('agent-details')).not.toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByTestId('agent-details-toggle')); });
    expect(useAgentDetailsStore.getState().open).toBe(true);
    expect(await screen.findByTestId('agent-details')).toBeInTheDocument();
    expect(screen.getByTestId('details-card-settings')).toBeInTheDocument();
  });

  it('opens with the column already showing when it was open for a running agent', async () => {
    resetStores();
    await act(async () => { useAgentDetailsStore.setState({ open: true }); });
    await renderSettled(<SleepingAgent agent={baseAgent} details />);
    expect(screen.getByTestId('agent-details')).toBeInTheDocument();
    expect(screen.getByTestId('agent-details-toggle')).toHaveAttribute('aria-pressed', 'true');
  });

  it('has no toggle or column outside the main pane (popouts)', async () => {
    resetStores();
    await act(async () => { useAgentDetailsStore.setState({ open: true }); });
    await renderSettled(<SleepingAgent agent={baseAgent} />);
    expect(screen.queryByTestId('agent-details-toggle')).not.toBeInTheDocument();
    expect(screen.queryByTestId('agent-details')).not.toBeInTheDocument();
  });

  it('is interactive before the last session loads, which fills the Session card later', async () => {
    let resolveSummary!: (v: unknown) => void;
    window.clubhouse.agent.getSessionSummary = vi.fn(() => new Promise((r) => { resolveSummary = r; })) as never;
    resetStores();
    await act(async () => { useAgentDetailsStore.setState({ open: true }); });
    await renderSettled(<SleepingAgent agent={baseAgent} details />);
    // The column and wake don't wait on the summary.
    expect(screen.getByTestId('agent-details')).toBeInTheDocument();
    await waitForReady();
    expect(screen.getByTestId('details-card-session')).not.toHaveTextContent('$');
    resolveSummary({ summary: 'Did things', filesModified: [], totalDurationMs: 600_000, totalCostUsd: 2.5 });
    await waitFor(() => expect(screen.getByTestId('details-card-session-summary')).toHaveTextContent('$2.50'));
  });

  it('wakes with the settings changed in the details column', async () => {
    const config: Record<string, unknown> = { id: 'agent-1', name: 'bold-falcon', lastSessionId: 's1' };
    window.clubhouse.agent.listDurable = vi.fn(async () => [{ ...config }]) as never;
    window.clubhouse.agent.getDurableConfig = vi.fn(async () => ({ ...config })) as never;
    window.clubhouse.agent.updateDurableConfig = vi.fn(async (_p: string, _id: string, u: Record<string, unknown>) => { Object.assign(config, u); }) as never;
    window.clubhouse.agent.getModelOptions = vi.fn(async () => [{ id: 'default', label: 'Default' }, { id: 'opus', label: 'Opus' }]) as never;
    resetStores({ orchestrator: 'claude-code' });
    await act(async () => { useAgentDetailsStore.setState({ open: true, settingsOpen: true }); });
    await renderSettled(<SleepingAgent agent={{ ...baseAgent, orchestrator: 'claude-code' }} details />);
    const card = within(screen.getByTestId('details-card-settings'));
    const model = await card.findByRole('combobox', { name: 'Model' }) as HTMLSelectElement;
    await waitFor(() => expect(model).not.toBeDisabled());
    await act(async () => { fireEvent.change(model, { target: { value: 'opus' } }); });
    await act(async () => { fireEvent.change(card.getByRole('combobox', { name: 'Access' }), { target: { value: 'full_access' } }); });
    await waitFor(() => expect(config).toMatchObject({ model: 'opus', access: 'full_access' }));
    await waitForReady();
    await act(async () => { fireEvent.click(screen.getByTestId('wake-button')); });
    await waitFor(() => expect(mockSpawnDurableAgent).toHaveBeenCalled());
    expect(mockSpawnDurableAgent.mock.calls[0][2]).toMatchObject({ model: 'opus', access: 'full_access' });
  });

});


describe('SleepingAgent for the Dispatcher (#3184)', () => {
  const dispatcher: Agent = { id: 'disp', projectId: DISPATCHER_PROJECT_ID, name: 'Navi', kind: 'durable', status: 'sleeping', color: 'indigo', branch: 'navi/standby' };

  beforeEach(() => {
    vi.clearAllMocks();
    window.clubhouse.agent.listDurable = vi.fn().mockResolvedValue([]);
    window.clubhouse.agent.getSessionSummary = vi.fn().mockResolvedValue(null);
    window.clubhouse.git.info = vi.fn().mockResolvedValue(undefined);
    useAgentStore.setState({ agents: { disp: dispatcher }, agentIcons: {}, sessionNamePromptFor: null });
    useDispatcherStore.setState({ project: { id: DISPATCHER_PROJECT_ID, name: 'Dispatcher', path: '/dispatcher' } } as never);
  });
  afterEach(() => {
    cleanup();
    useDispatcherStore.setState({ project: null } as never);
  });

  it.each(['claude-code', 'codex-cli', 'copilot-cli'])('starts %s only after the first explicit Dispatcher send', async (provider) => {
    const driver = { start: vi.fn(async () => {}), resume: vi.fn(), listModels: vi.fn() };
    mockSpawnDurableAgent.mockImplementationOnce(async () => driver.start());
    await act(async () => { useAgentStore.setState({ spawnDurableAgent: mockSpawnDurableAgent }); });
    window.clubhouse.agent.listDurable = vi.fn().mockResolvedValue([{ id: 'disp', lastSessionId: 'native-saved' }]);
    window.clubhouse.agent.getDurableConfig = vi.fn().mockResolvedValue({ id: 'disp', orchestrator: provider, lastSessionId: 'native-saved' });
    const view = await renderSettled(<SleepingAgent agent={{ ...dispatcher, orchestrator: provider }} />);
    await waitForReady();
    expect(driver.start).not.toHaveBeenCalled();
    expect(driver.resume).not.toHaveBeenCalled();
    expect(driver.listModels).not.toHaveBeenCalled();
    await act(async () => { fireEvent.change(screen.getByTestId('wake-task-input'), { target: { value: 'Review the build' } }); });
    await act(async () => { fireEvent.click(screen.getByTestId('wake-button')); });
    await waitFor(() => expect(driver.start).toHaveBeenCalledTimes(1));
    expect(mockSpawnDurableAgent).toHaveBeenLastCalledWith(DISPATCHER_PROJECT_ID, '/dispatcher', expect.objectContaining({ lastSessionId: 'native-saved', orchestrator: provider }), true, 'Review the build');
    view.unmount();
  });

  it('has its own wake page: its avatar, its own words, and no provider mascot', async () => {
    await renderSettled(<SleepingAgent agent={{ ...dispatcher, emoji: '🧭' }} details />);
    expect(screen.getByTestId('dispatcher-wake-avatar')).toBeInTheDocument();
    // Neither the hero mascot nor the small one pinned above the composer, which overlapped the subtitle.
    expect(screen.queryByTestId('sleeping-mascot')).toBeNull();
    expect(screen.queryByTestId('agent-icon-hero')).toBeNull();
    expect(screen.getByTestId('sleeping-greeting')).toHaveTextContent('Navi is asleep');
    expect(screen.getByText('Ask Navi something to wake it, or press Wake to carry on where you left off.')).toBeInTheDocument();
    expect(screen.getByTestId('wake-task-input')).toHaveAttribute('placeholder', 'Ask Navi something');
    expect(screen.getByTestId('wake-composer').className).toContain('mt-[22px]');
  });

  it('leaves an agent\'s branch and files out of its last session', async () => {
    window.clubhouse.agent.listDurable = vi.fn().mockResolvedValue([{ id: 'disp', name: 'Navi', lastSessionId: 's1' }]);
    window.clubhouse.agent.getSessionSummary = vi.fn().mockResolvedValue({ summary: 'Sorted the review queue.', filesModified: ['/dispatcher/notes.md'] });
    await renderSettled(<SleepingAgent agent={dispatcher} />);
    expect(await screen.findByText('Sorted the review queue.')).toBeInTheDocument();
    expect(screen.queryByTestId('last-session-branch')).toBeNull();
    expect(screen.queryByText('notes.md')).toBeNull();
  });
});

// Settle bridge reads triggered by mount before asserting on the resulting UI.
async function renderSettled(...args: Parameters<typeof render>) {
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(...args); });
  return view;
}
