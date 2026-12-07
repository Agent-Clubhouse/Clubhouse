/**
 * Renderer-side `PluginFrameHost` managing isolated community plugin runtime
 * iframes (`clubhouse-plugin-sandbox://<opaque-id>/runtime.html`, #4939 step 4).
 *
 * Responsibilities:
 * - Requests main to prepare an isolated activation (`isolatedActivate`), which
 *   mints a `PluginBroker` port and relays `port2` once via preload.
 * - Mounts a hidden `<iframe sandbox="allow-scripts allow-same-origin" allow="">`
 *   on the plugin's opaque sandbox origin.
 * - Transfers `port2` ONCE to `iframe.contentWindow` locked to the exact plugin
 *   origin (`clubhouse-plugin-sandbox://<opaque-id>`), never `'*'`.
 * - Awaits module import + `activate()` completion, honoring `AbortSignal` from
 *   `PLUGIN_ACTIVATE_TIMEOUT_MS` and tearing down cleanly on timeout/error.
 * - Handles deactivation, hot-reload teardown, permission-violation forwarding,
 *   and main-side watchdog retirement notifications.
 */
import React, { useEffect, useRef } from 'react';
import type {
  PluginContext,
  PluginManifest,
  PluginPermission,
  PluginRenderMode,
} from '../../../shared/plugin-types';
import { PLUGIN_ISOLATED_PORT_CHANNEL } from '../../../shared/plugin-protocol-url';
import type {
  IsolatedFrameActivateErrorMessage,
  IsolatedFrameBootstrapMessage,
  IsolatedFrameToHostMessage,
  IsolatedPluginReadModelSnapshot,
  IsolatedPluginRetiredEvent,
} from '../../../shared/plugin-isolation-runtime-types';
import { rendererLog } from '../renderer-logger';
import { usePluginStore } from '../plugin-store';

const DEACTIVATE_TIMEOUT_MS = 5_000;

export class IsolatedPluginModuleError extends Error {
  readonly phase: 'bootstrap' | 'module' | 'activate';
  constructor(phase: 'bootstrap' | 'module' | 'activate', message: string, stack?: string) {
    super(message);
    this.name = 'IsolatedPluginModuleError';
    this.phase = phase;
    if (stack) this.stack = stack;
  }
}

export interface ActivateIsolatedPluginOptions {
  readonly contextKey: string;
  readonly pluginId: string;
  readonly manifest: PluginManifest;
  readonly ctx: PluginContext;
  readonly mode: PluginRenderMode;
  readonly projectId?: string;
  readonly projectPath?: string;
  readonly signal?: AbortSignal;
  readonly onPermissionViolation?: (
    pluginId: string,
    permission: PluginPermission,
    apiName: string,
  ) => void;
  readonly onFrameRetired?: (contextKey: string, pluginId: string) => void;
}

interface ActiveFrameRecord {
  readonly contextKey: string;
  readonly activationId: string;
  readonly pluginId: string;
  readonly origin: string;
  readonly runtimeUrl: string;
  readonly entryUrl: string;
  readonly iframe: HTMLIFrameElement;
  readonly onPermissionViolation?: (
    pluginId: string,
    permission: PluginPermission,
    apiName: string,
  ) => void;
  readonly onFrameRetired?: (contextKey: string, pluginId: string) => void;
  deactivateResolve?: () => void;
}

interface PendingPortWaiter {
  readonly resolve: (port: MessagePort) => void;
  readonly reject: (err: Error) => void;
}

export class PluginFrameHostManager {
  private container: HTMLElement | null = null;
  private ownedContainer: HTMLElement | null = null;
  private readonly frames = new Map<string, ActiveFrameRecord>();
  private readonly framesByActivation = new Map<string, ActiveFrameRecord>();
  private readonly bufferedPorts = new Map<string, MessagePort>();
  private readonly portWaiters = new Map<string, PendingPortWaiter>();
  private readonly activationWaiters = new Map<
    string,
    { resolve: () => void; reject: (err: Error) => void; readyResolve: () => void }
  >();
  private listenersInstalled = false;
  private unsubscribeRetired: (() => void) | null = null;

  /** Attach an explicit React-mounted host container element. */
  setContainer(el: HTMLElement | null): void {
    this.container = el;
  }

  hasActiveFrame(contextKey: string): boolean {
    return this.frames.has(contextKey);
  }

  getActiveFrameInfo(contextKey: string): {
    activationId: string;
    pluginId: string;
    origin: string;
    runtimeUrl: string;
    entryUrl: string;
  } | undefined {
    const rec = this.frames.get(contextKey);
    if (!rec) return undefined;
    return {
      activationId: rec.activationId,
      pluginId: rec.pluginId,
      origin: rec.origin,
      runtimeUrl: rec.runtimeUrl,
      entryUrl: rec.entryUrl,
    };
  }

  private ensureContainer(): HTMLElement {
    if (this.container && this.container.isConnected) {
      return this.container;
    }
    if (this.ownedContainer && this.ownedContainer.isConnected) {
      return this.ownedContainer;
    }
    const div = document.createElement('div');
    div.dataset.clubhousePluginFrameHost = 'true';
    div.setAttribute('aria-hidden', 'true');
    div.style.cssText = 'position:fixed;width:0;height:0;overflow:hidden;border:0;pointer-events:none;opacity:0;';
    document.body.appendChild(div);
    this.ownedContainer = div;
    return div;
  }

  private ensureListeners(): void {
    if (this.listenersInstalled) return;
    this.listenersInstalled = true;

    window.addEventListener('message', this.handleWindowMessage);

    const onRetired = window.clubhouse?.plugin?.onIsolatedRetired;
    if (typeof onRetired === 'function') {
      this.unsubscribeRetired = onRetired((event) => {
        this.handleWatchdogRetired(event);
      });
    }
  }

  private readonly handleWindowMessage = (event: MessageEvent): void => {
    // 1. One-shot MessagePort relay from preload -> host main world.
    if (
      event.source === window
      && event.data
      && typeof event.data === 'object'
      && (event.data as { type?: unknown }).type === PLUGIN_ISOLATED_PORT_CHANNEL
    ) {
      const port = event.ports?.[0];
      const activationId = (event.data as { payload?: { activationId?: unknown } }).payload?.activationId;
      if (!port || typeof activationId !== 'string') {
        try { port?.close(); } catch { /* ignore */ }
        return;
      }
      const waiter = this.portWaiters.get(activationId);
      if (waiter) {
        this.portWaiters.delete(activationId);
        waiter.resolve(port);
      } else {
        // Port arrived before the iframe finished loading; hold until ready.
        const existing = this.bufferedPorts.get(activationId);
        if (existing) {
          try { port.close(); } catch { /* ignore */ }
          return;
        }
        this.bufferedPorts.set(activationId, port);
      }
      return;
    }

    // 2. Messages from active isolated plugin runtime iframes (exact source + exact origin check).
    const data = event.data as IsolatedFrameToHostMessage | null | undefined;
    if (!data || typeof data !== 'object' || typeof data.type !== 'string') return;

    const record = this.findRecordForEvent(event);
    if (!record) return;

    if (data.type === 'clubhouse-isolated:frame-ready') {
      this.activationWaiters.get(record.activationId)?.readyResolve();
      return;
    }

    if (data.type === 'clubhouse-isolated:activate-ok') {
      if (data.activationId !== record.activationId) return;
      const waiter = this.activationWaiters.get(record.activationId);
      if (waiter) {
        this.activationWaiters.delete(record.activationId);
        waiter.resolve();
      }
      return;
    }

    if (data.type === 'clubhouse-isolated:activate-error') {
      if (data.activationId !== record.activationId) return;
      const errMsg = data as IsolatedFrameActivateErrorMessage;
      const waiter = this.activationWaiters.get(record.activationId);
      if (waiter) {
        this.activationWaiters.delete(record.activationId);
        waiter.reject(new IsolatedPluginModuleError(errMsg.phase, errMsg.message, errMsg.stack));
      }
      return;
    }

    if (data.type === 'clubhouse-isolated:permission-violation') {
      if (data.activationId !== record.activationId) return;
      record.onPermissionViolation?.(record.pluginId, data.permission, data.apiName);
      return;
    }

    if (data.type === 'clubhouse-isolated:deactivate-done') {
      if (data.activationId !== record.activationId) return;
      record.deactivateResolve?.();
      record.deactivateResolve = undefined;
    }
  };

  private findRecordForEvent(event: MessageEvent): ActiveFrameRecord | undefined {
    for (const record of this.framesByActivation.values()) {
      if (record.iframe.contentWindow === event.source && event.origin === record.origin) {
        return record;
      }
    }
    return undefined;
  }

  private waitForPort(activationId: string, signal?: AbortSignal): Promise<MessagePort> {
    const buffered = this.bufferedPorts.get(activationId);
    if (buffered) {
      this.bufferedPorts.delete(activationId);
      return Promise.resolve(buffered);
    }
    return new Promise<MessagePort>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error('Isolated plugin activation aborted while awaiting port'));
        return;
      }
      const onAbort = () => {
        this.portWaiters.delete(activationId);
        reject(new Error('Isolated plugin activation aborted while awaiting port'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.portWaiters.set(activationId, {
        resolve: (port) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(port);
        },
        reject: (err) => {
          signal?.removeEventListener('abort', onAbort);
          reject(err);
        },
      });
    });
  }

  private handleWatchdogRetired(event: IsolatedPluginRetiredEvent): void {
    const record = this.framesByActivation.get(event.activationId);
    if (!record) return;
    rendererLog('core:plugins', 'warn', `Isolated plugin "${event.pluginId}" retired by watchdog: ${event.reason}`, {
      meta: { pluginId: event.pluginId, reason: event.reason },
    });

    const waiter = this.activationWaiters.get(event.activationId);
    if (waiter) {
      this.activationWaiters.delete(event.activationId);
      waiter.reject(new Error(event.message));
    }

    this.removeFrameRecord(record);
    record.onFrameRetired?.(record.contextKey, record.pluginId);
    usePluginStore.getState().setPluginStatus(event.pluginId, 'errored', event.message);
  }

  private removeFrameRecord(record: ActiveFrameRecord): void {
    this.frames.delete(record.contextKey);
    this.framesByActivation.delete(record.activationId);
    this.activationWaiters.delete(record.activationId);
    const buffered = this.bufferedPorts.get(record.activationId);
    if (buffered) {
      this.bufferedPorts.delete(record.activationId);
      try { buffered.close(); } catch { /* ignore */ }
    }
    this.portWaiters.delete(record.activationId);
    record.iframe.remove();
  }

  async activateIsolated(options: ActivateIsolatedPluginOptions): Promise<void> {
    this.ensureListeners();
    const { contextKey, pluginId, manifest, ctx, mode, projectId, projectPath, signal } = options;

    if (signal?.aborted) {
      throw new Error(`Activation aborted for "${pluginId}"`);
    }

    // Tear down any stale frame for this context key before creating a fresh one.
    if (this.frames.has(contextKey)) {
      await this.deactivateIsolated(contextKey);
    }

    const prep = await window.clubhouse.plugin.isolatedActivate({
      pluginId,
      projectId,
      projectPath,
      version: Date.now(),
    });

    const iframe = document.createElement('iframe');
    iframe.setAttribute('sandbox', 'allow-scripts allow-same-origin');
    iframe.setAttribute('allow', '');
    iframe.setAttribute('referrerpolicy', 'no-referrer');
    iframe.dataset.pluginId = pluginId;
    iframe.dataset.activationId = prep.activationId;
    iframe.style.cssText = 'width:0;height:0;border:0;visibility:hidden;';

    const record: ActiveFrameRecord = {
      contextKey,
      activationId: prep.activationId,
      pluginId,
      origin: prep.origin,
      runtimeUrl: prep.runtimeUrl,
      entryUrl: prep.entryUrl,
      iframe,
      onPermissionViolation: options.onPermissionViolation,
      onFrameRetired: options.onFrameRetired,
    };

    let readyResolve!: () => void;
    const frameReadyPromise = new Promise<void>((resolve) => {
      readyResolve = resolve;
    });

    let activateResolve!: () => void;
    let activateReject!: (err: Error) => void;
    const activatePromise = new Promise<void>((resolve, reject) => {
      activateResolve = resolve;
      activateReject = reject;
    });

    this.frames.set(contextKey, record);
    this.framesByActivation.set(prep.activationId, record);
    this.activationWaiters.set(prep.activationId, {
      resolve: activateResolve,
      reject: activateReject,
      readyResolve,
    });

    const onAbort = () => {
      activateReject(new Error(`activate() for "${pluginId}" aborted`));
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    let transferredPort: MessagePort | null = null;
    try {
      const portPromise = this.waitForPort(prep.activationId, signal);

      // Attach and navigate the iframe ONLY after listeners & port waiter are armed.
      iframe.src = prep.runtimeUrl;
      this.ensureContainer().appendChild(iframe);

      const [port] = await Promise.all([portPromise, frameReadyPromise]);
      transferredPort = port;

      if (signal?.aborted) {
        throw new Error(`activate() for "${pluginId}" aborted`);
      }

      if (!iframe.contentWindow) {
        throw new Error(`Isolated runtime frame unavailable for "${pluginId}"`);
      }

      const snapshot: IsolatedPluginReadModelSnapshot = {
        settings: { ...ctx.settings },
        title: manifest.name || pluginId,
        popouts: [],
        dataDir: prep.dataDir,
        workspaceRoot: prep.workspaceRoot,
      };

      const bootstrapMsg: IsolatedFrameBootstrapMessage = {
        type: 'clubhouse-isolated:bootstrap',
        activationId: prep.activationId,
        entryUrl: prep.entryUrl,
        manifest,
        context: {
          pluginId: ctx.pluginId,
          pluginPath: ctx.pluginPath,
          scope: ctx.scope,
          projectId: ctx.projectId,
          projectPath: ctx.projectPath,
          settings: { ...ctx.settings },
        },
        mode,
        snapshot,
      };

      // One-shot transfer locked strictly to the plugin's exact opaque origin.
      iframe.contentWindow.postMessage(bootstrapMsg, prep.origin, [port]);
      transferredPort = null;

      await activatePromise;
    } catch (err) {
      if (transferredPort) {
        try { transferredPort.close(); } catch { /* ignore */ }
      }
      this.removeFrameRecord(record);
      try {
        await window.clubhouse.plugin.isolatedDeactivate({
          activationId: prep.activationId,
          pluginId,
        });
      } catch {
        // Best-effort main teardown on failed activation
      }
      throw err;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async deactivateIsolated(contextKey: string): Promise<void> {
    const record = this.frames.get(contextKey);
    if (!record) return;

    // Give the frame a bounded chance to dispose subscriptions and run deactivate().
    if (record.iframe.contentWindow) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          record.deactivateResolve = undefined;
          resolve();
        }, DEACTIVATE_TIMEOUT_MS);
        record.deactivateResolve = () => {
          clearTimeout(timer);
          resolve();
        };
        try {
          record.iframe.contentWindow!.postMessage(
            { type: 'clubhouse-isolated:deactivate', activationId: record.activationId },
            record.origin,
          );
        } catch {
          clearTimeout(timer);
          record.deactivateResolve = undefined;
          resolve();
        }
      });
    }

    this.removeFrameRecord(record);

    try {
      await window.clubhouse.plugin.isolatedDeactivate({
        activationId: record.activationId,
        pluginId: record.pluginId,
      });
    } catch {
      // Best-effort main teardown
    }
  }

  /** @internal — cleanup for unit tests */
  reset(): void {
    for (const record of Array.from(this.framesByActivation.values())) {
      this.removeFrameRecord(record);
    }
    for (const port of this.bufferedPorts.values()) {
      try { port.close(); } catch { /* ignore */ }
    }
    this.bufferedPorts.clear();
    this.portWaiters.clear();
    this.activationWaiters.clear();
    if (this.ownedContainer) {
      this.ownedContainer.remove();
      this.ownedContainer = null;
    }
    if (this.listenersInstalled) {
      window.removeEventListener('message', this.handleWindowMessage);
      this.unsubscribeRetired?.();
      this.unsubscribeRetired = null;
      this.listenersInstalled = false;
    }
  }
}

export const pluginFrameHost = new PluginFrameHostManager();

/** Hidden React mount point for isolated community plugin runtime frames. */
export const PluginFrameHost: React.FC = () => {
  const hostRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    pluginFrameHost.setContainer(hostRef.current);
    return () => {
      pluginFrameHost.setContainer(null);
    };
  }, []);

  return (
    <div
      ref={hostRef}
      data-clubhouse-plugin-frame-host="true"
      aria-hidden="true"
      style={{
        position: 'fixed',
        width: 0,
        height: 0,
        overflow: 'hidden',
        border: 0,
        pointerEvents: 'none',
        opacity: 0,
      }}
    />
  );
};
