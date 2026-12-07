/**
 * Host side of the isolated plugin broker's `broker-host` methods (#4939 step 6).
 *
 * Main validates each request, checks the plugin's permissions, and forwards it
 * over the host-only `plugin:broker-host-request` channel with `pluginId` (and
 * `projectId`) stamped from the plugin's port binding. This module answers it
 * using that stamped identity ONLY. A `pluginId` inside `params` is never read.
 *
 * - Notices render as host toasts, prefixed with the plugin's name.
 * - Confirm, input and approval dialogs are host dialogs that resolve only from
 *   a trusted user event; a synthetic event leaves them open and unresolved.
 * - Commands live in the host registry under `${pluginId}:${commandId}`, so a
 *   plugin can only register, run, or clear its own commands. Running one
 *   (palette, hotkey, or `commands.execute`) invokes the handler inside the
 *   plugin's frame.
 * - `events.on` subscribes the host event bus and relays events into the frame.
 *
 * Installed lazily on the first isolated activation, so it never runs while
 * isolation is off.
 */
import type {
  ApprovalDialogOptions,
  Disposable,
  PluginContext,
} from '../../../shared/plugin-types';
import { isValidPluginId } from '../../../shared/manifest-validator';
import {
  PLUGIN_BROKER_PROTOCOL_VERSION,
  type PluginBrokerErrorCode,
  type PluginBrokerHostForwardReply,
  type PluginBrokerHostForwardRequest,
} from '../../../shared/plugin-broker-protocol';
import { showApprovalDialog, showConfirmDialog, showInputDialog } from '../PluginDialog';
import { confirmOptions, createNavigationAPI } from '../plugin-api-ui';
import { createBadgesAPI } from '../plugin-api-badges';
import { createWindowAPI } from '../plugin-api-window';
import { pluginCommandRegistry } from '../plugin-commands';
import { pluginEventBus } from '../plugin-events';
import { pluginHotkeyRegistry } from '../plugin-hotkeys';
import { rendererLog } from '../renderer-logger';
import { useToastStore } from '../../stores/toastStore';
import type { ActiveIsolatedFrameInfo, PluginFrameHostManager } from './frame-host';
import { IsolatedReadModelPublisher } from './read-model';

/** Visible toasts allowed per plugin; further notices are dropped until one closes. */
export const MAX_VISIBLE_TOASTS_PER_PLUGIN = 3;

/** Open host dialogs allowed per frame; more are refused so one plugin cannot stack them. */
export const MAX_OPEN_DIALOGS_PER_FRAME = 3;
/**
 * Close an unanswered dialog just before main stops waiting for it (main
 * allows 30 minutes), so it never lingers with nobody listening.
 */
export const HOST_DIALOG_TIMEOUT_MS = 29 * 60_000;

/** A refusal with a closed broker error code (main replaces the message with a static one). */
export class HostForwardError extends Error {
  readonly code: PluginBrokerErrorCode;
  constructor(code: PluginBrokerErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'HostForwardError';
    this.code = code;
  }
}

export type FrameHostForForwarder = Pick<
  PluginFrameHostManager,
  'getFrame' | 'postToFrame' | 'invokeFrameCommand' | 'addLifecycleListener'
>;

export interface HostForwarderBridge {
  onBrokerHostRequest(callback: (req: PluginBrokerHostForwardRequest) => void): () => void;
  replyBrokerHostRequest(reply: PluginBrokerHostForwardReply): Promise<boolean>;
}

export interface HostForwarderDeps {
  readonly frameHost: FrameHostForForwarder;
  /** Show a toast; `ownerKey` tags it with the owning plugin (never derived from text). */
  readonly notify?: (message: string, type: 'info' | 'error', ownerKey: string) => void;
  /** Number of `pluginId`'s toasts still on screen, by owner tag. */
  readonly countVisibleNotices?: (pluginId: string) => number;
}

type Params = Record<string, unknown>;

function contextKeyFor(pluginId: string, projectId?: string): string {
  return projectId ? `${pluginId}:${projectId}` : pluginId;
}

function str(params: Params, key: string): string {
  const value = params[key];
  if (typeof value !== 'string') throw new HostForwardError('invalid_request');
  return value;
}

/** Max characters of the plugin's display name shown in a notice label. */
export const NOTICE_NAME_MAX_CHARS = 40;

/**
 * Plugin-chosen display name, made safe for the label: no `()[]:` or control
 * characters (so it cannot fake an ID or a label boundary), whitespace collapsed,
 * capped at `NOTICE_NAME_MAX_CHARS`.
 */
export function sanitizeNoticeName(name: string): string {
  return name
    // eslint-disable-next-line no-control-regex -- strips control and bidi characters on purpose
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, ' ')
    .replace(/[()[\]:]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, NOTICE_NAME_MAX_CHARS)
    .trim();
}

/**
 * Host-owned label for a plugin's notices: `Plugin <pluginId> (<name>)`. The
 * validated ID (`[a-z0-9-]+`) comes first, so neither a name like the app's
 * nor one that copies another plugin's label can pass a toast off as theirs.
 */
export function noticeLabel(frame: ActiveIsolatedFrameInfo): string {
  const name = sanitizeNoticeName(frame.manifest.name || '');
  return name ? `Plugin ${frame.pluginId} (${name})` : `Plugin ${frame.pluginId}`;
}

/** Toast owner tag (stored as the toast's `dedupeKey`); plugin IDs cannot contain `:`. */
const NOTICE_OWNER_PREFIX = 'isolated-plugin-notice:';
let noticeSeq = 0;

function noticeOwnerKey(pluginId: string): string {
  return `${NOTICE_OWNER_PREFIX}${pluginId}:${++noticeSeq}`;
}

/** The plugin that owns a toast's tag, or null for any other toast. */
export function noticeOwnerOf(dedupeKey: string | undefined): string | null {
  if (!dedupeKey || !dedupeKey.startsWith(NOTICE_OWNER_PREFIX)) return null;
  const rest = dedupeKey.slice(NOTICE_OWNER_PREFIX.length);
  const sep = rest.indexOf(':');
  return sep > 0 ? rest.slice(0, sep) : null;
}

function minimalContext(frame: ActiveIsolatedFrameInfo): PluginContext {
  return {
    pluginId: frame.pluginId,
    pluginPath: '',
    scope: frame.manifest.scope,
    ...(frame.projectId !== undefined ? { projectId: frame.projectId } : {}),
    ...(frame.projectPath !== undefined ? { projectPath: frame.projectPath } : {}),
    subscriptions: [],
    settings: {},
  };
}

interface CommandEntry {
  readonly contextKey: string;
  readonly activationId: string;
  readonly dispose: () => void;
}

/**
 * Stateful handler for forwarded `broker-host` requests. Exported for unit tests;
 * production code uses `installIsolatedHostBridge()`.
 */
export class IsolatedHostForwarder {
  private readonly frameHost: FrameHostForForwarder;
  private readonly notify: (message: string, type: 'info' | 'error', ownerKey: string) => void;
  private readonly countVisibleNotices: (pluginId: string) => number;
  /** Full command ID (`pluginId:commandId`) -> owning frame and teardown. */
  private readonly commands = new Map<string, CommandEntry>();
  /** `${activationId}\u0000${event}` -> host event-bus subscription. */
  private readonly eventSubs = new Map<string, Disposable>();
  /** Open host dialogs per activation, closed (unanswered) when that frame goes away. */
  private readonly dialogs = new Map<string, Set<() => void>>();
  private unsubscribeLifecycle: (() => void) | null = null;

  constructor(deps: HostForwarderDeps) {
    this.frameHost = deps.frameHost;
    this.notify = deps.notify
      ?? ((message, type, ownerKey) => useToastStore.getState().addToast(message, type, undefined, ownerKey));
    this.countVisibleNotices = deps.countVisibleNotices
      ?? ((pluginId) => useToastStore.getState().toasts.filter((t) => noticeOwnerOf(t.dedupeKey) === pluginId).length);
    this.unsubscribeLifecycle = this.frameHost.addLifecycleListener({
      // Keyed by activation: removing a stale frame must not tear down a newer
      // activation's registrations under the same context key.
      onFrameRemoved: (info) => this.releaseFrame(info.activationId),
    });
  }

  dispose(): void {
    this.unsubscribeLifecycle?.();
    this.unsubscribeLifecycle = null;
    for (const key of Array.from(this.dialogs.keys())) this.releaseFrame(key);
    for (const entry of Array.from(this.commands.values())) entry.dispose();
    for (const sub of Array.from(this.eventSubs.values())) sub.dispose();
    this.commands.clear();
    this.eventSubs.clear();
  }

  /** True when `${pluginId}:${commandId}` is registered by an isolated frame. */
  hasCommand(fullCommandId: string): boolean {
    return this.commands.has(fullCommandId);
  }

  /**
   * Handle one forwarded request. Identity is `req.pluginId` / `req.projectId`
   * as stamped by main; nothing in `req.params` can change it.
   */
  async handle(req: PluginBrokerHostForwardRequest): Promise<unknown> {
    if (!isValidPluginId(req.pluginId)) throw new HostForwardError('invalid_request');
    const contextKey = contextKeyFor(req.pluginId, req.projectId);
    const frame = this.frameHost.getFrame(contextKey);
    if (!frame || frame.pluginId !== req.pluginId) throw new HostForwardError('plugin_inactive');

    const params: Params = req.params && typeof req.params === 'object' && !Array.isArray(req.params)
      ? req.params as Params
      : {};

    switch (req.method) {
      // ── ui ───────────────────────────────────────────────────────────
      case 'ui.showNotice':
        this.showNotice(frame, str(params, 'message'), 'info');
        return undefined;
      case 'ui.showError':
        this.showNotice(frame, str(params, 'message'), 'error');
        return undefined;
      case 'ui.showConfirm': {
        this.assertDialogCapacity(frame.activationId);
        const { promise, cleanup } = showConfirmDialog(
          str(params, 'message'),
          confirmOptions(params.options),
          { trustedOnly: true },
        );
        return this.trackDialog(frame.activationId, promise, cleanup);
      }
      case 'ui.showInput': {
        this.assertDialogCapacity(frame.activationId);
        const defaultValue = typeof params.defaultValue === 'string' ? params.defaultValue : '';
        const { promise, cleanup } = showInputDialog(str(params, 'prompt'), defaultValue, { trustedOnly: true });
        return this.trackDialog(frame.activationId, promise, cleanup);
      }
      case 'ui.showApprovalDialog': {
        const options = params.options as ApprovalDialogOptions | undefined;
        if (!options || !Array.isArray(options.actions) || options.actions.length === 0) {
          throw new HostForwardError('invalid_request');
        }
        this.assertDialogCapacity(frame.activationId);
        const { promise, cleanup } = showApprovalDialog(options, { trustedOnly: true });
        return this.trackDialog(frame.activationId, promise, cleanup);
      }

      // ── commands ─────────────────────────────────────────────────────
      case 'commands.register':
        this.registerCommand(frame, str(params, 'commandId'));
        return undefined;
      case 'commands.registerWithHotkey': {
        const options = params.options as { global?: boolean } | undefined;
        this.registerCommand(frame, str(params, 'commandId'), {
          title: str(params, 'title'),
          defaultBinding: str(params, 'defaultBinding'),
          ...(options && typeof options.global === 'boolean' ? { global: options.global } : {}),
        });
        return undefined;
      }
      case 'commands.unregister': {
        const fullId = `${frame.pluginId}:${str(params, 'commandId')}`;
        const entry = this.commands.get(fullId);
        if (entry && entry.activationId === frame.activationId) entry.dispose();
        return undefined;
      }
      case 'commands.execute': {
        // Own namespace only: unlike in-process, there is no fallback to a raw
        // (another plugin's or the host's) command ID.
        const fullId = `${frame.pluginId}:${str(params, 'commandId')}`;
        if (!pluginCommandRegistry.has(fullId)) throw new HostForwardError('invalid_request');
        const args = Array.isArray(params.args) ? params.args : [];
        try {
          await pluginCommandRegistry.execute(fullId, ...args);
        } catch {
          throw new HostForwardError('internal_error');
        }
        return undefined;
      }
      case 'commands.clearBinding':
        pluginHotkeyRegistry.clearBinding(frame.pluginId, str(params, 'commandId'));
        return undefined;

      // ── events ───────────────────────────────────────────────────────
      case 'events.on': {
        const event = str(params, 'event');
        const key = `${frame.activationId}\u0000${event}`;
        if (!this.eventSubs.has(key)) {
          const { activationId } = frame;
          this.eventSubs.set(key, pluginEventBus.on(event, (...args: unknown[]) => {
            // Only into the activation that subscribed, never a newer frame under the same key.
            if (this.frameHost.getFrame(contextKey)?.activationId !== activationId) return;
            this.frameHost.postToFrame(contextKey, { type: 'clubhouse-isolated:event', event, args });
          }));
        }
        return undefined;
      }
      case 'events.off': {
        const key = `${frame.activationId}\u0000${str(params, 'event')}`;
        this.eventSubs.get(key)?.dispose();
        this.eventSubs.delete(key);
        return undefined;
      }

      // ── navigation ───────────────────────────────────────────────────
      case 'navigation.focusAgent':
        createNavigationAPI().focusAgent(str(params, 'agentId'));
        return undefined;
      case 'navigation.setExplorerTab':
        createNavigationAPI().setExplorerTab(str(params, 'tabId'));
        return undefined;
      case 'navigation.popOutAgent':
        await createNavigationAPI().popOutAgent(str(params, 'agentId'));
        return undefined;
      case 'navigation.toggleSidebar':
        createNavigationAPI().toggleSidebar();
        return undefined;
      case 'navigation.toggleAccessoryPanel':
        createNavigationAPI().toggleAccessoryPanel();
        return undefined;

      // ── badges ───────────────────────────────────────────────────────
      case 'badges.set': {
        const badge = params.badge as Parameters<ReturnType<typeof createBadgesAPI>['set']>[0] | undefined;
        if (!badge || typeof badge !== 'object') throw new HostForwardError('invalid_request');
        try {
          createBadgesAPI(minimalContext(frame)).set(badge);
        } catch {
          throw new HostForwardError('invalid_request');
        }
        return undefined;
      }
      case 'badges.clear':
        createBadgesAPI(minimalContext(frame)).clear(str(params, 'key'));
        return undefined;
      case 'badges.clearAll':
        createBadgesAPI(minimalContext(frame)).clearAll();
        return undefined;

      // ── window ───────────────────────────────────────────────────────
      case 'window.setTitle':
        createWindowAPI(minimalContext(frame), frame.manifest).setTitle(str(params, 'title'));
        return undefined;
      case 'window.resetTitle':
        createWindowAPI(minimalContext(frame), frame.manifest).resetTitle();
        return undefined;

      default:
        throw new HostForwardError('unknown_method');
    }
  }

  private registerCommand(
    frame: ActiveIsolatedFrameInfo,
    commandId: string,
    hotkey?: { title: string; defaultBinding: string; global?: boolean },
  ): void {
    const fullId = `${frame.pluginId}:${commandId}`;
    // Re-registering replaces the previous handler, as in-process.
    this.commands.get(fullId)?.dispose();

    const { activationId, contextKey } = frame;
    const handler = (...args: unknown[]): Promise<void> => {
      // Only the activation that registered it may run it.
      if (this.frameHost.getFrame(contextKey)?.activationId !== activationId) {
        return Promise.reject(new Error(`Command not found: ${fullId}`));
      }
      return this.frameHost.invokeFrameCommand(contextKey, commandId, args);
    };
    const cmd = pluginCommandRegistry.register(fullId, handler);
    const hk = hotkey
      ? pluginHotkeyRegistry.register(
        frame.pluginId,
        commandId,
        hotkey.title,
        handler,
        hotkey.defaultBinding,
        hotkey.global !== undefined ? { global: hotkey.global } : undefined,
      )
      : null;

    let disposed = false;
    const entry: CommandEntry = {
      contextKey: frame.contextKey,
      activationId: frame.activationId,
      dispose: () => {
        if (disposed) return;
        disposed = true;
        if (this.commands.get(fullId) === entry) this.commands.delete(fullId);
        cmd.dispose();
        hk?.dispose();
      },
    };
    this.commands.set(fullId, entry);
  }

  private showNotice(frame: ActiveIsolatedFrameInfo, message: string, type: 'info' | 'error'): void {
    // Drop (not queue) past the cap, so one plugin cannot flood the toast stack.
    // Counted by owner tag, so another plugin's text cannot use up this plugin's cap.
    if (this.countVisibleNotices(frame.pluginId) >= MAX_VISIBLE_TOASTS_PER_PLUGIN) return;
    this.notify(`${noticeLabel(frame)}: ${message}`, type, noticeOwnerKey(frame.pluginId));
  }

  private assertDialogCapacity(activationId: string): void {
    if ((this.dialogs.get(activationId)?.size ?? 0) >= MAX_OPEN_DIALOGS_PER_FRAME) {
      throw new HostForwardError('rate_limited');
    }
  }

  private trackDialog<T>(activationId: string, promise: Promise<T>, cleanup: () => void): Promise<T> {
    let set = this.dialogs.get(activationId);
    if (!set) {
      set = new Set();
      this.dialogs.set(activationId, set);
    }
    set.add(cleanup);
    const timer = setTimeout(cleanup, HOST_DIALOG_TIMEOUT_MS);
    return promise.finally(() => {
      clearTimeout(timer);
      const current = this.dialogs.get(activationId);
      current?.delete(cleanup);
      if (current && current.size === 0) this.dialogs.delete(activationId);
    });
  }

  /** Drop every host registration one activation made (commands, hotkeys, event relays, open dialogs). */
  releaseFrame(activationId: string): void {
    for (const entry of Array.from(this.commands.values())) {
      if (entry.activationId === activationId) entry.dispose();
    }
    const prefix = `${activationId}\u0000`;
    for (const [key, sub] of Array.from(this.eventSubs.entries())) {
      if (!key.startsWith(prefix)) continue;
      sub.dispose();
      this.eventSubs.delete(key);
    }
    const open = this.dialogs.get(activationId);
    if (open) {
      this.dialogs.delete(activationId);
      for (const cleanup of Array.from(open)) {
        try { cleanup(); } catch { /* telemetry-exempt: dialog already unmounted */ }
      }
    }
  }
}

function errorCodeOf(err: unknown): PluginBrokerErrorCode {
  return err instanceof HostForwardError ? err.code : 'internal_error';
}

/**
 * Subscribe `forwarder` to forwarded broker requests on `bridge` and reply to
 * each one. Returns an unsubscribe.
 */
export function connectHostForwarder(
  forwarder: Pick<IsolatedHostForwarder, 'handle'>,
  bridge: HostForwarderBridge,
): () => void {
  return bridge.onBrokerHostRequest((req) => {
    if (!req || typeof req !== 'object' || typeof req.requestId !== 'string') return;
    void (async () => {
      let reply: PluginBrokerHostForwardReply;
      try {
        const result = await forwarder.handle(req);
        reply = { v: PLUGIN_BROKER_PROTOCOL_VERSION, requestId: req.requestId, ok: true, result };
      } catch (err) {
        const code = errorCodeOf(err);
        if (code === 'internal_error') {
          rendererLog('core:plugins', 'warn', 'Isolated plugin host request failed', {
            meta: { pluginId: req.pluginId, method: req.method },
          });
        }
        reply = {
          v: PLUGIN_BROKER_PROTOCOL_VERSION,
          requestId: req.requestId,
          ok: false,
          error: { code, message: code },
        };
      }
      try {
        await bridge.replyBrokerHostRequest(reply);
      } catch {
        // telemetry-exempt: main times the request out when the reply cannot be delivered
      }
    })();
  });
}

let installed: { forwarder: IsolatedHostForwarder; publisher: IsolatedReadModelPublisher; disconnect: () => void } | null = null;

/**
 * Install the host forwarder and read-model publisher for `frameHost`. Called
 * once, on the first isolated activation.
 */
export function installIsolatedHostBridge(frameHost: PluginFrameHostManager): void {
  if (installed) return;
  const forwarder = new IsolatedHostForwarder({ frameHost });
  const publisher = new IsolatedReadModelPublisher({ frameHost });
  frameHost.setSnapshotProvider((input) => publisher.bootstrapSnapshot(input));
  publisher.start();

  const pluginBridge = (typeof window !== 'undefined' ? window.clubhouse?.plugin : undefined) as
    | Partial<HostForwarderBridge>
    | undefined;
  const disconnect = pluginBridge
    && typeof pluginBridge.onBrokerHostRequest === 'function'
    && typeof pluginBridge.replyBrokerHostRequest === 'function'
    ? connectHostForwarder(forwarder, pluginBridge as HostForwarderBridge)
    : () => {};

  installed = { forwarder, publisher, disconnect };
}

/** @internal — test cleanup */
export function _resetIsolatedHostBridgeForTests(): void {
  if (!installed) return;
  installed.disconnect();
  installed.publisher.stop();
  installed.forwarder.dispose();
  installed = null;
}
