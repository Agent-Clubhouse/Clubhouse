import { useRemoteProjectStore, parseNamespacedId } from '../../../stores/remoteProjectStore';
import { useToastStore } from '../../../stores/toastStore';
// Canvas widget for terminal — registered as plugin:terminal:shell.
// Provides the same project/worktree picker + shell terminal experience as
// the built-in canvas TerminalCanvasView, but delivered through the v0.8
// widget API so 1p widgets go through the same registration/validation path as 3p.

import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import type { CanvasWidgetComponentProps, AnnexAPI } from '../../../../shared/plugin-types';
import type { GitWorktreeEntry } from '../../../../shared/types';
import { isValidRemoteWorktreeId, type RemoteWorktreeEntry } from '../../../../shared/remote-worktree';
import type { TerminalIO } from '../../../features/terminal/ShellTerminal';
import { ShellTerminal } from '../../../features/terminal/ShellTerminal';
import { useRemoteProject } from '../../../hooks/useRemoteProject';
import { RemoteComputerBadge } from '../../../features/annex/RemoteComputerBadge';
import { satellitePtyDataBus, satellitePtyExitBus, useAnnexClientStore } from '../../../stores/annexClientStore';
import { windowsPtyForHost } from '../../../../shared/annex-pty';
import { WidgetPicker, PickerBack, projectRows } from '../canvas/WidgetPicker';
import { findRemoteWorktree, findRemoteWorktreeByRef, listRemoteWorktrees, unownedWorktrees } from '../canvas/remote-worktrees';
import { Button } from '../../../components/Button';
import { Tooltip } from '../../../components/Tooltip';

type TerminalStatus = 'starting' | 'running' | 'exited';

/**
 * Create a TerminalIO adapter that routes PTY operations through the
 * annex plugin API to a satellite machine.
 *
 * Accepts a ref for the satellite ID so the adapter methods always use
 * the latest connection info without creating a new object reference.
 * This prevents the downstream ShellTerminal from recreating its xterm
 * instance (and resetting scroll position) on satellite reconnection.
 */
function createRemoteTerminalIO(satelliteIdRef: React.RefObject<string | null>, annex: AnnexAPI): TerminalIO {
  return {
    fileDropHost: () => useAnnexClientStore.getState().satellites.find(sat => sat.id === satelliteIdRef.current)?.fingerprint,
    write(sessionId: string, data: string) {
      if (satelliteIdRef.current) {
        annex.ptyInput(satelliteIdRef.current, sessionId, data);
      }
    },
    writeBinary(sessionId: string, data: string) {
      if (satelliteIdRef.current) {
        void useAnnexClientStore.getState().sendPtyBinary(satelliteIdRef.current, sessionId, data);
      }
    },
    resize(sessionId: string, cols: number, rows: number) {
      if (satelliteIdRef.current) {
        annex.ptyResize(satelliteIdRef.current, sessionId, cols, rows);
      }
    },
    getBuffer(sessionId: string): Promise<string> {
      if (satelliteIdRef.current) {
        return annex.ptyGetBuffer(satelliteIdRef.current, sessionId);
      }
      return Promise.resolve('');
    },
    // With the seq, ShellTerminal drops live chunks already in the replay (#2324).
    getBufferSnapshot(sessionId: string): Promise<{ data: string; seq: number }> {
      if (satelliteIdRef.current) {
        return useAnnexClientStore.getState().requestPtyBufferSnapshot(satelliteIdRef.current, sessionId);
      }
      return Promise.resolve({ data: '', seq: -1 });
    },
    onData(callback: (id: string, data: string, seq?: number) => void): () => void {
      return satellitePtyDataBus.on((sid, agentId, data, seq) => {
        if (sid === satelliteIdRef.current) callback(agentId, data, seq);
      });
    },
    onExit(callback: (id: string, exitCode: number) => void): () => void {
      return satellitePtyExitBus.on((sid, agentId, exitCode) => {
        if (sid === satelliteIdRef.current) callback(agentId, exitCode);
      });
    },
  };
}

function GitBranchIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="flex-shrink-0 text-ctp-overlay1" aria-hidden="true">
      <line x1="6" y1="3" x2="6" y2="15" />
      <circle cx="18" cy="6" r="3" />
      <circle cx="6" cy="18" r="3" />
      <path d="M18 9a9 9 0 0 1-9 9" />
    </svg>
  );
}

export function TerminalCanvasWidget({ widgetId, api, metadata, onUpdateMetadata, size: _size }: CanvasWidgetComponentProps) {
  const isAppMode = api.context.mode === 'app';
  const projects = useMemo(() => api.projects.list(), [api]);

  const projectId = (metadata.projectId as string) || (isAppMode ? undefined : api.context.projectId);
  const cwd = metadata.cwd as string | undefined;
  const shellAgentId = metadata.shellAgentId as string | undefined;
  const worktreeId = metadata.worktreeId as string | undefined;
  const remoteAgents = useRemoteProjectStore((state) => state.remoteAgents);

  const remote = useRemoteProject(projectId);

  const activeProject = useMemo(
    () => projectId ? projects.find((p) => p.id === projectId) : null,
    [projects, projectId],
  );

  const [worktrees, setWorktrees] = useState<GitWorktreeEntry[]>([]);
  const [remoteWorktrees, setRemoteWorktrees] = useState<RemoteWorktreeEntry[]>([]);
  const [loadingWorktrees, setLoadingWorktrees] = useState(true);
  const [status, setStatus] = useState<TerminalStatus>('starting');
  const [replayVersion, setReplayVersion] = useState(0);
  const [exitCode, setExitCode] = useState<number | null>(null);
  const spawnedRef = useRef(false);

  const sessionId = `canvas-widget-terminal:${widgetId}`;

  // Stable ref for the satellite ID — the remote IO adapter reads through
  // this ref so its methods always target the current satellite without
  // changing the object identity (which would cascade into terminal recreation).
  const satelliteIdRef = useRef<string | null>(remote.isRemote ? remote.satelliteId : null);
  satelliteIdRef.current = remote.isRemote ? remote.satelliteId : null;

  // A satellite's pty backend arrives in its snapshot, possibly after mount (#2352).
  const remotePtyHost = useAnnexClientStore((s) => remote.isRemote
    ? s.satellites.find((sat) => sat.id === remote.satelliteId)?.snapshot?.ptyHost
    : undefined);
  const remoteWindowsPty = useMemo(() => windowsPtyForHost(remotePtyHost), [remotePtyHost]);

  const remoteConnectionState = useAnnexClientStore((state) => remote.isRemote ? state.satellites.find((satellite) => satellite.id === remote.satelliteId)?.state : undefined);
  const previousConnectionState = useRef(remoteConnectionState);

  // Create remote TerminalIO if rendering in a remote context.
  // Only recreated when isRemote flips (local <-> remote); satellite ID
  // changes are picked up through the ref without a new object.
  const remoteIO = useMemo(() => {
    if (!remote.isRemote) return undefined;
    return createRemoteTerminalIO(satelliteIdRef, api.annex);
  }, [remote.isRemote, api.annex]);

  // Fetch this computer's worktrees when a local project is selected, or the host's confined worktrees remotely
  useEffect(() => {
    if (remote.isRemote) {
      setWorktrees([]);
      setLoadingWorktrees(false);
      if (!remote.satelliteId || !remote.originalProjectId || cwd) {
        setRemoteWorktrees([]);
        return;
      }
      let active = true;
      listRemoteWorktrees(remote.satelliteId, remote.originalProjectId)
        .then((entries) => { if (active) setRemoteWorktrees(entries); })
        .catch(() => { if (active) setRemoteWorktrees([]); });
      return () => { active = false; };
    }
    setRemoteWorktrees([]);
    if (!activeProject?.path) {
      setWorktrees([]);
      return;
    }
    setLoadingWorktrees(true);
    window.clubhouse.git.listWorktrees(activeProject.path)
      .then((wts: GitWorktreeEntry[]) => {
        setWorktrees(wts);
        setLoadingWorktrees(false);
      })
      .catch(() => {
        setWorktrees([]);
        setLoadingWorktrees(false);
      });
  }, [activeProject?.path, remote.isRemote, remote.satelliteId, remote.originalProjectId, cwd]);

  // Spawn or reconnect when cwd is set
  const spawnTerminal = useCallback(async (dir: string) => {
    setStatus('starting');
    setExitCode(null);
    try {
      if (remote.isRemote && remote.satelliteId && remote.originalProjectId) {
        if (worktreeId) {
          await api.annex.ptySpawnShell(
            remote.satelliteId, sessionId, remote.originalProjectId, undefined, worktreeId,
          );
        } else {
          // A card made on the host names its worktree's folder; resolve by owning agent or opaque worktreeId.
          let agentId = shellAgentId;
          let resolvedWorktreeId: string | undefined;
          if (!agentId && dir !== '__remote__' && dir !== activeProject?.path) {
            const entries = await listRemoteWorktrees(remote.satelliteId, remote.originalProjectId);
            agentId = findRemoteWorktree(entries, dir)?.agentId;
            if (!agentId) {
              const matched = findRemoteWorktreeByRef(entries, dir);
              if (matched && isValidRemoteWorktreeId(matched.worktreeId)) {
                resolvedWorktreeId = matched.worktreeId;
              }
            }
            if (!agentId && !resolvedWorktreeId) throw new Error('This computer can\u2019t open that worktree. Choose another folder.');
          }
          if (resolvedWorktreeId) {
            await api.annex.ptySpawnShell(
              remote.satelliteId, sessionId, remote.originalProjectId, undefined, resolvedWorktreeId,
            );
          } else {
            await api.annex.ptySpawnShell(
              remote.satelliteId, sessionId, remote.originalProjectId, agentId,
            );
          }
        }
      } else {
        await window.clubhouse.pty.spawnShell(sessionId, dir);
      }
      setReplayVersion((version) => version + 1);
      setStatus('running');
    } catch (err) {
      useToastStore.getState().addToast(`Could not open terminal: ${err instanceof Error ? err.message : String(err)}`, 'error');
      setStatus('exited');
    }
  }, [sessionId, remote, api.annex, shellAgentId, worktreeId, activeProject?.path]);

  useEffect(() => {
    if (!cwd) return;
    if (spawnedRef.current) {
      setStatus('running');
      return;
    }
    if (remote.isRemote) {
      spawnedRef.current = true;
      void spawnTerminal(cwd);
      return;
    }
    let active = true;
    const io = remoteIO ?? window.clubhouse.pty;
    io.getBuffer(sessionId).then((buf: string) => {
      if (!active) return;
      if (buf && buf.length > 0) {
        setStatus('running');
      } else {
        spawnTerminal(cwd);
      }
      spawnedRef.current = true;
    });
    return () => { active = false; };
  }, [sessionId, cwd, spawnTerminal, remoteIO, remote.isRemote]);

  useEffect(() => {
    const previous = previousConnectionState.current;
    previousConnectionState.current = remoteConnectionState;
    if (!remote.isRemote || !cwd || previous === remoteConnectionState) return;
    if (previous === 'connected') setStatus('starting');
    if (remoteConnectionState === 'connected') void spawnTerminal(cwd);
  }, [remoteConnectionState, remote.isRemote, cwd, spawnTerminal]);

  // Listen for exit
  useEffect(() => {
    if (!cwd) return;
    const io = remoteIO ?? window.clubhouse.pty;
    const removeListener = io.onExit((id: string, code: number) => {
      if (id === sessionId) {
        setStatus('exited');
        setExitCode(code);
      }
    });
    return removeListener;
  }, [sessionId, cwd, remoteIO]);

  const handleRestart = useCallback(async () => {
    if (!cwd) return;
    spawnedRef.current = false;
    try {
      if (remote.isRemote && remote.satelliteId) await window.clubhouse.annexClient.ptyCloseShell(remote.satelliteId, sessionId);
      else await window.clubhouse.pty.kill(sessionId);
      await spawnTerminal(cwd);
    } catch (error) {
      useToastStore.getState().addToast(`Could not restart terminal: ${error instanceof Error ? error.message : String(error)}`, 'error');
    }
  }, [sessionId, cwd, spawnTerminal, remote.isRemote]);

  const handleSelectProject = useCallback((pid: string) => {
    setWorktrees([]);
    setRemoteWorktrees([]);
    setLoadingWorktrees(true);
    onUpdateMetadata({ projectId: pid, cwd: null, shellAgentId: null, ...(worktreeId !== undefined && { worktreeId: null }) });
  }, [onUpdateMetadata, worktreeId]);

  const handleSelectCwd = useCallback((path: string) => {
    onUpdateMetadata({ cwd: path, projectId: projectId ?? null });
  }, [onUpdateMetadata, projectId]);

  const closeTerminal = useCallback(async () => {
    if (!cwd) return true;
    try {
      if (remote.isRemote && remote.satelliteId) await window.clubhouse.annexClient.ptyCloseShell(remote.satelliteId, sessionId);
      else await window.clubhouse.pty.kill(sessionId);
      spawnedRef.current = false;
      return true;
    } catch (error) {
      useToastStore.getState().addToast(`Could not close terminal: ${error instanceof Error ? error.message : String(error)}`, 'error');
      return false;
    }
  }, [cwd, remote.isRemote, remote.satelliteId, sessionId]);

  const handleBackToProjects = useCallback(async () => {
    if (await closeTerminal()) onUpdateMetadata({ projectId: null, cwd: null, shellAgentId: null, ...(worktreeId !== undefined && { worktreeId: null }) });
  }, [closeTerminal, onUpdateMetadata, worktreeId]);

  const handleBackToWorktrees = useCallback(async () => {
    if (await closeTerminal()) onUpdateMetadata({ cwd: null, projectId: projectId ?? null, shellAgentId: null, ...(worktreeId !== undefined && { worktreeId: null }) });
  }, [closeTerminal, projectId, onUpdateMetadata, worktreeId]);

  // Step 1: Project picker
  if (!projectId) {
    return (
      <WidgetPicker
        searchPlaceholder="Find a project"
        emptyText="No projects open"
        sections={[{ id: 'projects', rows: projectRows(projects, handleSelectProject) }]}
      />
    );
  }

  // Step 2: Worktree/root picker. Remote paths are resolved by the host.
  if (!cwd) {
    const hasMultipleWorktrees = worktrees.length > 1;

    if (remote.isRemote) {
      const agents = Object.values(remoteAgents).filter((agent) => agent.projectId === projectId && agent.kind === 'durable');
      const unowned = unownedWorktrees(remoteWorktrees);
      return <WidgetPicker searchPlaceholder="Find a directory" emptyText="No directories" sections={[{ id: 'remote-directories', rows: [
        { id: 'root', label: 'Project root', onSelect: () => onUpdateMetadata({ cwd: '__remote__', shellAgentId: null, ...(worktreeId !== undefined && { worktreeId: null }) }) },
        ...agents.map((agent) => ({ id: agent.id, label: agent.name, detail: agent.branch, onSelect: () => onUpdateMetadata({ cwd: '__remote__', shellAgentId: parseNamespacedId(agent.id)?.agentId, ...(worktreeId !== undefined && { worktreeId: null }) }) })),
        ...unowned.map((wt) => ({ id: wt.worktreeId, label: wt.label, detail: wt.branch || wt.displayPath || wt.path, leading: <GitBranchIcon />, onSelect: () => onUpdateMetadata({ cwd: '__remote__', shellAgentId: null, worktreeId: wt.worktreeId }) })),
      ] }]} />;
    }

    if ((!hasMultipleWorktrees && !loadingWorktrees && activeProject?.path)) {
      const rootPath = remote.isRemote ? '__remote__' : activeProject?.path;
      if (rootPath) {
        Promise.resolve().then(() => {
          handleSelectCwd(rootPath);
        });
      }
      return (
        <div className="flex items-center justify-center h-full text-ctp-subtext0 text-xs">
          Starting terminal...
        </div>
      );
    }

    if (loadingWorktrees) {
      return (
        <div className="flex flex-col h-full p-2">
          {isAppMode && <PickerBack onBack={handleBackToProjects} label="Projects" />}
          <div className="flex flex-1 items-center justify-center text-ctp-subtext0 text-xs">
            Loading worktrees&hellip;
          </div>
        </div>
      );
    }

    return (
      <WidgetPicker
        searchPlaceholder="Find a directory"
        emptyText="No worktrees"
        onBack={isAppMode ? handleBackToProjects : undefined}
        backLabel="Projects"
        sections={[{
          id: 'worktrees',
          rows: worktrees.map((wt) => ({
            id: wt.path,
            label: wt.isBare ? `${activeProject?.name ?? 'Project'} (main)` : wt.label,
            detail: wt.branch,
            leading: <GitBranchIcon />,
            onSelect: () => handleSelectCwd(wt.path),
          })),
        }]}
      />
    );
  }

  // Step 3: Terminal view
  return (
    <div className="flex flex-col h-full">
      <div className="h-[30px] flex items-center gap-1 pl-1 pr-1 border-b border-surface-0 flex-shrink-0">
        {isAppMode && (
          <Tooltip content="Back to projects">
            <Button kind="quiet" aria-label="Back to projects" icon={<ChevronLeftIcon />} onClick={handleBackToProjects} />
          </Tooltip>
        )}
        <Tooltip content="Change directory">
          <button
            className="h-7 px-1.5 rounded-md text-[13px] font-medium text-ctp-text hover:bg-surface-0 truncate min-w-0"
            onClick={handleBackToWorktrees}
          >
            {activeProject?.name || 'Terminal'}
          </button>
        </Tooltip>
        {remote.isRemote && <RemoteComputerBadge satelliteId={remote.satelliteId} testId="canvas-terminal-computer" />}
        <span className="flex-1" />
        <span className="flex items-center gap-1.5 px-1.5 text-xs text-ctp-overlay1 flex-shrink-0" data-testid="canvas-terminal-status">
          <span
            className={`w-2 h-2 rounded-full flex-shrink-0 ${
              status === 'running' ? 'bg-ctp-success'
                : status === 'exited' ? (exitCode ? 'bg-ctp-error' : 'border border-ctp-overlay0')
                : 'border border-ctp-info'
            }`}
            aria-hidden="true"
          />
          {status === 'running' ? 'Running'
            : status === 'exited' ? `Exited${exitCode !== null ? ` (${exitCode})` : ''}`
            : 'Starting'}
        </span>
        <Tooltip content="Restart terminal">
          <Button kind="quiet" aria-label="Restart terminal" icon={<RestartIcon />} onClick={handleRestart} />
        </Tooltip>
      </div>
      <div className="flex-1 min-h-0">
        {status !== 'starting' ? (
          <ShellTerminal key={replayVersion} sessionId={sessionId} focused={true} io={remoteIO} remoteWindowsPty={remoteWindowsPty} />
        ) : (
          <div className="flex items-center justify-center h-full text-ctp-overlay1 text-xs">
            Starting terminal
          </div>
        )}
      </div>
    </div>
  );
}

function ChevronLeftIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M15 6l-6 6 6 6" />
    </svg>
  );
}

function RestartIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points="23 4 23 10 17 10" />
      <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
    </svg>
  );
}
