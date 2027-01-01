/**
 * restart_dispatcher on its own: what it is registered as, what the person is
 * asked, the answer before the restart, and the guard against restart storms.
 * The registry, grants and a real restart are in remote-mcp-e2e-restart.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StartFreshResult } from '../../../../shared/dispatcher-types';

type Result = { content: Array<{ text: string }>; isError?: boolean };
type Handler = (agentId: string, args: Record<string, unknown>) => Promise<Result>;
const fake = vi.hoisted(() => ({
  tools: new Map<string, { definition: { description: string; inputSchema: Record<string, unknown> }; handler: Handler; options: Record<string, unknown> & { askReview: (args: Record<string, unknown>, caller: string) => Promise<unknown> } }>(),
  dispatcherId: 'dispatcher-controller' as string | null,
  fresh: vi.fn(),
}));
vi.mock('../../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../../dispatcher/dispatcher-service', () => ({ getDispatcherAgentId: () => fake.dispatcherId }));
vi.mock('../../dispatcher/dispatcher-clear-chat', () => ({ startDispatcherFresh: fake.fresh }));
vi.mock('../tool-registry', () => ({
  registerGlobalTool: (name: string, definition: never, handler: Handler, options: never) => { fake.tools.set(name, { definition, handler, options }); },
}));

import { appLog } from '../../log-service';
import {
  RESTART_COOLDOWN_MS, RESTART_GUARANTEES, registerDispatcherRestartTools, whenScheduledDispatcherRestartSettles,
  _resetDispatcherRestartToolForTesting, _setDispatcherRestartToolDepsForTesting,
} from './dispatcher-restart-tools';

const tool = () => fake.tools.get('restart_dispatcher')!;
const call = (args: Record<string, unknown> = {}) => tool().handler('dispatcher-controller', args);
const review = (args: Record<string, unknown> = {}) => tool().options.askReview(args, 'dispatcher-controller');
const DONE: StartFreshResult = { work: 'now', chat: 'now' };

let clock = 1_000;
let queued: Array<() => void> = [];
const runScheduled = () => { const all = queued; queued = []; for (const run of all) run(); };

beforeEach(() => {
  vi.clearAllMocks();
  fake.tools.clear();
  fake.dispatcherId = 'dispatcher-controller';
  fake.fresh.mockResolvedValue(DONE);
  clock = 1_000;
  queued = [];
  _resetDispatcherRestartToolForTesting();
  _setDispatcherRestartToolDepsForTesting({ now: () => clock, schedule: (run) => { queued.push(run); } });
  registerDispatcherRestartTools();
});
afterEach(() => { _resetDispatcherRestartToolForTesting(); });

describe('registration', () => {
  it('is a Dispatcher-only tool behind dispatcher.restart on the app', () => {
    expect(tool().options).toMatchObject({ group: 'dispatcher', grant: { actions: ['dispatcher.restart'], target: 'app' } });
    expect(tool().definition.inputSchema).toMatchObject({ type: 'object', properties: { reason: { type: 'string', maxLength: 400 } } });
    for (const line of RESTART_GUARANTEES) expect(tool().definition.description).toContain(line);
  });
});

describe('what the person is asked', () => {
  it('states all three guarantees and the caveat; the reason is only in the basis, cleaned of invisible characters', async () => {
    expect(await review({ reason: 'Load the new\u202e tools\u0007' })).toEqual({
      detail: ['Restart the Dispatcher', 'Saved chat and memory stay.', 'Active work handed to other agents keeps running.',
        'Queued messages continue if the restart finishes within 30 minutes.',
        'Work already under way may have an unknown outcome and will not be repeated automatically. Pending approvals are withdrawn.'].join('\n'),
      basis: JSON.stringify(['restart_dispatcher', 'Load the new tools']),
    });
    expect(tool().definition.description).toContain('fresh session');
    expect(tool().definition.description).not.toContain('continue in the new process');
  });

  it('refuses before asking when the Dispatcher is not set up, or the reason is not text', async () => {
    fake.dispatcherId = null;
    expect(await review()).toEqual({ refusal: expect.stringContaining('not set up') });
    expect(await call()).toMatchObject({ isError: true });
    fake.dispatcherId = 'dispatcher-controller';
    expect(await review({ reason: 5 })).toEqual({ refusal: expect.stringContaining('reason must be text') });
    expect(await review({ reason: 'x'.repeat(401) })).toEqual({ refusal: expect.stringContaining('reason must be text') });
    expect(queued).toEqual([]);
    expect(fake.fresh).not.toHaveBeenCalled();
  });
});

describe('a restart it asks for', () => {
  it('answers scheduled before anything is stopped, then restarts as the button does', async () => {
    const result = await call({ reason: 'new tools' });
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text)).toMatchObject({ status: 'scheduled', message: expect.stringContaining('Saved chat and memory stay.') });
    expect(fake.fresh).not.toHaveBeenCalled();
    runScheduled();
    await whenScheduledDispatcherRestartSettles();
    expect(fake.fresh).toHaveBeenCalledExactlyOnceWith('both', {}, 'user');
  });

  it('schedules on a later turn of the event loop by default', async () => {
    _setDispatcherRestartToolDepsForTesting({ now: () => clock });
    let answered = false;
    fake.fresh.mockImplementation(async () => { expect(answered).toBe(true); return DONE; });
    const result = await call();
    answered = true;
    expect(JSON.parse(result.content[0].text).status).toBe('scheduled');
    expect(fake.fresh).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(fake.fresh).toHaveBeenCalledOnce());
    await whenScheduledDispatcherRestartSettles();
  });

  it('refuses a second restart while one is scheduled or running, and for the cooldown after', async () => {
    let finish!: (value: StartFreshResult) => void;
    fake.fresh.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    await call();
    for (const attempt of [call, review]) expect(JSON.stringify(await attempt())).toContain('already scheduled');
    runScheduled();
    await vi.waitFor(() => expect(fake.fresh).toHaveBeenCalledOnce());
    expect(JSON.stringify(await call())).toContain('already scheduled');
    clock += 5_000;
    finish(DONE);
    await whenScheduledDispatcherRestartSettles();

    clock += RESTART_COOLDOWN_MS - 1;
    expect(JSON.stringify(await call())).toContain('restarted moments ago');
    expect(await review()).toEqual({ refusal: expect.stringContaining('restarted moments ago') });
    clock += 1;
    expect(JSON.parse((await call()).content[0].text).status).toBe('scheduled');
    expect(queued).toHaveLength(1);
  });

  it('logs a failed restart, never rejects, and allows another after the cooldown', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      fake.fresh.mockRejectedValueOnce(new Error('provider missing'));
      await call();
      runScheduled();
      await whenScheduledDispatcherRestartSettles();
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
      expect(appLog).toHaveBeenCalledWith('core:mcp', 'warn', 'A Dispatcher restart it asked for failed', { meta: { error: 'provider missing' } });
      expect(JSON.stringify(await call())).toContain('already attempted moments ago');
      expect(await review()).toEqual({ refusal: expect.stringContaining('already attempted moments ago') });
      clock += RESTART_COOLDOWN_MS;
      expect(JSON.parse((await call()).content[0].text).status).toBe('scheduled');
    } finally { process.off('unhandledRejection', unhandled); }
  });

  it('settles at once when nothing is scheduled', async () => {
    await expect(whenScheduledDispatcherRestartSettles()).resolves.toBeUndefined();
  });
});
