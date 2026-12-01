import { beforeEach, expect, it, vi } from 'vitest';
import type { McpToolHandler } from '../types';
const state = vi.hoisted(() => ({ tools: new Map<string, { handler: McpToolHandler; options: unknown }>(), fetch: vi.fn(), cache: vi.fn(), allowed: true }));
vi.mock('../../annex-peer-reports', () => ({ fetchAnnexPeerReport: state.fetch, getAnnexPeerReportCached: state.cache }));
vi.mock('../grant-check', () => ({ checkToolGrant: () => ({ ok: state.allowed }) }));
vi.mock('../tool-registry', () => ({ registerGlobalTool: (name: string, _definition: unknown, handler: McpToolHandler, options: unknown) => state.tools.set(name, { handler, options }) }));
import { registerAnnexPeerReportTools } from './annex-peer-report-tools';
const ID = Array(16).fill('aa').join(':');
const call = (name: string, args: Record<string, unknown>) => state.tools.get(name)!.handler('reader', args);
beforeEach(() => { vi.clearAllMocks(); state.allowed = true; state.tools.clear(); registerAnnexPeerReportTools(); state.cache.mockReturnValue(null); state.fetch.mockResolvedValue({ label: 'reported by Mini at time', fetchedAt: 'time' }); });
it('uses annex.read for both readers but explicitly gates peer traffic away from chat', () => {
  expect(state.tools.get('fetch_annex_peer_report')!.options).toEqual({ grant: { actions: ['annex.read'], target: 'app' }, group: 'annexPeerFetch' });
  expect(state.tools.get('get_annex_peer_report_cached')!.options).toEqual({ grant: { actions: ['annex.read'], target: 'app' } });
});
it('serves a local none-fetched result without causing traffic', async () => {
  const result = await call('get_annex_peer_report_cached', { peer_id: ID });
  expect(JSON.parse(result.content[0].text!)).toEqual({ status: 'none_fetched_yet', label: 'none fetched yet' });
  expect(state.fetch).not.toHaveBeenCalled();
  expect((await call('get_annex_peer_report_cached', { peer_id: ID, debug: true })).isError).toBe(true);
});
it('fetches only explicit valid ids/options and rechecks the read grant before delivery', async () => {
  expect((await call('fetch_annex_peer_report', { peer_id: 'hostname' })).isError).toBe(true);
  expect(state.fetch).not.toHaveBeenCalled();
  await call('fetch_annex_peer_report', { peer_id: ID, debug: true });
  expect(state.fetch).toHaveBeenCalledWith(ID, true);
  state.allowed = false;
  const result = await call('fetch_annex_peer_report', { peer_id: ID });
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain('annex_read_revoked');
});
it('never reflects raw peer failures', async () => {
  state.fetch.mockRejectedValue(new Error('https://user:password@host.devtunnels.ms/?token=private'));
  const result = await call('fetch_annex_peer_report', { peer_id: ID });
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toBe('{"error":"annex_peer_report_unavailable"}');
});
