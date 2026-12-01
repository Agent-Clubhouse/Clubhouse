import { beforeEach, expect, it, vi } from 'vitest';
import type { McpToolHandler } from '../types';
const state = vi.hoisted(() => ({ read: vi.fn(), log: vi.fn(), tools: new Map<string, { handler: McpToolHandler; options: unknown }>() }));
vi.mock('../../annex-status', () => ({ getAnnexStatus: state.read }));
vi.mock('../../log-service', () => ({ appLog: state.log }));
vi.mock('../tool-registry', () => ({ registerGlobalTool: (name: string, _definition: unknown, handler: McpToolHandler, options: unknown) => state.tools.set(name, { handler, options }) }));
import { registerAnnexStatusTools } from './annex-status-tools';
const names = ['get_annex_status', 'list_annex_peers', 'get_annex_peer', 'list_annex_links', 'get_annex_link_health', 'get_annex_versions', 'list_annex_discovered'];
const call = async (name: string, args: Record<string, unknown> = {}) => state.tools.get(name)!.handler('caller', args);
const value = async (name: string, args: Record<string, unknown> = {}) => JSON.parse((await call(name, args)).content[0].text!);
beforeEach(() => {
  vi.clearAllMocks();
  state.tools.clear();
  registerAnnexStatusTools();
  state.read.mockReturnValue({ machine: { appVersion: 'local' }, settings: { server_enabled: true }, summary: { duplexLinks: 1 },
    peers: [{ id: 'aa:bb', name: 'Mini', version: null }, { id: 'cc:dd', name: 'Phone', version: null }],
    links: [{ peerId: 'aa:bb', duplex: true }], health: [{ peerId: 'aa:bb', reconnectCount: 2 }], discovered: [{ name: 'Nearby' }] });
});
it('registers seven separate tools with the strictly local Annex read grant', () => {
  expect([...state.tools.keys()]).toEqual(names);
  for (const tool of state.tools.values()) expect(tool.options).toEqual({ grant: { actions: ['annex.read'], target: 'app' } });
});
it('returns the matching views, with per-peer detail and unknown versions', async () => {
  expect(await value('get_annex_status')).toEqual({ machine: { appVersion: 'local' }, settings: { server_enabled: true }, summary: { duplexLinks: 1 } });
  expect(await value('list_annex_peers')).toHaveLength(2);
  expect(await value('get_annex_peer', { peer_id: 'aa:bb' })).toMatchObject({ id: 'aa:bb', version: null, links: [{ duplex: true }], health: [{ reconnectCount: 2 }] });
  expect(await value('list_annex_links')).toEqual([{ peerId: 'aa:bb', duplex: true }]);
  expect(await value('get_annex_link_health', { peer_id: 'cc:dd' })).toEqual([]);
  expect(await value('get_annex_versions')).toMatchObject({ peers: [{ version: null }, { version: null }] });
  expect(await value('list_annex_discovered')).toEqual([{ name: 'Nearby' }]);
});
it('rejects unsupported options before reading, and does not echo input or raw failures', async () => {
  for (const [name, args] of [['get_annex_status', { addresses: true }], ['get_annex_peer', {}], ['get_annex_peer', { peer_id: 12 }]] as const) {
    expect((await call(name, args)).isError).toBe(true);
  }
  expect(state.read).not.toHaveBeenCalled();
  expect(await value('get_annex_peer', { peer_id: 'SECRET_UNKNOWN' })).toEqual({ error: 'peer_not_found' });
  state.read.mockImplementation(() => { throw new Error('wss://user:SECRET@private.invalid:123?token=SECRET'); });
  for (const name of names) expect(JSON.stringify(await call(name, name === 'get_annex_peer' ? { peer_id: 'aa:bb' } : {}))).not.toContain('SECRET');
  expect(state.log.mock.calls.every((args) => JSON.stringify(args).includes('annex_status_unavailable'))).toBe(true);
});
