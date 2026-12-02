import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ window: undefined as { isDestroyed(): boolean } | undefined }));
vi.mock('electron', () => ({ BrowserWindow: { fromWebContents: () => state.window } }));
import { humanRoleWindow } from './human-role-window';
function event() {
  state.window = { isDestroyed: () => false };
  const frame = {}, sender = Object.assign(new EventEmitter(), { isDestroyed: () => false, mainFrame: frame });
  return { sender, senderFrame: frame } as unknown as Electron.IpcMainInvokeEvent;
}
describe('human role-change IPC authority', () => {
  it('reuses the original main window only until navigation, destruction or frame replacement', () => {
    for (const kind of ['navigation', 'destruction', 'frame'] as const) {
      const input = event(), original = humanRoleWindow(input);
      expect(humanRoleWindow(input)).toBe(original); original.current();
      if (kind === 'navigation') input.sender.emit('did-start-navigation');
      if (kind === 'destruction') input.sender.emit('destroyed');
      if (kind === 'frame') Object.assign(input.sender, { mainFrame: {} });
      expect(() => original.current()).toThrow('human_window_required');
    }
  });
  it('does not admit an agent, subframe or absent native window', () => {
    const input = event();
    expect(() => humanRoleWindow({ ...input, senderFrame: {} } as never)).toThrow('human_window_required');
    state.window = undefined;
    expect(() => humanRoleWindow(input)).toThrow('human_window_required');
  });
});
