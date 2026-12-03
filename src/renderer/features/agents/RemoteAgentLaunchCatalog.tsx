import { useEffect, useRef, useState } from 'react';
import type { Agent } from '../../../shared/types';
import { isAgentLaunchCatalogView, type AgentLaunchCatalogTarget, type AgentLaunchCatalogView } from '../../../shared/remote-agent-launch-catalog';
import { Button } from '../../components/Button';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { parseNamespacedId } from '../../stores/remoteProjectStore';
import { useRemoteHumanLifetime, remoteHumanLifetime } from '../actions/remoteHumanLifetime';
const readCatalog = (host: string, target: AgentLaunchCatalogTarget) => window.clubhouse.annexClient.agentLaunchCatalogRead(host, target);
const stillHere = () => true;
export function AgentLaunchCatalogField({ host, target, generation, connected, current = stillHere, read = readCatalog }: {
  host: string; target: AgentLaunchCatalogTarget; generation: string; connected: boolean;
  current?(): boolean; read?: typeof readCatalog;
}) {
  const identity = JSON.stringify([host, target.projectId, target.agentId, generation, connected]);
  const owner = useRef({ identity, token: Symbol() });
  if (owner.current.identity !== identity) owner.current = { identity, token: Symbol() };
  const token = owner.current.token;
  const [value, setValue] = useState<{ token: symbol; data: AgentLaunchCatalogView }>();
  const [failure, setFailure] = useState<symbol>();
  const [busy, setBusy] = useState<symbol>();
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let active = true;
    const live = () => active && owner.current.token === token && connected && current();
    if (connected && current()) {
      setBusy(token); setValue(undefined); setFailure(undefined);
      void read(host, target).then(data => {
        if (!live()) return;
        if (!isAgentLaunchCatalogView(data, target)) throw new Error('invalid');
        setValue({ token, data });
      }).catch(() => { if (live()) setFailure(token); }).finally(() => { if (live()) setBusy(undefined); });
    }
    return () => { active = false; };
  }, [identity, refresh]); // The identity captures the selected host, target and human lifetime.
  const data = value?.token === token && connected && current() ? value.data : undefined;
  return <section className="my-4" aria-label="Launch MCP catalog">
    <h3 className="text-sm font-medium">Launch MCP catalog on the host</h3>
    <p className="text-xs text-ctp-subtext0">Saved launch metadata, read only. This does not show whether servers are loaded or connected.</p>
    {!connected ? <p>Reconnect to read the launch catalog.</p> : failure === token ? <p role="alert">The host launch catalog is unavailable. No defaults have been substituted. Check the connection and project settings on that computer, then read again.</p> : !data ? <p>Reading launch catalog from the host…</p> : null}
    {data && <>
      <p>{data.wrapperConfigured ? 'A launch wrapper is configured on the host.' : 'No launch wrapper is configured on the host.'}</p>
      <p>Project default MCPs: {data.defaultMcpIds.join(', ') || 'None'}</p>
      <p>Agent selection: {data.agentMcpIds === null ? 'Follows project defaults' : data.agentMcpIds.join(', ') || 'None (explicit selection)'}</p>
      <p>Saved MCP IDs for next start: {data.nextStartMcpIds.join(', ') || 'None'}</p>
      {data.catalog.length ? <ul>{data.catalog.map(entry => <li key={entry.id}>
        <strong>{entry.name}</strong> ({entry.id}) — {entry.description}
        {!!entry.args?.length && <ul>{entry.args.map((arg, index) => <li key={index}>{arg.name}{arg.required ? ' (required)' : ' (optional)'}{arg.description ? ` — ${arg.description}` : ''}</li>)}</ul>}
      </li>)}</ul> : <p>No MCP catalog entries are saved.</p>}
    </>}
    <Button kind="quiet" disabled={!connected || busy === token} onClick={() => { if (current()) setRefresh(n => n + 1); }}>Read current launch catalog</Button>
  </section>;
}
export function RemoteAgentLaunchCatalog({ agent }: { agent: Agent }) {
  const address = parseNamespacedId(agent.id), project = parseNamespacedId(agent.projectId), host = address?.satelliteId ?? '';
  const human = useRemoteHumanLifetime(host), selected = useAnnexClientStore(state => state.satellites.find(s => s.fingerprint === host));
  if (!address || !project || project.satelliteId !== host || agent.kind !== 'durable') return null;
  return <AgentLaunchCatalogField host={host} target={{ projectId: project.agentId, agentId: address.agentId }} generation={human}
    connected={selected?.state === 'connected' && !selected.needsPairing} current={() => remoteHumanLifetime(host) === human} />;
}
