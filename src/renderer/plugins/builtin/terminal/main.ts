import React, { useEffect, useState, useCallback, useRef, useSyncExternalStore } from 'react';
import type { PluginContext, PluginAPI, PluginModule } from '../../../../shared/plugin-types';
import { terminalState, makeSessionId, MAX_TERMINAL_SESSIONS } from './state';
import type { TerminalTarget } from './state';
import { TerminalCanvasWidget } from './TerminalCanvasWidget';
import { useChromeScope } from '../../../chrome/scope';
import { useChromeFlagStore } from '../../../chrome/chromeFlag';
import { useChromeStore } from '../../../chrome/chromeStore';
import { rendererLog } from '../../renderer-logger';
import { remoteTerminalAgentId, useRemoteTerminalState, isRemoteProjectId, parseRemoteTerminalProject } from '../../remote-terminal-target';
import { listRemoteWorktrees, unownedWorktrees } from '../canvas/remote-worktrees';
import type { RemoteWorktreeEntry } from '../../../../shared/remote-worktree';

type TerminalStatus = 'starting' | 'running' | 'exited';

/** Set by the mounted MainPanel so the `restart` command restarts its session. */
let restartAction: (() => void) | null = null;

export function activate(ctx: PluginContext, api: PluginAPI): void {
  const disposable = api.commands.register('restart', () => restartAction?.());
  ctx.subscriptions.push(disposable);

  // Register canvas widget for terminal
  ctx.subscriptions.push(
    api.canvas.registerWidgetType({
      id: 'shell',
      component: TerminalCanvasWidget,
      generateDisplayName: (metadata) => {
        if (metadata.cwd && typeof metadata.cwd === 'string') {
          const segments = metadata.cwd.replace(/\/+$/, '').split('/');
          return segments[segments.length - 1] || 'Terminal';
        }
        return 'Terminal';
      },
    }),
  );
}

export function deactivate(): void {
  restartAction = null;
  terminalState.reset();
  overCapNoticeShown.clear();
}

// ── Sidebar Panel ───────────────────────────────────────────────────────

function useTerminalState() {
  const subscribe = useCallback((cb: () => void) => terminalState.subscribe(cb), []);
  const getActiveTarget = useCallback(() => terminalState.activeTarget, []);
  const getTargets = useCallback(() => terminalState.targets, []);
  const activeTarget = useSyncExternalStore(subscribe, getActiveTarget);
  const targets = useSyncExternalStore(subscribe, getTargets);
  return { activeTarget, targets };
}

export function SidebarPanel({ api }: { api: PluginAPI }) {
  const { activeTarget, targets } = useTerminalState();
  const [noWorktreeAgents, setNoWorktreeAgents] = useState<Array<{ id: string; name: string }>>([]);
  const [remoteWorktrees, setRemoteWorktrees] = useState<RemoteWorktreeEntry[]>([]);

  useEffect(() => {
    const remoteTarget = parseRemoteTerminalProject(api.context.projectId);
    if (!remoteTarget) { setRemoteWorktrees([]); return; }
    let active = true;
    listRemoteWorktrees(remoteTarget.satelliteId, remoteTarget.origProjectId)
      .then((entries) => { if (active) setRemoteWorktrees(entries); })
      .catch(() => { if (active) setRemoteWorktrees([]); });
    return () => { active = false; };
  }, [api.context.projectId]);

  // Build and refresh target list
  const refreshTargets = useCallback(() => {
    const projectId = api.context.projectId || 'default';
    const projectPath = api.context.projectPath || '';

    const projectTarget: TerminalTarget = {
      sessionId: makeSessionId(projectId, 'project'),
      label: 'Project',
      cwd: projectPath,
      kind: 'project',
    };

    const allDurable = api.agents.list().filter((a) => a.kind === 'durable');
    const remote = isRemoteProjectId(projectId);

    const agentTargets: TerminalTarget[] = allDurable
      .filter((a) => remote ? !!remoteTerminalAgentId(projectId, a) : !!a.worktreePath)
      .map((a) => ({
        sessionId: makeSessionId(projectId, 'agent', a.id),
        label: a.name,
        cwd: remote ? '__remote__' : a.worktreePath!,
        kind: 'agent' as const,
        ...(remote && { agentId: a.id }),
      }));

    const worktreeTargets: TerminalTarget[] = remote
      ? unownedWorktrees(remoteWorktrees).map((wt) => ({
        sessionId: makeSessionId(projectId, 'worktree', wt.worktreeId),
        label: wt.branch ? `${wt.label} [${wt.branch}]` : wt.label,
        cwd: wt.displayPath || wt.path || '__remote__',
        kind: 'worktree' as const,
        worktreeId: wt.worktreeId,
      }))
      : [];

    const allTargets = [projectTarget, ...agentTargets, ...worktreeTargets];
    terminalState.setTargets(allTargets);

    // Track non-worktree agents for greyed-out display
    setNoWorktreeAgents(remote ? [] : allDurable.filter((a) => !a.worktreePath).map((a) => ({ id: a.id, name: a.name })));

    // Auto-select project target if nothing is active
    if (!terminalState.activeTarget) {
      terminalState.setActiveTarget(projectTarget);
    }
  }, [api, remoteWorktrees]);

  // Initial build + subscribe to agent changes
  useEffect(() => {
    refreshTargets();
    const sub = api.agents.onAnyChange(refreshTargets);
    return () => sub.dispose();
  }, [api, refreshTargets]);

  const handleClick = useCallback((target: TerminalTarget) => {
    terminalState.setActiveTarget(target);
  }, []);

  const heading = (text: string) => React.createElement('div', {
    className: 'h-7 flex-shrink-0 flex items-center px-3.5 text-xs font-semibold text-ctp-overlay1',
  }, text);

  return React.createElement('div', { className: 'flex flex-col h-full bg-ctp-mantle', 'data-testid': 'terminal-sidebar-panel' },
    heading('Targets'),
    // Scrollable list
    React.createElement('div', { className: 'flex-1 overflow-y-auto pb-1' },
      targets.map((target) => {
        const active = activeTarget?.sessionId === target.sessionId;
        return React.createElement('button', {
          key: target.sessionId,
          type: 'button',
          className: `mx-1.5 h-[30px] w-[calc(100%-12px)] flex items-center gap-2 px-2.5 rounded-md text-left text-[13px] cursor-pointer transition-colors focus-ring ${
            active ? 'bg-surface-0 text-ctp-text' : 'text-ctp-subtext1 hover:bg-surface-0 hover:text-ctp-text'
          }`,
          'aria-current': active || undefined,
          title: target.cwd,
          onClick: () => handleClick(target),
        },
          React.createElement('span', {
            className: `w-2 h-2 rounded-full flex-shrink-0 ${target.kind === 'project' ? 'bg-ctp-overlay1' : 'bg-ctp-green'}`,
          }),
          React.createElement('span', { className: 'truncate' }, target.label),
        );
      }),
      // Agents without a worktree share the project root, so they have no shell of their own
      noWorktreeAgents.length > 0 && React.createElement(React.Fragment, null,
        React.createElement('div', { className: 'mt-1.5' }, heading('No worktree')),
        noWorktreeAgents.map((agent) =>
          React.createElement('div', {
            key: `no-wt-${agent.id}`,
            className: 'mx-1.5 h-[30px] flex items-center gap-2 px-2.5 text-[13px] text-ctp-overlay1 cursor-default',
            title: 'Uses the project root. Create the agent with a git worktree to give it its own terminal.',
          },
            React.createElement('span', { className: 'w-2 h-2 rounded-full flex-shrink-0 bg-ctp-overlay0 opacity-40' }),
            React.createElement('span', { className: 'truncate' }, agent.name),
          ),
        ),
      ),
    ),
  );
}

// ── Main Panel ──────────────────────────────────────────────────────────

/** Projects already told that every open shell is busy, so the notice shows once. */
const overCapNoticeShown = new Set<string>();

/** `path` with the home directory shortened to `~`, for display. */
export function displayPath(path: string): string {
  const home = typeof process !== 'undefined' ? (process.env?.HOME || process.env?.USERPROFILE) : undefined;
  if (!home) return path;
  const norm = (p: string) => p.replace(/[\\/]+$/, '');
  const h = norm(home);
  if (path === h) return '~';
  return path.startsWith(`${h}/`) || path.startsWith(`${h}\\`) ? `~${path.slice(h.length)}` : path;
}

function terminalErrorDetail(error: unknown): string {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const limit = 240;
  return message.length > limit ? message.slice(0, limit - 1) + '…' : message || 'Unknown error';
}

/** A stable class for a failure: the error's code or name, never its message. */
function terminalFailureClass(error: unknown): string {
  const raw = error && typeof error === 'object'
    ? ((error as { code?: unknown }).code ?? (error as { name?: unknown }).name)
    : undefined;
  return typeof raw === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(raw) ? raw : 'unknown';
}

/**
 * Logs which Terminal action went wrong and a stable failure class, so a
 * failure can be told apart afterwards. Never the error text, the shell's
 * output, its directory or anything from the environment.
 */
function logTerminalFailure(action: 'open' | 'restart' | 'cap', remote: boolean, failure: string): void {
  rendererLog('ui:terminal:failure', 'warn', action === 'cap' ? 'Terminal sessions over the cap' : `Terminal ${action} failed`, { meta: { action, remote, failure } });
}

export function MainPanel({ api }: { api: PluginAPI }) {
  const { activeTarget } = useTerminalState();

  // Fall back to project root when no target is selected
  const projectId = api.context.projectId || 'default';
  const projectPath = api.context.projectPath || '';
  const defaultTarget: TerminalTarget = {
    sessionId: makeSessionId(projectId, 'project'),
    label: 'Project',
    cwd: projectPath,
    kind: 'project',
  };

  // New chrome: the sidebar selection is the target (spec §4.5), so there is no
  // targets list. Agents without a worktree fall back to the project root.
  const scope = useChromeScope(api.context.projectId);
  const remote = isRemoteProjectId(projectId);
  const chromeEnabled = useChromeFlagStore(s => s.enabled);
  const projectScopeId = useChromeStore(s => s.projectScopeId);
  const { selectedAgent, activeAgent: activeRemoteAgent, connectionState, connectionGeneration } = useRemoteTerminalState(projectId, activeTarget?.agentId);
  const selectedRemoteTarget: TerminalTarget | null = remote && chromeEnabled && projectScopeId !== projectId && selectedAgent?.kind === 'durable'
    && remoteTerminalAgentId(projectId, selectedAgent)
    ? { sessionId: makeSessionId(projectId, 'agent', selectedAgent.id), label: selectedAgent.name,
        cwd: '__remote__', kind: 'agent', agentId: selectedAgent.id } : null;
  const scopedTarget: TerminalTarget | null = !remote && scope
    ? {
        sessionId: scope.isWorktree ? makeSessionId(projectId, 'agent', scope.agentId) : makeSessionId(projectId, 'project'),
        label: scope.isWorktree ? scope.label : 'Project',
        cwd: scope.cwd,
        kind: scope.isWorktree ? 'agent' : 'project',
      }
    : null;

  const remoteTarget = chromeEnabled ? selectedRemoteTarget ?? defaultTarget
    : activeTarget?.kind === 'worktree' && activeTarget.worktreeId ? activeTarget
    : activeTarget?.kind === 'agent' && remoteTerminalAgentId(projectId, activeRemoteAgent) ? activeTarget : defaultTarget;
  const target = remote ? remoteTarget : scopedTarget || activeTarget || defaultTarget;
  const sessionId = target.sessionId;
  const cwd = target.cwd;
  // Identifies the active local or remote target and remote connection epoch.
  const targetLife = JSON.stringify([projectId, sessionId, target.agentId, target.worktreeId, connectionState, connectionGeneration]);
  const currentTargetLife = useRef(targetLife);
  currentTargetLife.current = targetLife;

  // What the cwd is, when the path alone does not say: the root, and why.
  const rootNote = remote && target.kind === 'worktree' ? 'worktree on host'
    : remote && target.kind === 'agent' ? 'agent directory on host'
    : scope && scope.kind === 'agent' && !scope.isWorktree
    ? `${scope.agentName} has no worktree, so this is the project root`
    : target.kind === 'project' ? 'project root' : null;

  const [status, setStatus] = useState<TerminalStatus>('starting');
  const [spawnGeneration, setSpawnGeneration] = useState(0);
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [errorMessage, setErrorMessage] = useState('');
  const [capNotice, setCapNotice] = useState('');
  const spawnedSessionsRef = useRef(new Set<string>());

  const spawnTerminal = useCallback(async (sid: string, dir: string, current: () => boolean = () => true) => {
    setStatus('starting');
    setExitCode(null);
    setErrorMessage('');
    try {
      if (remote && target.worktreeId) await api.terminal.spawn(sid, dir, undefined, target.worktreeId);
      else if (remote && target.agentId) await api.terminal.spawn(sid, dir, target.agentId);
      else await api.terminal.spawn(sid, dir);
      if (current()) {
        if (!remote) spawnedSessionsRef.current.add(sid);
        setSpawnGeneration((generation) => generation + 1);
        setStatus('running');
      }
    } catch (error) {
      logTerminalFailure('open', remote, terminalFailureClass(error));
      if (current()) {
        setStatus('exited');
        if (remote) setErrorMessage(`Could not open terminal: ${terminalErrorDetail(error)}`);
      }
    }
  }, [api, remote, target.agentId, target.worktreeId]);

  // Keep at most MAX_TERMINAL_SESSIONS shells per project: close the least
  // recently shown idle ones. A shell running a command is never closed for
  // the cap; if only busy ones are left, the project goes over and says so.
  useEffect(() => {
    setCapNotice('');
    const candidates = terminalState.touchSession(projectId, sessionId);
    if (candidates.length === 0) return;
    let cancelled = false;
    (async () => {
      for (const candidate of candidates) {
        if (cancelled || terminalState.sessionCount(projectId) <= MAX_TERMINAL_SESSIONS) return;
        if (await api.terminal.isBusy(candidate).catch(() => true)) continue;
        terminalState.forgetSession(projectId, candidate);
        spawnedSessionsRef.current.delete(candidate);
        api.terminal.kill(candidate).catch(() => {});
      }
      if (!cancelled && terminalState.sessionCount(projectId) > MAX_TERMINAL_SESSIONS && !overCapNoticeShown.has(projectId)) {
        overCapNoticeShown.add(projectId);
        logTerminalFailure('cap', remote, 'all_busy');
        setCapNotice(`${terminalState.sessionCount(projectId)} terminals are open in this project and all are running commands, so none were closed.`);
      }
    })();
    return () => { cancelled = true; };
  }, [api, projectId, sessionId, remote]);

  // Close the shells of agents that were deleted (their worktree is gone),
  // unless a command is still running in one.
  useEffect(() => {
    let known = new Set(api.agents.list().map((a) => a.id));
    const sub = api.agents.onAnyChange(() => {
      const now = new Set(api.agents.list().map((a) => a.id));
      for (const id of known) {
        if (now.has(id)) continue;
        const sid = makeSessionId(projectId, 'agent', id);
        terminalState.forgetSession(projectId, sid);
        spawnedSessionsRef.current.delete(sid);
        api.terminal.isBusy(sid).then((busy) => { if (!busy) api.terminal.kill(sid).catch(() => {}); }, () => {});
      }
      known = now;
    });
    return () => sub.dispose();
  }, [api, projectId]);

  // Spawn or reconnect when target changes
  useEffect(() => {
    setErrorMessage('');
    if (remote) {
      setStatus('starting');
      if (connectionState !== 'connected') return;
      let active = true;
      // This operation reattaches first on main; cached output is no proof of
      // current host ownership. A generation change needs a fresh host ack.
      void spawnTerminal(sessionId, cwd, () => active);
      return () => { active = false; };
    }
    if (spawnedSessionsRef.current.has(sessionId)) {
      // Already spawned in this lifecycle — just reconnect
      setStatus('running');
      return;
    }

    let active = true;
    const current = () => active && currentTargetLife.current === targetLife;
    // Check for existing buffer (session alive from previous visit)
    api.terminal.getBuffer(sessionId).then((buf) => {
      if (!current()) return;
      if (buf && buf.length > 0) {
        setStatus('running');
        spawnedSessionsRef.current.add(sessionId);
      } else {
        void spawnTerminal(sessionId, cwd, current);
      }
    });
    return () => { active = false; };
  }, [api, sessionId, cwd, spawnTerminal, remote, connectionState, connectionGeneration, targetLife]);

  // Listen for exit
  useEffect(() => {
    const sub = api.terminal.onExit(sessionId, (code) => {
      setStatus('exited');
      setExitCode(code);
    });
    return () => sub.dispose();
  }, [api, sessionId]);

  const handleRestart = useCallback(async () => {
    const current = () => currentTargetLife.current === targetLife;
    if (remote) {
      try {
        await api.terminal.kill(sessionId);
        if (current()) await spawnTerminal(sessionId, cwd, current);
      } catch (error) {
        logTerminalFailure('restart', remote, terminalFailureClass(error));
        if (current()) setErrorMessage(`Could not restart terminal: ${terminalErrorDetail(error)}`);
      }
      return;
    }
    spawnedSessionsRef.current.delete(sessionId);
    await api.terminal.kill(sessionId);
    if (current()) await spawnTerminal(sessionId, cwd, current);
  }, [api, sessionId, cwd, spawnTerminal, remote, targetLife]);

  useEffect(() => {
    const restart = () => { void handleRestart(); };
    restartAction = restart;
    return () => { if (restartAction === restart) restartAction = null; };
  }, [handleRestart]);

  const ShellTerminal = api.terminal.ShellTerminal;

  // Dynamic title: show target context
  useEffect(() => {
    if (target.kind === 'project') {
      api.window.setTitle('Terminal');
    } else {
      api.window.setTitle(`Terminal \u2014 ${target.label}`);
    }
    return () => api.window.resetTitle();
  }, [api, target.kind, target.label]);

  const statusLabel =
    status === 'starting' ? 'Starting' :
    status === 'running' ? 'Running' :
    `Exited${exitCode !== null ? ` (${exitCode})` : ''}`;

  const statusColor = status === 'exited' ? 'text-ctp-red' : 'text-ctp-overlay1';

  return React.createElement('div', { className: 'flex flex-col h-full bg-ctp-base', 'data-testid': 'terminal-main-panel' },
    // Toolbar: the cwd, not the name the breadcrumb already shows
    React.createElement('div', {
      className: 'h-8 flex-shrink-0 flex items-center gap-2 pl-3.5 pr-2.5 border-b border-surface-0 text-xs text-ctp-overlay1 min-w-0',
    },
      React.createElement('span', {
        className: 'font-mono text-[11.5px] text-ctp-subtext1 truncate min-w-0',
        title: cwd,
        'data-testid': 'terminal-cwd',
      }, displayPath(cwd)),
      rootNote && React.createElement('span', { className: 'truncate flex-shrink min-w-0', 'data-testid': 'terminal-root-note' }, rootNote),
      React.createElement('span', { className: 'ml-auto flex items-center gap-1.5 flex-shrink-0' },
        React.createElement('span', { className: statusColor, 'data-testid': 'terminal-status' }, statusLabel),
        React.createElement('button', {
          type: 'button',
          className: 'h-7 flex items-center gap-1.5 px-2 rounded-md text-xs text-ctp-subtext1 hover:text-ctp-text hover:bg-surface-0 transition-colors focus-ring',
          onClick: handleRestart,
          title: 'Restart terminal',
          'data-testid': 'terminal-restart-btn',
        },
          // Restart icon (circular arrow)
          React.createElement('svg', {
            width: 14,
            height: 14,
            viewBox: '0 0 24 24',
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: 2,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
          },
            React.createElement('polyline', { points: '23 4 23 10 17 10' }),
            React.createElement('path', { d: 'M20.49 15a9 9 0 1 1-2.12-9.36L23 10' }),
          ),
          'Restart',
        ),
      ),
    ),
    errorMessage && React.createElement('div', { role: 'alert', className: 'px-3 py-1 text-xs text-ctp-red break-words' }, errorMessage),
    capNotice && React.createElement('div', { role: 'status', className: 'px-3 py-1 text-xs text-ctp-subtext1' }, capNotice),
    // Terminal body
    React.createElement('div', { className: 'flex-1 min-h-0' },
      status !== 'starting'
        ? React.createElement(ShellTerminal, { key: `${sessionId}:${spawnGeneration}`, sessionId, focused: true })
        : React.createElement('div', { className: 'flex items-center justify-center h-full text-ctp-overlay1 text-xs' }, 'Starting terminal'),
    ),
  );
}

// Compile-time type assertion
const _: PluginModule = { activate, deactivate, MainPanel, SidebarPanel };
void _;
