import { ipcMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import * as ptyManager from '../services/pty-manager';
import { endControllerShell, isControllerShell } from '../services/pty-shell-sessions';
import { numberArg, stringArg, withHostValidatedArgs, withHostValidatedListener } from './validation';

/** Maximum bytes for a single pty:write call (64 KB — generous for paste, bounded for safety). */
const PTY_WRITE_MAX_LENGTH = 64 * 1024;

export function registerPtyHandlers(): void {
  ipcMain.handle(IPC.PTY.SPAWN_SHELL, withHostValidatedArgs([stringArg(), stringArg()], async (_event, id: string, projectPath: string) => {
    // A local terminal that replaces a remote controller's shell under this id takes it over: the controller is
    // told its shell exited, so this window's typing reaches the new one.
    await ptyManager.spawnShell(id, projectPath, { onReplace: () => endControllerShell(id, 1) });
  }, IPC.PTY.SPAWN_SHELL));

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

  ipcMain.handle(IPC.PTY.KILL, withHostValidatedArgs([stringArg()], (_event, agentId: string) => {
    ptyManager.gracefulKill(agentId);
  }, IPC.PTY.KILL));

  ipcMain.handle(IPC.PTY.GET_BUFFER, withHostValidatedArgs([stringArg()], (_event, agentId: string) => {
    return ptyManager.getBuffer(agentId);
  }, IPC.PTY.GET_BUFFER));

  ipcMain.handle(IPC.PTY.IS_SHELL_BUSY, withHostValidatedArgs([stringArg()], (_event, id: string) => {
    return ptyManager.isShellBusy(id);
  }, IPC.PTY.IS_SHELL_BUSY));

  ipcMain.handle(IPC.PTY.GET_BUFFER_SNAPSHOT, withHostValidatedArgs([stringArg()], (_event, agentId: string) => {
    return ptyManager.getBufferSnapshot(agentId);
  }, IPC.PTY.GET_BUFFER_SNAPSHOT));
}
