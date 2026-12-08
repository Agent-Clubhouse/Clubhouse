/**
 * The call screen: the Dispatcher's avatar in a ring of its own colour that
 * follows the remote voice's level, still under Reduce Motion, the call's
 * state, the transcript and its controls. The level meter runs on a fake
 * WebAudio context and a hand-cranked frame clock.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { Agent } from '../../../../shared/types';
import { getAgentColorHex } from '../../../../shared/name-generator';
import { VoiceCallOverlay, type VoiceCallOverlayProps } from './VoiceCallOverlay';
import { levelOf, type LevelMeterDeps } from './useAudioLevel';

const AGENT = { id: 'disp_chat', projectId: 'dispatcher', name: 'Dispatcher', kind: 'durable', status: 'running', color: 'emerald' } as Agent;

/** A fake meter: `amp` is the voice's amplitude; `frame()` runs one animation frame. */
function fakeMeter() {
  const meter = {
    amp: 0,
    frames: [] as Array<() => void>,
    connectedTo: [] as unknown[],
    closed: vi.fn(),
    disconnected: vi.fn(),
    streams: [] as unknown[],
  };
  const analyser = {
    fftSize: 0,
    getFloatTimeDomainData: (a: Float32Array) => { a.fill(meter.amp); },
  };
  const deps: LevelMeterDeps = {
    createContext: () => ({
      createMediaStreamSource: (stream: MediaStream) => {
        meter.streams.push(stream);
        return { connect: (node: unknown) => { meter.connectedTo.push(node); return node; }, disconnect: meter.disconnected };
      },
      createAnalyser: () => analyser,
      close: meter.closed,
    }),
    requestFrame: (cb) => { meter.frames.push(cb); return meter.frames.length; },
    cancelFrame: () => { meter.frames.length = 0; },
  };
  const frame = () => act(() => { const next = meter.frames.splice(0); for (const cb of next) cb(); });
  return { meter, deps, frame, analyser };
}

const REMOTE = { id: 'remote' } as unknown as MediaStream;

function show(props: Partial<VoiceCallOverlayProps> = {}, levelDeps?: LevelMeterDeps) {
  const handlers = { onHangUp: vi.fn(), onHide: vi.fn(), onClose: vi.fn() };
  const view = render(
    <VoiceCallOverlay status="active" agent={AGENT} name="Dispatcher" remote={REMOTE} transcript={[]} reducedMotion={false} levelDeps={levelDeps} {...handlers} {...props} />,
  );
  return { ...handlers, ...view };
}

const ring = () => screen.getByTestId('voice-call-ring');
const stroke = () => screen.getByTestId('voice-call-ring-stroke');

describe('the ring', () => {
  it("is drawn in the Dispatcher's own colour (its color id through getAgentColorHex), around its avatar", () => {
    const { deps } = fakeMeter();
    show({}, deps);
    const hex = getAgentColorHex('emerald');
    expect(ring()).toHaveAttribute('data-ring-color', hex);
    // jsdom normalises the border colour to rgb.
    const r = parseInt(hex.slice(1, 3), 16), g = parseInt(hex.slice(3, 5), 16), b = parseInt(hex.slice(5, 7), 16);
    expect(stroke().style.border).toContain(`rgb(${r}, ${g}, ${b})`);
    // The same initials the avatar shows everywhere.
    expect(ring()).toHaveTextContent('D');
  });

  it('pulses with the remote voice, read only through an analyser connected to nothing else', () => {
    const { meter, deps, frame, analyser } = fakeMeter();
    show({}, deps);
    expect(meter.streams).toEqual([REMOTE]);
    expect(meter.connectedTo).toEqual([analyser]);
    meter.amp = 0.2;
    frame();
    expect(ring()).toHaveAttribute('data-speaking', 'true');
    expect(stroke().style.transform).toMatch(/^scale\(1\.\d+\)$/);
    expect(screen.getAllByTestId('voice-call-wave')).toHaveLength(2);
    expect(screen.getAllByTestId('voice-call-wave')[0].style.transform).toMatch(/^scale\(1\.\d+\)$/);
  });

  it('Reduce Motion: nothing moves, and speaking shows as a static change of weight', () => {
    const { meter, deps, frame } = fakeMeter();
    show({ reducedMotion: true }, deps);
    expect(ring()).toHaveAttribute('data-motion', 'reduced');
    expect(screen.queryAllByTestId('voice-call-wave')).toHaveLength(0);
    expect(stroke().style.borderWidth).toBe('2px');
    meter.amp = 0.3;
    frame();
    frame();
    expect(ring()).toHaveAttribute('data-speaking', 'true');
    expect(stroke().style.transform).toBe('');
    expect(stroke().className).not.toContain('transition');
    expect(stroke().style.borderWidth).toBe('4px');
  });

  it('stops metering and closes its audio context when the call screen goes', () => {
    const { meter, deps } = fakeMeter();
    const { unmount } = show({}, deps);
    unmount();
    expect(meter.disconnected).toHaveBeenCalled();
    expect(meter.closed).toHaveBeenCalled();
  });

  it('meters nothing while connecting or after the call ended', () => {
    const { meter, deps } = fakeMeter();
    const { rerender } = show({ status: 'connecting' }, deps);
    expect(meter.streams).toHaveLength(0);
    rerender(<VoiceCallOverlay status="ended" agent={AGENT} name="Dispatcher" remote={REMOTE} transcript={[]} reducedMotion={false} levelDeps={deps} onHangUp={vi.fn()} onHide={vi.fn()} onClose={vi.fn()} />);
    expect(meter.streams).toHaveLength(0);
  });

  it('levelOf is the scaled RMS of a frame, capped at 1', () => {
    expect(levelOf(new Float32Array(8))).toBe(0);
    expect(levelOf(new Float32Array(8).fill(0.1))).toBeCloseTo(0.4);
    expect(levelOf(new Float32Array(8).fill(0.9))).toBe(1);
  });
});

describe('the call state and controls', () => {
  it.each([
    ['connecting', 'Connecting', 'Cancel'],
    ['active', 'On call', 'Hang up'],
    ['standby', 'Standby, listening for you', 'Hang up'],
  ] as const)('%s shows its state and a hang-up', (status, text, hangUp) => {
    const { onHangUp, onHide } = show({ status }, fakeMeter().deps);
    expect(screen.getByTestId('voice-call-status')).toHaveTextContent(text);
    expect(screen.getByTestId('voice-call-overlay')).toHaveAttribute('data-status', status);
    fireEvent.click(screen.getByTestId('voice-call-hang-up'));
    expect(screen.getByTestId('voice-call-hang-up')).toHaveTextContent(hangUp);
    expect(onHangUp).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('voice-call-hide'));
    expect(onHide).toHaveBeenCalledTimes(1);
  });

  it('ended: says why, and closes instead of hanging up', () => {
    const { onClose } = show({ status: 'ended', endedMessage: 'Voice lost its connection.' }, fakeMeter().deps);
    expect(screen.getByTestId('voice-call-status')).toHaveTextContent('Call ended');
    expect(screen.getByTestId('voice-call-ended-message')).toHaveTextContent('Voice lost its connection.');
    expect(screen.queryByTestId('voice-call-hang-up')).toBeNull();
    fireEvent.click(screen.getByTestId('voice-call-close'));
    expect(onClose).toHaveBeenCalled();
  });

  it('is a labelled region that takes focus itself, not any control in it', () => {
    show({ approvals: <button type="button">Allow</button> }, fakeMeter().deps);
    const region = screen.getByRole('region', { name: 'Voice call with Dispatcher' });
    expect(document.activeElement).toBe(region);
  });

  it('shows both sides of the transcript in a polite live log', () => {
    show({
      transcript: [
        { id: 'a', speaker: 'person', text: 'What is running?' },
        { id: 'b', speaker: 'dispatcher', text: 'Two helpers.' },
      ],
    }, fakeMeter().deps);
    const log = screen.getByRole('log');
    expect(log).toHaveAttribute('aria-live', 'polite');
    const lines = log.querySelectorAll('li');
    expect(lines[0]).toHaveTextContent('YouWhat is running?');
    expect(lines[1]).toHaveTextContent('DispatcherTwo helpers.');
  });
});
