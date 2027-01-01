import { getAnnexStatus } from '../../annex-status';
import { appLog } from '../../log-service';
import { registerGlobalTool } from '../tool-registry';
import { compactResult } from '../tool-result';

const options = { grant: { actions: ['annex.read'], target: 'app' } } as const;
type Status = ReturnType<typeof getAnnexStatus>;

export function registerAnnexStatusTools(): void {
  const register = (name: string, description: string, select: (status: Status, peerId?: string) => unknown, peer: 'required' | 'optional' | 'none' = 'none') => {
    registerGlobalTool(name, {
      description: `${description} This computer's observations only. Read-only; no addresses, ports or secrets. Peer versions are informational last-reported values; missing fields are unknown.`,
      inputSchema: { type: 'object', properties: peer === 'none' ? {} : { peer_id: { type: 'string', description: 'The paired peer id from list_annex_peers.' } },
        additionalProperties: false, ...(peer === 'required' && { required: ['peer_id'] }) },
    }, async (_agentId, args) => {
      if (Object.keys(args).some((key) => key !== 'peer_id' || peer === 'none')
        || (args.peer_id !== undefined && (typeof args.peer_id !== 'string' || !args.peer_id || args.peer_id.length > 256))
        || (peer === 'required' && !args.peer_id)) return compactResult({ error: 'invalid_arguments' }, true);
      try {
        const status = getAnnexStatus();
        const peerId = args.peer_id as string | undefined;
        if (peerId && !status.peers.some((item) => item.id === peerId)) return compactResult({ error: 'peer_not_found' }, true);
        return compactResult(select(status, peerId));
      } catch {
        // telemetry-exempt: logged with a static code and returned as an isError tool result, which the bridge records as a tool_error clubhouse.mcp.tool_call span
        appLog('core:annex', 'warn', 'Annex status unavailable', { meta: { code: 'annex_status_unavailable' } });
        return compactResult({ error: 'annex_status_unavailable' }, true);
      }
    }, options);
  };
  register('get_annex_status', 'Read this machine, Annex settings, live/duplex counts and discovery (mDNS) health. osPermission is always unknown: Clubhouse cannot see the OS Local Network or firewall prompt, and possibleOsBlock only hints at it from socket error codes.', ({ machine, settings, summary, discovery }) => ({ machine, settings, summary, discovery }));
  register('list_annex_peers', 'List paired peers, including offline phones, with last seen and version slots.', (status) => status.peers);
  register('get_annex_peer', 'Read one paired peer and its live links and recent health.', (status, id) => ({ ...status.peers.find((item) => item.id === id),
    links: status.links.filter((item) => item.peerId === id), health: status.health.filter((item) => item.peerId === id) }), 'required');
  register('list_annex_links', 'List physical live event and control links, directions, inferred transport kind (unknown when unavailable), negotiated features, reverse subscriptions and duplex.', (status) => status.links);
  register('get_annex_link_health', 'Read recent reconnect attempts, handshake timeouts and redacted error codes per peer/channel/direction over a bounded 15-minute window. sampleLimited marks a capped sample.', (status, id) => status.health.filter((item) => !id || item.peerId === id), 'optional');
  register('get_annex_versions', 'Read local app/control versions and authenticated peer versions; no peer versions are inferred.', ({ machine, peers }) => ({ machine, peers: peers.map(({ id, name, version, mismatch }) => ({ id, name, version, mismatch })) }));
  register('list_annex_discovered', 'List unpaired discovered services separately from paired peers.', (status) => status.discovered);
}
