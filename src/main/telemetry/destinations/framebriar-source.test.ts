import { afterEach, describe, expect, it } from 'vitest';
import {
  currentFramebriarExport,
  FRAMEBRIAR_DROPPED_ATTRIBUTES,
  FRAMEBRIAR_NOT_CONNECTED,
  FRAMEBRIAR_ONLY_ATTRIBUTES,
  type FramebriarTelemetryExport,
  getBoundFramebriarSession,
  getFramebriarTelemetrySource,
  notifyFramebriarConnectionChanged,
  onFramebriarConnectionChanged,
  setBoundFramebriarSession,
  setFramebriarTelemetrySource,
} from './framebriar-source';

// Capture startup state before any shuffled test can reset it in afterEach.
const initialSource = getFramebriarTelemetrySource();
const initialSession = getBoundFramebriarSession();
const unsubscribes: Array<() => void> = [];

function subscribe(listener: () => void) {
  const unsubscribe = onFramebriarConnectionChanged(listener);
  unsubscribes.push(unsubscribe);
  return unsubscribe;
}

afterEach(() => {
  for (const unsubscribe of unsubscribes.splice(0)) unsubscribe();
  setFramebriarTelemetrySource(null);
  setBoundFramebriarSession(null);
});

function connection(sessionId: string): FramebriarTelemetryExport {
  return {
    host: 'feedback.example',
    sessionId,
    options: (signal) => ({
      url: 'https://feedback.example/v1/' + signal,
      headers: async () => ({}),
    }),
  };
}

describe('Framebriar telemetry source', () => {
  it('starts without a registered source or a bound exporter session', () => {
    expect(initialSource).toBeNull();
    expect(initialSession).toBeNull();
  });

  it('separates identifiers to drop from the report id reserved for Framebriar', () => {
    expect(FRAMEBRIAR_DROPPED_ATTRIBUTES).toStrictEqual(['enduser.pseudo.id', 'clubhouse.install.id']);
    expect(FRAMEBRIAR_ONLY_ATTRIBUTES).toStrictEqual(['feedback.report.id']);
    expect(FRAMEBRIAR_NOT_CONNECTED).toBe('Feedback is not connected');
  });

  it('reads the registered source once per export, including disconnects and reconnects', () => {
    expect(getFramebriarTelemetrySource()).toBeNull();
    expect(currentFramebriarExport()).toBeNull();

    let live: FramebriarTelemetryExport | null = connection('one');
    let calls = 0;
    const source = () => {
      calls++;
      return live;
    };
    setFramebriarTelemetrySource(source);
    expect(getFramebriarTelemetrySource()).toBe(source);
    expect(calls).toBe(0);
    expect(currentFramebriarExport()).toBe(live);
    live = null;
    expect(currentFramebriarExport()).toBeNull();
    live = connection('two');
    expect(currentFramebriarExport()).toBe(live);
    expect(calls).toBe(3);

    setFramebriarTelemetrySource(null);
    expect(getFramebriarTelemetrySource()).toBeNull();
    expect(currentFramebriarExport()).toBeNull();
    expect(calls).toBe(3);
  });

  it('tracks the bound exporter session independently of changes to the live source', () => {
    expect(getBoundFramebriarSession()).toBeNull();
    const first = () => connection('one');
    const second = () => connection('two');
    setFramebriarTelemetrySource(first);
    setBoundFramebriarSession('one');
    expect(getFramebriarTelemetrySource()).toBe(first);
    setFramebriarTelemetrySource(second);
    expect(getBoundFramebriarSession()).toBe('one');
    expect(currentFramebriarExport()?.sessionId).toBe('two');

    setBoundFramebriarSession('two');
    expect(getBoundFramebriarSession()).toBe('two');
    setBoundFramebriarSession(null);
    expect(getBoundFramebriarSession()).toBeNull();
    expect(getFramebriarTelemetrySource()).toBe(second);
  });
});

describe('Framebriar connection notifications', () => {
  it('notifies explicitly, skips an unsubscribed listener and isolates listener errors', () => {
    const calls: string[] = [];
    const remove = subscribe(() => calls.push('first'));
    subscribe(() => {
      calls.push('throwing');
      throw new Error('listener failed');
    });
    subscribe(() => calls.push('last'));

    const source = () => connection('live');
    setFramebriarTelemetrySource(source);
    setBoundFramebriarSession('bound');
    expect(calls).toStrictEqual([]);
    notifyFramebriarConnectionChanged();
    expect(calls).toStrictEqual(['first', 'throwing', 'last']);
    expect(getBoundFramebriarSession()).toBe('bound');
    expect(getFramebriarTelemetrySource()).toBe(source);

    remove();
    calls.length = 0;
    notifyFramebriarConnectionChanged();
    expect(calls).toStrictEqual(['throwing', 'last']);
  });

  it('respects a removal during the same notification', () => {
    const calls: string[] = [];
    subscribe(() => {
      calls.push('first');
      removeNext();
    });
    const removeNext = subscribe(() => calls.push('next'));
    notifyFramebriarConnectionChanged();
    expect(calls).toStrictEqual(['first']);
  });
});
