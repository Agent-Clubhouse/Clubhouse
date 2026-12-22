/**
 * The call screen: the Dispatcher's avatar in a ring of its own colour that
 * follows the remote voice's level, still under Reduce Motion, the call's
 * state, the transcript and its controls. The level meter runs on a fake
 * WebAudio context and a hand-cranked frame clock.
 */
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent } from '../../../../shared/types';
import { getAgentColorHex } from '../../../../shared/name-generator';
import { VoiceCallOverlay, type VoiceCallOverlayProps } from './VoiceCallOverlay';
import { CosmicIndicatorV3 } from './indicator/CallIndicator';
import { levelOf, type LevelMeterDeps } from './useAudioLevel';
import { resetVoiceCallStoreForTests, useVoiceCallStore } from './voiceCallStore';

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
const indicator = () => within(ring()).getByTestId('cosmic-indicator');

/** The accessible status regions (not those under aria-hidden) whose text changes while `run` runs. */
function statusChanges(run: () => void): HTMLElement[] {
  const watched = screen.getAllByRole('status').map((el) => {
    const o = new MutationObserver(() => undefined);
    o.observe(el, { subtree: true, childList: true, characterData: true });
    return { el, o };
  });
  run();
  return watched.filter(({ o }) => { const n = o.takeRecords().length; o.disconnect(); return n > 0; }).map(({ el }) => el);
}

// The indicator loads with the first call (#4515); these tests are about what it shows once it has.
beforeAll(async () => { await CosmicIndicatorV3.preload(); });

describe('the ring (the cosmic indicator, #5173)', () => {
  it("mounts the indicator in the Dispatcher's own colour (its color id through getAgentColorHex)", () => {
    const { deps } = fakeMeter();
    show({}, deps);
    expect(ring()).toHaveAttribute('data-ring-color', getAgentColorHex('emerald'));
    expect(indicator()).toHaveAttribute('data-state', 'listen');
    // Hidden from assistive tech: the screen owns the call's announcements.
    expect(ring()).toHaveAttribute('aria-hidden', 'true');
    expect(within(ring()).getByRole('status', { hidden: true })).toHaveTextContent('Voice call: listening');
    // Desktop stage: full call-pane width, transparent, height clamped to the viewport.
    expect(ring()).toHaveClass('w-full', 'h-[clamp(13rem,42vh,25rem)]');
  });

  it('follows the remote voice, read only through an analyser connected to nothing else', () => {
    const { meter, deps, frame, analyser } = fakeMeter();
    show({}, deps);
    expect(meter.streams).toEqual([REMOTE]);
    expect(meter.connectedTo).toEqual([analyser]);
    meter.amp = 0.2;
    frame();
    expect(ring()).toHaveAttribute('data-speaking', 'true');
    expect(indicator()).toHaveAttribute('data-state', 'speak');
  });

  it('Reduce Motion: the indicator runs at its reduced cadence, and speaking still shows', () => {
    const { meter, deps, frame } = fakeMeter();
    show({ reducedMotion: true }, deps);
    expect(ring()).toHaveAttribute('data-motion', 'reduced');
    expect(indicator()).toHaveAttribute('data-reduced-motion', 'true');
    meter.amp = 0.3;
    frame();
    frame();
    expect(ring()).toHaveAttribute('data-speaking', 'true');
    expect(indicator()).toHaveAttribute('data-state', 'speak');
  });

  it('muted: shows the struck-through mic, and the Dispatcher speaking is still shown', () => {
    const { meter, deps, frame } = fakeMeter();
    show({ muted: true, micLive: true }, deps);
    expect(within(ring()).getByTestId('cosmic-indicator-muted')).toBeInTheDocument();
    expect(indicator()).toHaveAttribute('data-muted', 'true');
    meter.amp = 0.3;
    frame();
    expect(indicator()).toHaveAttribute('data-state', 'speak');
    expect(indicator()).toHaveAttribute('data-muted', 'true');
  });

  it('gathers dust while connecting', () => {
    show({ status: 'connecting' });
    expect(indicator()).toHaveAttribute('data-state', 'connecting');
  });

  it('shows no mute after the call ended', () => {
    show({ status: 'ended', muted: true, micLive: true });
    expect(indicator()).toHaveAttribute('data-muted', 'false');
    expect(within(ring()).queryByTestId('cosmic-indicator-muted')).toBeNull();
  });

  it('announces through one region only: the mute changes just the mic status, a speak/listen flip none', () => {
    const { meter, deps, frame } = fakeMeter();
    const base = {
      status: 'active' as const, agent: AGENT, name: 'Dispatcher', remote: REMOTE, transcript: [], micLive: true, reducedMotion: false,
      levelDeps: deps, onHangUp: vi.fn(), onHide: vi.fn(), onClose: vi.fn(),
    };
    const { rerender } = render(<VoiceCallOverlay {...base} />);
    expect(screen.getAllByRole('status').filter((el) => ring().contains(el))).toEqual([]);
    const onMute = statusChanges(() => rerender(<VoiceCallOverlay {...base} muted />));
    expect(onMute).toEqual([screen.getByTestId('voice-call-mic-indicator')]);
    const onFlip = statusChanges(() => { meter.amp = 0.3; frame(); });
    expect(indicator()).toHaveAttribute('data-state', 'speak');
    expect(onFlip).toEqual([]);
  });

  it('stops metering and closes its audio context when the call screen goes', () => {
    const { meter, deps } = fakeMeter();
    const { unmount } = show({}, deps);
    unmount();
    expect(meter.disconnected).toHaveBeenCalled();
    expect(meter.closed).toHaveBeenCalled();
  });

  it('closes its audio context when the analyser cannot be made, and the screen still shows', () => {
    const { meter, deps } = fakeMeter();
    const broken: LevelMeterDeps = {
      ...deps,
      createContext: () => ({ ...deps.createContext()!, createAnalyser: () => { throw new Error('no analyser'); } }),
    };
    show({}, broken);
    expect(meter.closed).toHaveBeenCalledTimes(1);
    expect(meter.frames).toHaveLength(0);
    expect(ring()).toHaveAttribute('data-speaking', 'false');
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

describe('the call duration', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 11, 8, 2, 0, 0));
    resetVoiceCallStoreForTests();
  });

  afterEach(() => {
    resetVoiceCallStoreForTests();
    vi.useRealTimers();
  });

  it('shows the connected call duration beside its state in the full screen and ticks each second', () => {
    useVoiceCallStore.setState({ connectedAt: Date.now() - 4_000 });
    const { unmount } = show({}, fakeMeter().deps);
    const timer = within(screen.getByTestId('voice-call-overlay')).getByRole('timer');
    expect(timer.parentElement).toBe(screen.getByTestId('voice-call-status').parentElement);
    expect(timer).toHaveTextContent('00:04');
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(timer).toHaveTextContent('00:05');
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(timer).toHaveTextContent('01:05');
    expect(timer).toHaveAccessibleName('Call time 1 minute 5 seconds');
    unmount();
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

  it('Mute is a round toggle with aria-pressed and a Mute or Unmute label, shown only while the call is live', () => {
    const onToggleMute = vi.fn();
    const { rerender } = show({ onToggleMute, micLive: true }, fakeMeter().deps);
    const mute = screen.getByTestId('voice-call-mute');
    expect(mute).toHaveAccessibleName('Mute');
    expect(mute).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(mute);
    expect(onToggleMute).toHaveBeenCalledTimes(1);
    rerender(<VoiceCallOverlay status="active" agent={AGENT} name="Dispatcher" remote={REMOTE} transcript={[]} reducedMotion={false} levelDeps={fakeMeter().deps} micLive muted onToggleMute={onToggleMute} onHangUp={vi.fn()} onHide={vi.fn()} onClose={vi.fn()} />);
    expect(screen.getByTestId('voice-call-mute')).toHaveAccessibleName('Unmute');
    expect(screen.getByTestId('voice-call-mute')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('voice-call-mic-indicator')).toHaveTextContent('Microphone on, muted');
    expect(screen.getByTestId('voice-call-hang-up')).toHaveAccessibleName('Hang up');
    rerender(<VoiceCallOverlay status="connecting" agent={AGENT} name="Dispatcher" remote={null} transcript={[]} levelDeps={fakeMeter().deps} onHangUp={vi.fn()} onHide={vi.fn()} onClose={vi.fn()} />);
    expect(screen.queryByTestId('voice-call-mute')).toBeNull();
  });

  it('Tab and Shift-Tab wrap around the call screen, skipping anything inert, with the approvals before the call controls', () => {
    show({
      approvals: (
        <div>
          <button type="button">Allow</button>
          <div inert><button type="button">Hidden</button></div>
        </div>
      ),
    }, fakeMeter().deps);
    const region = screen.getByTestId('voice-call-overlay');
    const order = [...region.querySelectorAll<HTMLElement>('button')].filter((b) => !b.closest('[inert]')).map((b) => b.textContent);
    expect(order).toEqual(['Show chat', 'Allow', 'Mute', 'Hang up']);
    const hangUp = screen.getByTestId('voice-call-hang-up');
    const showChat = screen.getByTestId('voice-call-hide');
    // From the screen itself (focused on open), Shift-Tab goes to the last control and Tab to the first.
    expect(document.activeElement).toBe(region);
    fireEvent.keyDown(region, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(hangUp);
    fireEvent.keyDown(hangUp, { key: 'Tab' });
    expect(document.activeElement).toBe(showChat);
    fireEvent.keyDown(showChat, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(hangUp);
    region.focus();
    fireEvent.keyDown(region, { key: 'Tab' });
    expect(document.activeElement).toBe(showChat);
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

  const MARKED = 'The **bold** and *soft* part:\n\n- first `one`\n- second\n\n```\nnpm test\n```';

  it.each(['voice', 'dispatcher'] as const)('shows a %s line with its markdown formatted, not as asterisks', (speaker) => {
    show({ transcript: [{ id: 'a', speaker, text: MARKED }] }, fakeMeter().deps);
    const line = screen.getByRole('log').querySelector(':scope > li')!;
    expect(line.querySelector('strong')).toHaveTextContent('bold');
    expect(line.querySelector('em')).toHaveTextContent('soft');
    expect([...line.querySelectorAll('ul li')].map((li) => li.textContent?.trim())).toEqual(['first one', 'second']);
    expect(line.querySelector('li code')).toHaveTextContent('one');
    expect(line.querySelector('pre code')).toHaveTextContent('npm test');
    expect(line.textContent).not.toContain('*');
    expect(line.textContent).not.toContain('`');
  });

  it('never makes a link, an image or HTML out of a line: only words', () => {
    show({
      transcript: [{
        id: 'a', speaker: 'dispatcher',
        text: 'See [the run](https://example.com/run), <https://example.com/auto> and www.example.com.\n\n![a chart](https://example.com/c.png)\n\n'
          + '<img src="https://example.com/x.png" onerror="window.pwned=1"> <a href="file:///etc/hosts">open</a>\n\n<div class="fixed inset-0">cover</div>',
      }],
    }, fakeMeter().deps);
    const log = screen.getByRole('log');
    expect(log.querySelectorAll('a, img, svg, input, button, iframe, [href], [src], .fixed, [class*="inset"]')).toHaveLength(0);
    expect(log).toHaveTextContent('See the run, https://example.com/auto and www.example.com.');
    expect(log).toHaveTextContent('a chart');
    // Written HTML shows as the characters it is.
    expect(log).toHaveTextContent('<div class="fixed inset-0">cover</div>');
  });

  it("leaves the person's own words as said", () => {
    show({ transcript: [{ id: 'a', speaker: 'person', text: 'two ** three' }] }, fakeMeter().deps);
    expect(screen.getByRole('log')).toHaveTextContent('two ** three');
  });

  it('bounds the transcript scroller and follows new text until the person scrolls up, resuming at the bottom', () => {
    const base = {
      status: 'active' as const, agent: AGENT, name: 'Dispatcher', remote: REMOTE, reducedMotion: false,
      levelDeps: fakeMeter().deps, onHangUp: vi.fn(), onHide: vi.fn(), onClose: vi.fn(),
    };
    const renderLines = (lines: Array<{ id: string; speaker: 'person' | 'dispatcher'; text: string }>) => (
      <VoiceCallOverlay {...base} transcript={lines} />
    );
    const { rerender } = render(renderLines([{ id: 'a', speaker: 'person', text: 'one' }]));
    const log = screen.getByRole('log');
    // Tie the follow ref to the actual bounded scroller so the outer body doesn't steal scroll.
    expect(log).toHaveClass('flex-1', 'min-h-0', 'overflow-y-auto');
    expect(log.parentElement).toHaveClass('flex-1', 'overflow-hidden', 'flex', 'flex-col');

    let height = 400;
    Object.defineProperty(log, 'scrollHeight', { configurable: true, get: () => height });
    Object.defineProperty(log, 'clientHeight', { configurable: true, value: 100 });
    // Follows as the last line grows and as new lines arrive.
    rerender(renderLines([{ id: 'a', speaker: 'person', text: 'one two' }]));
    expect(log.scrollTop).toBe(400);
    height = 500;
    rerender(renderLines([
      { id: 'a', speaker: 'person', text: 'one two' },
      { id: 'b', speaker: 'dispatcher', text: 'three' },
    ]));
    expect(log.scrollTop).toBe(500);
    // Stops following when the person scrolls up.
    log.scrollTop = 50;
    fireEvent.scroll(log);
    height = 600;
    rerender(renderLines([
      { id: 'a', speaker: 'person', text: 'one two' },
      { id: 'b', speaker: 'dispatcher', text: 'three four' },
    ]));
    expect(log.scrollTop).toBe(50);
    // Resumes following once scrolled back to the bottom (within slack).
    log.scrollTop = 485;
    fireEvent.scroll(log);
    height = 700;
    rerender(renderLines([
      { id: 'a', speaker: 'person', text: 'one two' },
      { id: 'b', speaker: 'dispatcher', text: 'three four' },
      { id: 'c', speaker: 'person', text: 'five' },
    ]));
    expect(log.scrollTop).toBe(700);
  });
});

describe('getting ready (#5302)', () => {
  it('says so while the voice has not spoken, calmly under Reduce Motion, and then says On call', () => {
    const view = show({ gettingReady: true });
    expect(screen.getByTestId('voice-call-status')).toHaveTextContent('Getting ready');
    expect(screen.getByTestId('voice-call-status')).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByTestId('voice-call-getting-ready-dot').className).toContain('animate-pulse');
    view.rerender(<VoiceCallOverlay status="active" agent={AGENT} name="Dispatcher" remote={REMOTE} transcript={[]} reducedMotion gettingReady onHangUp={vi.fn()} onHide={vi.fn()} onClose={vi.fn()} />);
    expect(screen.getByTestId('voice-call-getting-ready-dot').className).not.toContain('animate-pulse');
    view.rerender(<VoiceCallOverlay status="active" agent={AGENT} name="Dispatcher" remote={REMOTE} transcript={[]} reducedMotion={false} onHangUp={vi.fn()} onHide={vi.fn()} onClose={vi.fn()} />);
    expect(screen.getByTestId('voice-call-status')).toHaveTextContent('On call');
    expect(screen.queryByTestId('voice-call-getting-ready-dot')).toBeNull();
  });

  it('offers the ready sound as a switch', () => {
    const onToggleChime = vi.fn();
    show({ chime: true, onToggleChime });
    const toggle = screen.getByTestId('voice-call-chime');
    expect(toggle).toHaveTextContent('Ready sound on');
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(toggle);
    expect(onToggleChime).toHaveBeenCalledTimes(1);
  });
});
