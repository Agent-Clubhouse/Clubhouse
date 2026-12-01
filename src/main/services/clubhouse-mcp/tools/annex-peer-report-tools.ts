import { isMachineFingerprint } from '../../../../shared/agent-address';
import { fetchAnnexPeerReport, getAnnexPeerReportCached } from '../../annex-peer-reports';
import { checkToolGrant } from '../grant-check';
import { registerGlobalTool } from '../tool-registry';
import type { McpToolResult } from '../types';
const grant = { actions: ['annex.read'], target: 'app' } as const;
const text = (value: unknown, isError = false): McpToolResult => ({ content: [{ type: 'text', text: JSON.stringify(value) }], ...(isError && { isError: true }) });
function valid(args: Record<string, unknown>, fetch: boolean): boolean {
  return Object.keys(args).every((key) => key === 'peer_id' || fetch && key === 'debug')
    && typeof args.peer_id === 'string' && isMachineFingerprint(args.peer_id)
    && (args.debug === undefined || typeof args.debug === 'boolean');
}
export function registerAnnexPeerReportTools(): void {
  const peer = { peer_id: { type: 'string', description: 'The desktop peer id from list_annex_peers.' } };
  registerGlobalTool('fetch_annex_peer_report', {
    description: 'Fetch an authorized desktop peer’s own Annex status over its pinned direct or reverse request lane. Causes peer traffic; unavailable in Dispatcher chat. Returns reported-by provenance, fetchedAt, and a redacted report, separate from local observations. Debug addresses require debug=true AND the answering peer’s debug setting. Saves the latest successful report in memory.',
    inputSchema: { type: 'object', properties: { ...peer, debug: { type: 'boolean' } }, required: ['peer_id'], additionalProperties: false },
  }, async (agentId, args) => {
    if (!valid(args, true)) return text({ error: 'invalid_arguments' }, true);
    try {
      const report = await fetchAnnexPeerReport((args.peer_id as string).toLowerCase(), args.debug === true);
      if (!checkToolGrant(agentId, grant, args).ok) return text({ error: 'annex_read_revoked' }, true);
      return text(report);
    } catch { /* telemetry-exempt: raw peer content and errors never leave this boundary */ return text({ error: 'annex_peer_report_unavailable' }, true); }
  }, { grant, group: 'annexPeerFetch' });
  registerGlobalTool('get_annex_peer_report_cached', {
    description: 'Read the most recently fetched Annex peer report from local memory. Never contacts a peer, pairs, probes or reconnects. Labelled reported by <peer> at <time>, or none fetched yet. Addresses are omitted. For fresher information, Dispatcher chat must use start_work.',
    inputSchema: { type: 'object', properties: peer, required: ['peer_id'], additionalProperties: false },
  }, async (_agentId, args) => {
    if (!valid(args, false)) return text({ error: 'invalid_arguments' }, true);
    const report = getAnnexPeerReportCached((args.peer_id as string).toLowerCase());
    return text(report ?? { status: 'none_fetched_yet', label: 'none fetched yet' });
  }, { grant });
}
