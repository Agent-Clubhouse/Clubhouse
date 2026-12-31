import { beforeEach, describe, expect, it, vi } from 'vitest';

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => Promise<unknown>>());
const window = vi.hoisted(() => ({ human: true }));
vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => Promise<unknown>) => { handlers.set(channel, handler); } },
  BrowserWindow: { fromWebContents: () => (window.human ? {} : null) },
}));
const service = vi.hoisted(() => ({ list: vi.fn(async (): Promise<unknown[]> => []), save: vi.fn(), signIn: vi.fn(), disconnect: vi.fn(), remove: vi.fn(), cancelSignIn: vi.fn() }));
vi.mock('../services/remote-mcp', () => ({ isRemoteMcpAgent: (id: string) => id === 'agent-1', remoteMcpService: () => service }));

import { IPC } from '../../shared/ipc-channels';
import { createMockHostEvent, installTestHostEntryUrl } from './__test-utils__/mock-host-event';
import { registerRemoteMcpHandlers } from './remote-mcp-handlers';

const call = async (channel: string, ...args: unknown[]) => handlers.get(channel)!(createMockHostEvent(), ...args);

beforeEach(() => { installTestHostEntryUrl(); window.human = true; vi.clearAllMocks(); registerRemoteMcpHandlers(); });

describe('remote MCP handlers', () => {
  it('passes a person’s request on for an agent on this computer', async () => {
    await call(IPC.REMOTE_MCP.SAVE, 'agent-1', null, { name: 'x' });
    expect(service.save).toHaveBeenCalledWith('agent-1', null, { name: 'x' });
  });

  it('refuses anyone but a person at a window', async () => {
    window.human = false;
    await expect(call(IPC.REMOTE_MCP.SIGN_IN, 'agent-1', 's1')).rejects.toThrow(/host window required|Only a person/);
    expect(service.signIn).not.toHaveBeenCalled();
  });

  it('refuses an agent this computer does not have', async () => {
    await expect(call(IPC.REMOTE_MCP.LIST, 'elsewhere')).rejects.toThrow('isn’t on this computer');
  });
});
