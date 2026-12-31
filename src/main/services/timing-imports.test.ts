import { expect, it, vi } from 'vitest';

// Intervals report callback failures to telemetry. The facade and callers
// that only need a deadline or a pending callback must stay below that layer.
vi.mock('./timing', () => { throw new Error('Loaded the interval service'); });
vi.mock('../telemetry/facade', () => { throw new Error('Loaded telemetry through a timeout'); });

it('loads the telemetry facade without the interval service', async () => {
  const { tel } = await vi.importActual<typeof import('../telemetry/facade')>('../telemetry/facade');
  expect(tel.exception).toBeTypeOf('function');
});

it('loads deadline and notification users without telemetry', async () => {
  expect((await import('../shutdown-guard')).createShutdownCoordinator).toBeTypeOf('function');
  expect((await import('./operation-receipts')).OperationReceipts).toBeTypeOf('function');
  expect((await import('./annex-presence')).AnnexPresence).toBeTypeOf('function');
  expect((await import('./annex-device-signal')).devicesChanged).toBeTypeOf('function');
  expect((await import('./gathered-signal')).gathered).toBeTypeOf('function');
});
