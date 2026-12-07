/**
 * Permission-filtered read-models for isolated community plugins (#4939 step 6).
 *
 * The host builds each frame's snapshot from the same in-process API code the
 * legacy path uses, so values match exactly, then drops every field whose
 * permission the plugin's manifest lacks. A diff publisher pushes only the
 * fields that changed into each active frame (`clubhouse-isolated:snapshot-update`),
 * plus the host theme's CSS variables (`clubhouse-isolated:theme-vars`).
 *
 * Permission rule (same as `PluginBroker`): a field gated on permission `p`
 * needs `p` and every ancestor of `p`. A parent never satisfies a child.
 */
import {
  getRequiredParentPermissions,
  type PluginContext,
  type PluginManifest,
  type PluginPermission,
} from '../../../shared/plugin-types';
import type { IsolatedPluginReadModelSnapshot } from '../../../shared/plugin-isolation-runtime-types';
import { createAgentsAPI } from '../plugin-api-agents';
import { createProjectsAPI } from '../plugin-api-project';
import { buildThemeInfo } from '../plugin-api-theme';
import { pluginHotkeyRegistry } from '../plugin-hotkeys';
import { usePluginStore } from '../plugin-store';
import { onChatStatusChange } from '../../features/agents/agent-status-store';
import { useAgentStore } from '../../stores/agentStore';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import { useProjectStore } from '../../stores/projectStore';
import { useQuickAgentStore } from '../../stores/quickAgentStore';
import { useRemoteProjectStore } from '../../stores/remoteProjectStore';
import { useThemeStore } from '../../stores/themeStore';
import { themeToStyleVars } from '../../themes/apply-theme';
import { rendererLog } from '../renderer-logger';
import type { ActiveIsolatedFrameInfo, PluginFrameHostManager } from './frame-host';

/** Host-state snapshot fields this step publishes (the rest are set at bootstrap). */
export type HostReadModelField =
  | 'title'
  | 'projects'
  | 'activeProject'
  | 'agents'
  | 'completedAgents'
  | 'detailedStatuses'
  | 'orchestrators'
  | 'commandBindings'
  | 'theme';

/** Permission each field needs; `null` means always available (as in-process). */
export const READ_MODEL_FIELD_PERMISSIONS: Readonly<Record<HostReadModelField, PluginPermission | null>> = {
  title: null,
  projects: 'projects',
  activeProject: 'projects',
  agents: 'agents',
  completedAgents: 'agents',
  detailedStatuses: 'agents',
  orchestrators: 'agents',
  commandBindings: 'commands',
  theme: 'theme',
};

const FIELDS = Object.keys(READ_MODEL_FIELD_PERMISSIONS) as HostReadModelField[];

/** Delay before pushing read-model diffs, so bursts of host updates coalesce. */
export const READ_MODEL_PUSH_DELAY_MS = 50;

/** Hierarchy-aware permission check: needs `perm` and every ancestor; a parent never grants a child. */
export function manifestGrants(manifest: Pick<PluginManifest, 'permissions'> | undefined, perm: PluginPermission): boolean {
  const perms = manifest?.permissions;
  if (!Array.isArray(perms)) return false;
  const granted = new Set<PluginPermission>(perms);
  if (!granted.has(perm)) return false;
  return getRequiredParentPermissions(perm).every((parent) => granted.has(parent));
}

/** Drop every field the manifest's permissions do not cover. */
export function filterReadModelByPermission(
  manifest: Pick<PluginManifest, 'permissions'> | undefined,
  full: Partial<IsolatedPluginReadModelSnapshot>,
): Partial<IsolatedPluginReadModelSnapshot> {
  const out: Record<string, unknown> = {};
  for (const field of FIELDS) {
    if (!(field in full)) continue;
    const perm = READ_MODEL_FIELD_PERMISSIONS[field];
    if (perm !== null && !manifestGrants(manifest, perm)) continue;
    out[field] = (full as Record<string, unknown>)[field];
  }
  return out as Partial<IsolatedPluginReadModelSnapshot>;
}

/**
 * Same scope rule as `createPluginAPI` / the in-frame proxy: `api.projects`
 * exists for app and dual plugins, and for project plugins from API 0.8.
 */
export function projectsApiAvailable(manifest: Pick<PluginManifest, 'scope' | 'engine'>): boolean {
  const apiVersion = manifest.engine?.api ?? 0;
  return manifest.scope === 'app' || manifest.scope === 'dual' || (manifest.scope === 'project' && apiVersion >= 0.8);
}

/** Same default as `createWindowAPI`: tab title/label, then rail title/label, then the plugin name. */
function manifestDefaultTitle(manifest: PluginManifest): string {
  const tab = manifest.contributes?.tab;
  const rail = manifest.contributes?.railItem;
  return tab?.title || tab?.label || rail?.title || rail?.label || manifest.name;
}

export interface ReadModelTarget {
  readonly pluginId: string;
  readonly projectId?: string;
  readonly projectPath?: string;
  readonly manifest: PluginManifest;
}

/**
 * Build the permission-filtered host snapshot for one frame. Only computes a
 * field when the plugin may see it, so a denied store is never read.
 */
export function buildIsolatedReadModel(target: ReadModelTarget): Partial<IsolatedPluginReadModelSnapshot> {
  const { pluginId, projectId, projectPath, manifest } = target;
  const can = (field: HostReadModelField): boolean => {
    const perm = READ_MODEL_FIELD_PERMISSIONS[field];
    return perm === null || manifestGrants(manifest, perm);
  };
  const full: Record<string, unknown> = {};

  full.title = usePluginStore.getState().pluginTitles[pluginId] ?? manifestDefaultTitle(manifest);

  if (can('projects') && can('activeProject') && projectsApiAvailable(manifest)) {
    const projects = createProjectsAPI();
    full.projects = projects.list();
    full.activeProject = projects.getActive();
  }

  if (can('agents')) {
    const ctx: PluginContext = {
      pluginId,
      pluginPath: '',
      scope: manifest.scope,
      ...(projectId !== undefined ? { projectId } : {}),
      ...(projectPath !== undefined ? { projectPath } : {}),
      subscriptions: [],
      settings: {},
    };
    const agentsApi = createAgentsAPI(ctx, manifest);
    const agents = agentsApi.list();
    full.agents = agents;
    // Every project's records, so `listCompleted(projectId)` matches in-process for app plugins.
    const completedByProject = useQuickAgentStore.getState().completedAgents;
    full.completedAgents = Object.keys(completedByProject).flatMap((pid) => agentsApi.listCompleted(pid));
    const statuses: Record<string, ReturnType<typeof agentsApi.getDetailedStatus>> = {};
    for (const agent of agents) statuses[agent.id] = agentsApi.getDetailedStatus(agent.id);
    full.detailedStatuses = statuses;
    full.orchestrators = agentsApi.listOrchestrators();
  }

  if (can('commandBindings')) {
    const bindings: Record<string, string | null> = {};
    for (const shortcut of pluginHotkeyRegistry.getByPlugin(pluginId)) {
      bindings[shortcut.commandId] = shortcut.currentBinding || null;
    }
    full.commandBindings = bindings;
  }

  if (can('theme')) {
    full.theme = buildThemeInfo();
  }

  // Filter once more so the result can never carry a field the manifest lacks.
  return filterReadModelByPermission(manifest, full as Partial<IsolatedPluginReadModelSnapshot>);
}

/** The host theme's CSS custom properties, as applied to the app root. */
export function buildThemeCssVars(): Record<string, string> {
  return themeToStyleVars(useThemeStore.getState().theme);
}

type FrameHostLike = Pick<
  PluginFrameHostManager,
  'listActiveFrames' | 'postToFrame' | 'addLifecycleListener'
>;

export interface ReadModelPublisherDeps {
  readonly frameHost: FrameHostLike;
  readonly build?: (target: ReadModelTarget) => Partial<IsolatedPluginReadModelSnapshot>;
  readonly buildThemeVars?: () => Record<string, string>;
  /** Subscribe to every host store the read-model reads; returns an unsubscribe. */
  readonly subscribeHostState?: (onChange: () => void) => () => void;
  readonly schedule?: (fn: () => void) => void;
}

function defaultSubscribeHostState(onChange: () => void): () => void {
  const unsubs = [
    useAgentStore.subscribe(onChange),
    useRemoteProjectStore.subscribe(onChange),
    useQuickAgentStore.subscribe(onChange),
    useOrchestratorStore.subscribe(onChange),
    useProjectStore.subscribe(onChange),
    useThemeStore.subscribe(onChange),
    usePluginStore.subscribe(onChange),
    onChatStatusChange(onChange),
  ];
  const hotkeys = pluginHotkeyRegistry.onChange(onChange);
  return () => {
    for (const u of unsubs) u();
    hotkeys.dispose();
  };
}

/**
 * Push permission-filtered read-model diffs and theme CSS variables into every
 * active isolated frame. Host-store changes are coalesced into one pass.
 */
export class IsolatedReadModelPublisher {
  private readonly deps: Required<Omit<ReadModelPublisherDeps, 'frameHost'>> & { frameHost: FrameHostLike };
  /** Last JSON sent per frame (context key), per field, tagged with the activation it was sent to. */
  private readonly lastSent = new Map<string, { activationId: string; fields: Map<string, string> }>();
  private readonly lastThemeVars = new Map<string, { activationId: string; json: string }>();
  private scheduled = false;
  private unsubscribeHost: (() => void) | null = null;
  private unsubscribeLifecycle: (() => void) | null = null;

  constructor(deps: ReadModelPublisherDeps) {
    this.deps = {
      frameHost: deps.frameHost,
      build: deps.build ?? buildIsolatedReadModel,
      buildThemeVars: deps.buildThemeVars ?? buildThemeCssVars,
      subscribeHostState: deps.subscribeHostState ?? defaultSubscribeHostState,
      // Coalesce bursts of store updates (agent status churn) into one pass.
      schedule: deps.schedule ?? ((fn) => { setTimeout(fn, READ_MODEL_PUSH_DELAY_MS); }),
    };
  }

  start(): void {
    if (this.unsubscribeHost) return;
    this.unsubscribeHost = this.deps.subscribeHostState(() => this.requestFlush());
    this.unsubscribeLifecycle = this.deps.frameHost.addLifecycleListener({
      onFrameActivated: (info) => {
        // The bootstrap snapshot (see `bootstrapSnapshot`) is the baseline; push
        // theme variables and anything that changed while `activate()` ran.
        this.pushThemeVars(info, true);
        this.requestFlush();
      },
      onFrameRemoved: (info) => {
        // A stale activation's removal must not drop the baseline of a newer one.
        if (this.lastSent.get(info.contextKey)?.activationId === info.activationId) {
          this.lastSent.delete(info.contextKey);
        }
        if (this.lastThemeVars.get(info.contextKey)?.activationId === info.activationId) {
          this.lastThemeVars.delete(info.contextKey);
        }
      },
    });
  }

  stop(): void {
    this.unsubscribeHost?.();
    this.unsubscribeHost = null;
    this.unsubscribeLifecycle?.();
    this.unsubscribeLifecycle = null;
    this.lastSent.clear();
    this.lastThemeVars.clear();
  }

  requestFlush(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    this.deps.schedule(() => {
      this.scheduled = false;
      this.flush();
    });
  }

  /** Push changed fields (and changed theme vars) to every active frame now. */
  flush(): void {
    for (const frame of this.deps.frameHost.listActiveFrames()) {
      try {
        this.pushDiff(frame);
        this.pushThemeVars(frame, false);
      } catch (err) {
        rendererLog('core:plugins', 'warn', 'Failed to publish isolated plugin read-model', {
          meta: { pluginId: frame.pluginId, error: err instanceof Error ? err.message : String(err) },
        });
      }
    }
  }

  /**
   * Build the read-model for a frame's bootstrap message and record it as the
   * baseline, so later pushes carry only what changed.
   */
  bootstrapSnapshot(
    target: ReadModelTarget & { readonly contextKey: string; readonly activationId: string },
  ): Partial<IsolatedPluginReadModelSnapshot> {
    const snapshot = this.deps.build(target);
    const fields = new Map<string, string>();
    for (const [field, value] of Object.entries(snapshot)) fields.set(field, JSON.stringify(value) ?? 'undefined');
    this.lastSent.set(target.contextKey, { activationId: target.activationId, fields });
    return snapshot;
  }

  private pushDiff(frame: ActiveIsolatedFrameInfo): void {
    const snapshot = this.deps.build(frame);
    const prev = this.lastSent.get(frame.contextKey);
    const sent = prev && prev.activationId === frame.activationId ? prev.fields : new Map<string, string>();
    const patch: Record<string, unknown> = {};
    let changed = false;
    for (const [field, value] of Object.entries(snapshot)) {
      const json = JSON.stringify(value) ?? 'undefined';
      if (sent.get(field) === json) continue;
      patch[field] = value;
      sent.set(field, json);
      changed = true;
    }
    this.lastSent.set(frame.contextKey, { activationId: frame.activationId, fields: sent });
    if (!changed) return;
    this.deps.frameHost.postToFrame(frame.contextKey, {
      type: 'clubhouse-isolated:snapshot-update',
      snapshot: patch,
    });
  }

  private pushThemeVars(frame: ActiveIsolatedFrameInfo, force: boolean): void {
    const vars = this.deps.buildThemeVars();
    const json = JSON.stringify(vars);
    const prev = this.lastThemeVars.get(frame.contextKey);
    if (!force && prev && prev.activationId === frame.activationId && prev.json === json) return;
    this.lastThemeVars.set(frame.contextKey, { activationId: frame.activationId, json });
    this.deps.frameHost.postToFrame(frame.contextKey, {
      type: 'clubhouse-isolated:theme-vars',
      vars,
    });
  }
}
