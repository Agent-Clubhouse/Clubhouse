import { act, render, screen } from '@testing-library/react';
import { CALL_STATUS_TEXT, VoiceCallTimer, callStatus, formatCallDuration } from './VoiceCallTimer';
import { IDLE_CALL } from './voice-call';
import { resetVoiceCallStoreForTests, useVoiceCallStore, type VoiceCallShellState } from './voiceCallStore';

const T0 = Date.UTC(2026, 11, 8, 2, 0, 0);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  resetVoiceCallStoreForTests();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('formatCallDuration', () => {
  it.each([
    [0, '00:00'], [999, '00:00'], [5_000, '00:05'], [65_000, '01:05'], [12 * 60_000, '12:00'],
    [59 * 60_000 + 59_000, '59:59'], [3_600_000, '1:00:00'], [3_723_000, '1:02:03'], [-5_000, '00:00'],
  ])('%s ms reads %s', (ms, text) => {
    expect(formatCallDuration(ms)).toBe(text);
  });
});

describe('VoiceCallTimer', () => {
  it('shows nothing until the call connects', () => {
    useVoiceCallStore.setState({ call: { ...IDLE_CALL, phase: 'starting' }, connectedAt: null });
    render(<VoiceCallTimer />);
    expect(screen.queryByTestId('voice-call-timer')).toBeNull();
  });

  it('counts up each second from when the call connected, past an hour', () => {
    useVoiceCallStore.setState({ call: { ...IDLE_CALL, phase: 'live' }, connectedAt: T0 });
    render(<VoiceCallTimer />);
    const timer = screen.getByRole('timer');
    expect(timer).toHaveTextContent('00:00');
    act(() => { vi.advanceTimersByTime(65_000); });
    expect(timer).toHaveTextContent('01:05');
    expect(timer).toHaveAccessibleName('Call time 1 minute 5 seconds');
    act(() => { vi.advanceTimersByTime(3_600_000); });
    expect(timer).toHaveTextContent('1:01:05');
  });

  it('stops where the call ended', () => {
    useVoiceCallStore.setState({ call: { ...IDLE_CALL, phase: 'live' }, connectedAt: T0 });
    render(<VoiceCallTimer />);
    act(() => { vi.advanceTimersByTime(42_000); });
    act(() => { useVoiceCallStore.setState({ call: IDLE_CALL, endedAt: T0 + 42_000, screen: 'ended' }); });
    act(() => { vi.advanceTimersByTime(30_000); });
    expect(screen.getByRole('timer')).toHaveTextContent('00:42');
  });
});

describe('call status words', () => {
  const at = (patch: Partial<VoiceCallShellState>) => { useVoiceCallStore.setState(patch); return CALL_STATUS_TEXT[callStatus(useVoiceCallStore.getState())]; };

  it('reads like a phone: connecting, on call, on hold for standby, call ended', () => {
    expect(at({ call: { ...IDLE_CALL, phase: 'starting' }, screen: 'shown' })).toBe('Connecting…');
    expect(at({ call: { ...IDLE_CALL, phase: 'live', mode: 'active' } })).toBe('On call');
    expect(at({ call: { ...IDLE_CALL, phase: 'live', mode: 'standby' } })).toBe('On hold');
    expect(at({ call: IDLE_CALL, screen: 'ended' })).toBe('Call ended');
  });

  it('shares a single 1s interval across multiple mounted VoiceCallTimers', () => {
    const intervalSpy = vi.spyOn(globalThis, 'setInterval');
    try {
      useVoiceCallStore.setState({ call: { ...IDLE_CALL, phase: 'live' }, connectedAt: T0 });
      render(<><VoiceCallTimer /><VoiceCallTimer /></>);
      expect(intervalSpy.mock.calls.filter((call) => call[1] === 1000)).toHaveLength(1);
      act(() => { vi.advanceTimersByTime(5_000); });
      const timers = screen.getAllByRole('timer');
      expect(timers).toHaveLength(2);
      expect(timers[0]).toHaveTextContent('00:05');
      expect(timers[1]).toHaveTextContent('00:05');
    } finally {
      intervalSpy.mockRestore();
    }
  });
});
