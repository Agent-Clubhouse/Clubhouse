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
  IsolatedFrameDeactivateMessage,
  IsolatedFrameSnapshotUpdateMessage,
  IsolatedFrameToHostMessage,
} from '../../../shared/plugin-isolation-runtime-types';
import {
  createIsolatedPluginAPI,
  IsolatedBrokerClient,
  IsolatedReadModelStore,
  type IsolatedMessagePortLike,
} from './sdk-proxy';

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

    postToHost({
      type: 'clubhouse-isolated:deactivate-done',
      activationId: msg.activationId,
    });
  };

  const onWindowMessage = (event: MessageEvent): void => {
    // Only trust messages arriving directly from the parent app renderer.
    if (event.source !== win.parent) return;
    const data = event.data as
      | IsolatedFrameBootstrapMessage
      | IsolatedFrameDeactivateMessage
      | IsolatedFrameSnapshotUpdateMessage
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
