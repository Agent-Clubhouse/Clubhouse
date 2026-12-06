import { afterEach, describe, expect, it, vi } from 'vitest';
import { IPC } from '../../shared/ipc-channels';
import { ATTR, getAttributeSpec } from '../../shared/telemetry/attributes';
import { setProducingRuntime } from './__test-utils__/producing-runtime';
import { _resetIpcTelemetryForTests, installIpcTelemetry } from './ipc-telemetry';
import type { TelemetryLevel } from '../../shared/telemetry/attributes';
import type { TelemetryRuntime } from './types';

afterEach(() => {
  setProducingRuntime(null);
  _resetIpcTelemetryForTests();
});

function runtime(level: TelemetryLevel) {
  const replaySpan = vi.fn();
  const exception = vi.fn();
  setProducingRuntime({ level, replaySpan, exception } as unknown as TelemetryRuntime);
  return { replaySpan, exception };
}

function install() {
  const registered = new Map<string, (e: unknown, ...a: unknown[]) => unknown>();
  const ipc = { handle: (ch: string, l: (e: unknown, ...a: unknown[]) => unknown) => { registered.set(ch, l); } };
  installIpcTelemetry(ipc as never);
  return { ipc, registered };
}

describe('IPC telemetry', () => {
  it('times invokes at Detailed only, by channel, and passes results through', async () => {
    const { ipc, registered } = install();
    ipc.handle(IPC.PROJECT.LIST, async (_e, x) => `ok:${x}`);
    const handler = registered.get(IPC.PROJECT.LIST)!;

    const standard = runtime('standard');
    expect(await handler({}, 1)).toBe('ok:1');
    expect(standard.replaySpan).not.toHaveBeenCalled();

    const detailed = runtime('detailed');
    expect(await handler({}, 2)).toBe('ok:2');
    await Promise.resolve();
    expect(detailed.replaySpan).toHaveBeenCalledWith(expect.objectContaining({
      name: 'clubhouse.ipc.invoke', attrs: [ATTR.ipcChannel(IPC.PROJECT.LIST)], outcome: 'ok',
    }));
  });

  it('records rejections and sync throws as errors without an exception record, rethrowing the same error', async () => {
    const { ipc, registered } = install();
    const rejected = new Error('no such project');
    const thrown = new TypeError('bad arg');
    ipc.handle(IPC.PROJECT.ADD, async () => { throw rejected; });
    ipc.handle(IPC.PROJECT.REMOVE, () => { throw thrown; });
    const { replaySpan, exception } = runtime('detailed');

    await expect(registered.get(IPC.PROJECT.ADD)!({})).rejects.toBe(rejected);
    expect(() => registered.get(IPC.PROJECT.REMOVE)!({})).toThrow(thrown);
    await Promise.resolve();
    expect(replaySpan.mock.calls.map((c) => [c[0].attrs[0], c[0].outcome, c[0].errorType])).toEqual([
      [ATTR.ipcChannel(IPC.PROJECT.ADD), 'error', 'unknown'],
      [ATTR.ipcChannel(IPC.PROJECT.REMOVE), 'error', 'unknown'],
    ]);
    expect(exception).not.toHaveBeenCalled();
  });

  it('registers every IPC constant as a channel value; unknown channels become other', () => {
    const values = getAttributeSpec('clubhouse.ipc.channel')?.values ?? [];
    expect(values).toContain(IPC.PROJECT.LIST);
    expect(values).toContain(IPC.PTY.WRITE);
    expect(ATTR.ipcChannel('plugin:made-up' as never).value).toBe('other');
  });

  it('dedupes repeated identical app:set-dock-badge calls and records value changes', async () => {
    const { ipc, registered } = install();
    ipc.handle(IPC.APP.SET_DOCK_BADGE, (_e, count) => count);
    const handler = registered.get(IPC.APP.SET_DOCK_BADGE)!;
    const { replaySpan } = runtime('detailed');

    handler({}, 0);
    handler({}, 0);
    handler({}, 0);
    expect(replaySpan).toHaveBeenCalledTimes(1);

    handler({}, 3);
    handler({}, 3);
    expect(replaySpan).toHaveBeenCalledTimes(2);

    handler({}, 0);
    expect(replaySpan).toHaveBeenCalledTimes(3);
    expect(replaySpan).toHaveBeenCalledWith(expect.objectContaining({
      name: 'clubhouse.ipc.invoke',
      attrs: [ATTR.ipcChannel(IPC.APP.SET_DOCK_BADGE)],
      outcome: 'ok',
    }));
  });

  it('always records errors on app:set-dock-badge without suppressing subsequent successes', async () => {
    const { ipc, registered } = install();
    let shouldFail = false;
    ipc.handle(IPC.APP.SET_DOCK_BADGE, async (_e, count) => {
      if (shouldFail) throw new Error('dock failed');
      return count;
    });
    const handler = registered.get(IPC.APP.SET_DOCK_BADGE)!;
    const { replaySpan } = runtime('detailed');

    // Initial failure should record and not poison dedupe state
    shouldFail = true;
    await expect(handler({}, 2)).rejects.toThrow('dock failed');
    await Promise.resolve();
    expect(replaySpan).toHaveBeenCalledTimes(1);
    expect(replaySpan.mock.calls[0][0].outcome).toBe('error');

    // First success with same value still records
    shouldFail = false;
    await handler({}, 2);
    await Promise.resolve();
    expect(replaySpan).toHaveBeenCalledTimes(2);
    expect(replaySpan.mock.calls[1][0].outcome).toBe('ok');

    // Repeated success with same value is deduped
    await handler({}, 2);
    await Promise.resolve();
    expect(replaySpan).toHaveBeenCalledTimes(2);

    // Subsequent error with same value still records
    shouldFail = true;
    await expect(handler({}, 2)).rejects.toThrow('dock failed');
    await Promise.resolve();
    expect(replaySpan).toHaveBeenCalledTimes(3);
    expect(replaySpan.mock.calls[2][0].outcome).toBe('error');
  });

  it('does not dedupe other IPC channels on repeated identical calls', async () => {
    const { ipc, registered } = install();
    ipc.handle(IPC.PROJECT.LIST, async (_e, x) => x);
    const handler = registered.get(IPC.PROJECT.LIST)!;
    const { replaySpan } = runtime('detailed');

    await handler({}, 1);
    await handler({}, 1);
    await Promise.resolve();
    expect(replaySpan).toHaveBeenCalledTimes(2);
  });
});
