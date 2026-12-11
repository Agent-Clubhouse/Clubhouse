import { beforeEach, expect, it, vi } from 'vitest';
import { ipcRenderer } from 'electron';
import { agent } from './agent';
import { IPC } from '../shared/ipc-channels';
// main/ipc/host-sender.ts re-exports this same constant for its refusals.
import { HOST_SENDER_REFUSED_ERROR } from '../shared/durable-config-result';

vi.mock('electron', () => ({ ipcRenderer: { invoke: vi.fn() } }));

// Typed durable-config saves (#5335).
beforeEach(() => { vi.mocked(ipcRenderer.invoke).mockReset(); });

it('asks main for a typed result and passes it through', async () => {
  const failure = { ok: false, kind: 'validation', field: 'effort', message: 'bad effort' };
  vi.mocked(ipcRenderer.invoke).mockResolvedValueOnce(failure);
  expect(await agent.agent.updateDurableConfigResult('/p', 'a1', { effort: 'x' as never })).toEqual(failure);
  expect(ipcRenderer.invoke).toHaveBeenCalledExactlyOnceWith(IPC.AGENT.UPDATE_DURABLE_CONFIG, '/p', 'a1', { effort: 'x' }, true);
});

it('turns a sender-guard rejection into a refusal, using main\'s own message', async () => {
  vi.mocked(ipcRenderer.invoke).mockRejectedValueOnce(new Error(`Error invoking remote method '${IPC.AGENT.UPDATE_DURABLE_CONFIG}': Error: ${HOST_SENDER_REFUSED_ERROR}`));
  expect(await agent.agent.updateDurableConfigResult('/p', 'a1', {})).toEqual({ ok: false, kind: 'refused', message: HOST_SENDER_REFUSED_ERROR });
});

it('leaves any other rejection unclassified', async () => {
  vi.mocked(ipcRenderer.invoke).mockRejectedValueOnce(new Error('arg3 must be an object'));
  expect(await agent.agent.updateDurableConfigResult('/p', 'a1', {})).toEqual({ ok: false, kind: 'unclassified', message: 'arg3 must be an object' });
});

it('keeps the plain save on the plain invoke, so failures still reject', async () => {
  vi.mocked(ipcRenderer.invoke).mockRejectedValueOnce(new Error('synthetic disk full'));
  await expect(agent.agent.updateDurableConfig('/p', 'a1', { model: 'opus' })).rejects.toThrow('synthetic disk full');
  expect(ipcRenderer.invoke).toHaveBeenCalledExactlyOnceWith(IPC.AGENT.UPDATE_DURABLE_CONFIG, '/p', 'a1', { model: 'opus' });
});
