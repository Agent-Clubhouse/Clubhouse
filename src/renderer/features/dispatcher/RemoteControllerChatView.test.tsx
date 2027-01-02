import { Profiler } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ChatEvent } from '../../../shared/chat';
import type { ControllerChatPage, ControllerReadResult } from '../../../shared/controller-chat';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { useAnnexStore } from '../../stores/annexStore';
import type { AnnexDevice } from '../../../shared/types';
import { mergeControllerEvents, RemoteControllerChatView } from './RemoteControllerChatView';
import { devicesChanged, onDevicesChanged, resetDeviceSignalForTests } from '../../../main/services/annex-device-signal';

const message = (seq: number, text: string, sessionId = 's'): Extract<ChatEvent, { type: 'agent_message' }> =>
  ({ v: 2, agentId: 'work', sessionId, seq, ts: seq, type: 'agent_message', data: { messageId: `m${seq}`, text } });
function page(events: ChatEvent[] = [], rest: Partial<ControllerChatPage> = {}): Extract<ControllerReadResult<ControllerChatPage>, { status: 'ok' }> {
  return { status: 'ok' as const, value: { version: 1 as const, agentId: 'work', sessionId: 's', currentSessionId: 's', events,
    lastSeq: events[events.length - 1]?.seq ?? 0, nextBeforeSeq: null, nextAfterSeq: null, readOnly: true as const, ...rest } };
}
const read = () => vi.mocked(window.clubhouse.annexClient.controllerChatPage);
beforeEach(() => {
  useAnnexClientStore.setState({ satellites: [] });
  useAnnexStore.setState({ devices: [] });
  vi.spyOn(window.clubhouse.annex, 'listDevices').mockResolvedValue([]);
  vi.spyOn(window.clubhouse.annex, 'onDevicesChanged').mockReturnValue(() => {});
  read().mockResolvedValue(page());
  vi.mocked(window.clubhouse.annexClient.controllerChatSessions).mockResolvedValue({ status: 'ok', value: { sessions: [] } });
});
afterEach(() => {
  cleanup();
  vi.mocked(window.clubhouse.annex.listDevices).mockRestore();
  vi.mocked(window.clubhouse.annex.onDevicesChanged).mockRestore();
  resetDeviceSignalForTests();
  vi.useRealTimers();
});

describe('remote controller desktop chat', () => {
  it.each(['accepted-only', 'mixed'] as const)('reloads the readonly controller after %s control readiness recovers without a main connection', async (mode) => {
    const reach: NonNullable<AnnexDevice['reach']> & { acceptedControl: boolean } = {
      outbound: { state: 'up', via: mode === 'mixed' ? 'direct' : 'reverse' },
      inbound: { state: 'up' }, acceptedControl: true,
    };
    const device: AnnexDevice = {
      fingerprint: 'peer', alias: 'Peer', icon: 'computer', color: 'indigo', role: 'member', kind: 'desktop',
      state: 'connected', pairedAt: '', lastSeen: '', problem: null, reach,
    };
    const withdrawnReach: typeof reach = {
      acceptedControl: false,
      outbound: { state: mode === 'mixed' ? 'up' : 'down', ...(mode === 'mixed' && { via: 'direct' }) },
      inbound: { state: mode === 'mixed' ? 'up' : 'down', ...(mode === 'mixed' && { via: 'reverse' }) },
    };
    const withdrawn = { ...device, reach: withdrawnReach };
    vi.mocked(window.clubhouse.annex.listDevices).mockResolvedValue([withdrawn]);
    useAnnexStore.setState({ devices: [withdrawn] });
    read().mockResolvedValueOnce({ status: 'offline' }).mockResolvedValue(page([message(1, 'Reverse recovery')]));
    render(<RemoteControllerChatView machine="peer" />);
    expect(await screen.findByText(/That computer is offline/)).toBeInTheDocument();
    await act(async () => { useAnnexStore.setState({ devices: [device] }); });
    expect(await screen.findByText('Reverse recovery')).toBeInTheDocument();
    expect(read()).toHaveBeenCalledTimes(2);
    expect(useAnnexClientStore.getState().satellites).toEqual([]);
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it.each(['accepted-only', 'mixed'] as const)('suppresses a late controller result when %s control readiness is withdrawn', async (mode) => {
    const reach: NonNullable<AnnexDevice['reach']> & { acceptedControl: boolean } = {
      outbound: { state: 'up', via: mode === 'mixed' ? 'direct' : 'reverse' },
      inbound: { state: 'up' }, acceptedControl: true,
    };
    const device: AnnexDevice = {
      fingerprint: 'peer', alias: 'Peer', icon: 'computer', color: 'indigo', role: 'member', kind: 'desktop',
      state: 'connected', pairedAt: '', lastSeen: '', problem: null, reach,
    };
    const withdrawnReach: typeof reach = {
      acceptedControl: false,
      outbound: { state: mode === 'mixed' ? 'up' : 'down', ...(mode === 'mixed' && { via: 'direct' }) },
      inbound: { state: mode === 'mixed' ? 'up' : 'down', ...(mode === 'mixed' && { via: 'reverse' }) },
    };
    let finish!: (result: ReturnType<typeof page>) => void;
    vi.mocked(window.clubhouse.annex.listDevices).mockResolvedValue([device]);
    useAnnexStore.setState({ devices: [device] });
    read().mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValue({ status: 'offline' });
    render(<RemoteControllerChatView machine="peer" />);
    await waitFor(() => expect(read()).toHaveBeenCalledTimes(1));
    await act(async () => { useAnnexStore.setState({ devices: [{ ...device, reach: withdrawnReach }] }); });
    expect(await screen.findByText(/That computer is offline/)).toBeInTheDocument();
    await act(async () => { finish(page([message(1, 'Retired private result')])); });
    expect(screen.queryByText('Retired private result')).toBeNull();
    expect(read()).toHaveBeenCalledTimes(2);
  });

  it('does not restart an accepted controller read for presentation or unrelated peer updates', async () => {
    const reach: NonNullable<AnnexDevice['reach']> & { acceptedControl: boolean } = {
      outbound: { state: 'up', via: 'reverse' }, inbound: { state: 'up' }, acceptedControl: true,
    };
    const device: AnnexDevice = {
      fingerprint: 'peer', alias: 'Peer', icon: 'computer', color: 'indigo', role: 'member', kind: 'desktop',
      state: 'connected', pairedAt: '', lastSeen: '', problem: null, reach,
    };
    vi.mocked(window.clubhouse.annex.listDevices).mockResolvedValue([device]);
    useAnnexStore.setState({ devices: [device] });
    render(<RemoteControllerChatView machine="peer" />);
    await screen.findByText('This session has no messages.');
    const updatedReach: typeof reach = { ...reach, outbound: { state: 'up', via: 'direct' } };
    await act(async () => {
      useAnnexStore.setState({ devices: [{ ...device, reach: updatedReach }, { ...device, fingerprint: 'other' }] });
    });
    expect(read()).toHaveBeenCalledTimes(1);
  });

  it('recovers after accepted withdrawal and recovery coalesce into one actual device notification burst', async () => {
    vi.useFakeTimers();
    const reach: NonNullable<AnnexDevice['reach']> & { acceptedControlRevision: number } = {
      outbound: { state: 'up', via: 'reverse' }, inbound: { state: 'up' },
      acceptedControl: true, acceptedControlRevision: 1,
    };
    let device: AnnexDevice = {
      fingerprint: 'peer', alias: 'Peer', icon: 'computer', color: 'indigo', role: 'member', kind: 'desktop',
      state: 'connected', pairedAt: '', lastSeen: '', problem: null, reach,
    };
    vi.mocked(window.clubhouse.annex.listDevices).mockResolvedValue([device]);
    useAnnexStore.setState({ devices: [device] });
    let finish!: (result: ControllerReadResult<ControllerChatPage>) => void;
    read().mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValue(page([message(1, 'Coalesced recovery')]));
    const published: AnnexDevice[] = [];
    onDevicesChanged(() => { published.push(device); useAnnexStore.setState({ devices: [device] }); });
    await act(async () => { render(<RemoteControllerChatView machine="peer" />); });
    await act(async () => {
      device = { ...device, reach: { ...reach, acceptedControl: false, acceptedControlRevision: 2 } };
      devicesChanged();
      device = { ...device, reach: { ...reach, acceptedControlRevision: 3 } };
      devicesChanged();
      finish({ status: 'offline' });
    });
    expect(screen.getByText(/That computer is offline/)).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    expect(published).toHaveLength(1);
    expect(published[0].reach?.acceptedControl).toBe(true);
    expect(screen.getByText('Coalesced recovery')).toBeInTheDocument();
    expect(read()).toHaveBeenCalledTimes(2);
  });

  it('does not restart direct reads for accepted-control revisions while the main connection remains connected', async () => {
    const reach: NonNullable<AnnexDevice['reach']> = {
      outbound: { state: 'up' }, inbound: { state: 'up' }, acceptedControl: true, acceptedControlRevision: 1,
    };
    const device: AnnexDevice = {
      fingerprint: 'peer', alias: 'Peer', icon: 'computer', color: 'indigo', role: 'member', kind: 'desktop',
      state: 'connected', pairedAt: '', lastSeen: '', problem: null, reach,
    };
    useAnnexClientStore.setState({ satellites: [{
      id: 'peer', fingerprint: 'peer', alias: 'Peer', icon: 'computer', color: 'indigo', state: 'connected',
      host: '127.0.0.1', mainPort: 1, pairingPort: 2, snapshot: null, lastError: null,
    }] });
    useAnnexStore.setState({ devices: [device] });
    vi.mocked(window.clubhouse.annex.listDevices).mockResolvedValue([device]);
    render(<RemoteControllerChatView machine="peer" />);
    await screen.findByText('This session has no messages.');
    await act(async () => {
      useAnnexStore.setState({ devices: [{ ...device, reach: { ...reach, acceptedControlRevision: 2 } }] });
    });
    expect(read()).toHaveBeenCalledTimes(1);
  });

  it('renders full conversation messages read-only and fetches earlier pages lazily', async () => {
    read().mockResolvedValueOnce(page([message(3, 'Newest controller reply')], { nextBeforeSeq: 3 }))
      .mockResolvedValueOnce(page([message(1, 'Earlier controller reply')], { nextBeforeSeq: null }));
    render(<RemoteControllerChatView machine="peer" />);
    expect(await screen.findByText('Newest controller reply')).toBeInTheDocument();
    expect(read()).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Show earlier' }));
    expect(await screen.findByText('Earlier controller reply')).toBeInTheDocument();
    expect(screen.getByText('Newest controller reply')).toBeInTheDocument();
    expect(read()).toHaveBeenLastCalledWith('peer', { sessionId: 's', beforeSeq: 3 });
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button', { name: /send|approve|take.*lead|permission/i })).toBeNull();
  });
  it('lazily lists saved sessions and pages the selected archive', async () => {
    vi.mocked(window.clubhouse.annexClient.controllerChatSessions).mockResolvedValue({ status: 'ok', value: { sessions: [
      { sessionId: 'old', title: 'Previous work', startedAt: 1, lastActiveAt: 2, lastSeq: 1 },
    ] } });
    read().mockImplementation(async (_machine, opts) => opts?.sessionId === 'old'
      ? page([message(1, 'Archived reply', 'old')], { sessionId: 'old' }) : page([message(3, 'Current reply')]));
    render(<RemoteControllerChatView machine="peer" />);
    await screen.findByText('Current reply');
    expect(window.clubhouse.annexClient.controllerChatSessions).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Browse history' }));
    const select = await screen.findByRole('combobox', { name: 'Controller session' });
    fireEvent.change(select, { target: { value: 'old' } });
    expect(await screen.findByText('Archived reply')).toBeInTheDocument();
    expect(screen.queryByText('Current reply')).toBeNull();
    expect(read()).toHaveBeenLastCalledWith('peer', { sessionId: 'old' });
  });
  it.each([
    ['unavailable', /not available on that computer’s version/],
    ['offline', /That computer is offline/],
    ['forbidden', /does not allow this desktop/],
    ['error', /Could not load the controller session/],
  ] as const)('shows %s and waits for retry instead of looping', async (status, text) => {
    vi.useFakeTimers();
    read().mockResolvedValue({ status });
    await act(async () => { render(<RemoteControllerChatView machine="peer" />); });
    expect(screen.getByText(text)).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
    expect(read()).toHaveBeenCalledTimes(1);
    read().mockResolvedValue(page());
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    expect(screen.getByText('This session has no messages.')).toBeInTheDocument();
  });
  it('shows an empty conversation after a successful read', async () => {
    render(<RemoteControllerChatView machine="peer" />);
    expect(await screen.findByText('This session has no messages.')).toBeInTheDocument();
    expect(screen.queryByText(/not available/)).toBeNull();
  });
  it('polls forward, preserves loaded history, resets cursors for a new session and stops on unmount', async () => {
    vi.useFakeTimers();
    read().mockResolvedValueOnce(page([message(1, 'Initial reply')]))
      .mockResolvedValueOnce(page([message(2, 'Live reply')]))
      .mockResolvedValueOnce(page([], { sessionId: 'new', currentSessionId: 'new' }))
      .mockResolvedValueOnce(page([message(1, 'Fresh conversation', 'new')], { sessionId: 'new', currentSessionId: 'new' }));
    let unmount!: () => void;
    await act(async () => { ({ unmount } = render(<RemoteControllerChatView machine="peer" />)); });
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(read()).toHaveBeenNthCalledWith(2, 'peer', { afterSeq: 1 });
    expect(screen.getByText('Initial reply')).toBeInTheDocument();
    expect(screen.getByText('Live reply')).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(read()).toHaveBeenNthCalledWith(4, 'peer');
    expect(screen.getByText('Fresh conversation')).toBeInTheDocument();
    expect(screen.queryByText('Initial reply')).toBeNull();
    unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
    expect(read()).toHaveBeenCalledTimes(4);
  });
  it('backs off unchanged polls from 5 seconds to 10, 20 and 30 seconds', async () => {
    vi.useFakeTimers();
    await act(async () => { render(<RemoteControllerChatView machine="peer" />); });
    expect(read()).toHaveBeenCalledTimes(1);
    for (const [delay, calls] of [[5000, 2], [10000, 3], [20000, 4], [30000, 5]]) {
      await act(async () => { await vi.advanceTimersByTimeAsync(delay - 1); });
      expect(read()).toHaveBeenCalledTimes(calls - 1);
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(read()).toHaveBeenCalledTimes(calls);
    }
  });
  it('automatically retries a rate-limited poll after the supplied delay with the same cursor', async () => {
    vi.useFakeTimers();
    read().mockResolvedValueOnce(page([message(1, 'Initial reply')]))
      .mockResolvedValueOnce({ status: 'rate_limited', retryAfterMs: 3000 })
      .mockResolvedValueOnce(page([message(2, 'After rate limit')]));
    await act(async () => { render(<RemoteControllerChatView machine="peer" />); });
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(screen.getByText('Initial reply')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(2999); });
    expect(read()).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(read()).toHaveBeenNthCalledWith(3, 'peer', { afterSeq: 1 });
    expect(screen.getByText('After rate limit')).toBeInTheDocument();
  });
  it('automatically retries Show earlier without advancing its history cursor', async () => {
    vi.useFakeTimers();
    read().mockResolvedValueOnce(page([message(3, 'Newest reply')], { nextBeforeSeq: 3 }))
      .mockResolvedValueOnce({ status: 'rate_limited', retryAfterMs: 3000 })
      .mockResolvedValueOnce(page([message(1, 'Earlier reply')]));
    await act(async () => { render(<RemoteControllerChatView machine="peer" />); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Show earlier' })); });
    await act(async () => { await vi.advanceTimersByTimeAsync(2999); });
    expect(read()).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(read()).toHaveBeenNthCalledWith(3, 'peer', { sessionId: 's', beforeSeq: 3 });
    expect(screen.getByText('Earlier reply')).toBeInTheDocument();
    expect(screen.getByText('Newest reply')).toBeInTheDocument();
  });
  it('cancels a scheduled history rate-limit retry when unmounted', async () => {
    vi.useFakeTimers();
    read().mockResolvedValueOnce(page([message(3, 'Newest reply')], { nextBeforeSeq: 3 }))
      .mockResolvedValueOnce({ status: 'rate_limited', retryAfterMs: 3000 });
    let unmount!: () => void;
    await act(async () => { ({ unmount } = render(<RemoteControllerChatView machine="peer" />)); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Show earlier' })); });
    unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(read()).toHaveBeenCalledTimes(2);
  });
  it('discards superseded body copies across polls and backward history pages', () => {
    const old = { ...message(1, 'old token prefix'), data: { messageId: 'same', text: 'old token prefix' } };
    const latest = { ...message(2, 'replacement'), data: { messageId: 'same', text: 'replacement' } };
    const merged = mergeControllerEvents([old], [latest]);
    expect(merged).toEqual([latest]);
    expect(mergeControllerEvents(merged, [old])).toEqual([latest]);
    const tool: ChatEvent = { ...message(3, ''), type: 'tool_call', data: { toolCallId: 't', title: 'Tool metadata', kind: 'other', status: 'in_progress', content: [{ type: 'terminal', output: 'old output' }] } };
    const update: ChatEvent = { ...message(4, ''), type: 'tool_call_update', data: { toolCallId: 't', contentMode: 'replace', content: [{ type: 'terminal', output: 'latest output' }] } };
    const newest: ChatEvent = { ...message(5, ''), type: 'tool_call_update', data: { toolCallId: 't', contentMode: 'replace', content: [{ type: 'terminal', output: 'complete output' }] } };
    expect(mergeControllerEvents([tool, update], [newest])).toEqual([{ ...tool, data: { ...tool.data, content: [] } }, newest]);
  });
  it('ignores late replies from a conversation that is no longer open', async () => {
    let resolve!: (result: ReturnType<typeof page>) => void;
    read().mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    const { unmount } = render(<RemoteControllerChatView machine="peer" />);
    await waitFor(() => expect(read()).toHaveBeenCalledTimes(1));
    unmount();
    await act(async () => { resolve(page([message(1, 'Late reply')])); });
    expect(screen.queryByText('Late reply')).toBeNull();
  });

  it('skips re-renders on empty idle polls and pauses polling while hidden', async () => {
    vi.useFakeTimers();
    read().mockResolvedValueOnce(page([message(1, 'Initial message')]))
      .mockResolvedValue(page([]));

    let renders = 0;
    render(
      <Profiler id="remote-controller" onRender={() => { renders += 1; }}>
        <RemoteControllerChatView machine="peer" />
      </Profiler>,
    );
    await act(async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); });
    expect(screen.getByText('Initial message')).toBeInTheDocument();

    renders = 0;
    for (let t = 0; t < 4; t++) {
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    }
    expect(read().mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(renders).toBe(0);

    // Pausing when document.hidden becomes true stops polling until visible again.
    const hiddenDescriptor = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden');
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    try {
      fireEvent(document, new Event('visibilitychange'));
      read().mockClear();
      for (let t = 0; t < 6; t++) {
        await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      }
      expect(read()).not.toHaveBeenCalled();

      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
      fireEvent(document, new Event('visibilitychange'));
      await act(async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); });
      expect(read()).toHaveBeenCalledTimes(1);
    } finally {
      if (hiddenDescriptor) Object.defineProperty(document, 'hidden', hiddenDescriptor);
      else Reflect.deleteProperty(document, 'hidden');
    }
  });
});
