// The .qa.ts suffix excludes this non-suite helper from production tsconfig.json.
// Build fresh mocks in beforeEach: Vitest resets mocks between cases.
// Keep any vi.mock declarations at the top level of the consuming test file.
import { expect, vi } from 'vitest';
import { parseRendererBatch, type RendererBatch, type RendererItem } from '../../../shared/telemetry/renderer-protocol';
import { flushTelemetry } from '../facade';

export function createTelemetryBridge(initialState = { enabled: true, level: 'standard' as const }) {
  return {
    emit: vi.fn<(batch: RendererBatch) => void>(),
    rendererReady: vi.fn(),
    getState: vi.fn(() => Promise.resolve(initialState)),
    onStateChanged: vi.fn(() => () => {}),
  };
}

export function flushEmitted(bridge: ReturnType<typeof createTelemetryBridge>): RendererItem[] {
  flushTelemetry();
  return bridge.emit.mock.calls.flatMap(([batch]) => parseRendererBatch(batch));
}

export function expectActionFailed(items: RendererItem[], action: string, secretCanary: string): void {
  expect(items.map((item) => item.t)).toEqual(['event', 'exception']);
  const [eventItem, exceptionItem] = items;
  expect(eventItem).toMatchObject({
    t: 'event',
    name: 'clubhouse.ui.action_failed',
    attrs: expect.arrayContaining([
      { key: 'clubhouse.ui.action', kind: 'enum', value: action },
      { key: 'error.type', kind: 'enum', value: 'unknown' },
    ]),
  });
  expect(exceptionItem).toMatchObject({
    t: 'exception',
    handled: true,
    errorType: 'Error',
    attrs: expect.arrayContaining([
      { key: 'clubhouse.ui.action', kind: 'enum', value: action },
    ]),
  });
  expect(JSON.stringify(items)).not.toContain(secretCanary);
}
