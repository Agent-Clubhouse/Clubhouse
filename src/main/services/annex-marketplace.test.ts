import { beforeEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { AnnexMarketplace, type MarketplaceHostDeps } from './annex-marketplace';
import type { MarketplacePluginWithSource } from '../../shared/marketplace-types';
const source = (): MarketplacePluginWithSource => ({ id: 'fixture-plugin', name: 'Fixture', description: 'public', author: 'Author', official: true, repo: 'private-catalog-only', path: 'private/path', tags: [], latest: '2.0.0', releases: { '2.0.0': { api: 0.9, asset: 'https://token:credential@example.invalid/plugin.zip?secret=hidden', sha256: 'a'.repeat(64), permissions: ['storage'], size: 100 } } });
let plugins: MarketplacePluginWithSource[]; let installed: Array<{ id: string; version: string; identity: string }>;
let service: AnnexMarketplace; let deps: MarketplaceHostDeps; let allowed: boolean;
const owner = 'original-host-and-pairing';
const current = () => { if (!allowed) throw new Error('revoked'); };
beforeEach(() => {
  plugins = [source()]; installed = [{ id: 'fixture-plugin', version: '1.0.0', identity: 'original-installed-id' }]; allowed = true;
  deps = { catalog: vi.fn(async () => plugins), installed: vi.fn(async () => installed),
    runtime: vi.fn(async () => ({ safeMode: false, externalEnabled: true, plugins: [{ id: 'fixture-plugin', version: '2.0.0', status: 'pending-approval' as const }] })),
    install: vi.fn(async (_req, execution) => { execution.check(); execution.progress?.('verifying'); return { success: true, installedIdentity: 'published-identity' }; }),
    identity: vi.fn(() => 'published-identity'),
  };
  service = new AnnexMarketplace(deps);
});
async function intent() { const catalog = await service.catalog(owner, current); return { operation: randomUUID(), review: catalog.entries[0].review }; }
async function settled(operation: string) { await vi.waitFor(() => expect(service.status(owner, operation).state).not.toBe('running')); return service.status(owner, operation); }
it('exposes only public catalog/warning data and resolves the reviewed artifact on the host', async () => {
  const catalog = await service.catalog(owner, current);
  expect(JSON.stringify(catalog)).not.toMatch(/credential|secret=|asset|private\/path|original-installed-id/);
  expect(catalog.entries[0]).toMatchObject({ id: 'fixture-plugin', action: 'update', warnings: ['pending-permissions'] });
  const input = { operation: randomUUID(), review: catalog.entries[0].review };
  await service.submit(owner, input, current);
  expect(await settled(input.operation)).toMatchObject({ state: 'installed', warnings: ['pending-permissions'] });
  expect(deps.install).toHaveBeenCalledWith(expect.objectContaining({ pluginId: 'fixture-plugin', version: '2.0.0', assetUrl: plugins[0].releases['2.0.0'].asset }), expect.objectContaining({ expected: { api: 0.9, permissions: ['storage'], installedIdentity: 'original-installed-id' } }));
});
it('coalesces duplicate submissions into one accepted operation', async () => {
  const input = await intent();
  await Promise.all([service.submit(owner, input, current), service.submit(owner, input, current)]);
  await settled(input.operation); expect(deps.install).toHaveBeenCalledTimes(1);
  await service.submit(owner, input, current); expect(deps.install).toHaveBeenCalledTimes(1);
});
it('refuses consumed reviews and conflicting duplicate operation IDs', async () => {
  const input = await intent(); await service.submit(owner, input, current);
  await expect(service.submit(owner, { ...input, operation: randomUUID() }, current)).rejects.toThrow('marketplace_review_expired');
  await expect(service.submit(owner, { ...input, review: randomUUID() }, current)).rejects.toThrow('marketplace_intent_conflict');
});
it.each(['registry', 'installed'] as const)('refuses a stale %s review without installer effects', async what => {
  const input = await intent();
  if (what === 'registry') plugins[0].releases['2.0.0'].sha256 = 'b'.repeat(64);
  else installed[0] = { ...installed[0], identity: 'competing-install' };
  await service.submit(owner, input, current);
  expect(await settled(input.operation)).toMatchObject({ state: 'failed', error: 'marketplace_review_stale' });
  expect(deps.install).not.toHaveBeenCalled();
});
it('never answers pending permissions or treats a reload failure as installation failure', async () => {
  const input = await intent(); vi.mocked(deps.runtime).mockRejectedValueOnce(new Error('host renderer gone'));
  await service.submit(owner, input, current);
  expect(await settled(input.operation)).toMatchObject({ state: 'installed-reload-needed', warnings: ['pending-permissions', 'reload-needed'] });
});
it('binds review and outcomes to the original host pairing and preserves safe host failures', async () => {
  const input = await intent();
  await expect(service.submit('other-pairing', input, current)).rejects.toThrow('marketplace_review_expired');
  vi.mocked(deps.install).mockResolvedValueOnce({ success: false, error: '/private/credential-path' });
  await service.submit(owner, input, current);
  expect(await settled(input.operation)).toMatchObject({ state: 'failed', error: 'marketplace_install_failed' });
  expect(JSON.stringify(service.status(owner, input.operation))).not.toContain('credential');
  expect(() => service.status('other-pairing', input.operation)).toThrow('marketplace_outcome_unknown');
});
it('checks original authority again before installer effects', async () => {
  const input = await intent(); allowed = false;
  await expect(service.submit(owner, input, current)).rejects.toThrow('revoked');
  expect(deps.install).not.toHaveBeenCalled();
});

it('keeps publication unknown and never refreshes after an ambiguous installer outcome', async () => {
  const input = await intent(); vi.mocked(deps.install).mockResolvedValue({ success: false, disposition: 'unknown' });
  vi.mocked(deps.runtime).mockClear(); await service.submit(owner, input, current);
  expect(await settled(input.operation)).toMatchObject({ state: 'unknown' }); expect(deps.runtime).not.toHaveBeenCalled();
});
it('rechecks the exact installed artifact on every renderer effect claim', async () => {
  const input = await intent();
  vi.mocked(deps.runtime).mockImplementation(async (_operation, action, _id, fence) => {
    if (action !== 'inspect') { vi.mocked(deps.identity!).mockReturnValue('changed-executable-same-manifest'); fence!(); }
    return { safeMode: false, externalEnabled: true, plugins: [] };
  });
  await service.submit(owner, input, current);
  expect(await settled(input.operation)).toMatchObject({ state: 'installed-reload-needed' });
});
