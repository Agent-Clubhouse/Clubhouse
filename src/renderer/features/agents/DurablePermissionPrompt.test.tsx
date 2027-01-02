import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import {
  DurablePermissionPrompt,
  secondsRemaining,
  primaryInput,
} from './DurablePermissionPrompt';
import { explainRejection } from './queuePermissionReview';
import { QueuePermissionCard } from './QueuePermissionCard';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { usePendingPermissionStore } from '../../stores/pendingPermissionStore';
import type { PendingPermissionInfo } from '../../../shared/permission-types';

function makePermission(overrides?: Partial<PendingPermissionInfo>): PendingPermissionInfo {
  return {
    requestId: 'req-1',
    agentId: 'agent-1',
    toolName: 'Skill',
    createdAt: Date.now(),
    timeoutMs: 110_000,
    ...overrides,
  };
}

describe('DurablePermissionPrompt helpers', () => {
  it('secondsRemaining counts down and floors at zero', () => {
    const p = makePermission({ createdAt: 1_000, timeoutMs: 10_000 });
    expect(secondsRemaining(p, 1_000)).toBe(10);
    expect(secondsRemaining(p, 6_000)).toBe(5);
    expect(secondsRemaining(p, 99_000)).toBe(0);
  });

  it('primaryInput prefers the most descriptive field', () => {
    expect(primaryInput(makePermission({ toolInput: { command: 'rm -rf /' } }))).toBe('rm -rf /');
    expect(primaryInput(makePermission({ toolInput: { file_path: '/etc/hosts' } }))).toBe('/etc/hosts');
    expect(primaryInput(makePermission({ toolInput: { skill: 'deploy' } }))).toBe('deploy');
    expect(primaryInput(makePermission({ toolInput: { question: 'Ship it?' } }))).toBe('Ship it?');
    expect(primaryInput(makePermission({ toolInput: { other: 1 } }))).toContain('"other": 1');
    expect(primaryInput(makePermission({ toolInput: {} }))).toBeNull();
    expect(primaryInput(makePermission())).toBeNull();
  });

  it('explainRejection covers every rejection reason', () => {
    for (const reason of ['expired', 'not_found', 'agent_mismatch', 'unknown_agent', 'invalid_decision'] as const) {
      expect(explainRejection(reason)).toBeTruthy();
    }
  });
});

describe('DurablePermissionPrompt', () => {
  let resolveSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    usePendingPermissionStore.setState({ byRequestId: {} });
    resolveSpy = vi.spyOn(window.clubhouse.agent, 'resolvePendingPermission');
    resolveSpy.mockResolvedValue({ status: 'resolved' });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function seed(permission: PendingPermissionInfo): void {
    usePendingPermissionStore.getState().addPending(permission);
  }

  it('renders nothing when the agent has no pending request', () => {
    render(<DurablePermissionPrompt agentId="agent-1" />);
    expect(screen.queryByTestId('durable-permission-prompt')).toBeNull();
  });

  it('ignores requests belonging to other agents', () => {
    seed(makePermission({ agentId: 'agent-2' }));
    render(<DurablePermissionPrompt agentId="agent-1" />);
    expect(screen.queryByTestId('durable-permission-prompt')).toBeNull();
  });

  it('shows the tool, input and countdown for a pending request', () => {
    seed(makePermission({ toolName: 'Skill', toolInput: { skill: 'deploy' }, message: 'Run deploy?' }));

    render(<DurablePermissionPrompt agentId="agent-1" />);

    expect(screen.getByTestId('durable-permission-prompt')).toBeTruthy();
    expect(screen.getByText('Skill')).toBeTruthy();
    expect(screen.getByText('deploy')).toBeTruthy();
    expect(screen.getByText('Run deploy?')).toBeTruthy();
    expect(screen.getByTestId('permission-countdown').textContent).toMatch(/^\d+s$/);
  });

  it('sends allow when Approve is clicked', async () => {
    seed(makePermission());
    render(<DurablePermissionPrompt agentId="agent-1" />);

    fireEvent.click(screen.getByTestId('durable-permission-approve'));

    await waitFor(() => {
      expect(resolveSpy).toHaveBeenCalledWith('agent-1', 'req-1', 'allow');
    });
    expect(screen.queryByTestId('durable-permission-prompt')).toBeNull();
  });

  it('requires a person to answer a remote prompt and surfaces incomplete-review refusal without a local allow', async () => {
    const remote = vi.spyOn(window.clubhouse.annexClient, 'respondPermission')
      .mockRejectedValue(new Error('This request is only a preview. Review it on its host computer.'));
    useAnnexClientStore.setState({ satellites: [{ id: 'sat', alias: 'Studio' }] as never });
    const permission = makePermission({ agentId: 'remote||sat||agent', requestId: 'remote||sat||request' });
    seed(permission);
    render(<DurablePermissionPrompt agentId={permission.agentId} />);
    expect(screen.getByRole('alertdialog')).toHaveAccessibleName('Permission required on Studio');
    expect(remote).not.toHaveBeenCalled();
    expect(resolveSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('durable-permission-approve'));

    await waitFor(() => expect(screen.getByTestId('permission-prompt-error')).toHaveTextContent('only a preview'));
    expect(remote).toHaveBeenCalledWith('sat', 'agent', 'request', 'allow');
    expect(resolveSpy).not.toHaveBeenCalled();
    expect(usePendingPermissionStore.getState().byRequestId[permission.requestId]).toBeDefined();
  });

  it('renders the complete remote native prompt before enabling approval and sends its digest', async () => {
    const remote = vi.spyOn(window.clubhouse.annexClient, 'respondPermission').mockResolvedValue({ status: 'resolved' });
    let finish!: (value: unknown) => void;
    const fetch = vi.spyOn(window.clubhouse.annexClient, 'chatPage').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const permission = makePermission({ agentId: 'remote||sat||agent', requestId: 'remote||sat||full-native', toolInput: { command: 'preview' }, toolInputTruncated: { originalBytes: 2000000 } });
    seed(permission);
    render(<DurablePermissionPrompt agentId={permission.agentId} />);
    expect(screen.getByTestId('durable-permission-approve')).toBeDisabled();
    expect(remote).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledWith('sat', 'agent', { permissionRequestId: 'full-native' });
    await act(async () => finish({ request: { ...permission, agentId: 'agent', requestId: 'full-native', toolInput: { command: 'the complete operation' } }, digest: 'sha256:native' }));
    expect(screen.queryByText(/the complete operation/)).toBeNull();
    fireEvent.click(screen.getByText('Show complete input'));
    expect(screen.getByText(/the complete operation/)).toBeVisible();
    fireEvent.click(screen.getByText('Collapse complete input'));
    expect(screen.queryByText(/the complete operation/)).toBeNull();
    expect(screen.getByTestId('durable-permission-approve')).toBeEnabled();
    fireEvent.click(screen.getByTestId('durable-permission-approve'));
    await waitFor(() => expect(remote).toHaveBeenCalledWith('sat', 'agent', 'full-native', 'allow', 'sha256:native'));
    expect(resolveSpy).not.toHaveBeenCalled();
  });

  it('leaves a failed full native fetch unapprovable while allowing a human denial', async () => {
    vi.spyOn(window.clubhouse.annexClient, 'chatPage').mockRejectedValue(new Error('offline'));
    const remote = vi.spyOn(window.clubhouse.annexClient, 'respondPermission').mockResolvedValue({ status: 'resolved' });
    const permission = makePermission({ agentId: 'remote||sat||agent', requestId: 'remote||sat||failed-native', toolInputTruncated: { originalBytes: 2000000 } });
    seed(permission);
    render(<DurablePermissionPrompt agentId={permission.agentId} />);
    await waitFor(() => expect(screen.getByTestId('permission-prompt-error')).toHaveTextContent('Could not load'));
    expect(screen.getByTestId('durable-permission-approve')).toBeDisabled();
    expect(remote).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('durable-permission-deny'));
    await waitFor(() => expect(remote).toHaveBeenCalledWith('sat', 'agent', 'failed-native', 'deny'));
  });

  it('names the remote host when a person successfully answers its prompt', async () => {
    useAnnexClientStore.setState({ satellites: [{ id: 'sat', alias: 'Studio' }] as never });
    vi.spyOn(window.clubhouse.annexClient, 'respondPermission').mockResolvedValue({ status: 'resolved' });
    const permission = makePermission({ agentId: 'remote||sat||agent', requestId: 'remote||sat||request' });
    seed(permission);
    render(<DurablePermissionPrompt agentId={permission.agentId} />);
    expect(screen.getByRole('alertdialog')).toHaveAccessibleName('Permission required on Studio');
    fireEvent.click(screen.getByTestId('durable-permission-approve'));
    await waitFor(() => expect(screen.queryByTestId('durable-permission-prompt')).not.toBeInTheDocument());
  });

  it('sends deny when Deny is clicked', async () => {
    seed(makePermission());
    render(<DurablePermissionPrompt agentId="agent-1" />);

    fireEvent.click(screen.getByTestId('durable-permission-deny'));

    await waitFor(() => {
      expect(resolveSpy).toHaveBeenCalledWith('agent-1', 'req-1', 'deny');
    });
  });

  it('does not send a second decision while one is in flight', async () => {
    let release: (v: unknown) => void = () => {};
    resolveSpy.mockReturnValue(new Promise((r) => { release = r; }));
    seed(makePermission());
    render(<DurablePermissionPrompt agentId="agent-1" />);

    fireEvent.click(screen.getByTestId('durable-permission-approve'));
    fireEvent.click(screen.getByTestId('durable-permission-deny'));
    fireEvent.click(screen.getByTestId('durable-permission-approve'));

    expect(resolveSpy).toHaveBeenCalledTimes(1);
    await act(async () => { release({ status: 'resolved' }); });
  });

  it('explains a refused decision instead of silently dropping it', async () => {
    resolveSpy.mockResolvedValue({ status: 'rejected', reason: 'expired' });
    seed(makePermission());
    render(<DurablePermissionPrompt agentId="agent-1" />);

    fireEvent.click(screen.getByTestId('durable-permission-approve'));

    await waitFor(() => {
      expect(screen.getByTestId('permission-prompt-error').textContent).toContain('timed out');
    });
  });

  it('explains a transport failure', async () => {
    resolveSpy.mockRejectedValue(new Error('ipc down'));
    seed(makePermission());
    render(<DurablePermissionPrompt agentId="agent-1" />);

    fireEvent.click(screen.getByTestId('durable-permission-approve'));

    await waitFor(() => {
      expect(screen.getByTestId('permission-prompt-error').textContent).toContain('Could not reach');
    });
    // The request stays pending — the decision never landed.
    expect(usePendingPermissionStore.getState().byRequestId['req-1']).toBeDefined();
  });

  it('shows the oldest request first and counts the rest', () => {
    seed(makePermission({ requestId: 'newer', toolName: 'AskUserQuestion', createdAt: Date.now() + 5_000 }));
    seed(makePermission({ requestId: 'older', toolName: 'Skill', createdAt: Date.now() }));

    render(<DurablePermissionPrompt agentId="agent-1" />);

    expect(screen.getByTestId('durable-permission-prompt').getAttribute('data-request-id')).toBe('older');
    expect(screen.getByTestId('permission-queue-count').textContent).toContain('1 more request');
  });

  it('advances the countdown while the prompt is open', () => {
    vi.useFakeTimers();
    const createdAt = Date.now();
    seed(makePermission({ createdAt, timeoutMs: 10_000 }));

    render(<DurablePermissionPrompt agentId="agent-1" />);
    expect(screen.getByTestId('permission-countdown').textContent).toBe('10s');

    act(() => { vi.advanceTimersByTime(3_000); });

    expect(screen.getByTestId('permission-countdown').textContent).toBe('7s');
  });

  it('appears when a request arrives after mount', async () => {
    render(<DurablePermissionPrompt agentId="agent-1" />);
    expect(screen.queryByTestId('durable-permission-prompt')).toBeNull();

    act(() => { seed(makePermission()); });

    await waitFor(() => {
      expect(screen.getByTestId('durable-permission-prompt')).toBeTruthy();
    });
  });

  it('disappears when the request is settled elsewhere (Annex or timeout)', async () => {
    seed(makePermission());
    render(<DurablePermissionPrompt agentId="agent-1" />);
    expect(screen.getByTestId('durable-permission-prompt')).toBeTruthy();

    act(() => { usePendingPermissionStore.getState().removePending('req-1'); });

    await waitFor(() => {
      expect(screen.queryByTestId('durable-permission-prompt')).toBeNull();
    });
  });

  it('refuses to send IPC if the live entry changes before click and requires re-review for the updated digest (#5261)', async () => {
    const remote = vi.spyOn(window.clubhouse.annexClient, 'respondPermission').mockResolvedValue({ status: 'resolved' });
    let finishFetch!: (value: unknown) => void;
    const chatPage = vi.spyOn(window.clubhouse.annexClient, 'chatPage').mockImplementation(
      () => new Promise((resolve) => { finishFetch = resolve; }),
    );
    const initial = makePermission({
      agentId: 'remote||sat||agent',
      requestId: 'remote||sat||mut-1',
      toolName: 'Bash',
      toolInput: { command: 'preview-v1' },
      toolInputTruncated: { originalBytes: 2_000_000 },
    });
    seed(initial);
    render(<DurablePermissionPrompt agentId={initial.agentId} />);
    await act(async () => finishFetch({
      request: { ...initial, agentId: 'agent', requestId: 'mut-1', toolInput: { command: 'complete-v1' } },
      digest: 'sha256:v1',
    }));
    const approveBeforeMutation = screen.getByTestId('durable-permission-approve');
    expect(approveBeforeMutation).toBeEnabled();

    // Mutate the live entry (changed truncation bytes & input) before clicking the previously rendered button.
    const updated = {
      ...initial,
      toolInput: { command: 'preview-v2' },
      toolInputTruncated: { originalBytes: 2_500_000 },
    };
    act(() => {
      usePendingPermissionStore.getState().addPending(updated);
      fireEvent.click(approveBeforeMutation);
    });
    await act(async () => { await Promise.resolve(); });
    expect(remote).not.toHaveBeenCalled();
    expect(resolveSpy).not.toHaveBeenCalled();

    // After re-fetching full preview for the updated entry, Approve sends the exact current digest (sha256:v2).
    expect(chatPage).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('durable-permission-approve')).toBeDisabled();
    await act(async () => finishFetch({
      request: { ...updated, agentId: 'agent', requestId: 'mut-1', toolInput: { command: 'complete-v2' } },
      digest: 'sha256:v2',
    }));
    expect(screen.getByTestId('durable-permission-approve')).toBeEnabled();
    fireEvent.click(screen.getByTestId('durable-permission-approve'));
    await waitFor(() => expect(remote).toHaveBeenCalledWith('sat', 'agent', 'mut-1', 'allow', 'sha256:v2'));
  });

  it('sends only one IPC call on a same-tick double-click (#5261)', async () => {
    let release!: (v: { status: 'resolved' }) => void;
    resolveSpy.mockImplementation(() => new Promise((r) => { release = r; }));
    seed(makePermission());
    render(<DurablePermissionPrompt agentId="agent-1" />);
    const approve = screen.getByTestId('durable-permission-approve');

    act(() => {
      fireEvent.click(approve);
      fireEvent.click(approve);
    });

    expect(resolveSpy).toHaveBeenCalledTimes(1);
    await act(async () => { release({ status: 'resolved' }); });
  });

  it('retains reviewed preview, blocks cross-surface double taps and cleans up across same-content snapshot refreshes with createdAt drift (#5261)', async () => {
    let finishRemote!: (v: { status: 'resolved' }) => void;
    const remote = vi.spyOn(window.clubhouse.annexClient, 'respondPermission').mockImplementation(
      () => new Promise((r) => { finishRemote = r; }),
    );
    const chatPage = vi.spyOn(window.clubhouse.annexClient, 'chatPage').mockResolvedValue({
      request: {
        agentId: 'agent',
        requestId: 'drift-1',
        toolName: 'Bash',
        toolInput: { command: 'complete-op' },
        createdAt: 1_000,
        timeoutMs: 110_000,
      },
      digest: 'sha256:stable',
    });

    const initial = makePermission({
      agentId: 'remote||sat||agent',
      requestId: 'remote||sat||drift-1',
      toolName: 'Bash',
      toolInput: { command: 'preview-op' },
      toolInputTruncated: { originalBytes: 2_000_000 },
      createdAt: 1_000,
    });
    usePendingPermissionStore.getState().hydrateRemote('sat', [initial]);

    render(
      <>
        <DurablePermissionPrompt agentId={initial.agentId} />
        <QueuePermissionCard agentId={initial.agentId} agentName="Agent" requestId={initial.requestId} />
      </>,
    );
    await waitFor(() => {
      expect(screen.getByTestId('durable-permission-approve')).toBeEnabled();
      expect(screen.getByTestId('queue-permission-approve')).toBeEnabled();
    });
    const fetchCountAfterReview = chatPage.mock.calls.length;

    // Same-content snapshot refresh replaces JS object and drifts createdAt: reviewed preview is retained (no refetch).
    act(() => {
      usePendingPermissionStore.getState().hydrateRemote('sat', [{ ...initial, createdAt: 1_450 }]);
    });
    expect(chatPage).toHaveBeenCalledTimes(fetchCountAfterReview);
    expect(screen.getByTestId('durable-permission-approve')).toBeEnabled();
    expect(screen.getByTestId('queue-permission-approve')).toBeEnabled();

    // Surface 1 taps Approve -> refresh drifts createdAt again while IPC is pending -> Surface 2 taps Approve -> still only 1 IPC.
    act(() => { fireEvent.click(screen.getByTestId('durable-permission-approve')); });
    act(() => {
      usePendingPermissionStore.getState().hydrateRemote('sat', [{ ...initial, createdAt: 1_900 }]);
    });
    act(() => { fireEvent.click(screen.getByTestId('queue-permission-approve')); });

    expect(remote).toHaveBeenCalledTimes(1);
    expect(remote).toHaveBeenCalledWith('sat', 'agent', 'drift-1', 'allow', 'sha256:stable');

    await act(async () => { finishRemote({ status: 'resolved' }); });
    expect(usePendingPermissionStore.getState().byRequestId[initial.requestId]).toBeUndefined();
    expect(screen.queryByTestId('durable-permission-prompt')).toBeNull();
    expect(screen.queryByTestId('queue-permission-card')).toBeNull();
  });

  it('ignores a slow v1 preview resolving or rejecting after v2 has already been reviewed (#5261)', async () => {
    for (const v1Outcome of ['resolve', 'reject'] as const) {
      usePendingPermissionStore.setState({ byRequestId: {} });
      const remote = vi.spyOn(window.clubhouse.annexClient, 'respondPermission').mockResolvedValue({ status: 'resolved' });
      const pendingFetches: Array<{ resolve: (v: unknown) => void; reject: (e: Error) => void }> = [];
      vi.spyOn(window.clubhouse.annexClient, 'chatPage').mockImplementation(
        () => new Promise((resolve, reject) => { pendingFetches.push({ resolve, reject }); }),
      );

      const v1 = makePermission({
        agentId: 'remote||sat||agent',
        requestId: `remote||sat||race-${v1Outcome}`,
        toolName: 'Bash',
        toolInput: { command: 'preview-v1' },
        toolInputTruncated: { originalBytes: 2_000_000 },
      });
      seed(v1);
      const { unmount } = render(<DurablePermissionPrompt agentId={v1.agentId} />);
      expect(pendingFetches).toHaveLength(1);

      // Genuinely updated v2 replaces v1 before v1's slow preview finishes.
      const v2 = {
        ...v1,
        toolInput: { command: 'preview-v2' },
        toolInputTruncated: { originalBytes: 2_600_000 },
      };
      act(() => { usePendingPermissionStore.getState().addPending(v2); });
      expect(pendingFetches).toHaveLength(2);

      // v2 finishes first with sha256:v2.
      await act(async () => {
        pendingFetches[1].resolve({
          request: { ...v2, agentId: 'agent', requestId: `race-${v1Outcome}`, toolInput: { command: 'complete-v2' } },
          digest: 'sha256:v2',
        });
      });
      expect(screen.getByTestId('durable-permission-approve')).toBeEnabled();

      // Now slow v1 finishes late (resolve or reject) — MUST NOT overwrite v2 or set an error!
      await act(async () => {
        if (v1Outcome === 'resolve') {
          pendingFetches[0].resolve({
            request: { ...v1, agentId: 'agent', requestId: `race-${v1Outcome}`, toolInput: { command: 'stale-v1' } },
            digest: 'sha256:v1',
          });
        } else {
          pendingFetches[0].reject(new Error('late v1 timeout'));
        }
      });

      expect(screen.queryByTestId('permission-prompt-error')).toBeNull();
      fireEvent.click(screen.getByText('Show complete input'));
      expect(screen.getByText(/complete-v2/)).toBeVisible();
      expect(screen.queryByText(/stale-v1/)).toBeNull();
      fireEvent.click(screen.getByTestId('durable-permission-approve'));
      await waitFor(() => expect(remote).toHaveBeenCalledWith('sat', 'agent', `race-${v1Outcome}`, 'allow', 'sha256:v2'));
      unmount();
    }
  });

  it('updates the 1s countdown without re-running JSON.stringify for non-command inputs', () => {
    vi.useFakeTimers();
    const createdAt = Date.now();
    seed(makePermission({ createdAt, timeoutMs: 15_000, toolInput: { query: 'SELECT 1' } }));
    const stringifySpy = vi.spyOn(JSON, 'stringify');

    render(<DurablePermissionPrompt agentId="agent-1" />);
    expect(screen.getByTestId('permission-countdown').textContent).toBe('15s');
    stringifySpy.mockClear();

    for (let i = 0; i < 5; i++) {
      act(() => { vi.advanceTimersByTime(1000); });
    }
    expect(screen.getByTestId('permission-countdown').textContent).toBe('10s');
    expect(stringifySpy).not.toHaveBeenCalled();
    stringifySpy.mockRestore();
  });
});
