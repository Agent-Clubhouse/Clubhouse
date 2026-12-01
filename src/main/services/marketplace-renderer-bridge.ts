import * as pluginManifestRegistry from './plugin-manifest-registry';
import { randomUUID } from 'crypto';
import type { WebContents } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import type { MarketplaceHostReply, MarketplaceHostTask, MarketplaceRuntime } from '../../shared/annex-marketplace';
const statuses = new Set(['registered', 'activated', 'disabled', 'incompatible', 'errored', 'pending-approval']);
/** No plugin settings, credentials, raw errors, prompts or stacks are accepted. */
export function publicMarketplaceRuntime(value: unknown): MarketplaceRuntime {
  const raw = value as MarketplaceRuntime;
  if (!raw || typeof raw.safeMode !== 'boolean' || typeof raw.externalEnabled !== 'boolean' || !Array.isArray(raw.plugins) || raw.plugins.length > 1000) throw new Error('invalid_plugin_runtime');
  return { safeMode: raw.safeMode, externalEnabled: raw.externalEnabled, plugins: raw.plugins.map(p => {
    if (!p || typeof p.id !== 'string' || !/^[a-z0-9-]{1,128}$/.test(p.id) || typeof p.version !== 'string' || p.version.length > 80 || !statuses.has(p.status)) throw new Error('invalid_plugin_runtime');
    return { id: p.id, version: p.version, status: p.status };
  }) };
}
export class MarketplaceRendererBridge {
  private readonly renderers = new Map<number, WebContents>();
  private readonly pending = new Map<string, { sender: WebContents; operation: string; pluginId?: string; action: MarketplaceHostTask['action']; check(): void; done(value: MarketplaceHostReply): void; fail(): void }>();
  register(sender: WebContents) {
    if (this.renderers.has(sender.id)) return;
    this.renderers.set(sender.id, sender);
    sender.once('destroyed', () => {
      this.renderers.delete(sender.id);
      for (const request of this.pending.values()) if (request.sender === sender) request.fail();
    });
  }
  claim(sender: WebContents, id: string, operation: string) {
    const task = this.pending.get(id);
    if (!task || task.sender !== sender || task.operation !== operation) throw new Error('marketplace_host_task_not_owned');
    task.check();
  }
  async refreshManifest(sender: WebContents, id: string, operation: string) {
    this.claim(sender, id, operation);
    const task = this.pending.get(id)!;
    if (task.action === 'inspect' || !task.pluginId) throw new Error('marketplace_host_task_not_owned');
    await pluginManifestRegistry.refreshManifest(task.pluginId, () => this.claim(sender, id, operation));
    this.claim(sender, id, operation);
  }
  reply(sender: WebContents, raw: unknown) {
    const reply = raw as MarketplaceHostReply; const pending = reply && this.pending.get(reply.id);
    if (!pending || pending.sender !== sender || pending.operation !== reply.operation || typeof reply.refreshed !== 'boolean') return;
    let runtime: MarketplaceRuntime;
    try { pending.check(); runtime = publicMarketplaceRuntime(reply.runtime); } catch { pending.fail(); return; }
    pending.done({ id: reply.id, operation: reply.operation, runtime, refreshed: reply.refreshed });
  }
  request(operation: string, action: MarketplaceHostTask['action'], pluginId?: string, check: () => void = () => {}, version?: string): Promise<MarketplaceRuntime> {
    const sender = [...this.renderers.values()].find(r => !r.isDestroyed());
    if (!sender || this.pending.size >= 32) return Promise.reject(new Error('marketplace_host_renderer_unavailable'));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const finish = () => { clearTimeout(timer); this.pending.delete(id); };
      const timer = setTimeout(() => { finish(); reject(new Error('marketplace_host_renderer_unavailable')); }, 25000); timer.unref?.();
      this.pending.set(id, { sender, operation, pluginId, action, check,
        done: value => { finish(); if (action !== 'inspect' && !value.refreshed) reject(new Error('marketplace_host_reload_failed')); else resolve(value.runtime); },
        fail: () => { finish(); reject(new Error('marketplace_host_renderer_unavailable')); },
      });
      try { sender.send(IPC.MARKETPLACE.HOST_TASK, { id, operation, action, pluginId, version } satisfies MarketplaceHostTask); }
      catch { this.pending.get(id)?.fail(); }
    });
  }
}
export const marketplaceRendererBridge = new MarketplaceRendererBridge();
