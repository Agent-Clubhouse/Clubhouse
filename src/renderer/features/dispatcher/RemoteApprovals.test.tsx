import { useGrantRequestStore } from '../../stores/grantRequestStore';
import { NeedsYou } from '../../chrome/sidebar/NeedsYou';
import { createHash, webcrypto } from 'node:crypto';
import { reviewApprovalView } from '../../../shared/approval-routing';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { MobileGrantRequest } from '../../../shared/mobile-control';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { _resetRemoteApprovalsForTesting, isFollowerApprovalPending, useFollowerApprovals } from './remoteApprovalRows';
import { RemoteApprovals, dispatcherNeedsYouLine } from './RemoteApprovals';
import { describeGrantRequest, type GrantRequest } from '../../../shared/grant-requests';
import { rendererLog } from '../../plugins/renderer-logger';

vi.mock('../../plugins/renderer-logger', () => ({ rendererLog: vi.fn() }));

// The summary as Laptop's snapshot really words it: no agent name, no arguments.
const SUMMARY = describeGrantRequest({ kind: 'call', actions: ['settings.app.write'], toolName: 'set_app_setting', where: 'the app' });
const REQUEST = {
  requestId: 'gr_1', kind: 'call', projectId: 'p1', agent: { agentId: 'docs', name: 'docs-agent' }, actions: ['settings.app.write'], actionLabels: ['Change app settings'],
  where: 'the app', toolName: 'set_app_setting', target: null, summary: SUMMARY, detail: 'Turns on auto-update.',
  arguments: '{\n  "key": "autoUpdate",\n  "value": true\n}', reason: 'The user asked for updates to install themselves.',
  allowEffect: 'Allows this one push.', requestedAt: '2026-11-13T10:00:00.000Z', expiresAt: '2026-11-14T10:00:00.000Z', answers: ['allow_once', 'decline'],
} as MobileGrantRequest;
const satellite = (grantRequests: MobileGrantRequest[], state = 'connected') => ({
  id: 'sat-laptop', alias: 'Laptop', icon: 'computer', color: 'indigo', fingerprint: 'LAPTOP', state, host: 'h', mainPort: 1, pairingPort: 2, lastError: null, snapshotReceipt: 'receipt-1',
  snapshot: { grantRequests },
});

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto);
  _resetRemoteApprovalsForTesting();
  useGrantRequestStore.setState({ requests: {}, reviewing: null });
  window.clubhouse.dispatcher.answerRemoteApproval = vi.fn(async () => {});
  useAnnexClientStore.setState({ satellites: [satellite([REQUEST])] } as never);
});

describe('approvals from other computers (#3354)', () => {
  it('shows Browser approval on any paired desktop, with full code, expiry and reviewed digest', async () => {
    const expression = 'fetch("/api");' + ' '.repeat(600) + 'document.cookie';
    const request = { ...REQUEST, browserEvaluateReview: { agentId: 'docs', widgetId: 'widget', webContentsId: 42, url: 'https://example.com/', uniqueContextId: 'ctx', expression } };
    useAnnexClientStore.setState({ satellites: [satellite([request])] } as never);
    render(<NeedsYou items={[]} projectNames={{}} activeAgentId={null} onSelectItem={() => {}} />);
    expect(screen.getByTestId('browser-evaluate-review').querySelector('pre')?.textContent).toBe(expression);
    expect(window.clubhouse.dispatcher.answerRemoteApproval).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('dispatcher-remote-approval-allow_once'));
    const digest = createHash('sha256').update(reviewApprovalView(request)!.canonical!).digest('hex');
    await waitFor(() => expect(window.clubhouse.dispatcher.answerRemoteApproval).toHaveBeenCalledWith('laptop', 'gr_1', 'allow_once', digest));
  });

  it('logs visibility changes and hidden reasons without request content', async () => {
    const { rerender } = render(<RemoteApprovals />);
    await act(async () => {});
    expect(rendererLog).toHaveBeenCalledWith('core:dispatcher', 'info', 'Remote approval shown', {
      meta: { machine: 'laptop', requestId: 'gr_1', reason: 'answerable' },
    });
    const count = vi.mocked(rendererLog).mock.calls.length;
    rerender(<RemoteApprovals />);
    expect(rendererLog).toHaveBeenCalledTimes(count);
    act(() => useAnnexClientStore.setState({ satellites: [satellite([REQUEST], 'disconnected')] } as never));
    expect(rendererLog).toHaveBeenLastCalledWith('core:dispatcher', 'info', 'Remote approval hidden', {
      meta: { machine: 'laptop', requestId: 'gr_1', reason: 'offline' },
    });
    expect(JSON.stringify(vi.mocked(rendererLog).mock.calls)).not.toContain(REQUEST.reason);
    expect(JSON.stringify(vi.mocked(rendererLog).mock.calls)).not.toContain(REQUEST.arguments);
    expect(JSON.stringify(vi.mocked(rendererLog).mock.calls)).not.toContain(REQUEST.agent.name);
  });

  it('shows an eligible remote request and sends only the clicked answer', async () => {
    render(<RemoteApprovals />);
    await act(async () => {});
    expect(screen.getByTestId('dispatcher-remote-approval')).toHaveTextContent('Laptop:');
    expect(window.clubhouse.dispatcher.answerRemoteApproval).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('dispatcher-remote-approval-allow_once'));
    await waitFor(() => expect(window.clubhouse.dispatcher.answerRemoteApproval).toHaveBeenCalledWith('laptop', 'gr_1', 'allow_once'));
  });

  it('shows a minimal host-only pending entry without controls or hidden content', async () => {
    useAnnexClientStore.setState({ satellites: [{
      ...satellite([]),
      snapshot: { grantRequests: [], pendingGrantRequests: [{ hostLabel: 'Mac Mini', requestId: 'private', kind: 'call', createdAt: REQUEST.requestedAt }] },
    }] } as never);
    render(<RemoteApprovals />);
    await act(async () => {});
    expect(screen.getByTestId('dispatcher-remote-approval')).toHaveTextContent('Waiting on Mac Mini');
    expect(screen.queryAllByRole('button')).toHaveLength(0);
    expect(screen.queryByTestId('dispatcher-remote-approval-arguments')).toBeNull();
    expect(window.clubhouse.dispatcher.answerRemoteApproval).not.toHaveBeenCalled();
  });

  it.each(['resolved', 'expired'])('shows a host-only Needs you card and clears when the host reports %s', async () => {
    useAnnexClientStore.setState({ satellites: [{ ...satellite([]), snapshot: { grantRequests: [], pendingGrantRequests: [{ hostLabel: 'Mac Mini', requestId: 'private', kind: 'call', createdAt: REQUEST.requestedAt }] } }] } as never);
    render(<NeedsYou items={[]} projectNames={{}} activeAgentId={null} onSelectItem={vi.fn()} />);
    const card = screen.getByTestId('host-only-approval');
    expect(card).toHaveTextContent('call on Mac Mini');
    expect(card).toHaveTextContent('Approve on Mac Mini');
    expect(card.querySelector('time')).toHaveAttribute('dateTime', REQUEST.requestedAt);
    expect(within(card).queryAllByRole('button')).toHaveLength(0);
    act(() => useAnnexClientStore.setState({ satellites: [satellite([])] } as never));
    expect(screen.queryByTestId('host-only-approval')).toBeNull();
  });

  it('renders a remote deletion review and sends its reviewedDigest from a human click', async () => {
    const request = { ...REQUEST, deleteReview: { items: [] } };
    useAnnexClientStore.setState({ satellites: [satellite([request])] } as never);
    render(<RemoteApprovals />);
    expect(screen.getByLabelText('Deletion batch review')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('dispatcher-remote-approval-allow_once'));
    const canonical = reviewApprovalView(request)!.canonical!;
    await waitFor(() => expect(window.clubhouse.dispatcher.answerRemoteApproval).toHaveBeenCalledWith('laptop', request.requestId, 'allow_once', createHash('sha256').update(canonical).digest('hex')));
  });

  it('shows the bounded fallback without answer buttons in chat and Needs you', () => {
    useAnnexClientStore.setState({ satellites: [satellite([{ ...REQUEST, reviewUnavailable: true, answers: [] }])] } as never);
    render(<><RemoteApprovals /><NeedsYou items={[]} projectNames={{}} activeAgentId={null} onSelectItem={vi.fn()} /></>);
    expect(screen.getAllByText('Answer on Laptop.')).toHaveLength(2);
    // Reading the call is still possible; answering it isn't.
    expect(screen.getAllByRole('button').map((b) => b.dataset.testid)).toEqual(['dispatcher-remote-approval-raw-toggle', 'dispatcher-remote-approval-raw-toggle']);
  });

  it('opens a local Dispatcher wait while a remote card exists, and scrolls only its remote wait', () => {
    useAnnexClientStore.setState({ satellites: [{ ...satellite([]), snapshot: { pendingGrantRequests: [{ hostLabel: 'Mac Mini', requestId: 'private', kind: 'call', createdAt: REQUEST.requestedAt }] } }] } as never);
    const agent = { id: 'dispatcher', projectId: '__dispatcher__', name: 'Dispatcher', kind: 'durable', status: 'running' } as import('../../../shared/types').Agent;
    const select = vi.fn();
    const item = { agent, reason: 'grant_request' as const, message: 'Allow a local operation', at: 0 };
    const { rerender } = render(<NeedsYou items={[item]} projectNames={{}} activeAgentId={null} onSelectItem={select} />);
    fireEvent.click(screen.getByTestId('needs-you-row-dispatcher'));
    expect(select).toHaveBeenCalledWith(item);
    const scroll = vi.fn();
    screen.getByTestId('host-only-approval').scrollIntoView = scroll;
    rerender(<NeedsYou items={[{ ...item, message: 'Waiting on Mac Mini.' }]} projectNames={{}} activeAgentId={null} onSelectItem={select} />);
    fireEvent.click(screen.getByTestId('needs-you-row-dispatcher'));
    expect(scroll).toHaveBeenCalledOnce();
    expect(select).toHaveBeenCalledTimes(1);
  });

  it('shows an app-owned local approval with no agent or Dispatcher', () => {
    const request = { requestId: 'app', agentId: '__app__', agentName: 'Clubhouse', projectPath: '__app__', kind: 'call', actions: ['settings.app.write'], where: 'app', createdAt: REQUEST.requestedAt, expiresAt: REQUEST.expiresAt } as GrantRequest;
    useGrantRequestStore.setState({ requests: { app: request } });
    useAnnexClientStore.setState({ satellites: [] } as never);
    render(<NeedsYou items={[]} projectNames={{}} activeAgentId={null} onSelectItem={vi.fn()} />);
    expect(screen.getByTestId('grant-request-app')).toBeInTheDocument();
    expect(screen.getByTestId('grant-request-allow')).toBeEnabled();
  });

  it('deduplicates a request per host when members or snapshots repeat', async () => {
    useAnnexClientStore.setState({ satellites: [satellite([REQUEST, REQUEST])] } as never);
    render(<RemoteApprovals />);
    await act(async () => {});
    expect(screen.getByTestId('dispatcher-remote-approval-count')).toHaveTextContent('1 of 1');
  });

  it('lists them with the computer first, and a person’s click answers on that computer', async () => {
    render(<RemoteApprovals />);
    await act(async () => {});
    const row = screen.getByTestId('dispatcher-remote-approval');
    // Who asks and exactly what it would run, before any Allow.
    expect(row.textContent).toContain('Laptop: docs-agent wants to run set_app_setting, which needs:');
    expect(row.textContent).toContain('Its reason: The user asked for updates to install themselves.');
    expect(row.textContent).toContain('Turns on auto-update.');
    expect(screen.getByTestId('dispatcher-remote-approval-structured-fields')).toHaveTextContent('KeyautoUpdateValueYes');
    expect(screen.queryByTestId('dispatcher-remote-approval-arguments')).toBeNull();
    fireEvent.click(screen.getByTestId('dispatcher-remote-approval-raw-toggle'));
    expect(screen.getByTestId('dispatcher-remote-approval-arguments').textContent).toBe(REQUEST.arguments);
    fireEvent.click(screen.getByTestId('dispatcher-remote-approval-allow_once'));
    await waitFor(() => expect(window.clubhouse.dispatcher.answerRemoteApproval).toHaveBeenCalledWith('laptop', 'gr_1', 'allow_once'));
    expect(screen.queryByTestId('dispatcher-remote-approval-allow_lasting')).toBeNull();
    // Taken there: no second answer while its next snapshot is on the way.
    await screen.findByTestId('dispatcher-remote-approval-answered');
    expect(screen.queryByTestId('dispatcher-remote-approval-decline')).toBeNull();
  });

  it('drops one answered on its own computer with that computer’s next snapshot', async () => {
    render(<RemoteApprovals />);
    await act(async () => {});
    act(() => useAnnexClientStore.setState({ satellites: [satellite([])] } as never));
    expect(screen.queryByTestId('dispatcher-remote-approval')).toBeNull();
  });

  it('says why an answer was refused there', async () => {
    window.clubhouse.dispatcher.answerRemoteApproval = vi.fn(async () => { throw new Error('It was already answered, or it ended, on that computer.'); });
    render(<RemoteApprovals />);
    await act(async () => {});
    fireEvent.click(screen.getByTestId('dispatcher-remote-approval-decline'));
    expect((await screen.findByTestId('dispatcher-remote-approval-error')).textContent).toContain('already answered');
  });

  it('shows all offered approvals without a member entry, and answers updates', async () => {
    useAnnexClientStore.setState({ satellites: [satellite([{ ...REQUEST, update: { version: '1.0.0', workingAgents: [] } }])] } as never);
    render(<NeedsYou items={[]} projectNames={{}} activeAgentId={null} onSelectItem={vi.fn()} />);
    expect(screen.getByTestId('needs-you')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Restart when idle'));
    await waitFor(() => expect(window.clubhouse.dispatcher.answerRemoteApproval).toHaveBeenCalledWith('laptop', REQUEST.requestId, 'allow_once', undefined, 'when_idle'));
  });

  it.each(['disconnected', 'unpaired'] as const)('hides approvals while their origin is %s', (state) => {
    useAnnexClientStore.setState({ satellites: [{ ...satellite([REQUEST], state === 'disconnected' ? 'disconnected' : 'connected'), needsPairing: state === 'unpaired' }] } as never);
    render(<RemoteApprovals />);
    expect(screen.queryByTestId('dispatcher-remote-approval')).toBeNull();
  });

  it('withholds cached rows after a reconnect until a fresh snapshot receipt arrives (#5791)', async () => {
    const pending = { hostLabel: 'Mac Mini', requestId: 'private', kind: 'call', createdAt: REQUEST.requestedAt };
    const cached = { ...satellite([REQUEST]), snapshotReceipt: undefined, snapshot: { grantRequests: [REQUEST], pendingGrantRequests: [pending] } };
    useAnnexClientStore.setState({ satellites: [cached] } as never);
    const { result } = renderHook(() => useFollowerApprovals());
    await act(async () => {});
    expect(result.current).toEqual([]);
    expect(isFollowerApprovalPending('laptop', REQUEST.requestId)).toBe(false);
    expect(rendererLog).toHaveBeenCalledWith('core:dispatcher', 'info', 'Remote approval hidden', {
      meta: { machine: 'laptop', requestId: REQUEST.requestId, reason: 'awaiting_snapshot' },
    });
    act(() => useAnnexClientStore.setState({ satellites: [{ ...cached, snapshotReceipt: 'receipt-2' }] } as never));
    expect(result.current.map((item) => item.request?.requestId ?? item.pending?.requestId).sort()).toEqual(['gr_1', 'private']);
    expect(isFollowerApprovalPending('laptop', REQUEST.requestId)).toBe(true);
    expect(rendererLog).toHaveBeenCalledWith('core:dispatcher', 'info', 'Remote approval shown', {
      meta: { machine: 'laptop', requestId: REQUEST.requestId, reason: 'answerable' },
    });
  });

  it('shows the structured operation despite QA padding, and disables approval for unknown or oversized args', async () => {
    const machine = Array(16).fill('ab').join(':');
    const args = { padding: 'x'.repeat(4500), from: 'b', to: `sensitive@${machine}`, twoWay: true, allow: ['send_file', 'wake_agent'] };
    const padded = { ...REQUEST, requestId: 'actual', actions: ['connection.manage'], toolName: 'connect_agents', arguments: JSON.stringify(args, null, 2) } as MobileGrantRequest;
    useAnnexClientStore.setState({ satellites: [satellite([padded])] } as never);
    render(<RemoteApprovals />);
    await act(async () => {});
    const structured = screen.getByTestId('dispatcher-remote-connection-details');
    expect(structured).toHaveTextContent(args.to);
    expect(structured).toHaveTextContent('from');
    expect(structured).toHaveTextContent('to');
    expect(structured).toHaveTextContent('twoWay');
    expect(structured).toHaveTextContent('true');
    expect(structured).toHaveTextContent('send_file');
    expect(structured).toHaveTextContent('wake_agent');
    expect(screen.getByTestId('dispatcher-remote-approval-allow_once')).toBeDisabled();
    expect(screen.getByTestId('dispatcher-remote-approval')).toHaveTextContent('Answer on Laptop.');
    fireEvent.click(screen.getByTestId('dispatcher-remote-approval-allow_once'));
    expect(window.clubhouse.dispatcher.answerRemoteApproval).not.toHaveBeenCalled();
    // Extra keys remain reviewable when the full arguments fit.
    act(() => useAnnexClientStore.setState({ satellites: [satellite([{ ...padded, arguments: JSON.stringify({ ...args, padding: '' }) }])] } as never));
    expect(screen.getByTestId('dispatcher-remote-approval-allow_once')).toBeEnabled();
  });

  it.each(['{', JSON.stringify({ from: 'b', to: 'a', allow: 'send_file' })])('disables Allow when connection args cannot be represented: %s', async (argumentsText) => {
    useAnnexClientStore.setState({ satellites: [satellite([{ ...REQUEST, actions: ['connection.manage'], toolName: 'connect_agents', arguments: argumentsText }])] } as never);
    render(<RemoteApprovals />);
    await act(async () => {});
    expect(screen.getByTestId('dispatcher-remote-approval-allow_once')).toBeDisabled();
    expect(screen.getByTestId('dispatcher-remote-approval')).toHaveTextContent('Answer on Laptop.');
    fireEvent.click(screen.getByTestId('dispatcher-remote-approval-allow_once'));
    expect(window.clubhouse.dispatcher.answerRemoteApproval).not.toHaveBeenCalled();
  });

  it('shows the full arguments beyond the old 4k display limit', async () => {
    useAnnexClientStore.setState({ satellites: [satellite([{ ...REQUEST, arguments: 'x'.repeat(5_000) }])] } as never);
    render(<RemoteApprovals />);
    await act(async () => {});
    const shown = screen.getByTestId('dispatcher-remote-approval-arguments').textContent!;
    expect(shown).toBe('x'.repeat(5_000));
    expect(screen.getByTestId('dispatcher-remote-approval-allow_once')).toBeEnabled();
  });
});

describe('a queue of approvals from other computers answers the one acted on (#3606)', () => {
  const NEXT = { ...REQUEST, requestId: 'gr_2', requestedAt: '2026-11-13T10:05:00.000Z', summary: 'Asks to run a much longer call with several arguments.', answers: ['allow_once', 'allow_lasting', 'decline'] } as MobileGrantRequest;
  const rows = () => screen.getAllByTestId('dispatcher-remote-approval');

  it('a click aimed at the head request does not answer the one that takes its place', async () => {
    useAnnexClientStore.setState({ satellites: [satellite([REQUEST, NEXT])] } as never);
    render(<RemoteApprovals />);
    await act(async () => {});
    const oldAllow = within(rows()[0]).getByTestId('dispatcher-remote-approval-allow_once');
    fireEvent.click(oldAllow);
    await screen.findByTestId('dispatcher-remote-approval-answered');
    // Its computer's next snapshot drops it; the next request moves up.
    act(() => useAnnexClientStore.setState({ satellites: [satellite([NEXT])] } as never));
    expect(rows()).toHaveLength(1);
    fireEvent.click(oldAllow);
    expect(window.clubhouse.dispatcher.answerRemoteApproval).toHaveBeenCalledTimes(1);
    fireEvent.click(within(rows()[0]).getByTestId('dispatcher-remote-approval-allow_lasting'));
    await waitFor(() => expect(window.clubhouse.dispatcher.answerRemoteApproval).toHaveBeenLastCalledWith('laptop', 'gr_2', 'allow_lasting'));
    expect(window.clubhouse.dispatcher.answerRemoteApproval).toHaveBeenCalledTimes(2);
  });

  it('a double click answers at most one request: the second press is not a click on the next row', async () => {
    useAnnexClientStore.setState({ satellites: [satellite([REQUEST, NEXT])] } as never);
    render(<RemoteApprovals />);
    await act(async () => {});
    fireEvent.click(within(rows()[0]).getByTestId('dispatcher-remote-approval-allow_once'), { detail: 1 });
    await screen.findByTestId('dispatcher-remote-approval-answered');
    act(() => useAnnexClientStore.setState({ satellites: [satellite([NEXT])] } as never));
    fireEvent.click(within(rows()[0]).getByTestId('dispatcher-remote-approval-allow_once'), { detail: 2 });
    expect(window.clubhouse.dispatcher.answerRemoteApproval).toHaveBeenCalledExactlyOnceWith('laptop', 'gr_1', 'allow_once');
    fireEvent.click(within(rows()[0]).getByTestId('dispatcher-remote-approval-allow_once'), { detail: 1 });
    await waitFor(() => expect(window.clubhouse.dispatcher.answerRemoteApproval).toHaveBeenLastCalledWith('laptop', 'gr_2', 'allow_once'));
  });

  it('an update and a later approval both advance through the same queue', async () => {
    const update = { ...REQUEST, requestId: 'gr_u', update: { version: '1.0.0', workingAgents: [] } };
    useAnnexClientStore.setState({ satellites: [satellite([update, NEXT])] } as never);
    render(<RemoteApprovals />);
    fireEvent.click(screen.getByText('Cancel'));
    await waitFor(() => expect(window.clubhouse.dispatcher.answerRemoteApproval).toHaveBeenCalledWith('laptop', 'gr_u', 'decline'));
    await waitFor(() => expect(rows()[0]).toHaveTextContent('much longer call'));
  });

  it('an answered request does not block the next; focus goes to the count, and a repeated key answers nothing more', async () => {
    useAnnexClientStore.setState({ satellites: [satellite([REQUEST, NEXT])] } as never);
    render(<RemoteApprovals />);
    await act(async () => {});
    const user = userEvent.setup();
    within(rows()[0]).getByTestId('dispatcher-remote-approval-allow_once').focus();
    // Two quick presses, then a held key.
    await user.keyboard('{Enter}{Enter}');
    await user.keyboard('{Enter>4}{/Enter}');
    // Its computer's snapshot hasn't dropped it, and the next request is already the head, still open.
    await waitFor(() => expect(rows()[0].textContent).toContain('much longer call'));
    expect(screen.getByTestId('dispatcher-remote-approval-answered')).toBeInTheDocument();
    const counter = screen.getByRole('group', { name: 'Remote approval request counter' });
    expect(counter.textContent).toBe('1 of 1');
    expect(counter).not.toHaveTextContent('Previous request answered.');
    expect(screen.getByRole('status')).toContainElement(counter);
    expect(screen.getByRole('status')).toContainElement(screen.getByTestId('dispatcher-remote-approval-answered'));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('status')));
    expect(window.clubhouse.dispatcher.answerRemoteApproval).toHaveBeenCalledExactlyOnceWith('laptop', 'gr_1', 'allow_once');
  });

  it('keeps the count in a status region that takes focus when the last request is answered', async () => {
    render(<RemoteApprovals />);
    await act(async () => {});
    // Mounted with one request too, for a screen reader to hear the count change.
    expect(screen.getByRole('status')).toHaveTextContent('1 of 1');
    const user = userEvent.setup();
    within(rows()[0]).getByTestId('dispatcher-remote-approval-allow_once').focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('status')));
    expect(screen.getByRole('status')).toHaveTextContent('Previous request answered.');
  });

  it('clears the Answered notice when the head advances for any other reason', async () => {
    const third = { ...NEXT, requestId: 'gr_3', requestedAt: '2026-11-13T10:10:00.000Z', summary: 'Asks for a third thing.' } as MobileGrantRequest;
    useAnnexClientStore.setState({ satellites: [satellite([REQUEST, NEXT, third])] } as never);
    render(<RemoteApprovals />);
    await act(async () => {});
    fireEvent.click(within(rows()[0]).getByTestId('dispatcher-remote-approval-allow_once'));
    await waitFor(() => expect(rows()[0].textContent).toContain('much longer call'));
    expect(screen.getByTestId('dispatcher-remote-approval-answered')).toBeInTheDocument();
    // The next one is answered on its own computer: the head moves on, and the notice about the first goes.
    act(() => useAnnexClientStore.setState({ satellites: [satellite([third])] } as never));
    await waitFor(() => expect(rows()[0].textContent).toContain('third thing'));
    expect(screen.queryByTestId('dispatcher-remote-approval-answered')).toBeNull();
  });

  it('cancels the repeats of a held Enter or Space on an answer button', async () => {
    render(<RemoteApprovals />);
    await act(async () => {});
    const allow = screen.getByTestId('dispatcher-remote-approval-allow_once');
    expect(fireEvent.keyDown(allow, { key: 'Enter', repeat: true })).toBe(false);
    expect(fireEvent.keyDown(allow, { key: ' ', repeat: true })).toBe(false);
    expect(fireEvent.keyDown(allow, { key: 'Enter', repeat: false })).toBe(true);
  });

  it('refuses an answer for a request that left its snapshot, before the row has redrawn', async () => {
    useAnnexClientStore.setState({ satellites: [satellite([REQUEST, NEXT])] } as never);
    render(<RemoteApprovals />);
    await act(async () => {});
    const stale = within(rows()[0]).getByTestId('dispatcher-remote-approval-allow_once');
    // The snapshot changed; React has not drawn it yet, so the old button is still there.
    useAnnexClientStore.setState({ satellites: [satellite([NEXT])] } as never);
    fireEvent.click(stale);
    expect(window.clubhouse.dispatcher.answerRemoteApproval).not.toHaveBeenCalled();
  });

  it('sends one answer per activation, even for two presses in the same tick', async () => {
    render(<RemoteApprovals />);
    await act(async () => {});
    const button = screen.getByTestId('dispatcher-remote-approval-allow_once');
    act(() => { button.click(); button.click(); });
    await screen.findByTestId('dispatcher-remote-approval-answered');
    expect(window.clubhouse.dispatcher.answerRemoteApproval).toHaveBeenCalledExactlyOnceWith('laptop', 'gr_1', 'allow_once');
  });

  it('a failed answer says why, keeps the request, and the retry answers the same one', async () => {
    window.clubhouse.dispatcher.answerRemoteApproval = vi.fn()
      .mockRejectedValueOnce(new Error('Laptop did not answer.'))
      .mockResolvedValue(undefined);
    useAnnexClientStore.setState({ satellites: [satellite([REQUEST, NEXT])] } as never);
    render(<RemoteApprovals />);
    await act(async () => {});
    const user = userEvent.setup();
    const decline = within(rows()[0]).getByTestId('dispatcher-remote-approval-decline');
    decline.focus();
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent('Laptop did not answer.');
    await waitFor(() => expect(within(rows()[0]).getByTestId('dispatcher-remote-approval-decline')).toBeEnabled());
    await user.click(within(rows()[0]).getByTestId('dispatcher-remote-approval-decline'));
    await screen.findByTestId('dispatcher-remote-approval-answered');
    expect(vi.mocked(window.clubhouse.dispatcher.answerRemoteApproval).mock.calls).toEqual([['laptop', 'gr_1', 'decline'], ['laptop', 'gr_1', 'decline']]);
  });

  it('shows the oldest request with how many wait, and keyboard activation answers it', async () => {
    useAnnexClientStore.setState({ satellites: [satellite([NEXT, REQUEST])] } as never);
    render(<RemoteApprovals />);
    await act(async () => {});
    // One block, the oldest first, with the count behind it; its answers are the last thing in it.
    expect(rows()).toHaveLength(1);
    expect(screen.getByTestId('dispatcher-remote-approval-count')).toHaveTextContent('1 of 2');
    expect(rows()[0].textContent).toContain('docs-agent wants to run set_app_setting');
    const buttons = within(rows()[0]).getAllByRole('button');
    expect(buttons.map((b) => b.getAttribute('data-testid'))).toEqual(['dispatcher-remote-approval-raw-toggle', 'dispatcher-remote-approval-allow_once', 'dispatcher-remote-approval-decline']);
    expect(rows()[0].lastElementChild).toContainElement(buttons[2]);
    expect(rows()[0].lastElementChild).not.toContainElement(buttons[0]);
    const user = userEvent.setup();
    buttons[1].focus();
    await user.keyboard(' ');
    await waitFor(() => expect(window.clubhouse.dispatcher.answerRemoteApproval).toHaveBeenCalledExactlyOnceWith('laptop', 'gr_1', 'allow_once'));
  });
});

describe('the Dispatcher row in Needs you (#3354)', () => {
  const remote = (n: number) => Array.from({ length: n }, (_, i) => ({ machine: 'laptop', machineName: 'Laptop', request: { ...REQUEST, requestId: `gr_${i}` } }));
  const local = (n: number) => Array.from({ length: n }, (_, i) => ({
    requestId: `lg_${i}`, kind: 'grant', agentId: 'disp', agentName: 'Rosie', actions: ['device.manage'], where: 'the app', createdAt: '2026-11-13T09:00:00.000Z',
  })) as unknown as GrantRequest[];

  it('counts this computer’s requests and the other computers’ together', () => {
    expect(dispatcherNeedsYouLine([], [])).toBeNull();
    expect(dispatcherNeedsYouLine([], remote(3))!.message).toBe(`Laptop: docs-agent w${SUMMARY.slice(1)} (and 2 more)`);
    expect(dispatcherNeedsYouLine(local(1), remote(2))).toEqual({ message: expect.stringMatching(/\(3 requests, 2 from other computers\)$/), at: Date.parse('2026-11-13T09:00:00.000Z') });
    expect(dispatcherNeedsYouLine(local(2), [])!.message).toMatch(/\(2 requests\)$/);
    // A bad time sorts first rather than breaking the order.
    expect(dispatcherNeedsYouLine([], [{ ...remote(1)[0], request: { ...REQUEST, requestedAt: 'soon' } }])!.at).toBe(0);
  });
});


it('shows save-as-patch mode in the same local and remote review component', () => {
  const request = { ...REQUEST, toolName: 'agent.deleteWithPatch', deleteReview: { items: [{ index: 0, requestedProject: '/work', requestedAgent: 'a', status: 'ready' as const, mode: 'save-patch' as const, worktree: 'delete' as const, helpers: 'keep' as const, force: false, helperTargets: [] }] } };
  useAnnexClientStore.setState({ satellites: [satellite([request])] } as never);
  render(<RemoteApprovals />);
  expect(screen.getByLabelText('Deletion batch review')).toHaveTextContent('Save as patch, then delete');
  expect(screen.getByTestId('dispatcher-remote-approval-allow_once')).toBeEnabled();
});
it('shows a newer-client fallback with no answer control', () => {
  useAnnexClientStore.setState({ satellites: [satellite([{ ...REQUEST, deleteReview: undefined, reviewUnavailable: true, reviewUnavailableReason: 'newer_client', answers: [] }])] } as never);
  render(<RemoteApprovals />);
  expect(screen.getByText('Review on a newer Clubhouse.')).toBeInTheDocument();
  // Reading the call is still possible; answering it isn't.
  expect(screen.getAllByRole('button').map((b) => b.dataset.testid)).toEqual(['dispatcher-remote-approval-raw-toggle']);
});
