import * as pluginManifestRegistry from './plugin-manifest-registry';
import { askWindow } from './ask-window';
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
    return pluginManifestRegistry.getManifest(task.pluginId) ?? null;
  }
  reply(sender: WebContents, raw: unknown) {
    const reply = raw as MarketplaceHostReply; const pending = reply && this.pending.get(reply.id);
    if (!pending || pending.sender !== sender || pending.operation !== reply.operation || typeof reply.refreshed !== 'boolean') return;
    let runtime: MarketplaceRuntime;
    try { pending.check(); runtime = publicMarketplaceRuntime(reply.runtime); } catch { /* telemetry-exempt: a rejected or malformed renderer reply fails the pending request, which rejects to its caller */ pending.fail(); return; }
    pending.done({ id: reply.id, operation: reply.operation, runtime, refreshed: reply.refreshed });
  }
  request(operation: string, action: MarketplaceHostTask['action'], pluginId?: string, check: () => void = () => {}, version?: string): Promise<MarketplaceRuntime> {
    const sender = [...this.renderers.values()].find(r => !r.isDestroyed());
    if (!sender || this.pending.size >= 32) return Promise.reject(new Error('marketplace_host_renderer_unavailable'));
    let reloadFailed = false;
    return askWindow<MarketplaceRuntime>(sender, {
      timeoutMs: 25000,
      unref: true,
      unavailable: () => { throw new Error(reloadFailed ? 'marketplace_host_reload_failed' : 'marketplace_host_renderer_unavailable'); },
      subscribe: (id, resolve, fail) => {
        this.pending.set(id, { sender, operation, pluginId, action, check,
          done: value => {
            if (action !== 'inspect' && !value.refreshed) {
              // Preserve the distinct reload failure via the existing reply validation path.
              reloadFailed = true; fail();
            } else resolve(value.runtime);
          },
          fail,
        });
        return () => { this.pending.delete(id); };
      },
      send: id => sender.send(IPC.MARKETPLACE.HOST_TASK, { id, operation, action, pluginId, version } satisfies MarketplaceHostTask),
    });
  }
}
export const marketplaceRendererBridge = new MarketplaceRendererBridge();
