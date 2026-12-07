/**
 * In-frame runtime bootstrap for isolated community plugins (#4939 step 4).
 *
 * Strict startup sequence inside `clubhouse-plugin-sandbox://<opaque-id>/runtime.html`:
 * 1. Register a `window` message listener accepting messages ONLY from `window.parent`.
 * 2. Latch ONLY the first transferred `MessagePort` (any subsequent port is closed and ignored).
 * 3. Load/attach the in-frame React 19 copy so the document's import map shims
 *    (`react`, `react-dom`, `react-dom/client`, `react/jsx-runtime`) resolve inside this frame.
 * 4. Construct the in-frame `PluginAPI` SDK proxy bound to the latched port.
 * 5. ONLY THEN dynamically import the plugin's `main` module and invoke `activate(ctx, api)`.
 */
import type { PluginAPI, PluginContext, PluginManifest, PluginModule, PluginRenderMode } from '../../../shared/plugin-types';
import type {
  IsolatedFrameBootstrapMessage,
  IsolatedFrameCommandInvokeMessage,
  IsolatedFrameDeactivateMessage,
  IsolatedFrameHostEventMessage,
  IsolatedFrameSnapshotUpdateMessage,
  IsolatedFrameThemeVarsMessage,
  IsolatedFrameToHostMessage,
} from '../../../shared/plugin-isolation-runtime-types';
import {
  createIsolatedPluginAPI,
  IsolatedBrokerClient,
  IsolatedHostDispatch,
  IsolatedReadModelStore,
  type IsolatedMessagePortLike,
} from './sdk-proxy';

const CSS_CUSTOM_PROPERTY = /^--[A-Za-z0-9-]{1,64}$/;
const MAX_THEME_VARS = 256;
const MAX_THEME_VALUE_CHARS = 2_048;

/** Keep only well-formed CSS custom properties with bounded string values. */
export function sanitizeThemeVars(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  let count = 0;
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= MAX_THEME_VARS) break;
    if (!CSS_CUSTOM_PROPERTY.test(name)) continue;
    if (typeof value !== 'string' || value.length > MAX_THEME_VALUE_CHARS) continue;
    out[name] = value;
    count++;
  }
  return out;
}

/** Default: set the variables on this frame's root element, removing ones the host dropped. */
function createRootThemeVarApplier(): (vars: Record<string, string>) => void {
  let applied = new Set<string>();
  return (vars) => {
    const root = typeof document !== 'undefined' ? document.documentElement : null;
    if (!root) return;
    for (const name of applied) {
      if (!(name in vars)) root.style.removeProperty(name);
    }
    for (const [name, value] of Object.entries(vars)) root.style.setProperty(name, value);
    applied = new Set(Object.keys(vars));
  };
}

export interface RuntimeBootstrapWindowLike {
  readonly parent: {
    postMessage(message: unknown, targetOrigin: string): void;
  };
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
}

export interface InstallRuntimeBootstrapOptions {
  readonly win: RuntimeBootstrapWindowLike;
  /** Attach the in-frame React copy to `globalThis` AFTER latching the first port. */
  readonly loadReactRuntime: () => void | Promise<void>;
  /** Native ESM dynamic import for the plugin's `main` entry URL. */
  readonly importModule: (url: string) => Promise<PluginModule>;
  /** Apply host theme CSS variables (defaults to this frame's root element). */
  readonly applyThemeVars?: (vars: Record<string, string>) => void;
  /** Optional custom API factory (defaults to `createIsolatedPluginAPI`). */
  readonly createApi?: (
    ctx: PluginContext,
    mode: PluginRenderMode,
    manifest: PluginManifest,
    transport: IsolatedBrokerClient,
    readModel: IsolatedReadModelStore,
    onViolation: (pluginId: string, permission: PluginManifest['permissions'] extends Array<infer P> ? P : never, apiName: string) => void,
  ) => PluginAPI;
}

export interface RuntimeBootstrapHandle {
  readonly isPortLatched: () => boolean;
  readonly getPortRelayCount: () => number;
  readonly getActivationId: () => string | null;
  readonly dispose: () => void;
}

export function installRuntimeBootstrap(options: InstallRuntimeBootstrapOptions): RuntimeBootstrapHandle {
  const { win, loadReactRuntime, importModule } = options;

  let latchedPort: IsolatedMessagePortLike | null = null;
  let portRelayCount = 0;
  let activeActivationId: string | null = null;
  let activeClient: IsolatedBrokerClient | null = null;
  let activeReadModel: IsolatedReadModelStore | null = null;
  let activeCtx: PluginContext | null = null;
  let activeModule: PluginModule | null = null;
  const hostDispatch = new IsolatedHostDispatch();
  const applyThemeVars = options.applyThemeVars ?? createRootThemeVarApplier();

  const postToHost = (msg: IsolatedFrameToHostMessage): void => {
    // Parent may be `file://` (serializes as 'null') or dev `http://localhost`;
    // `window.parent` is the trusted app shell that owns this iframe.
    win.parent.postMessage(msg, '*');
  };

  const handleBootstrap = async (msg: IsolatedFrameBootstrapMessage, port: IsolatedMessagePortLike): Promise<void> => {
    activeActivationId = msg.activationId;
    const client = new IsolatedBrokerClient(port);
    activeClient = client;

    try {
      // 1. Load/attach the in-frame React 19 copy so the import map shims resolve cleanly.
      await loadReactRuntime();

      // 2. Build permission-scoped read-model & SDK proxy before importing any plugin code.
      const readModel = new IsolatedReadModelStore(msg.snapshot);
      activeReadModel = readModel;

      const ctx: PluginContext = {
        pluginId: msg.context.pluginId,
        pluginPath: msg.context.pluginPath,
        scope: msg.context.scope,
        projectId: msg.context.projectId,
        projectPath: msg.context.projectPath,
        subscriptions: [],
        settings: { ...msg.context.settings },
      };
      activeCtx = ctx;

      const onPermissionViolation = (pluginId: string, permission: Parameters<NonNullable<Parameters<typeof createIsolatedPluginAPI>[3]['onPermissionViolation']>>[1], apiName: string) => {
        postToHost({
          type: 'clubhouse-isolated:permission-violation',
          activationId: msg.activationId,
          pluginId,
          permission,
          apiName,
        });
      };

      const api = options.createApi
        ? options.createApi(ctx, msg.mode, msg.manifest, client, readModel, onPermissionViolation as never)
        : createIsolatedPluginAPI(ctx, msg.mode, msg.manifest, {
            transport: client,
            readModel,
            onPermissionViolation,
            hostDispatch,
          });

      // 3. ONLY NOW import the plugin's main entry module over `clubhouse-plugin-sandbox://`.
      let mod: PluginModule;
      try {
        mod = await importModule(msg.entryUrl);
      } catch (err) {
        postToHost({
          type: 'clubhouse-isolated:activate-error',
          activationId: msg.activationId,
          phase: 'module',
          message: err instanceof Error ? err.message : String(err),
          stack: err instanceof Error ? err.stack : undefined,
        });
        return;
      }

      if (!mod || (typeof mod !== 'object' && typeof mod !== 'function')) {
        postToHost({
          type: 'clubhouse-isolated:activate-error',
          activationId: msg.activationId,
          phase: 'module',
          message: `Plugin module at "${msg.entryUrl}" did not export a valid module object`,
        });
        return;
      }

      activeModule = mod;

      // 4. Invoke activate(ctx, api) if exported.
      if (typeof mod.activate === 'function') {
        try {
          await mod.activate(ctx, api);
        } catch (err) {
          postToHost({
            type: 'clubhouse-isolated:activate-error',
            activationId: msg.activationId,
            phase: 'activate',
            message: err instanceof Error ? err.message : String(err),
            stack: err instanceof Error ? err.stack : undefined,
          });
          return;
        }
      }

      postToHost({
        type: 'clubhouse-isolated:activate-ok',
        activationId: msg.activationId,
      });
    } catch (err) {
      postToHost({
        type: 'clubhouse-isolated:activate-error',
        activationId: msg.activationId,
        phase: 'bootstrap',
        message: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
      });
    }
  };

  const handleDeactivate = async (msg: IsolatedFrameDeactivateMessage): Promise<void> => {
    if (msg.activationId !== activeActivationId) return;

    if (activeCtx) {
      const subs = [...activeCtx.subscriptions].reverse();
      activeCtx.subscriptions = [];
      for (const sub of subs) {
        try {
          sub.dispose();
        } catch {
          // Continue disposing remaining subscriptions
        }
      }
    }

    if (activeModule && typeof activeModule.deactivate === 'function') {
      try {
        await activeModule.deactivate();
      } catch {
        // Best-effort deactivate
      }
    }

    activeClient?.close();
    activeClient = null;
    activeModule = null;
    activeCtx = null;
    hostDispatch.clear();

    postToHost({
      type: 'clubhouse-isolated:deactivate-done',
      activationId: msg.activationId,
    });
  };

  const handleCommandInvoke = async (msg: IsolatedFrameCommandInvokeMessage): Promise<void> => {
    if (typeof msg.invocationId !== 'string' || typeof msg.commandId !== 'string') return;
    const args = Array.isArray(msg.args) ? msg.args : [];
    try {
      await hostDispatch.runCommand(msg.commandId, args);
      postToHost({
        type: 'clubhouse-isolated:command-result',
        activationId: msg.activationId,
        invocationId: msg.invocationId,
        ok: true,
      });
    } catch (err) {
      postToHost({
        type: 'clubhouse-isolated:command-result',
        activationId: msg.activationId,
        invocationId: msg.invocationId,
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const onWindowMessage = (event: MessageEvent): void => {
    // Only trust messages arriving directly from the parent app renderer.
    if (event.source !== win.parent) return;
    const data = event.data as
      | IsolatedFrameBootstrapMessage
      | IsolatedFrameDeactivateMessage
      | IsolatedFrameSnapshotUpdateMessage
      | IsolatedFrameCommandInvokeMessage
      | IsolatedFrameHostEventMessage
      | IsolatedFrameThemeVarsMessage
      | null
      | undefined;
    if (!data || typeof data !== 'object') return;

    if (data.type === 'clubhouse-isolated:bootstrap') {
      const incomingPort = event.ports?.[0] as unknown as IsolatedMessagePortLike | undefined;
      if (!incomingPort) return;
      portRelayCount += 1;
      // One-shot latch: close and ignore any port after the first.
      if (latchedPort !== null) {
        try {
          incomingPort.close();
        } catch {
          // Best-effort close
        }
        return;
      }
      latchedPort = incomingPort;
      void handleBootstrap(data, incomingPort);
      return;
    }

    if (data.type === 'clubhouse-isolated:deactivate') {
      void handleDeactivate(data);
      return;
    }

    if (data.type === 'clubhouse-isolated:snapshot-update') {
      if (data.activationId === activeActivationId && activeReadModel) {
        activeReadModel.update(data.snapshot);
      }
      return;
    }

    if (data.activationId !== activeActivationId || activeClient === null) return;

    if (data.type === 'clubhouse-isolated:command-invoke') {
      void handleCommandInvoke(data);
      return;
    }

    if (data.type === 'clubhouse-isolated:event') {
      if (typeof data.event === 'string') {
        hostDispatch.emitEvent(data.event, Array.isArray(data.args) ? data.args : []);
      }
      return;
    }

    if (data.type === 'clubhouse-isolated:theme-vars') {
      applyThemeVars(sanitizeThemeVars(data.vars));
    }
  };

  win.addEventListener('message', onWindowMessage);
  postToHost({ type: 'clubhouse-isolated:frame-ready' });

  return {
    isPortLatched: () => latchedPort !== null,
    getPortRelayCount: () => portRelayCount,
    getActivationId: () => activeActivationId,
    dispose: () => {
      win.removeEventListener('message', onWindowMessage);
      activeClient?.close();
    },
  };
}
