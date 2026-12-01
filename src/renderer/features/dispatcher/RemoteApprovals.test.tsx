import { NeedsYou } from '../../chrome/sidebar/NeedsYou';
import { createHash, webcrypto } from 'node:crypto';
import { connectionApprovalView, reviewApprovalView } from '../../../shared/approval-routing';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { DispatcherLeadState } from '../../../shared/dispatcher-lead';
import type { MobileGrantRequest } from '../../../shared/mobile-control';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { _resetLeadStoreForTesting, useLeadStore } from './leadStore';
import { RemoteApprovals, approvalLine, dispatcherNeedsYouLine } from './RemoteApprovals';
import { describeGrantRequest, type GrantRequest } from '../../../shared/grant-requests';
import { rendererLog } from '../../plugins/renderer-logger';

vi.mock('../../plugins/renderer-logger', () => ({ rendererLog: vi.fn() }));

const LEAD: DispatcherLeadState = {
  available: true, canChoose: true, role: 'lead', following: false, tookBack: false,
  lead: { machine: 'desk', name: 'Desk', self: true, online: true, dispatcherOn: true },
  choices: [
    { machine: 'desk', name: 'Desk', self: true, online: true, dispatcherOn: true },
    { machine: 'laptop', name: 'Laptop', self: false, online: true, dispatcherOn: true },
  ],
  confirmedBy: ['Laptop'], waitingOn: [], clearedFor: null, changedByName: 'Desk', changedAt: '2026-11-13T10:00:00.000Z',
  leadLastSeen: null, outbox: { waiting: 0, oldestAt: null, expired: 0, failed: null },
};
// The summary as Laptop's snapshot really words it: no agent name, no arguments.
const SUMMARY = describeGrantRequest({ kind: 'call', actions: ['settings.app.write'], toolName: 'set_app_setting', where: 'the app' });
const REQUEST = {
  requestId: 'gr_1', kind: 'call', projectId: 'p1', agent: { agentId: 'docs', name: 'docs-agent' }, actions: ['settings.app.write'], actionLabels: ['Change app settings'],
  where: 'the app', toolName: 'set_app_setting', target: null, summary: SUMMARY, detail: 'Turns on auto-update.',
  arguments: '{\n  "key": "autoUpdate",\n  "value": true\n}', reason: 'The user asked for updates to install themselves.',
  allowEffect: 'Allows this one push.', requestedAt: '2026-11-13T10:00:00.000Z', expiresAt: '2026-11-14T10:00:00.000Z', answers: ['allow_once', 'decline'],
} as MobileGrantRequest;
const satellite = (grantRequests: MobileGrantRequest[], state = 'connected') => ({
  id: 'sat-laptop', alias: 'Laptop', icon: 'computer', color: 'indigo', fingerprint: 'LAPTOP', state, host: 'h', mainPort: 1, pairingPort: 2, lastError: null,
  snapshot: { grantRequests },
});

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto);
  _resetLeadStoreForTesting();
  window.clubhouse.dispatcher.getLead = vi.fn(async () => useLeadStore.getState().state!);
  window.clubhouse.dispatcher.answerRemoteApproval = vi.fn(async () => {});
  useLeadStore.setState({ state: LEAD });
  useAnnexClientStore.setState({ satellites: [satellite([REQUEST])] } as never);
});

describe('approvals from other computers in the lead’s chat (#3354)', () => {
  it('shows Browser approval on any paired desktop, with full code, expiry and reviewed digest', async () => {
    useLeadStore.setState({ state: { ...LEAD, role: 'follower' } });
    const expression = 'fetch("/api");' + ' '.repeat(600) + 'document.cookie';
    const request = { ...REQUEST, browserEvaluateReview: { agentId: 'docs', widgetId: 'widget', webContentsId: 42, url: 'https://example.com/', uniqueContextId: 'ctx', expression } };
    useAnnexClientStore.setState({ satellites: [satellite([request])] } as never);
    render(<NeedsYou items={[]} projectNames={{}} activeAgentId={null} onSelect={() => {}} />);
    expect(screen.getByTestId('browser-evaluate-review').querySelector('pre')?.textContent).toBe(expression);
    expect(window.clubhouse.dispatcher.answerRemoteApproval).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('dispatcher-remote-approval-allow_once'));
    const digest = createHash('sha256').update(reviewApprovalView(request)!.canonical!).digest('hex');
    await waitFor(() => expect(window.clubhouse.dispatcher.answerRemoteApproval).toHaveBeenCalledWith('laptop', 'gr_1', 'allow_once', digest));
  });

  it('logs visibility changes and hidden reasons without request content', async () => {
    useLeadStore.setState({ state: { ...LEAD, role: 'peer', lead: null } });
    const { rerender } = render(<RemoteApprovals />);
    await act(async () => {});
    expect(rendererLog).toHaveBeenCalledWith('core:dispatcher', 'info', 'Remote approval shown', {
      meta: { machine: 'laptop', requestId: 'gr_1', reason: 'answerable', role: 'peer' },
    });
    const count = vi.mocked(rendererLog).mock.calls.length;
    rerender(<RemoteApprovals />);
    expect(rendererLog).toHaveBeenCalledTimes(count);
    act(() => useAnnexClientStore.setState({ satellites: [satellite([REQUEST], 'disconnected')] } as never));
    expect(rendererLog).toHaveBeenLastCalledWith('core:dispatcher', 'info', 'Remote approval hidden', {
      meta: { machine: 'laptop', requestId: 'gr_1', reason: 'offline', role: 'peer' },
    });
    expect(JSON.stringify(vi.mocked(rendererLog).mock.calls)).not.toContain(REQUEST.reason);
    expect(JSON.stringify(vi.mocked(rendererLog).mock.calls)).not.toContain(REQUEST.arguments);
    expect(JSON.stringify(vi.mocked(rendererLog).mock.calls)).not.toContain(REQUEST.agent.name);
  });

  it('shows an eligible remote request with no elected lead and sends only the clicked answer', async () => {
    useLeadStore.setState({ state: { ...LEAD, role: 'peer', lead: null } });
    render(<RemoteApprovals />);
    await act(async () => {});
    expect(screen.getByTestId('dispatcher-remote-approval')).toHaveTextContent('Laptop:');
    expect(window.clubhouse.dispatcher.answerRemoteApproval).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('dispatcher-remote-approval-allow_once'));
    await waitFor(() => expect(window.clubhouse.dispatcher.answerRemoteApproval).toHaveBeenCalledWith('laptop', 'gr_1', 'allow_once'));
  });

  it('shows a minimal host-only pending entry without controls or hidden content', async () => {
    useLeadStore.setState({ state: { ...LEAD, role: 'peer', lead: null } });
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
    render(<NeedsYou items={[]} projectNames={{}} activeAgentId={null} onSelect={vi.fn()} />);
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
    render(<><RemoteApprovals /><NeedsYou items={[]} projectNames={{}} activeAgentId={null} onSelect={vi.fn()} /></>);
    expect(screen.getAllByText('Answer on Laptop.')).toHaveLength(2);
    expect(screen.queryAllByRole('button')).toHaveLength(0);
  });

  it('opens a local Dispatcher wait while a remote card exists, and scrolls only its remote wait', () => {
    useAnnexClientStore.setState({ satellites: [{ ...satellite([]), snapshot: { pendingGrantRequests: [{ hostLabel: 'Mac Mini', requestId: 'private', kind: 'call', createdAt: REQUEST.requestedAt }] } }] } as never);
    const agent = { id: 'dispatcher', projectId: '__dispatcher__', name: 'Dispatcher', kind: 'durable', status: 'running' } as import('../../../shared/types').Agent;
    const select = vi.fn();
    const item = { agent, reason: 'grant_request' as const, message: 'Allow a local operation', at: 0 };
    const { rerender } = render(<NeedsYou items={[item]} projectNames={{}} activeAgentId={null} onSelect={select} />);
    fireEvent.click(screen.getByTestId('needs-you-row-dispatcher'));
    expect(select).toHaveBeenCalledWith(agent);
    const scroll = vi.fn();
    screen.getByTestId('host-only-approval').scrollIntoView = scroll;
    rerender(<NeedsYou items={[{ ...item, message: 'Waiting on Mac Mini.' }]} projectNames={{}} activeAgentId={null} onSelect={select} />);
    fireEvent.click(screen.getByTestId('needs-you-row-dispatcher'));
    expect(scroll).toHaveBeenCalledOnce();
    expect(select).toHaveBeenCalledTimes(1);
  });

  it('deduplicates a request per host when members or snapshots repeat', async () => {
    useLeadStore.setState({ state: { ...LEAD, choices: [...LEAD.choices, LEAD.choices[1]] } });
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
    expect(screen.getByTestId('dispatcher-remote-approval-arguments').textContent).toContain('"key": "autoUpdate"');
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

  it('shows nothing on a follower or a peer, or from an offline computer, and leaves an update to its computer', async () => {
    useLeadStore.setState({ state: { ...LEAD, role: 'follower' } });
    const { rerender } = render(<RemoteApprovals />);
    await act(async () => {});
    expect(screen.queryByTestId('dispatcher-remote-approvals')).toBeNull();
    act(() => useLeadStore.setState({ state: LEAD }));
    act(() => useAnnexClientStore.setState({ satellites: [satellite([REQUEST], 'disconnected')] } as never));
    rerender(<RemoteApprovals />);
    expect(screen.queryByTestId('dispatcher-remote-approvals')).toBeNull();
    act(() => useAnnexClientStore.setState({ satellites: [satellite([{ ...REQUEST, update: {} as never }])] } as never));
    expect(screen.getByTestId('dispatcher-remote-approval').textContent).toContain('Answer on Laptop.');
    expect(approvalLine({ machine: 'laptop', machineName: 'Laptop', request: REQUEST })).toBe(`Laptop: docs-agent w${SUMMARY.slice(1)}`);
  });

  it.each(['follower', 'peer'] as const)('shows only connections involving this %s, attributed to the requesting computer', async (role) => {
    const machine = Array(16).fill('ab').join(':');
    const connection = { ...REQUEST, requestId: 'gr_connection', actions: ['connection.manage'], toolName: 'connect_agents', summary: 'Wants to connect agents.', arguments: JSON.stringify({ from: 'dispatcher', to: `missing@${machine.toUpperCase()}` }) } as MobileGrantRequest;
    useLeadStore.setState({ state: { ...LEAD, role, choices: LEAD.choices.map((c) => c.self ? { ...c, machine } : c) } });
    useAnnexClientStore.setState({ satellites: [satellite([REQUEST, connection])] } as never);
    render(<RemoteApprovals />);
    await act(async () => {});
    expect(screen.getAllByTestId('dispatcher-remote-approval')).toHaveLength(1);
    expect(screen.getByTestId('dispatcher-remote-approval')).toHaveTextContent('Laptop: docs-agent wants to connect agents.');
    expect(screen.queryByText(/set_app_setting/)).toBeNull();
    expect(dispatcherNeedsYouLine([], [{ machine: 'laptop', machineName: 'Laptop', request: connection }])?.message).toContain('Laptop: docs-agent');
    fireEvent.click(screen.getByTestId('dispatcher-remote-approval-allow_once'));
    await waitFor(() => expect(window.clubhouse.dispatcher.answerRemoteApproval).toHaveBeenCalledWith('laptop', 'gr_connection', 'allow_once', createHash('sha256').update(connectionApprovalView(connection)!.canonical!).digest('hex')));
    act(() => useAnnexClientStore.setState({ satellites: [satellite([REQUEST])] } as never));
    expect(screen.queryByTestId('dispatcher-remote-approvals')).toBeNull();
  });

  it('hides an involving request when its origin is offline, unpaired or no longer a member', async () => {
    const machine = Array(16).fill('ab').join(':');
    const connection = { ...REQUEST, actions: ['connection.manage'], toolName: 'connect_agents', arguments: JSON.stringify({ from: `a@${machine}`, to: 'b' }) } as MobileGrantRequest;
    const state = { ...LEAD, role: 'follower' as const, choices: LEAD.choices.map((c) => c.self ? { ...c, machine } : c) };
    useLeadStore.setState({ state });
    useAnnexClientStore.setState({ satellites: [satellite([connection])] } as never);
    render(<RemoteApprovals />);
    await act(async () => {});
    expect(screen.getByTestId('dispatcher-remote-approval')).toBeTruthy();
    act(() => useAnnexClientStore.setState({ satellites: [satellite([connection], 'disconnected')] } as never));
    expect(screen.queryByTestId('dispatcher-remote-approval')).toBeNull();
    act(() => useAnnexClientStore.setState({ satellites: [{ ...satellite([connection]), needsPairing: true }] } as never));
    expect(screen.queryByTestId('dispatcher-remote-approval')).toBeNull();
    act(() => {
      useAnnexClientStore.setState({ satellites: [satellite([connection])] } as never);
      useLeadStore.setState({ state: { ...state, choices: state.choices.filter((c) => c.self) } });
    });
    expect(screen.queryByTestId('dispatcher-remote-approval')).toBeNull();
    expect(window.clubhouse.dispatcher.answerRemoteApproval).not.toHaveBeenCalled();
  });

  it('shows the structured operation despite QA padding, and disables approval for unknown or oversized args', async () => {
    const machine = Array(16).fill('ab').join(':');
    const args = { padding: 'x'.repeat(4500), from: 'b', to: `sensitive@${machine}`, twoWay: true, allow: ['send_file', 'wake_agent'] };
    const padded = { ...REQUEST, requestId: 'actual', actions: ['connection.manage'], toolName: 'connect_agents', arguments: JSON.stringify(args, null, 2) } as MobileGrantRequest;
    useLeadStore.setState({ state: { ...LEAD, role: 'follower', choices: LEAD.choices.map((c) => c.self ? { ...c, machine } : c) } });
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
    // Small unknown keys also fail closed; size alone is not the guard.
    act(() => useAnnexClientStore.setState({ satellites: [satellite([{ ...padded, arguments: JSON.stringify({ ...args, padding: '' }) }])] } as never));
    expect(screen.getByTestId('dispatcher-remote-approval-allow_once')).toBeDisabled();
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

  it('caps long arguments, and the full text stays on the computer it came from', async () => {
    useAnnexClientStore.setState({ satellites: [satellite([{ ...REQUEST, arguments: 'x'.repeat(5_000) }])] } as never);
    render(<RemoteApprovals />);
    await act(async () => {});
    const shown = screen.getByTestId('dispatcher-remote-approval-arguments').textContent!;
    expect(shown.length).toBeLessThan(4_100);
    expect(shown).toContain('the rest is on Laptop');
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

  it('a request only its own computer can answer does not hold up the ones behind it', async () => {
    const update = { ...REQUEST, requestId: 'gr_u', update: {} as never };
    useAnnexClientStore.setState({ satellites: [satellite([update, NEXT])] } as never);
    render(<RemoteApprovals />);
    await act(async () => {});
    // The update is oldest, but the answerable one shows, with the count over both and a line for the one that waits there.
    expect(rows()).toHaveLength(1);
    expect(rows()[0].textContent).toContain('much longer call');
    expect(screen.getByTestId('dispatcher-remote-approval-count')).toHaveTextContent('2 of 2');
    expect(screen.getByTestId('dispatcher-remote-approval-elsewhere')).toHaveTextContent('1 waiting on Laptop');
    fireEvent.click(within(rows()[0]).getByTestId('dispatcher-remote-approval-allow_lasting'));
    await waitFor(() => expect(window.clubhouse.dispatcher.answerRemoteApproval).toHaveBeenCalledExactlyOnceWith('laptop', 'gr_2', 'allow_lasting'));
    // Once it is answered, only the update is left: shown as before, to be answered on Laptop.
    await waitFor(() => expect(rows()[0].textContent).toContain('Answer on Laptop.'));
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
    expect(buttons.map((b) => b.getAttribute('data-testid'))).toEqual(['dispatcher-remote-approval-allow_once', 'dispatcher-remote-approval-decline']);
    expect(rows()[0].lastElementChild).toContainElement(buttons[1]);
    const user = userEvent.setup();
    buttons[0].focus();
    await user.keyboard(' ');
    await waitFor(() => expect(window.clubhouse.dispatcher.answerRemoteApproval).toHaveBeenCalledExactlyOnceWith('laptop', 'gr_1', 'allow_once'));
  });
});

describe('the lead’s Dispatcher row in Needs you (#3354)', () => {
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
