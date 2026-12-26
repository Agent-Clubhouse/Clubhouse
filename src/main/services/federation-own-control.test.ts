import { describe, expect, it } from 'vitest';
import {
  runOwnDispatcherControl, takeOwnDispatcherControl, type OwnControlAdmission, type OwnControlTool,
} from './federation-own-control';

const tools: OwnControlTool[] = ['sleep_agent', 'preview_provider', 'change_provider'];

function admission(tool: OwnControlTool = 'sleep_agent'): OwnControlAdmission {
  return {
    tool, dispatcherId: 'dispatcher', targetId: 'target',
    machine: 'desktop', callerAgentId: 'controller', current: () => true,
  };
}

function take({ dispatcherId, targetId, tool }: OwnControlAdmission) {
  return takeOwnDispatcherControl(dispatcherId, targetId, tool);
}

function gate() {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  return { ready, release };
}

describe('own Dispatcher control', () => {
  it('grants nothing outside a call', () => {
    expect(take(admission())).toBeUndefined();
  });

  it.each(tools)('admits exactly one %s after an async boundary', async tool => {
    const request = admission(tool);
    const result = await runOwnDispatcherControl(request, async () => {
      await Promise.resolve();
      const taken = take(request);
      expect(taken).toMatchObject(request);
      expect(taken.open()).toBe(true);
      expect(take(request)).toBeUndefined();
      return 'done';
    });
    expect(result).toBe('done');
  });

  it.each(tools)('preserves %s after each mismatched tool, Dispatcher or target', async tool => {
    const request = admission(tool);
    await runOwnDispatcherControl(request, async () => {
      for (const other of tools) {
        if (other !== tool) expect(take({ ...request, tool: other })).toBeUndefined();
      }
      expect(take({ ...request, dispatcherId: 'other' })).toBeUndefined();
      expect(take({ ...request, targetId: 'other' })).toBeUndefined();
      expect(take(request)?.open()).toBe(true);
    });
  });

  it('checks current authority on every open while the call is active', async () => {
    let current = true;
    const request = { ...admission(), current: () => current };
    await runOwnDispatcherControl(request, async () => {
      const taken = take(request);
      expect(taken.open()).toBe(true);
      current = false;
      expect(taken.current()).toBe(false);
      expect(taken.open()).toBe(false);
      current = true;
      expect(taken.open()).toBe(true);
    });
  });

  it('restores the outer token after a nested call closes', async () => {
    const outer = admission();
    const inner = admission('change_provider');
    await runOwnDispatcherControl(outer, async () => {
      const nested = await runOwnDispatcherControl(inner, async () => {
        expect(take(outer)).toBeUndefined();
        return take(inner);
      });
      expect(nested.open()).toBe(false);
      expect(take(inner)).toBeUndefined();
      expect(take(outer)?.open()).toBe(true);
    });
  });

  // Register the continuation in the original async context, then let it run only
  // after settlement. An unused token distinguishes closure from consumption.
  for (const outcome of ['return', 'throw']) {
    it(`closes an unused token before detached work can take it after ${outcome}`, async () => {
      const request = admission();
      const { ready, release } = gate();
      let late!: Promise<ReturnType<typeof take>>;
      const failure = new Error('call failed');
      const call = runOwnDispatcherControl(request, async () => {
        late = ready.then(() => take(request));
        if (outcome === 'throw') throw failure;
        return 'ok';
      });
      if (outcome === 'throw') await expect(call).rejects.toBe(failure);
      else await expect(call).resolves.toBe('ok');
      release();
      expect(await late).toBeUndefined();
    });

    it(`closes an existing admission without consulting its live authority after ${outcome}`, async () => {
      let checks = 0;
      const request = { ...admission(), current: () => { checks++; return true; } };
      const { ready, release } = gate();
      let late!: Promise<boolean>;
      const failure = new Error('tool failed');
      const call = runOwnDispatcherControl(request, async () => {
        const taken = take(request);
        expect(taken.open()).toBe(true);
        late = ready.then(() => taken.open());
        if (outcome === 'throw') throw failure;
        return 'ok';
      });
      if (outcome === 'throw') await expect(call).rejects.toBe(failure);
      else await expect(call).resolves.toBe('ok');
      const before = checks;
      release();
      expect(await late).toBe(false);
      expect(checks).toBe(before);
    });
  }

  it('isolates overlapping calls even for the same tool, Dispatcher and target', async () => {
    const first = admission();
    const second = { ...first, machine: 'laptop', callerAgentId: 'other-controller' };
    const { ready, release } = gate();
    const start = (request: OwnControlAdmission) => runOwnDispatcherControl(request, async () => {
      await ready;
      const taken = take(request);
      expect(taken).toMatchObject(request);
      expect(taken.open()).toBe(true);
      expect(take(request)).toBeUndefined();
    });
    const calls = [start(first), start(second)];
    const outside = take(first);
    release();
    await Promise.all(calls);
    expect(outside).toBeUndefined();
  });
});
