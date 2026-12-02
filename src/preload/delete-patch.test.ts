import { beforeEach, expect, it, vi } from 'vitest';
import { ipcRenderer } from 'electron';
import { IPC } from '../shared/ipc-channels';
import { agent } from './agent';
vi.mock('electron', () => ({ ipcRenderer: { invoke: vi.fn(), on: vi.fn(), removeListener: vi.fn() } }));
beforeEach(() => { vi.mocked(ipcRenderer.invoke).mockResolvedValue('reply'); });
it('lists only local retained files without a project, agent or supplied owner', async () => {
  expect(await agent.agent.listRecoveredPatches()).toBe('reply'); expect(ipcRenderer.invoke).toHaveBeenCalledExactlyOnceWith(IPC.AGENT.LIST_RECOVERED_PATCHES);
});
it('reads an opaque bounded range without a path or remote identity', async () => {
  expect(await agent.agent.readRecoveredPatch('opaque', 262144, 32)).toBe('reply'); expect(ipcRenderer.invoke).toHaveBeenCalledExactlyOnceWith(IPC.AGENT.READ_RECOVERED_PATCH, 'opaque', 262144, 32);
});
it('submits only the retained reference for explicit native Save, never bytes or destination', async () => {
  const reference = { id: 'opaque', bytes: 32, sha256: 'a'.repeat(64), expiresAt: 123 };
  expect(await agent.agent.saveRecoveredPatch(reference)).toBe('reply'); expect(ipcRenderer.invoke).toHaveBeenCalledExactlyOnceWith(IPC.AGENT.SAVE_RECOVERED_PATCH, reference);
});
