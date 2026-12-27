import { ipcRenderer } from 'electron';
import { IPC } from '../shared/ipc-channels';
import { request } from './request';
import { subscription } from './subscription';
import type { PtyBufferSnapshot } from '../shared/pty-snapshot';

export const pty = {
  pty: {
  spawnShell: request<[id: string, projectPath: string]>(IPC.PTY.SPAWN_SHELL, 2),
  write: (agentId: string, data: string) =>
    ipcRenderer.send(IPC.PTY.WRITE, agentId, data),
  /** Write a binary string (one char per byte, e.g. xterm `onBinary` output) byte-for-byte. */
  writeBinary: (agentId: string, data: string) =>
    ipcRenderer.send(IPC.PTY.WRITE_BINARY, agentId, data),
  resize: (agentId: string, cols: number, rows: number) =>
    ipcRenderer.send(IPC.PTY.RESIZE, agentId, cols, rows),
  kill: request<[agentId: string]>(IPC.PTY.KILL, 1),
  getBuffer: request<[agentId: string], string>(IPC.PTY.GET_BUFFER, 1),
  /** True when a shell session is running a command, or when that can't be told (Windows). */
  isShellBusy: request<[id: string], boolean>(IPC.PTY.IS_SHELL_BUSY, 1),
  /**
   * Buffer plus the output seq it includes (pair with the `seq` passed to
   * `onData`) and the PTY size each part was written at.
   */
  getBufferSnapshot: request<[agentId: string], PtyBufferSnapshot>(IPC.PTY.GET_BUFFER_SNAPSHOT, 1),
  onData: subscription<[agentId: string, data: string, seq?: number]>(IPC.PTY.DATA),
  /** The PTY's size changed; sent after any output produced at the old size. */
  onResized: subscription<[agentId: string, cols: number, rows: number]>(IPC.PTY.RESIZED),
  onExit: subscription<[agentId: string, exitCode: number, lastOutput?: string]>(IPC.PTY.EXIT),
  },
};
