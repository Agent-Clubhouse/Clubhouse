import { app, ipcMain } from 'electron';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { IPC } from '../../shared/ipc-channels';
import { DISABLED_BUILTINS_KEY } from '../../shared/builtin-plugin-defaults';
import type {
  PluginPermission,
  PluginStorageDeleteRequest,
  PluginStorageListRequest,
  PluginStorageReadRequest,
  PluginStorageWriteRequest,
} from '../../shared/plugin-types';
import { ACCEPTED_PERMISSIONS_KEY, ACCEPTED_PERMISSIONS_STARTED_KEY } from '../../shared/plugin-types';
import * as pluginStorage from '../services/plugin-storage';
import * as pluginDiscovery from '../services/plugin-discovery';
import * as safeMode from '../services/safe-mode';
import { realPathWithinRoot } from '../plugin-protocol';
import * as pluginManifestRegistry from '../services/plugin-manifest-registry';
import { appLog } from '../services/log-service';
import { isValidPluginId } from '../../shared/manifest-validator';
import { pluginBroker, type PluginBroker } from '../services/plugin-broker';
import {
  activateIsolatedPlugin,
  deactivateIsolatedPlugin,
  deactivateIsolatedPluginByPluginId,
  isPluginIsolatedRuntimeEnabled,
  shutdownPluginIsolatedRuntime,
} from '../services/plugin-isolation-runtime';
import {
  PLUGIN_BROKER_LIMITS,
  PLUGIN_BROKER_PROTOCOL_VERSION,
  type PluginBrokerHostForwardReply,
} from '../../shared/plugin-broker-protocol';
import type {
  IsolatedPluginActivateRequest,
  IsolatedPluginDeactivateRequest,
} from '../../shared/plugin-isolation-runtime-types';
import { arrayArg, booleanArg, numberArg, objectArg, optional, stringArg, withHostValidatedArgs } from './validation';
import { handle, handleNoArgs, handleWithEvent } from './handle';

type PluginScope = 'project' | 'project-local' | 'global';

function pluginScopeArg(value: unknown, argName: string): PluginScope {
  const scope = stringArg()(value, argName);
  if (scope !== 'project' && scope !== 'project-local' && scope !== 'global') {
    throw new Error(`${argName} must be one of: project, project-local, global`);
  }
  return scope;
}

/** A request about one stored key. */
const storageKeyArg = <T extends PluginStorageReadRequest>() => objectArg<T>({
  validate: (req, argName) => {
    stringArg()(req.pluginId, `${argName}.pluginId`);
    pluginScopeArg(req.scope, `${argName}.scope`);
    stringArg()(req.key, `${argName}.key`);
    optional(stringArg())(req.projectPath, `${argName}.projectPath`);
  },
});

/** Host configuration uses this existing KV namespace, including before plugins load. */
function isHostStorageKey(key: string | undefined): boolean {
  if (!key || /[/\\\0]/.test(key) || key === '.' || key === '..') return false;
  return key === 'external-plugins-enabled' || key === 'app-enabled' || key === DISABLED_BUILTINS_KEY ||
    key === ACCEPTED_PERMISSIONS_KEY || key === ACCEPTED_PERMISSIONS_STARTED_KEY ||
    !!key && (key.startsWith('project-enabled-') || key.startsWith('settings-'));
}

/**
 * Registry/permission hardening, not authenticated caller identity (#1682).
 * A malicious same-realm plugin can still call the shared preload bridge with
 * another registered plugin's ID (including these host namespaces). Execution
 * isolation is tracked by #2080. Per-plugin Settings toggles are not checked:
 * activation currently precedes persistence of those lists. The registry does
 * exclude safe-mode plugins and community plugins when external support is off.
 */
function assertPluginDataAccess(
  req: { pluginId: string; scope: PluginScope; key?: string },
  permission: 'storage' | 'files',
  operation: string,
): void {
  const refuse = (required: PluginPermission, reason: string): never => {
    // Do not include request IDs, keys, paths or values in refusal logs/errors.
    appLog('core:plugins', 'warn', 'Plugin data access refused', {
      meta: { operation, permission: required, reason },
    });
    throw new Error('Plugin data access refused');
  };

  // Reserved namespaces never fall through to generic manifest authorization,
  // even if a stale or invalid registry entry once claimed one of these IDs.
  if (req.pluginId === '_system') {
    if (permission === 'storage' && req.scope === 'global' &&
        (operation === 'read' || operation === 'write') && isHostStorageKey(req.key)) return;
    return refuse(permission, 'reserved namespace');
  }

  // agentConfig keeps local bookkeeping at the existing project path and remote
  // bookkeeping under global scope with `remote-` prefixed keys; only its owning
  // plugin's agent-config permission authorizes these KV operations.
  const agentConfig = req.pluginId.startsWith('_agentconfig');
  const validAgentConfigScope =
    req.scope === 'project'
    || (req.scope === 'global' && (operation === 'list' || (typeof req.key === 'string' && req.key.startsWith('remote-'))));
  if (agentConfig && (permission !== 'storage' || !validAgentConfigScope || !req.pluginId.startsWith('_agentconfig:'))) {
    return refuse(permission, 'reserved namespace');
  }
  const pluginId = agentConfig ? req.pluginId.slice('_agentconfig:'.length) : req.pluginId;
  const required: PluginPermission = agentConfig ? 'agent-config' : permission;
  // When isolated runtime mode is enabled (#4939 step 5), legacy caller-supplied
  // pluginId channels remain available for built-ins and `_system` host config
  // only; community/marketplace plugins must use their authenticated broker port.
  // When the gate is off (production default), legacy behavior is unchanged.
  if (isPluginIsolatedRuntimeEnabled() && !pluginManifestRegistry.isBuiltinPluginId(pluginId)) {
    return refuse(required, 'isolated plugin must use broker');
  }
  const manifest = pluginManifestRegistry.getManifest(pluginId);
  if (manifest?.permissions?.includes(required)) return;
  return refuse(required, manifest ? 'permission denied' : 'unregistered or disabled');
}

export function registerPluginHandlers(): void {
  // Community discovery is asynchronous; data calls must wait for its trusted
  // manifests rather than intermittently refusing plugins during startup.
  const manifestsReady = pluginManifestRegistry.initializeTrustedManifests();

  // ── Discovery ────────────────────────────────────────────────────────
  handleNoArgs(IPC.PLUGIN.DISCOVER_COMMUNITY, async () => pluginDiscovery.discoverCommunityPlugins({ failOnUnreadable: true }));

  // ── KV Storage ───────────────────────────────────────────────────────
  handle(IPC.PLUGIN.STORAGE_READ, [storageKeyArg<PluginStorageReadRequest>()], async (req) => {
    await manifestsReady;
    assertPluginDataAccess(req, 'storage', 'read');
    return pluginStorage.readKey(req);
  });

  handle(IPC.PLUGIN.STORAGE_WRITE, [storageKeyArg<PluginStorageWriteRequest>()], async (req) => {
    await manifestsReady;
    assertPluginDataAccess(req, 'storage', 'write');
    await pluginStorage.writeKey(req);
    if (req.pluginId === '_system' && req.scope === 'global') {
      if (req.key === 'external-plugins-enabled' && req.value === false) {
        pluginBroker.onExternalPluginsDisabled();
        shutdownPluginIsolatedRuntime('external_disabled');
      } else if (req.key === 'app-enabled' && Array.isArray(req.value)) {
        const enabledSet = new Set(req.value.filter((v): v is string => typeof v === 'string'));
        for (const activeId of pluginBroker.getActivePluginIds()) {
          if (!enabledSet.has(activeId)) {
            pluginBroker.onPluginDisabled(activeId);
            deactivateIsolatedPluginByPluginId(activeId, 'disabled');
          }
        }
      } else if (req.key.startsWith('project-enabled-') && Array.isArray(req.value)) {
        const projectId = req.key.slice('project-enabled-'.length);
        const enabledSet = new Set(req.value.filter((v): v is string => typeof v === 'string'));
        for (const activeId of pluginBroker.getActivePluginIds(projectId)) {
          if (!enabledSet.has(activeId)) {
            pluginBroker.onPluginDisabled(activeId, projectId);
            deactivateIsolatedPluginByPluginId(activeId, 'disabled', projectId);
          }
        }
      }
    }
  });

  handle(IPC.PLUGIN.STORAGE_DELETE, [storageKeyArg<PluginStorageDeleteRequest>()], async (req) => {
    await manifestsReady;
    assertPluginDataAccess(req, 'storage', 'delete');
    await pluginStorage.deleteKey(req);
  });

  handle(IPC.PLUGIN.STORAGE_LIST, [objectArg<PluginStorageListRequest>({
    validate: (req, argName) => {
      stringArg()(req.pluginId, `${argName}.pluginId`);
      pluginScopeArg(req.scope, `${argName}.scope`);
      optional(stringArg())(req.projectPath, `${argName}.projectPath`);
    },
  })], async (req) => {
    await manifestsReady;
    assertPluginDataAccess(req, 'storage', 'list');
    return pluginStorage.listKeys(req);
  });

  handle(IPC.PLUGIN.STARTUP_MARKER_WRITE, [arrayArg(stringArg())], (enabledPlugins) => {
    safeMode.writeMarker(enabledPlugins);
  });

  handleNoArgs(IPC.PLUGIN.STARTUP_MARKER_CLEAR, () => {
    safeMode.clearMarker();
  });

  handleNoArgs(IPC.PLUGIN.SAFE_MODE_ACTIVE, () => safeMode.isSafeModeActive());

  // ── Misc ─────────────────────────────────────────────────────────────
  handle(IPC.PLUGIN.MKDIR, [stringArg(), stringArg(), stringArg(), stringArg({ optional: true })], async (pluginId, scope, relativePath, projectPath) => {
    await manifestsReady;
    assertPluginDataAccess({ pluginId, scope: pluginScopeArg(scope, 'arg2') }, 'files', 'mkdir');
    await pluginStorage.mkdirPlugin(pluginId, scope as 'project' | 'global', relativePath, projectPath);
  });

  handle(IPC.PLUGIN.UNINSTALL, [stringArg()], async (pluginId) => {
    await pluginDiscovery.uninstallPlugin(pluginId);
    pluginManifestRegistry.unregisterManifest(pluginId);
    pluginBroker.onPluginUninstalled(pluginId);
    deactivateIsolatedPluginByPluginId(pluginId, 'uninstalled');
  });

  handle(IPC.PLUGIN.LIST_PROJECT_INJECTIONS,
    [stringArg(), stringArg()],
    async (pluginId, projectPath) => pluginDiscovery.listProjectPluginInjections(pluginId, projectPath));

  handle(IPC.PLUGIN.CLEANUP_PROJECT_INJECTIONS, [stringArg(), stringArg()], async (pluginId, projectPath) => {
    await pluginDiscovery.cleanupProjectPluginInjections(pluginId, projectPath);
  });

  handle(IPC.PLUGIN.LIST_ORPHANED_PLUGIN_IDS,
    [stringArg(), arrayArg(stringArg())],
    async (projectPath, knownPluginIds) => pluginDiscovery.listOrphanedPluginIds(projectPath, knownPluginIds));

  // ── Module source loader (dev mode) ──────────────────────────────────
  // In dev mode the renderer can't import() file:// URLs cross-origin.
  // This handler reads plugin source files so the renderer can import via blob URL.
  handle(IPC.PLUGIN.LOAD_MODULE_SOURCE, [stringArg()], async (filePath) => {
    const pluginsDir = path.join(app.getPath('home'), '.clubhouse', 'plugins');
    const realPath = await realPathWithinRoot(filePath, pluginsDir, (p) => fsp.realpath(p));
    if (realPath === null) {
      throw new Error(`Access denied: path "${filePath}" is outside the plugins directory`);
    }
    return fsp.readFile(realPath, 'utf-8');
  });

  // ── Manifest Registry ─────────────────────────────────────────────────
  // Re-read a plugin's manifest from disk and register it as trusted.
  // The main process is the sole authority for plugin security policy —
  // no manifest payload is accepted from the renderer.
  handle(IPC.PLUGIN.REFRESH_MANIFEST_FROM_DISK, [stringArg()], async (pluginId) => {
    await manifestsReady;
    await pluginManifestRegistry.refreshManifest(pluginId);
    return pluginManifestRegistry.getManifest(pluginId) ?? null;
  });

  // ── PluginBroker host-only forward reply channel (#4939 step 3) ──────
  // Dormant while `pluginBroker` is disabled by default; strictly guarded by
  // `withHostValidatedArgs` so subframe/guest senders are always refused.
  ipcMain.handle(IPC.PLUGIN.BROKER_HOST_REPLY, createBrokerHostReplyHandler(pluginBroker));

  // ── Isolated plugin runtime lifecycle channels (#4939 step 4, dormant) ──
  handleWithEvent(IPC.PLUGIN.ISOLATED_ACTIVATE, [objectArg<IsolatedPluginActivateRequest>({
    validate: (req, argName) => {
      stringArg()(req.pluginId, `${argName}.pluginId`);
      optional(stringArg())(req.projectId, `${argName}.projectId`);
      optional(stringArg())(req.projectPath, `${argName}.projectPath`);
      optional(numberArg())(req.version, `${argName}.version`);
    },
  })], async (event, req) => {
    await manifestsReady;
    return activateIsolatedPlugin(event.sender, req, pluginBroker);
  });

  handle(IPC.PLUGIN.ISOLATED_DEACTIVATE, [objectArg<IsolatedPluginDeactivateRequest>({
    validate: (req, argName) => {
      stringArg()(req.activationId, `${argName}.activationId`);
      optional(stringArg())(req.pluginId, `${argName}.pluginId`);
      if (req.pluginId !== undefined && !isValidPluginId(req.pluginId)) {
        throw new Error(`${argName}.pluginId must be a valid plugin ID`);
      }
    },
  })], (req) => {
    if (!isPluginIsolatedRuntimeEnabled()) return false;
    return deactivateIsolatedPlugin(req.activationId, 'manual');
  });

  handle(IPC.PLUGIN.SET_PENDING_APPROVAL, [stringArg(), booleanArg()], (pluginId, pending) => {
    if (!isValidPluginId(pluginId)) {
      throw new Error('arg1 must be a valid plugin ID');
    }
    if (!isPluginIsolatedRuntimeEnabled()) return 0;
    const revoked = pluginBroker.setPluginPendingApproval(pluginId, pending);
    if (pending) {
      deactivateIsolatedPluginByPluginId(pluginId, 'pending_approval');
    }
    return revoked;
  });
}

/**
 * Construct the host-sender-guarded IPC handler for `IPC.PLUGIN.BROKER_HOST_REPLY`.
 * Exported so integration tests can exercise the real IPC guard against a test
 * `PluginBroker` instance without enabling the dormant production singleton.
 */
export function createBrokerHostReplyHandler(
  broker: Pick<PluginBroker, 'handleHostForwardReply'> = pluginBroker,
) {
  return withHostValidatedArgs([objectArg<PluginBrokerHostForwardReply>({
    validate: (reply, argName) => {
      if (reply.v !== PLUGIN_BROKER_PROTOCOL_VERSION) {
        throw new Error(`${argName}.v must be ${PLUGIN_BROKER_PROTOCOL_VERSION}`);
      }
      stringArg({ maxLength: PLUGIN_BROKER_LIMITS.MAX_REQUEST_ID_LENGTH })(reply.requestId, `${argName}.requestId`);
      booleanArg()(reply.ok, `${argName}.ok`);
      if (!reply.ok) {
        objectArg<{ code: string; message: string }>({
          validate: (err, errName) => {
            stringArg()(err.code, `${errName}.code`);
            stringArg({ minLength: 0 })(err.message, `${errName}.message`);
          },
        })(reply.error, `${argName}.error`);
      }
    },
  })], (event, reply) => {
    return broker.handleHostForwardReply(event.sender.id, reply);
  }, IPC.PLUGIN.BROKER_HOST_REPLY);
}
