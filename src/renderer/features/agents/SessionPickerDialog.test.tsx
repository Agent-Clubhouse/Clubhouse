import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SessionPickerDialog } from './SessionPickerDialog';
import { DISPATCHER_OFF } from '../../../shared/dispatcher-types';
import { useDispatcherStore } from '../dispatcher/dispatcherStore';

const mockSessions = [
  { sessionId: 'aaa-bbb-ccc-111', startedAt: '2024-06-15T10:00:00Z', lastActiveAt: '2024-06-15T12:00:00Z', friendlyName: 'Feature Work' },
  { sessionId: 'ddd-eee-fff-222', startedAt: '2024-06-14T08:00:00Z', lastActiveAt: '2024-06-14T09:00:00Z' },
  { sessionId: 'ggg-hhh-iii-333', startedAt: '2024-06-10T08:00:00Z', lastActiveAt: '2024-06-10T09:00:00Z', friendlyName: 'Bug Fix' },
];

describe('SessionPickerDialog', () => {
  const onResume = vi.fn();
  const onClose = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    useDispatcherStore.getState().setState(DISPATCHER_OFF);
    window.clubhouse.agent.listSessions = vi.fn().mockResolvedValue(mockSessions);
    window.clubhouse.agent.updateSessionName = vi.fn().mockResolvedValue(undefined);
  });

  function renderDialog() {
    return render(
      <SessionPickerDialog
        agentId="agent-1"
        projectPath="/projects/test"
        orchestrator="claude-code"
        onResume={onResume}
        onClose={onClose}
      />
    );
  }

  it('renders dialog', async () => {
    renderDialog();
    await waitFor(() => {
      expect(screen.getByTestId('session-picker-dialog')).toBeInTheDocument();
    });
  });

  it('shows loading state initially', () => {
    renderDialog();
    expect(screen.getByText('Loading sessions...')).toBeInTheDocument();
  });

  it('loads and displays sessions', async () => {
    renderDialog();
    await waitFor(() => {
      expect(screen.getByText('Feature Work')).toBeInTheDocument();
    });
    // Session without name shows truncated ID
    expect(screen.getByText(/Session ddd-eee-/)).toBeInTheDocument();
    expect(screen.getByText('Bug Fix')).toBeInTheDocument();
  });

  it.each(['copilot-cli', 'codex-cli', 'claude-code'])('projects fixed controller titles for %s without renaming sessions or changing resume IDs', async (orchestrator) => {
    useDispatcherStore.getState().setState({
      ...DISPATCHER_OFF, agentId: 'work', chatAgentId: 'chat',
      config: { id: 'work', name: 'Rosie', color: 'indigo', createdAt: 'then' },
    });
    const { rerender } = render(<SessionPickerDialog agentId="work" projectPath="/dispatcher" orchestrator={orchestrator} onResume={onResume} onClose={onClose} />);
    expect(await screen.findAllByText('Dispatcher controller')).toHaveLength(3);
    expect(screen.queryByText('Feature Work')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('resume-session-0'));
    expect(onResume).toHaveBeenCalledWith('aaa-bbb-ccc-111');
    expect(window.clubhouse.agent.listSessions).toHaveBeenCalledWith('/dispatcher', 'work', orchestrator);
    expect(window.clubhouse.agent.updateSessionName).not.toHaveBeenCalled();
    expect(mockSessions[0].friendlyName).toBe('Feature Work');
    rerender(<SessionPickerDialog agentId="chat" projectPath="/dispatcher-chat" orchestrator={orchestrator} onResume={onResume} onClose={onClose} />);
    expect(await screen.findByText('Feature Work')).toBeInTheDocument();
    expect(screen.queryByText('Dispatcher controller')).not.toBeInTheDocument();
  });

  it('shows latest badge on first session', async () => {
    renderDialog();
    await waitFor(() => {
      expect(screen.getByText('latest')).toBeInTheDocument();
    });
  });

  it('calls listSessions with correct params', async () => {
    renderDialog();
    await waitFor(() => {
      expect(window.clubhouse.agent.listSessions).toHaveBeenCalledWith(
        '/projects/test',
        'agent-1',
        'claude-code'
      );
    });
  });

  it('calls onResume when resume button is clicked', async () => {
    renderDialog();
    await waitFor(() => {
      expect(screen.getByTestId('resume-session-0')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId('resume-session-0'));
    expect(onResume).toHaveBeenCalledWith('aaa-bbb-ccc-111');
  });

  it('calls onClose when close button is clicked', async () => {
    renderDialog();
    await waitFor(() => {
      expect(screen.getByTestId('session-picker-dialog')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalled();
  });

  it('closes on Escape key', async () => {
    renderDialog();
    await waitFor(() => {
      expect(screen.getByTestId('session-picker-dialog')).toBeInTheDocument();
    });
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });

  it('explains unavailable Antigravity native history on another desktop instead of showing an empty conversation', async () => {
    window.clubhouse.annexClient.sessionList = vi.fn().mockResolvedValue([]);
    render(<SessionPickerDialog agentId="agy" orchestrator="antigravity-cli" remoteTarget={{ satelliteId: 'host', agentId: 'agy', projectId: 'project' }} onResume={onResume} onClose={onClose} />);
    expect(await screen.findByText('Transcript not available for Antigravity CLI view.')).toBeInTheDocument();
    expect(screen.getByText('Clubhouse does not read Antigravity’s native session history.')).toBeInTheDocument();
    expect(screen.queryByText('No sessions found')).not.toBeInTheDocument();
    expect(window.clubhouse.agent.listSessions).not.toHaveBeenCalled();
  });

  it('shows empty state when no sessions found', async () => {
    window.clubhouse.agent.listSessions = vi.fn().mockResolvedValue([]);
    renderDialog();
    await waitFor(() => {
      expect(screen.getByText('No sessions found')).toBeInTheDocument();
    });
  });

  it('shows a local list failure and allows a successful retry instead of claiming the list is empty', async () => {
    vi.mocked(window.clubhouse.agent.listSessions).mockRejectedValueOnce(new Error('Local session read failed'));
    renderDialog();
    expect(await screen.findByRole('alert')).toHaveTextContent('Local session read failed');
    expect(screen.queryByText('No sessions found')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Feature Work')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps local session renaming working and shows a rename refusal without losing the typed name', async () => {
    renderDialog();
    await screen.findByText('Feature Work');
    fireEvent.click(screen.getAllByTitle('Rename')[0]);
    fireEvent.change(screen.getByPlaceholderText('Enter a name...'), { target: { value: 'Saved name' } });
    vi.mocked(window.clubhouse.agent.listSessions).mockResolvedValue([{ ...mockSessions[0], friendlyName: 'Saved name' }]);
    fireEvent.submit(screen.getByPlaceholderText('Enter a name...').closest('form')!);
    expect(await screen.findByText('Saved name')).toBeInTheDocument();
    expect(window.clubhouse.agent.updateSessionName).toHaveBeenCalledWith('/projects/test', 'agent-1', mockSessions[0].sessionId, 'Saved name');
    vi.mocked(window.clubhouse.agent.updateSessionName).mockRejectedValueOnce(new Error('Name storage refused'));
    fireEvent.click(screen.getAllByTitle('Rename')[0]);
    fireEvent.change(screen.getByPlaceholderText('Enter a name...'), { target: { value: 'Keep this name' } });
    fireEvent.submit(screen.getByPlaceholderText('Enter a name...').closest('form')!);
    expect(await screen.findByRole('alert')).toHaveTextContent('Name storage refused');
    expect(screen.getByPlaceholderText('Enter a name...')).toHaveValue('Keep this name');
  });

  it('allows manual session ID entry', async () => {
    renderDialog();
    await waitFor(() => {
      expect(screen.getByPlaceholderText('Or enter a session ID...')).toBeInTheDocument();
    });
    const input = screen.getByPlaceholderText('Or enter a session ID...');
    fireEvent.change(input, { target: { value: 'manual-sess-id' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onResume).toHaveBeenCalledWith('manual-sess-id');
  });

  it('renders into document.body via portal, not inside parent container', async () => {
    const { container } = renderDialog();
    await waitFor(() => {
      expect(screen.getByTestId('session-picker-dialog')).toBeInTheDocument();
    });
    // Dialog should NOT be inside the render container (it's portaled to document.body)
    expect(container.querySelector('[data-testid="session-picker-dialog"]')).toBeNull();
    // But it should be in document.body
    expect(document.body.querySelector('[data-testid="session-picker-dialog"]')).not.toBeNull();
  });

  describe('Recent / Older sections', () => {
    it('shows "Recent" label when sessions exist', async () => {
      renderDialog();
      await waitFor(() => {
        expect(screen.getByText('Recent')).toBeInTheDocument();
      });
    });

    it('does not show "Older" label when sessions <= 5', async () => {
      renderDialog();
      await waitFor(() => {
        expect(screen.getByText('Feature Work')).toBeInTheDocument();
      });
      expect(screen.queryByText('Older')).toBeNull();
    });

    it('shows "Older" label when sessions > 5', async () => {
      const manySessions = Array.from({ length: 7 }, (_, i) => ({
        sessionId: `sess-${i}`,
        startedAt: `2024-06-${15 - i}T10:00:00Z`,
        lastActiveAt: `2024-06-${15 - i}T12:00:00Z`,
        friendlyName: `Session ${i}`,
      }));
      window.clubhouse.agent.listSessions = vi.fn().mockResolvedValue(manySessions);

      renderDialog();
      await waitFor(() => {
        expect(screen.getByText('Recent')).toBeInTheDocument();
        expect(screen.getByText('Older')).toBeInTheDocument();
      });

      // First 5 should be in Recent, last 2 in Older
      expect(screen.getByTestId('session-entry-0')).toBeInTheDocument();
      expect(screen.getByTestId('session-entry-4')).toBeInTheDocument();
      expect(screen.getByTestId('session-entry-5')).toBeInTheDocument();
      expect(screen.getByTestId('session-entry-6')).toBeInTheDocument();
    });

    it('does not show section labels when no sessions', async () => {
      window.clubhouse.agent.listSessions = vi.fn().mockResolvedValue([]);
      renderDialog();
      await waitFor(() => {
        expect(screen.getByText('No sessions found')).toBeInTheDocument();
      });
      expect(screen.queryByText('Recent')).toBeNull();
      expect(screen.queryByText('Older')).toBeNull();
    });
  });

  it('marks a session that kept failing as blocked, and offers to start fresh from it (#3240)', async () => {
    window.clubhouse.agent.listSessions = vi.fn().mockResolvedValue([
      { ...mockSessions[0], blocked: true },
      mockSessions[1],
    ]);
    renderDialog();
    await waitFor(() => expect(screen.getByTestId('session-blocked-0')).toHaveTextContent("Kept failing, won't resume"));
    expect(screen.queryByTestId('session-blocked-1')).toBeNull();
    expect(screen.getByTestId('resume-session-0')).toHaveTextContent('Start fresh');
    expect(screen.getByTestId('resume-session-1')).toHaveTextContent('Resume');
    fireEvent.click(screen.getByTestId('resume-session-0'));
    expect(onResume).toHaveBeenCalledWith('aaa-bbb-ccc-111');
  });
});


describe('remote session picker', () => {
  const remoteTarget = { satelliteId: 'host', agentId: 'host-agent', projectId: 'host-project' };
  const onResume = vi.fn();
  const onClose = vi.fn();
  beforeEach(() => {
    vi.clearAllMocks();
    onResume.mockReset().mockResolvedValue(undefined);
    window.clubhouse.annexClient.sessionList = vi.fn().mockResolvedValue(mockSessions);
    window.clubhouse.annexClient.agentUpdateSessionName = vi.fn().mockResolvedValue(undefined);
    window.clubhouse.agent.listSessions = vi.fn();
    window.clubhouse.agent.updateSessionName = vi.fn();
  });
  const show = () => render(<SessionPickerDialog agentId="remote||host||host-agent" orchestrator="codex-cli" remoteTarget={remoteTarget} onResume={onResume} onClose={onClose} />);

  it('reads the selected host list without local filesystem calls or manual IDs', async () => {
    show();
    expect(await screen.findByText('Feature Work')).toBeInTheDocument();
    expect(window.clubhouse.annexClient.sessionList).toHaveBeenCalledWith('host', 'host-agent', 'host-project', 'codex-cli');
    expect(window.clubhouse.agent.listSessions).not.toHaveBeenCalled();
    expect(window.clubhouse.agent.updateSessionName).not.toHaveBeenCalled();
    expect(screen.queryByPlaceholderText('Or enter a session ID...')).not.toBeInTheDocument();
    expect(screen.getAllByTitle('Rename').length).toBeGreaterThan(0);
  });

  it('renames a remote session on the selected host and reloads the list (#4666)', async () => {
    vi.mocked(window.clubhouse.annexClient.sessionList)
      .mockResolvedValueOnce(mockSessions)
      .mockResolvedValueOnce([{ ...mockSessions[0], friendlyName: 'Renamed Remote' }, ...mockSessions.slice(1)]);
    show();
    expect(await screen.findByText('Feature Work')).toBeInTheDocument();
    fireEvent.click(screen.getAllByTitle('Rename')[0]);
    const input = screen.getByPlaceholderText('Enter a name...');
    fireEvent.change(input, { target: { value: 'Renamed Remote' } });
    fireEvent.submit(input.closest('form')!);
    await waitFor(() => expect(window.clubhouse.annexClient.agentUpdateSessionName).toHaveBeenCalledWith('host', 'host-project', 'host-agent', mockSessions[0].sessionId, 'Renamed Remote'));
    expect(await screen.findByText('Renamed Remote')).toBeInTheDocument();
    expect(window.clubhouse.agent.updateSessionName).not.toHaveBeenCalled();
  });

  it('shows an error when remote session rename fails without calling local IPC (#4666)', async () => {
    vi.mocked(window.clubhouse.annexClient.agentUpdateSessionName).mockRejectedValueOnce(new Error('Host refused rename'));
    show();
    expect(await screen.findByText('Feature Work')).toBeInTheDocument();
    fireEvent.click(screen.getAllByTitle('Rename')[0]);
    const input = screen.getByPlaceholderText('Enter a name...');
    fireEvent.change(input, { target: { value: 'Bad Name' } });
    fireEvent.submit(input.closest('form')!);
    expect(await screen.findByRole('alert')).toHaveTextContent('Host refused rename');
    expect(window.clubhouse.agent.updateSessionName).not.toHaveBeenCalled();
  });

  it('shows a failed host read, then retries without local fallback', async () => {
    vi.mocked(window.clubhouse.annexClient.sessionList).mockRejectedValueOnce(new Error('Host disconnected'));
    show();
    expect(await screen.findByRole('alert')).toHaveTextContent('Host disconnected');
    expect(screen.queryByText('No sessions found')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Feature Work')).toBeInTheDocument();
    expect(window.clubhouse.agent.listSessions).not.toHaveBeenCalled();
  });

  it('reports malformed host lists as failures and offers no arbitrary ID entry', async () => {
    vi.mocked(window.clubhouse.annexClient.sessionList).mockResolvedValue({ error: 'unexpected' });
    show();
    expect(await screen.findByRole('alert')).toHaveTextContent('invalid session list');
    expect(screen.queryByPlaceholderText('Or enter a session ID...')).not.toBeInTheDocument();
    expect(onResume).not.toHaveBeenCalled();
  });

  it('waits for host-confirmed resume once before closing, including a double click', async () => {
    let finish!: () => void;
    onResume.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    show();
    const resume = await screen.findByTestId('resume-session-0');
    fireEvent.click(resume);
    fireEvent.click(resume);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onResume).toHaveBeenCalledOnce();
    expect(onResume).toHaveBeenCalledWith(mockSessions[0].sessionId);
    expect(onClose).not.toHaveBeenCalled();
    expect(resume).toBeDisabled();
    await act(async () => finish());
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });

  it('keeps the list and selected session when the host refuses resume, then permits a confirmed retry', async () => {
    onResume.mockRejectedValueOnce(new Error('Host refused resume'));
    show();
    fireEvent.click(await screen.findByTestId('resume-session-0'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Host refused resume');
    expect(screen.getByTestId('session-entry-0')).toHaveAttribute('data-selected', 'true');
    expect(screen.getByText('Feature Work')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(window.clubhouse.annexClient.sessionList).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByTestId('resume-session-0'));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(onResume).toHaveBeenCalledTimes(2);
  });

  it('keeps the explicitly chosen blocked-session Start fresh action with the original host ID', async () => {
    vi.mocked(window.clubhouse.annexClient.sessionList).mockResolvedValue([{ ...mockSessions[0], blocked: true }]);
    show();
    expect(await screen.findByTestId('resume-session-0')).toHaveTextContent('Start fresh');
    fireEvent.click(screen.getByTestId('resume-session-0'));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(onResume).toHaveBeenCalledWith(mockSessions[0].sessionId);
  });

  it('never offers manual IDs for a valid empty remote list', async () => {
    vi.mocked(window.clubhouse.annexClient.sessionList).mockResolvedValue([]);
    show();
    expect(await screen.findByText('No sessions found')).toBeInTheDocument();
    expect(screen.queryByText('Enter a session ID manually')).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });

  it('rejects a late list result after the selected host changes', async () => {
    let first!: (value: unknown) => void;
    vi.mocked(window.clubhouse.annexClient.sessionList).mockImplementationOnce(() => new Promise((resolve) => { first = resolve; }))
      .mockResolvedValueOnce([{ ...mockSessions[1], friendlyName: 'New host session' }]);
    const view = show();
    await waitFor(() => expect(window.clubhouse.annexClient.sessionList).toHaveBeenCalledOnce());
    view.rerender(<SessionPickerDialog agentId="remote||other||next" remoteTarget={{ satelliteId: 'other', agentId: 'next', projectId: 'next-project' }} onResume={onResume} onClose={onClose} />);
    expect(await screen.findByText('New host session')).toBeInTheDocument();
    await act(async () => first(mockSessions));
    expect(screen.getByText('New host session')).toBeInTheDocument();
    expect(screen.queryByText('Feature Work')).not.toBeInTheDocument();
    expect(window.clubhouse.agent.listSessions).not.toHaveBeenCalled();
  });

  it('does not invoke the close callback after the resumed dialog has unmounted', async () => {
    let finish!: () => void;
    onResume.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    const view = show();
    fireEvent.click(await screen.findByTestId('resume-session-0'));
    view.unmount();
    await act(async () => finish());
    expect(onClose).not.toHaveBeenCalled();
  });

  it('does not close a replacement host dialog when an old resume request completes', async () => {
    let finish!: () => void;
    onResume.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    const view = show();
    fireEvent.click(await screen.findByTestId('resume-session-0'));
    view.rerender(<SessionPickerDialog agentId="remote||other||next" remoteTarget={{ satelliteId: 'other', agentId: 'next', projectId: 'next-project' }} onResume={onResume} onClose={onClose} />);
    await screen.findByText('Feature Work');
    await act(async () => finish());
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('session-picker-dialog')).toBeInTheDocument();
  });
});
