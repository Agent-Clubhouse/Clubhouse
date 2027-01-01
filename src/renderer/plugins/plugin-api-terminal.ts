import React from 'react';
import type { PluginContext, TerminalAPI, Disposable } from '../../shared/plugin-types';
import { isValidRemoteWorktreeId } from '../../shared/remote-worktree';
import { capRemotePtySize } from '../../shared/terminal-geometry';
import { isRemoteProjectId, parseNamespacedId, useRemoteProjectStore } from '../stores/remoteProjectStore';
import { remoteTerminalAgentId } from './remote-terminal-target';
import { satellitePtyDataBus, satellitePtyExitBus, useAnnexClientStore } from '../stores/annexClientStore';
import type { TerminalIO } from '../features/terminal/ShellTerminal';

/**
 * Create a TerminalIO adapter that routes all I/O through the annex client
 * WebSocket instead of the local PTY.  Used by ShellTerminal when rendering
 * a remote satellite project.
 */
export function createRemoteTerminalIO(satelliteId: string): TerminalIO {
  return {
    fileDropHost: () => useAnnexClientStore.getState().satellites.find(sat => sat.id === satelliteId)?.fingerprint,
    write(sessionId: string, data: string): void {
      window.clubhouse.annexClient.ptyInput(satelliteId, sessionId, data);
    },
    writeBinary(sessionId: string, data: string): void {
      window.clubhouse.annexClient.ptyInputBinary(satelliteId, sessionId, data);
    },
    resize(sessionId: string, cols: number, rows: number): void {
      window.clubhouse.annexClient.ptyResize(satelliteId, sessionId, cols, rows);
    },
    async getBuffer(sessionId: string): Promise<string> {
      return window.clubhouse.annexClient.ptyGetBuffer(satelliteId, sessionId);
    },
    onData(callback: (id: string, data: string) => void): () => void {
      return satellitePtyDataBus.on((sid, agentId, data) => {
        if (sid === satelliteId) callback(agentId, data);
      });
    },
    onExit(callback: (id: string, exitCode: number) => void): () => void {
      return satellitePtyExitBus.on((sid, agentId, exitCode) => {
        if (sid === satelliteId) callback(agentId, exitCode);
      });
    },
  };
}

export function createTerminalAPI(ctx: PluginContext): TerminalAPI {
  const prefix = `plugin:${ctx.pluginId}:`;
  const remoteParts = ctx.projectId && isRemoteProjectId(ctx.projectId) ? parseNamespacedId(ctx.projectId) : null;

  function fullId(sessionId: string): string {
    return `${prefix}${sessionId}`;
  }

  const remoteIO = remoteParts ? createRemoteTerminalIO(remoteParts.satelliteId) : undefined;
  const io = () => remoteIO ?? window.clubhouse.pty;

  let ShellTerminalComponent: React.ComponentType<any> | null = null;

  try {
    ShellTerminalComponent = require('../features/terminal/ShellTerminal').ShellTerminal;
  } catch { // telemetry-exempt: expected in tests, where the terminal module is absent; a stub is used.
    // Test environment — return stub
  }

  const ShellTerminalWidget = ({ sessionId, focused }: { sessionId: string; focused?: boolean }) => {
    if (!ShellTerminalComponent) return null;
    return React.createElement(ShellTerminalComponent, {
      sessionId: fullId(sessionId),
      focused,
      ...(remoteIO ? { io: remoteIO } : {}),
    });
  };

  return {
    async spawn(sessionId: string, cwd?: string, agentId?: string, worktreeId?: string): Promise<void> {
      if (remoteParts) {
        if (worktreeId !== undefined) {
          if (agentId !== undefined) throw new Error('git_target_conflict');
          if (!isValidRemoteWorktreeId(worktreeId)) throw new Error('invalid_worktree_id');
          await window.clubhouse.annexClient.ptySpawnShell(remoteParts.satelliteId, fullId(sessionId), remoteParts.agentId, undefined, worktreeId);
          return;
        }
        if (agentId !== undefined) {
          const agent = useRemoteProjectStore.getState().remoteAgents[agentId];
          const original = agent?.id === agentId ? remoteTerminalAgentId(ctx.projectId!, agent) : undefined;
          if (!original) throw new Error('The selected agent is no longer available in this remote project.');
          await window.clubhouse.annexClient.ptySpawnShell(remoteParts.satelliteId, fullId(sessionId), remoteParts.agentId, original);
          return;
        }
        // Spawn shell on the satellite via annex client
        await window.clubhouse.annexClient.ptySpawnShell(
          remoteParts.satelliteId,
          fullId(sessionId),
          remoteParts.agentId, // original project ID on satellite
        );
        return;
      }
      const dir = cwd || ctx.projectPath;
      if (!dir) throw new Error('terminal.spawn requires a working directory (cwd or project context)');
      await window.clubhouse.pty.spawnShell(fullId(sessionId), dir);
    },
    write(sessionId: string, data: string): void {
      io().write(fullId(sessionId), data);
    },
    resize(sessionId: string, cols: number, rows: number): void {
      if (remoteParts) {
        // Within the remote size limits (#4409); a size that isn't a whole pair requests nothing.
        const size = capRemotePtySize({ cols, rows });
        if (size) window.clubhouse.annexClient.ptyResize(remoteParts.satelliteId, fullId(sessionId), size.cols, size.rows);
        return;
      }
      window.clubhouse.pty.resize(fullId(sessionId), cols, rows);
    },
    async kill(sessionId: string): Promise<void> {
      if (remoteParts) {
        await window.clubhouse.annexClient.ptyCloseShell(remoteParts.satelliteId, fullId(sessionId));
        return;
      }
      await window.clubhouse.pty.kill(fullId(sessionId));
    },
    async getBuffer(sessionId: string): Promise<string> {
      return io().getBuffer(fullId(sessionId));
    },
    async isBusy(sessionId: string): Promise<boolean> {
      // A question that fails keeps the shell: only the host saying it is idle lets it close unasked.
      if (remoteParts) return window.clubhouse.annexClient.ptyIsShellBusy(remoteParts.satelliteId, fullId(sessionId)).catch(() => true);
      return window.clubhouse.pty.isShellBusy(fullId(sessionId));
    },
    onData(sessionId: string, callback: (data: string) => void): Disposable {
      const fid = fullId(sessionId);
      return { dispose: io().onData((id: string, data: string) => { if (id === fid) callback(data); }) };
    },
    onExit(sessionId: string, callback: (exitCode: number) => void): Disposable {
      const fid = fullId(sessionId);
      return { dispose: io().onExit((id: string, exitCode: number) => { if (id === fid) callback(exitCode); }) };
    },
    ShellTerminal: ShellTerminalWidget,
  };
}
