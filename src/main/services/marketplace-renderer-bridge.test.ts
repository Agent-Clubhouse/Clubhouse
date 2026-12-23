import * as pluginManifestRegistry from './plugin-manifest-registry';
vi.mock('./plugin-manifest-registry', () => ({ refreshManifest: vi.fn(async (_id, current) => { current?.(); }), getManifest: vi.fn() }));
import { EventEmitter } from 'events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { WebContents } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { MarketplaceRendererBridge, publicMarketplaceRuntime } from './marketplace-renderer-bridge';
const runtime = { safeMode: false, externalEnabled: true, plugins: [{ id: 'fixture', version: '1.0', status: 'pending-approval' as const }] };
const sender = (id: number) => Object.assign(new EventEmitter(), { id, isDestroyed: () => false, send: vi.fn() }) as unknown as WebContents;
it('binds host replies and execution claims to the selected renderer, operation and original authority', async () => {
  const bridge = new MarketplaceRendererBridge(); const intended = sender(1), other = sender(2);
  bridge.register(intended); bridge.register(other);
  const check = vi.fn(); const pending = bridge.request('operation-a', 'update-refresh', 'fixture', check, '2.0');
  expect(intended.send).toHaveBeenCalledWith(IPC.MARKETPLACE.HOST_TASK, expect.objectContaining({ operation: 'operation-a', action: 'update-refresh', pluginId: 'fixture', version: '2.0' }));
  const task = vi.mocked(intended.send).mock.calls[0][1];
  expect(() => bridge.claim(other, task.id, task.operation)).toThrow('not_owned');
  expect(() => bridge.claim(intended, task.id, 'wrong-operation')).toThrow('not_owned');
  bridge.claim(intended, task.id, task.operation); expect(check).toHaveBeenCalledOnce();
  bridge.reply(other, { id: task.id, operation: task.operation, refreshed: true, runtime });
  bridge.reply(intended, { id: task.id, operation: 'wrong-operation', refreshed: true, runtime });
  bridge.reply(intended, { id: task.id, operation: task.operation, refreshed: true, runtime });
  expect(await pending).toEqual(runtime); expect(other.send).not.toHaveBeenCalled();
});
it('rejects a refresh after authority retirement and strips private renderer fields', async () => {
  const bridge = new MarketplaceRendererBridge(), intended = sender(1); bridge.register(intended);
  let allowed = true; const pending = bridge.request('operation-a', 'update-refresh', 'fixture', () => { if (!allowed) throw new Error('revoked'); });
  const task = vi.mocked(intended.send).mock.calls[0][1]; allowed = false;
  expect(() => bridge.claim(intended, task.id, task.operation)).toThrow('revoked');
  bridge.reply(intended, { id: task.id, operation: task.operation, refreshed: true, runtime });
  await expect(pending).rejects.toThrow('renderer_unavailable');
  expect(JSON.stringify(publicMarketplaceRuntime({ ...runtime, credentials: 'secret', plugins: [{ ...runtime.plugins[0], error: 'private stack/path', prompt: 'secret prompt', settings: { token: 'secret' } }] }))).not.toMatch(/secret|private|error|prompt|settings/);
});
it('returns a concrete failure when the intended host renderer is destroyed', async () => {
  const bridge = new MarketplaceRendererBridge(), intended = sender(1); bridge.register(intended);
  const pending = bridge.request('operation-a', 'inspect');
  intended.emit('destroyed'); await expect(pending).rejects.toThrow('renderer_unavailable');
});

it.each(['install-refresh', 'update-refresh'] as const)('carries main-owned task authority into deferred trusted refresh for %s', async action => {
  const bridge = new MarketplaceRendererBridge(), intended = sender(1), other = sender(2); bridge.register(intended);
  let allowed = true; const pending = bridge.request('operation-a', action, 'fixture', () => { if (!allowed) throw new Error('retired task'); });
  const task = vi.mocked(intended.send).mock.calls[0][1];
  await expect(bridge.refreshManifest(other, task.id, task.operation)).rejects.toThrow('not_owned');
  vi.mocked(pluginManifestRegistry.refreshManifest).mockImplementationOnce(async (id, current) => { expect(id).toBe('fixture'); allowed = false; current!(); });
  await expect(bridge.refreshManifest(intended, task.id, task.operation)).rejects.toThrow('retired task');
  bridge.reply(intended, { id: task.id, operation: task.operation, refreshed: false, runtime });
  await expect(pending).rejects.toThrow('renderer_unavailable');
});

beforeEach(() => {
  vi.mocked(pluginManifestRegistry.refreshManifest).mockImplementation(async (_id, current) => { current?.(); });
});
afterEach(() => { vi.useRealTimers(); });
it('times out at 25 seconds and clears per-request destruction listeners', async () => {
  vi.useFakeTimers();
  const bridge = new MarketplaceRendererBridge(), intended = sender(1); bridge.register(intended);
  const baseline = intended.listenerCount('destroyed');
  const pending = bridge.request('operation-a', 'inspect');
  const rejection = expect(pending).rejects.toThrow('renderer_unavailable');
  await vi.advanceTimersByTimeAsync(25000); await rejection;
  expect(intended.listenerCount('destroyed')).toBe(baseline);
});

it.each(['send-throws', 'already-destroyed'] as const)('refuses %s without request listeners', async path => {
  const bridge = new MarketplaceRendererBridge(), intended = sender(1); bridge.register(intended);
  const baseline = intended.listenerCount('destroyed');
  if (path === 'already-destroyed') vi.spyOn(intended, 'isDestroyed').mockReturnValue(true);
  else vi.mocked(intended.send).mockImplementation(() => { throw new Error('closed'); });
  await expect(bridge.request('operation-a', 'inspect')).rejects.toThrow('renderer_unavailable');
  expect(intended.listenerCount('destroyed')).toBe(baseline);
});
