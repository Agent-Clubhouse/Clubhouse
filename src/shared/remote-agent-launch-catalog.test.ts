import { expect, it } from 'vitest';
import { isAgentLaunchCatalogTarget, isAgentLaunchCatalogView, isLaunchCatalog } from './remote-agent-launch-catalog';
const target = { projectId: 'p', agentId: 'a' };
const catalog = [{ id: 'ado', name: '<b>Data</b>', description: 'Metadata', args: [{ name: '--organization', required: true }] }];
const view = { version: 1, target, editable: false, wrapperConfigured: true, catalog, defaultMcpIds: ['ado'], agentMcpIds: null, nextStartMcpIds: ['ado'] };
it('accepts metadata and preserves inherited versus explicit-empty selection', () => {
  expect(isAgentLaunchCatalogView(view, target)).toBe(true);
  expect(isAgentLaunchCatalogView({ ...view, agentMcpIds: [], nextStartMcpIds: [] }, target)).toBe(true);
});
it.each([
  { ...view, editable: true }, { ...view, env: { SECRET: 'hidden' } }, { ...view, target: { ...target, agentId: 'other' } },
  { ...view, nextStartMcpIds: [] }, { ...view, catalog: [...catalog, ...catalog] }, { ...view, catalog: [{ ...catalog[0], command: 'execute' }] },
  { ...view, catalog: [{ ...catalog[0], args: [{ name: 'flag', required: 'yes' }] }] },
  { ...view, catalog: [{ ...catalog[0], args: [{ name: 'flag', required: true, value: 'private' }] }] },
  { ...view, catalog: Array.from({ length: 1001 }, (_, i) => ({ id: String(i), name: '', description: '' })) },
])('rejects malformed, mutable, mismatched or private DTO: %j', value => { expect(isAgentLaunchCatalogView(value, target)).toBe(false); });
it('refuses arbitrary paths and oversized complete payloads', () => {
  expect(isAgentLaunchCatalogTarget({ projectId: '../private', agentId: 'a' })).toBe(false);
  expect(isLaunchCatalog([{ id: 'a', name: '', description: '', args: [{ name: 'flag' }] }])).toBe(false);
  expect(isAgentLaunchCatalogView({ ...view, catalog: Array.from({ length: 8 }, (_, i) => ({ id: String(i), name: 'x', description: 'x'.repeat(65536) })) }, target)).toBe(false);
});
