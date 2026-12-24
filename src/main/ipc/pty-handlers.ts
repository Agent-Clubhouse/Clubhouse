import { ipcMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import * as ptyManager from '../services/pty-manager';
import { endControllerShell, isControllerShell } from '../services/pty-shell-sessions';
import { numberArg, stringArg, withHostValidatedListener } from './validation';
import { handle } from './handle';

/** Maximum bytes for a single pty:write call (64 KB — generous for paste, bounded for safety). */
const PTY_WRITE_MAX_LENGTH = 64 * 1024;

export function registerPtyHandlers(): void {
  handle(IPC.PTY.SPAWN_SHELL, [stringArg(), stringArg()], async (id, projectPath) => {
    // A local terminal that replaces a remote controller's shell under this id takes it over: the controller is
    // told its shell exited, so this window's typing reaches the new one.
    await ptyManager.spawnShell(id, projectPath, { onReplace: () => endControllerShell(id, 1) });
  });

  ipcMain.on(IPC.PTY.WRITE, withHostValidatedListener([stringArg(), stringArg({ minLength: 0, maxLength: PTY_WRITE_MAX_LENGTH })], (_event, agentId: string, data: string) => {
    // A remote controller's shell is private to it: typing in this window never reaches it.
    if (isControllerShell(agentId)) return;
    ptyManager.write(agentId, data);
  }, IPC.PTY.WRITE));

  ipcMain.on(IPC.PTY.WRITE_BINARY, withHostValidatedListener([stringArg(), stringArg({ minLength: 0, maxLength: PTY_WRITE_MAX_LENGTH })], (_event, agentId: string, data: string) => {
    if (isControllerShell(agentId)) return;
    ptyManager.writeBinary(agentId, data);
  }, IPC.PTY.WRITE_BINARY));

  ipcMain.on(IPC.PTY.RESIZE, withHostValidatedListener([stringArg(), numberArg({ integer: true, min: 1 }), numberArg({ integer: true, min: 1 })], (_event, agentId: string, cols: number, rows: number) => {
    ptyManager.resize(agentId, cols, rows);
  }, IPC.PTY.RESIZE));

  handle(IPC.PTY.KILL, [stringArg()], (agentId) => {
    ptyManager.gracefulKill(agentId);
  });

  handle(IPC.PTY.GET_BUFFER, [stringArg()], (agentId) => ptyManager.getBuffer(agentId));

  handle(IPC.PTY.IS_SHELL_BUSY, [stringArg()], (id) => ptyManager.isShellBusy(id));

  handle(IPC.PTY.GET_BUFFER_SNAPSHOT, [stringArg()], (agentId) => ptyManager.getBufferSnapshot(agentId));
}
