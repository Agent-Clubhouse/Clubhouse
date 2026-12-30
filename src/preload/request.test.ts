import { ipcRenderer } from 'electron';
import { expect, expectTypeOf, it, vi } from 'vitest';
import { agent } from './agent';
import type { request } from './request';

vi.mock('electron', () => ({ ipcRenderer: { invoke: vi.fn() } }));

it('counts optional arguments and limits requests to declared IPC channels', () => {
  type Declaration = Parameters<typeof request<[id: string, path?: string]>>;
  expectTypeOf<Declaration[1]>().toEqualTypeOf<2>();
  expectTypeOf<string>().not.toExtend<Declaration[0]>();
});

// A JavaScript caller can omit or append arguments regardless of the declared signature.
it.each([
  { slots: 0, method: agent.agent.getGrantTools, channel: 'agent:get-grant-tools' },
  { slots: 1, method: agent.agent.readIcon, channel: 'agent:read-icon' },
  { slots: 2, method: agent.agent.readQuickSummary, channel: 'agent:read-quick-summary' },
  { slots: 3, method: agent.agent.listSessions, channel: 'agent:list-sessions' },
  { slots: 4, method: agent.agent.listHelpers, channel: 'agent:list-helpers' },
  { slots: 5, method: agent.agent.disposeHelper, channel: 'agent:dispose-helper' },
])('keeps the exact arguments to $channel', ({ slots, method, channel }) => {
  const reply = Promise.resolve('answer');
  const invoke = vi.mocked(ipcRenderer.invoke).mockClear().mockReturnValue(reply);
  const args = ['first', 'second', true, false, 'fifth', 'extra'];
  expect(method).toHaveLength(slots);
  expect(Reflect.apply(method, undefined, args)).toBe(reply);
  expect(Reflect.apply(method, undefined, ['first'])).toBe(reply);
  expect(invoke.mock.calls).toStrictEqual([
    [channel, ...args.slice(0, slots)],
    [channel, ...Array.from({ length: slots }, (_, i) => i === 0 ? 'first' : undefined)],
  ]);
});

it('returns the original rejection', async () => {
  const error = new Error('request refused');
  vi.mocked(ipcRenderer.invoke).mockRejectedValueOnce(error);
  await expect(agent.agent.readIcon('file')).rejects.toBe(error);
});
