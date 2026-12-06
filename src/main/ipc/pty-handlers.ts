import { ipcMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import * as ptyManager from '../services/pty-manager';
import { numberArg, stringArg, withHostValidatedArgs } from './validation';

/** Maximum bytes for a single pty:write call (64 KB — generous for paste, bounded for safety). */
const PTY_WRITE_MAX_LENGTH = 64 * 1024;

export function registerPtyHandlers(): void {
  ipcMain.handle(IPC.PTY.SPAWN_SHELL, withHostValidatedArgs([stringArg(), stringArg()], async (_event, id: string, projectPath: string) => {
    await ptyManager.spawnShell(id, projectPath);
  }));

  ipcMain.on(IPC.PTY.WRITE, withHostValidatedArgs([stringArg(), stringArg({ minLength: 0, maxLength: PTY_WRITE_MAX_LENGTH })], (_event, agentId: string, data: string) => {
    ptyManager.write(agentId, data);
  }));

  ipcMain.on(IPC.PTY.WRITE_BINARY, withHostValidatedArgs([stringArg(), stringArg({ minLength: 0, maxLength: PTY_WRITE_MAX_LENGTH })], (_event, agentId: string, data: string) => {
    ptyManager.writeBinary(agentId, data);
  }));

  ipcMain.on(IPC.PTY.RESIZE, withHostValidatedArgs([stringArg(), numberArg({ integer: true, min: 1 }), numberArg({ integer: true, min: 1 })], (_event, agentId: string, cols: number, rows: number) => {
    ptyManager.resize(agentId, cols, rows);
  }));

  ipcMain.handle(IPC.PTY.KILL, withHostValidatedArgs([stringArg()], (_event, agentId: string) => {
    ptyManager.gracefulKill(agentId);
  }));

  ipcMain.handle(IPC.PTY.GET_BUFFER, withHostValidatedArgs([stringArg()], (_event, agentId: string) => {
    return ptyManager.getBuffer(agentId);
  }));

  ipcMain.handle(IPC.PTY.IS_SHELL_BUSY, withHostValidatedArgs([stringArg()], (_event, id: string) => {
    return ptyManager.isShellBusy(id);
  }));

  ipcMain.handle(IPC.PTY.GET_BUFFER_SNAPSHOT, withHostValidatedArgs([stringArg()], (_event, agentId: string) => {
    return ptyManager.getBufferSnapshot(agentId);
  }));
}
