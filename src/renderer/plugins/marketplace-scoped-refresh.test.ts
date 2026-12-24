import { expect, it, vi } from 'vitest';
import { refreshReviewedMarketplacePlugin, type ReviewedRefreshDeps } from './marketplace-scoped-refresh';
import type { PluginManifest, PluginRegistryEntry } from '../../shared/plugin-types';
const manifest: PluginManifest = { id: 'reviewed', name: 'Reviewed', version: '2.0.0', engine: { api: 0.9 }, scope: 'app', permissions: [], contributes: { help: { topics: [{ id: 'help', title: 'Help', content: 'Inert fixture' }] } } };
function fixture() {
  const pending = { manifest: { ...manifest, id: 'unrelated-pending' }, status: 'pending-approval', pendingPermissions: ['process'] } as PluginRegistryEntry;
  const disabled = { manifest: { ...manifest, id: 'unrelated-disabled' }, status: 'disabled' } as PluginRegistryEntry;
  const state = { safeModeActive: false, externalPluginsEnabled: true, plugins: { 'unrelated-pending': pending, 'unrelated-disabled': disabled } as Record<string, PluginRegistryEntry>, appEnabled: ['unrelated-pending', 'unrelated-disabled'] };
  const deps: ReviewedRefreshDeps = { state: () => state, discover: vi.fn(async () => [{ manifest, pluginPath: '/inert/reviewed' }]), register: vi.fn((m, pluginPath) => { state.plugins[m.id] = { manifest: m, pluginPath, source: 'marketplace', status: 'registered' }; }), refreshManifest: vi.fn(async () => manifest), reload: vi.fn(async (_id, fence) => { await fence(); }), activate: vi.fn(async (_id, fence) => { await fence(); }) };
  return { state, deps, pending, disabled };
}
it('refreshes only the reviewed record and leaves unrelated enabled pending/disabled decisions unchanged', async () => {
  const { state, deps, pending, disabled } = fixture();
  expect(await refreshReviewedMarketplacePlugin('reviewed', '2.0.0', async () => {}, deps)).toBe(true);
  expect(deps.register).toHaveBeenCalledOnce(); expect(state.plugins['unrelated-pending']).toBe(pending); expect(state.plugins['unrelated-disabled']).toBe(disabled);
  expect(pending.status).toBe('pending-approval'); expect(pending.pendingPermissions).toEqual(['process']); expect(disabled.status).toBe('disabled'); expect(deps.activate).not.toHaveBeenCalled();
});
it.each(['pending-approval', 'disabled'] as const)('preserves the reviewed plugin’s existing %s decision', async status => {
  const { state, deps } = fixture(); state.plugins.reviewed = { manifest, source: 'marketplace', pluginPath: '/inert/reviewed', status };
  expect(await refreshReviewedMarketplacePlugin('reviewed', '2.0.0', async () => {}, deps)).toBe(false);
  expect(deps.discover).not.toHaveBeenCalled(); expect(deps.register).not.toHaveBeenCalled(); expect(deps.reload).not.toHaveBeenCalled();
});
it('rechecks original authority after async discovery before registration', async () => {
  const { deps } = fixture(); let allowed = true;
  vi.mocked(deps.discover).mockImplementation(async () => { allowed = false; return [{ manifest, pluginPath: '/inert/reviewed' }]; });
  await expect(refreshReviewedMarketplacePlugin('reviewed', '2.0.0', async () => { if (!allowed) throw new Error('retired'); }, deps)).rejects.toThrow('retired'); expect(deps.register).not.toHaveBeenCalled();
});
it('carries original authority to the scoped reload and activation boundaries', async () => {
  const { state, deps } = fixture(); state.plugins.reviewed = { manifest: { ...manifest, version: '1.0.0' }, source: 'marketplace', pluginPath: '/inert/reviewed', status: 'activated' }; state.appEnabled.push('reviewed');
  let allowed = true;
  vi.mocked(deps.reload).mockImplementation(async (_id, fence) => { allowed = false; await fence(); });
  await expect(refreshReviewedMarketplacePlugin('reviewed', '2.0.0', async () => { if (!allowed) throw new Error('retired'); }, deps)).rejects.toThrow('retired'); expect(deps.activate).not.toHaveBeenCalled();
});
it('starts nothing when the main process reads another manifest than the one checked', async () => {
  const { state, deps } = fixture(); state.appEnabled.push('reviewed');
  vi.mocked(deps.refreshManifest).mockResolvedValue({ ...manifest, permissions: ['storage'] });
  await expect(refreshReviewedMarketplacePlugin('reviewed', '2.0.0', async () => {}, deps)).rejects.toThrow('reviewed_plugin_artifact_changed');
  expect(deps.activate).not.toHaveBeenCalled();
});
