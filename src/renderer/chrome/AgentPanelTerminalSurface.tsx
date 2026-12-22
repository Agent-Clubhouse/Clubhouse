import { useEffect, useMemo, useState } from 'react';
import { ShellTerminal, type TerminalIO } from '../features/terminal/ShellTerminal';
import { satellitePtyDataBus, satellitePtyExitBus } from '../stores/annexClientStore';
import { tel } from '../telemetry';
import { panelScopeKey, useAgentPanelStore, type AgentPanelScope } from './agentPanelStore';
import { usePanelTarget } from './agentPanelChatBridge';
import { openPanelBrowser } from './agentPanelBrowserBridge';
import { panelButton } from './agentPanelStyles';
import { EmptyState } from '../components/EmptyState';

export function devServerLinks(text: string): string[] {
  return [...new Set(text.match(/https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):\d+(?:\/[^\s<>"']*)?/g) ?? [])];
}
function Session({ id, cwd, scope, focused, satelliteId }: { id: string; cwd: string; scope: AgentPanelScope; focused: boolean; satelliteId?: string }) {
  const [ready, setReady] = useState(false);
  const [error, setError] = useState('');
  const [links, setLinks] = useState<string[]>([]);
  const io = useMemo<TerminalIO | undefined>(() => satelliteId ? {
    write: (id, data) => { void window.clubhouse.annexClient.ptyInput(satelliteId, id, data).catch(error => tel.exception(error, { handled: true })); },
    resize: (id, cols, rows) => { void window.clubhouse.annexClient.ptyResize(satelliteId, id, cols, rows).catch(error => tel.exception(error, { handled: true })); },
    getBuffer: id => window.clubhouse.annexClient.ptyGetBuffer(satelliteId, id),
    onData: callback => satellitePtyDataBus.on((host, id, data, seq) => { if (host === satelliteId) callback(id, data, seq); }),
    onExit: callback => satellitePtyExitBus.on((host, id, code) => { if (host === satelliteId) callback(id, code); }),
  } : undefined, [satelliteId]);
  useEffect(() => {
    let active = true;
    let tail = '';
    setLinks([]);
    const session = `agent-panel-${crypto.randomUUID()}`;
    setReady(false);
    const kill = () => satelliteId ? window.clubhouse.annexClient.ptyCloseShell(satelliteId, session) : window.clubhouse.pty.kill(session);
    const off = (io ?? window.clubhouse.pty).onData((key, data) => {
      if (!active || key !== session) return;
      const combined = tail + data;
      const found = devServerLinks(combined);
      const lastNewline = Math.max(combined.lastIndexOf('\n'), combined.lastIndexOf('\r'));
      tail = combined.slice(lastNewline + 1).slice(-256);
      if (found.length) setLinks(previous => [...new Set([...previous, ...found])]);
    });
    setSessionId(session);
    void (satelliteId ? window.clubhouse.annexClient.ptySpawnShell(satelliteId, session, scope.projectId, scope.agentId) : window.clubhouse.pty.spawnShell(session, cwd)).then(() => {
      if (active) setReady(true);
      else void kill().catch(error => tel.exception(error, { handled: true }));
    }).catch(error => { tel.exception(error, { handled: true }); if (active) setError('Terminal could not start.'); });
    return () => { active = false; tail = ''; off(); void kill().catch(error => tel.exception(error, { handled: true })); };
  }, [id, cwd, io, satelliteId, scope.projectId, scope.agentId]);
  const [sessionId, setSessionId] = useState('');
  return <div hidden={!focused} className={`h-full flex-col ${focused ? 'flex' : 'hidden'}`}>
    {error && <p role="alert" className="p-3 text-xs text-ctp-red">{error}</p>}
    {links.length > 0 && <div className="flex flex-wrap gap-1 px-2 py-1 border-b border-surface-0 text-xs">{links.map(url => <button type="button" key={url} className={`${panelButton} max-w-full truncate`} onClick={() => openPanelBrowser(scope, url)}>{url}</button>)}</div>}
    {ready && <ShellTerminal sessionId={sessionId} io={io} focused={focused} />}
  </div>;
}
export function AgentPanelTerminalSurface({ scope }: { scope: AgentPanelScope }) {
  const target = usePanelTarget(scope);
  const tabs = useAgentPanelStore(s => s.panels[panelScopeKey(scope)]?.innerTabs.terminal);
  if (!target) return <p className="p-4 text-sm text-ctp-subtext0">Agent worktree unavailable.</p>;
  if (!tabs?.tabs.length) return <div className="h-full flex items-center justify-center p-4">
    <EmptyState title="No terminals open" description="Start a shell in this agent's worktree."
      action={<button type="button" aria-label="New terminal tab" className={`${panelButton} text-xs`} onClick={() => useAgentPanelStore.getState().addTab(scope, 'terminal')}>New terminal</button>} />
  </div>;
  return <div className="h-full">{tabs.tabs.map(tab => <Session key={`${tab.id}:${target.satelliteId}:${target.generation}`} satelliteId={target.satelliteId} id={tab.id} cwd={target.root} scope={scope} focused={tabs.activeTab === tab.id} />)}</div>;
}
