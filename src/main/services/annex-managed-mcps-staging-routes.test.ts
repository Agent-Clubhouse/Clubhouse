import { expect, it, vi } from 'vitest';
import { dispatchManagedMcpStagingRoute } from './annex-managed-mcps-staging-routes';
import type { createAnnexManagedMcps } from './annex-managed-mcps-host';
import { MANAGED_MCP_CONTROL_BYTES } from '../../shared/remote-managed-mcps';
const target = { projectId: 'project', agentId: 'agent' }, session = 'a'.repeat(36), current = () => {};
function fixture() {
  const host = { begin: vi.fn(async () => ({ data: {} })), chunk: vi.fn(), status: vi.fn(), append: vi.fn(), seal: vi.fn(), discard: vi.fn(), assertStageCurrent: vi.fn() };
  return { host, dispatch: (action: 'begin' | 'chunk' | 'append' | 'seal' | 'status' | 'discard', raw: unknown = {}, offset?: string) => dispatchManagedMcpStagingRoute(host as unknown as ReturnType<typeof createAnnexManagedMcps>, { action, target, session, ...(offset !== undefined && { offset }), readBody: vi.fn(async () => Buffer.from(JSON.stringify(raw))) }, 'human', current) };
}
it('has only private staging methods and cannot submit or apply a native operation', async () => {
  const { host, dispatch } = fixture();
  await dispatch('begin', { revision: 'a'.repeat(64), bytes: 1024, digest: 'b'.repeat(64) });
  expect(host.begin).toHaveBeenCalledWith(target, 'human', { revision: 'a'.repeat(64), bytes: 1024, digest: 'b'.repeat(64) }, current);
  await dispatch('append', { offset: 0, data: 'eA==' }); expect(host.append).toHaveBeenCalledWith(target, 'human', session, 0, 'eA==', current);
  await dispatch('chunk', {}, '0'); expect(host.chunk).toHaveBeenCalledWith(target, 'human', session, 0, current);
  await dispatch('status'); expect(host.status).toHaveBeenCalledWith(target, 'human', session, current);
  await expect(dispatch('begin', { revision: 'a'.repeat(64), bytes: 1, digest: 'b'.repeat(64), apply: true })).rejects.toThrow('invalid_stage');
});
it('reports control-frame overflow as staging capacity, without calling any effect', async () => {
  const { host } = fixture();
  await expect(dispatchManagedMcpStagingRoute(host as unknown as ReturnType<typeof createAnnexManagedMcps>, { action: 'append', target, session, readBody: async () => Buffer.alloc(MANAGED_MCP_CONTROL_BYTES + 1) }, 'human', current)).rejects.toThrow('managed_mcps_staging_busy');
  expect(host.append).not.toHaveBeenCalled();
});
