/**
 * Unit & component tests for `RemoteVoiceCallControls`: pure name/status
 * helpers, voice-flag gating, view-slot lifecycle, advisory `useWhyNot`
 * availability checks & window-focus refresh, single-call guard, inline
 * phases/errors, Show call focus restoration, and `VoiceCallOverlay` wiring.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent } from '../../../../shared/types';
import { VOICE_DISCLOSURE_VERSION, VOICE_DISPATCHER_FLAG } from '../../../../shared/voice';
import type { RemoteVoiceAvailabilityResult, RemoteVoicePeer } from '../../../../shared/voice-remote';
import { resetVoiceCallStoreForTests, useVoiceCallStore } from '../voice/voiceCallStore';
import { IDLE_REMOTE_CALL, type RemoteVoiceCallState } from './remote-voice-call';
import {
  RemoteVoiceCallControls,
  remoteCallName,
  remoteCallStatus,
} from './RemoteVoiceCallControls';
import {
  remoteVoiceCall,
  resetRemoteVoiceCallStoreForTests,
  useRemoteVoiceCallStore,
} from './remoteVoiceCallStore';

const PEER: RemoteVoicePeer = { name: 'Tael', computer: 'Mac Mini' };
const AGENT: Agent = {
  id: 'disp',
  projectId: 'dispatcher',
  name: 'Tael',
  kind: 'durable',
  status: 'running',
  color: 'emerald',
};

function okAvailability(
  overrides: Partial<Extract<RemoteVoiceAvailabilityResult, { ok: true }>['availability']['voice']> = {},
): RemoteVoiceAvailabilityResult {
  return {
    ok: true,
    availability: {
      dispatcherId: 'disp',
      voice: {
        enabled: true,
        provider: 'GPT-Live',
        providerAvailable: true,
        allowPairedCalls: true,
        disclosureVersion: VOICE_DISCLOSURE_VERSION,
        reasons: [],
        ...overrides,
      },
    },
  };
}

let flagValue = true;
const flagListeners = new Set<(on: boolean) => void>();
let availabilityMock: ReturnType<typeof vi.fn<(machine: string) => Promise<RemoteVoiceAvailabilityResult>>>;

beforeEach(() => {
  resetRemoteVoiceCallStoreForTests();
  resetVoiceCallStoreForTests();
  flagValue = true;
  flagListeners.clear();
  availabilityMock = vi.fn(async () => okAvailability());

  Object.assign(window.clubhouse.app, {
    getExperimentalSettings: vi.fn(async () => ({ [VOICE_DISPATCHER_FLAG]: flagValue })),
  });
  Object.assign(window.clubhouse.voice, {
    onFlagChanged: (listener: (on: boolean) => void) => {
      flagListeners.add(listener);
      return () => { flagListeners.delete(listener); };
    },
  });
  Object.assign(window.clubhouse.voiceRemote, {
    availability: availabilityMock,
  });
});

afterEach(() => {
  cleanup();
  resetRemoteVoiceCallStoreForTests();
  resetVoiceCallStoreForTests();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('remoteCallName & remoteCallStatus', () => {
  it('formats peer name and computer with a middle dot', () => {
    expect(remoteCallName(PEER)).toBe('Tael · Mac Mini');
  });

  it.each<[string, Partial<RemoteVoiceCallState>, boolean, string]>([
    ['ended overrides live', { phase: 'live', mode: 'active' }, true, 'ended'],
    ['ended overrides starting', { phase: 'starting', mode: 'standby' }, true, 'ended'],
    ['starting maps to connecting', { phase: 'starting', mode: 'active' }, false, 'connecting'],
    ['reconnecting maps to connecting', { phase: 'reconnecting', mode: 'standby' }, false, 'connecting'],
    ['live active maps to active', { phase: 'live', mode: 'active' }, false, 'active'],
    ['live standby maps to standby', { phase: 'live', mode: 'standby' }, false, 'standby'],
  ])('%s', (_label, patch, ended, expected) => {
    expect(remoteCallStatus({ ...IDLE_REMOTE_CALL, ...patch }, ended)).toBe(expected);
  });
});

describe('RemoteVoiceCallControls', () => {
  it('renders nothing while voice flag is false or pending, and toggles reactively on flag change', async () => {
    flagValue = false;
    render(<RemoteVoiceCallControls machine="MACMINI" peer={PEER} agent={AGENT} />);
    await act(async () => {});
    expect(screen.queryByTestId('remote-voice-controls')).toBeNull();
    expect(availabilityMock).not.toHaveBeenCalled();

    act(() => { for (const l of [...flagListeners]) l(true); });
    const controls = await screen.findByTestId('remote-voice-controls');
    expect(controls).toHaveAttribute('data-machine', 'macmini');
    expect(screen.getByTestId('remote-voice-call')).toHaveTextContent('Call Tael');

    act(() => { for (const l of [...flagListeners]) l(false); });
    expect(screen.queryByTestId('remote-voice-controls')).toBeNull();
  });

  it('registers and unregisters the lowercase view slot without ending an active call on unmount', async () => {
    const { rerender, unmount } = render(
      <RemoteVoiceCallControls machine="MACMINI" peer={PEER} agent={AGENT} />,
    );
    await screen.findByTestId('remote-voice-controls');
    expect(useRemoteVoiceCallStore.getState().views).toEqual({ macmini: 1 });

    // Switching machine prop transfers the view slot
    rerender(<RemoteVoiceCallControls machine="LAPTOP" peer={{ name: 'Iris', computer: 'Laptop' }} agent={null} />);
    expect(useRemoteVoiceCallStore.getState().views).toEqual({ laptop: 1 });

    // Unmounting while a call is live removes the view slot without ending the call
    act(() => {
      useRemoteVoiceCallStore.setState({
        machine: 'laptop',
        peer: { name: 'Iris', computer: 'Laptop' },
        screen: 'shown',
        call: { ...IDLE_REMOTE_CALL, phase: 'live', micLive: true },
      });
    });
    unmount();
    expect(useRemoteVoiceCallStore.getState().views).toEqual({});
    expect(useRemoteVoiceCallStore.getState().call.phase).toBe('live');
  });

  it('reads advisory availability on mount & window focus, disables button on reasons, and stays enabled on errors', async () => {
    availabilityMock.mockResolvedValueOnce(
      okAvailability({ enabled: false, reasons: ['voice_off'] }),
    );

    const { unmount } = render(<RemoteVoiceCallControls machine="MACMINI" peer={PEER} agent={AGENT} />);
    const whyNot = await screen.findByTestId('remote-voice-why-not');
    expect(whyNot).toHaveAttribute('role', 'status');
    expect(whyNot).toHaveTextContent("Voice is off on Mac Mini. Turn it on in that computer's Dispatcher settings.");
    expect(screen.getByTestId('remote-voice-call')).toBeDisabled();

    // Window focus re-reads availability: ok:false clears whyNot and re-enables button (advisory)
    availabilityMock.mockResolvedValueOnce({ ok: false, code: 'unreachable' });
    act(() => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(screen.queryByTestId('remote-voice-why-not')).toBeNull());
    expect(screen.getByTestId('remote-voice-call')).toBeEnabled();

    // Rejected availability also keeps button enabled with no whyNot
    availabilityMock.mockRejectedValueOnce(new Error('bridge error'));
    act(() => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(availabilityMock).toHaveBeenCalledTimes(3));
    expect(screen.queryByTestId('remote-voice-why-not')).toBeNull();
    expect(screen.getByTestId('remote-voice-call')).toBeEnabled();

    // Focus after unmount does not trigger additional reads
    unmount();
    act(() => { window.dispatchEvent(new Event('focus')); });
    expect(availabilityMock).toHaveBeenCalledTimes(3);
  });

  it('calls remoteVoiceCall.begin with normalized machine, peer, and agent when Call is clicked', async () => {
    const beginSpy = vi.spyOn(remoteVoiceCall, 'begin').mockImplementation(() => undefined);
    render(<RemoteVoiceCallControls machine="MACMINI" peer={PEER} agent={AGENT} />);

    fireEvent.click(await screen.findByTestId('remote-voice-call'));
    expect(beginSpy).toHaveBeenCalledWith({ machine: 'macmini', peer: PEER, agent: AGENT });
  });

  it('disables Call with tooltip when a local call or another remote machine call is active, isolating state by machine', async () => {
    render(<RemoteVoiceCallControls machine="MACMINI" peer={PEER} agent={AGENT} />);
    const callBtn = await screen.findByTestId('remote-voice-call');
    expect(callBtn).toBeEnabled();
    expect(callBtn).not.toHaveAttribute('title');

    // 1. Local call active
    act(() => {
      useVoiceCallStore.setState((s) => ({ call: { ...s.call, phase: 'live' } }));
    });
    expect(callBtn).toBeDisabled();
    expect(callBtn).toHaveAttribute('title', 'Another call is in progress');

    // 2. Local idle, different remote machine active (with error/mic/overlay on that other machine)
    act(() => {
      useVoiceCallStore.setState((s) => ({ call: { ...s.call, phase: 'idle' } }));
      useRemoteVoiceCallStore.setState({
        machine: 'other-mac',
        peer: { name: 'Other', computer: 'Other Mac' },
        screen: 'shown',
        disclosureError: 'Other error',
        call: { ...IDLE_REMOTE_CALL, phase: 'live', micLive: true },
      });
    });
    expect(callBtn).toBeDisabled();
    expect(callBtn).toHaveAttribute('title', 'Another call is in progress');
    expect(screen.queryByTestId('voice-call-overlay')).toBeNull();
    expect(screen.queryByTestId('remote-voice-mic-indicator')).toBeNull();
    expect(screen.queryByTestId('remote-voice-error')).toBeNull();
  });

  it('shows starting, reconnecting, mic indicator, and Show call controls for this machine', async () => {
    const hangUpSpy = vi.spyOn(remoteVoiceCall, 'hangUp').mockImplementation(() => undefined);
    render(<RemoteVoiceCallControls machine="MACMINI" peer={PEER} agent={AGENT} />);
    await screen.findByTestId('remote-voice-controls');

    // Starting phase: Cancel button + "Calling Mac Mini" + does not re-query availability
    const callsBeforeStart = availabilityMock.mock.calls.length;
    act(() => {
      useRemoteVoiceCallStore.setState({
        machine: 'macmini',
        peer: PEER,
        agent: AGENT,
        screen: 'hidden',
        call: { ...IDLE_REMOTE_CALL, phase: 'starting', micLive: true, muted: false },
      });
    });
    expect(screen.getByTestId('remote-voice-hang-up')).toHaveTextContent('Cancel');
    expect(screen.getByText('Calling Mac Mini')).toBeInTheDocument();
    expect(screen.getByTestId('remote-voice-mic-indicator')).toHaveTextContent('Microphone on');
    expect(screen.getByTestId('remote-voice-show-call')).toHaveTextContent('Show call');

    // Window focus while non-idle must NOT query availability
    act(() => { window.dispatchEvent(new Event('focus')); });
    expect(availabilityMock).toHaveBeenCalledTimes(callsBeforeStart);

    // Reconnecting phase + muted: Hang up button + Reconnecting status + muted mic text
    act(() => {
      useRemoteVoiceCallStore.setState((s) => ({
        call: { ...s.call, phase: 'reconnecting', micLive: true, muted: true },
      }));
    });
    expect(screen.getByTestId('remote-voice-hang-up')).toHaveTextContent('Hang up');
    expect(screen.getByTestId('remote-voice-reconnecting')).toHaveTextContent('Reconnecting');
    expect(screen.getByTestId('remote-voice-mic-indicator')).toHaveTextContent('Microphone on, muted');

    fireEvent.click(screen.getByTestId('remote-voice-hang-up'));
    expect(hangUpSpy).toHaveBeenCalledTimes(1);

    // Clicking Show call brings back the overlay
    fireEvent.click(screen.getByTestId('remote-voice-show-call'));
    expect(useRemoteVoiceCallStore.getState().screen).toBe('shown');
    expect(screen.getByTestId('voice-call-overlay')).toBeInTheDocument();
  });

  it('hiding the overlay calls remoteVoiceCall.hide and focuses Show call on the next animation frame', async () => {
    const origRaf = globalThis.requestAnimationFrame;
    const rafQueue: FrameRequestCallback[] = [];
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    }) as typeof requestAnimationFrame;

    try {
      useRemoteVoiceCallStore.setState({
        machine: 'macmini',
        peer: PEER,
        agent: AGENT,
        screen: 'shown',
        call: { ...IDLE_REMOTE_CALL, phase: 'live', micLive: true },
      });

      render(<RemoteVoiceCallControls machine="MACMINI" peer={PEER} agent={AGENT} />);
      const hideBtn = await screen.findByTestId('voice-call-hide');

      fireEvent.click(hideBtn);
      expect(useRemoteVoiceCallStore.getState().screen).toBe('hidden');
      const showCallBtn = screen.getByTestId('remote-voice-show-call');

      act(() => {
        for (const cb of rafQueue.splice(0)) cb(0);
      });
      expect(document.activeElement).toBe(showCallBtn);
    } finally {
      globalThis.requestAnimationFrame = origRaf;
    }
  });

  it('renders inline errors with disclosureError taking precedence over call.error when idle and closed', async () => {
    render(<RemoteVoiceCallControls machine="MACMINI" peer={PEER} agent={AGENT} />);
    await screen.findByTestId('remote-voice-controls');

    // call.error alone
    act(() => {
      useRemoteVoiceCallStore.setState({
        machine: 'macmini',
        peer: PEER,
        screen: 'closed',
        disclosureError: null,
        call: { ...IDLE_REMOTE_CALL, phase: 'idle', error: 'Mac Mini is unreachable.' },
      });
    });
    const alert = screen.getByTestId('remote-voice-error');
    expect(alert).toHaveAttribute('role', 'alert');
    expect(alert).toHaveTextContent('Mac Mini is unreachable.');

    // disclosureError takes precedence over call.error
    act(() => {
      useRemoteVoiceCallStore.setState({ disclosureError: "Voice couldn't save your answer. Try again." });
    });
    expect(screen.getByTestId('remote-voice-error')).toHaveTextContent("Voice couldn't save your answer. Try again.");

    // Hidden when screen === 'ended' (overlay displays endedMessage instead)
    act(() => {
      useRemoteVoiceCallStore.setState({ screen: 'ended' });
    });
    expect(screen.queryByTestId('remote-voice-error')).toBeNull();
    expect(screen.getByTestId('voice-call-ended-message')).toHaveTextContent('Mac Mini is unreachable.');
  });

  it('wires VoiceCallOverlay approvals slot, mute toggle, hang-up, and ended close action', async () => {
    const setMutedSpy = vi.spyOn(remoteVoiceCall, 'setMuted').mockImplementation(() => undefined);
    const hangUpSpy = vi.spyOn(remoteVoiceCall, 'hangUp').mockImplementation(() => undefined);
    const approvals = vi.fn(({ attention, showChat }: { attention: boolean; showChat: () => void }) => (
      <button type="button" data-testid="approval-action" data-attention={String(attention)} onClick={showChat}>
        Review approval
      </button>
    ));

    useRemoteVoiceCallStore.setState({
      machine: 'macmini',
      peer: PEER,
      agent: AGENT,
      screen: 'shown',
      call: {
        ...IDLE_REMOTE_CALL,
        phase: 'live',
        mode: 'standby',
        micLive: true,
        muted: false,
        attention: { agentId: 'a1' },
        transcript: [{ id: 't1', speaker: 'dispatcher', text: 'Waiting on approval.' }],
      },
    });

    render(<RemoteVoiceCallControls machine="MACMINI" peer={PEER} agent={AGENT} approvals={approvals} />);

    const overlay = await screen.findByTestId('voice-call-overlay');
    expect(overlay).toHaveAttribute('data-status', 'standby');
    expect(screen.getByRole('region', { name: 'Voice call with Tael · Mac Mini' })).toBeInTheDocument();
    expect(screen.getByTestId('voice-call-transcript')).toHaveTextContent('Waiting on approval.');

    const approvalBtn = screen.getByTestId('approval-action');
    expect(approvalBtn).toHaveAttribute('data-attention', 'true');

    // Mute toggle calls setMuted(!muted)
    fireEvent.click(screen.getByTestId('voice-call-mute'));
    expect(setMutedSpy).toHaveBeenCalledWith(true);

    // Hang up calls remoteVoiceCall.hangUp
    fireEvent.click(screen.getByTestId('voice-call-hang-up'));
    expect(hangUpSpy).toHaveBeenCalledTimes(1);

    // Approval slot's showChat hides the overlay
    fireEvent.click(approvalBtn);
    expect(useRemoteVoiceCallStore.getState().screen).toBe('hidden');

    // Ended state omits approvals slot, shows endedMessage, and Close dismisses overlay
    await act(async () => {
      useRemoteVoiceCallStore.setState({
        screen: 'ended',
        call: { ...IDLE_REMOTE_CALL, phase: 'idle', error: 'Tael ended the call.' },
      });
    });
    expect(screen.getByTestId('voice-call-overlay')).toHaveAttribute('data-status', 'ended');
    expect(screen.queryByTestId('voice-call-approvals')).toBeNull();
    expect(screen.getByTestId('voice-call-ended-message')).toHaveTextContent('Tael ended the call.');

    fireEvent.click(screen.getByTestId('voice-call-close'));
    expect(useRemoteVoiceCallStore.getState().screen).toBe('closed');
    expect(screen.queryByTestId('voice-call-overlay')).toBeNull();
    await waitFor(() => expect(availabilityMock).toHaveBeenCalledWith('macmini'));
  });
});
