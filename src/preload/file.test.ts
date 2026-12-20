import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('electron', () => ({ ipcRenderer: { invoke: vi.fn(), on: vi.fn(), removeListener: vi.fn() } }));
import { ipcRenderer } from 'electron';
import { IPC } from '../shared/ipc-channels';
import { file as bridge } from './file';

beforeEach(() => vi.clearAllMocks());
describe('desktop file scope options', () => {
  it('forwards withinRoot through the four existing channels', () => {
    const options = { withinRoot: '/worktree' };
    bridge.file.read('/worktree/a', options);
    bridge.file.write('/worktree/a', 'draft', options);
    bridge.file.stat('/worktree/a', options);
    bridge.file.readTree('/worktree', { ...options, depth: 1 });
    expect(ipcRenderer.invoke).toHaveBeenCalledWith(IPC.FILE.READ, '/worktree/a', options);
    expect(ipcRenderer.invoke).toHaveBeenCalledWith(IPC.FILE.WRITE, '/worktree/a', 'draft', options);
    expect(ipcRenderer.invoke).toHaveBeenCalledWith(IPC.FILE.STAT, '/worktree/a', options);
    expect(ipcRenderer.invoke).toHaveBeenCalledWith(IPC.FILE.READ_TREE, '/worktree', { ...options, depth: 1 });
  });
  it('preserves the existing wire shape when no narrower root is requested', () => {
    bridge.file.read('/project/a'); bridge.file.write('/project/a', 'draft'); bridge.file.stat('/project/a');
    expect(ipcRenderer.invoke).toHaveBeenCalledWith(IPC.FILE.READ, '/project/a');
    expect(ipcRenderer.invoke).toHaveBeenCalledWith(IPC.FILE.WRITE, '/project/a', 'draft');
    expect(ipcRenderer.invoke).toHaveBeenCalledWith(IPC.FILE.STAT, '/project/a');
  });
});
