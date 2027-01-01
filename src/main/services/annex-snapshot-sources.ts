/** What a snapshot reads from disk: projects, agents, icons, canvases and group projects. */
import { isDisposedAgent } from '../../shared/agent-helpers';
import { SNAPSHOT_ICONS_MAX_BYTES } from '../../shared/icon-limits';
import type { Project } from '../../shared/types';
import * as agentConfig from './agent-config';
import type { SnapshotIconStats } from './annex-frame-limits';
import { readLocalQuickProjects } from './annex-quick-agents';
import { catalogOrchestration, type DurableConfigs } from './annex-snapshot-fields';
import { groupProjectHost } from './group-project-host';
import { groupProjectRegistry } from './group-project-registry';
import { ICON_TEMPORARILY_UNAVAILABLE, type IconImage, readIconImage } from './icon-images';
import { logFailure } from './log-failure';
import { appLog } from './log-service';
import { dispatcherRecord } from './mobile-dispatcher';
import { readKey as readPluginStorageKey } from './plugin-storage';
import { hydrateProjectLinks } from './project-links-store';
import { cachedRepoKeys } from './project-repo-keys';
import * as projectStore from './project-store';

/** An icon as a phone that fetches them sees it: what to ask for and what will come. */
type IconRef = Pick<IconImage, 'version' | 'type' | 'bytes' | 'width' | 'height'>;

export interface IconRefs {
  agents: Record<string, IconRef>;
  projects: Record<string, IconRef>;
}

let lastIconBudgetWarning = '';
export function resetIconBudgetWarning(): void { lastIconBudgetWarning = ''; }

/**
 * The snapshot's icons, as thumbnails, up to SNAPSHOT_ICONS_MAX_BYTES. Past that
 * an icon is left out and a phone uses the icon routes or initials. The Dispatcher
 * comes first, then projects, then agents, in a set order, so the same icons stay
 * from one snapshot to the next.
 */
async function buildSnapshotIcons(
  projects: Project[],
  durablesByProject: Record<string, DurableConfigs>,
  noteUnknown: (unknown: boolean) => void,
  dispatcher?: DurableConfigs[number],
): Promise<{ projectIcons: Record<string, string>; agentIcons: Record<string, string>; stats: SnapshotIconStats; iconRefs?: IconRefs }> {
  const projectIcons: Record<string, string> = {};
  const agentIcons: Record<string, string> = {};
  const iconRefs: IconRefs = { agents: {}, projects: {} };
  const agentIcon = (d: DurableConfigs[number]) => ({ into: agentIcons, refs: iconRefs.agents, id: d.id, locate: () => agentConfig.agentIconFilePath(d.icon!) });
  const wanted = [
    ...(dispatcher?.icon ? [agentIcon(dispatcher)] : []),
    ...projects.filter((p) => p.icon).map((p) => ({ into: projectIcons, refs: iconRefs.projects, id: p.id, locate: () => projectStore.iconFilePath(p.icon!) })),
    ...projects.flatMap((p) => durablesByProject[p.id] ?? []).filter((d) => d.icon).map(agentIcon),
  ];
  const images = await Promise.all(wanted.map(async ({ locate }) => {
    const filePath = await locate();
    return filePath ? readIconImage(filePath) : null;
  }));

  let includedBytes = 0;
  let leftOutCount = 0;
  let leftOutBytes = 0;
  images.forEach((image, i) => {
    if (!image || image === ICON_TEMPORARILY_UNAVAILABLE) return;
    const { dataUrl, ...ref } = image;
    // A ref has no budget: it's a few fields, and the phone decides when to fetch.
    wanted[i].refs[wanted[i].id] = ref;
    if (includedBytes + dataUrl.length > SNAPSHOT_ICONS_MAX_BYTES) {
      leftOutCount++;
      leftOutBytes += dataUrl.length;
      return;
    }
    includedBytes += dataUrl.length;
    wanted[i].into[wanted[i].id] = dataUrl;
  });

  // Snapshots rebuild often: say it once, and again only when it changes.
  const warning = leftOutCount > 0 ? `${leftOutCount}:${leftOutBytes}:${includedBytes}` : '';
  if (warning && warning !== lastIconBudgetWarning) {
    appLog('core:annex', 'warn', 'Snapshot left out icons to stay within its budget', {
      meta: { leftOutCount, leftOutBytes, includedBytes, budgetBytes: SNAPSHOT_ICONS_MAX_BYTES },
    });
  }
  lastIconBudgetWarning = warning;
  const iconsUnknown = images.includes(ICON_TEMPORARILY_UNAVAILABLE);
  noteUnknown(iconsUnknown);
  return {
    projectIcons,
    agentIcons,
    // Present means complete, and no entry means removed. So with an icon whose answer isn't known, say nothing.
    ...(iconsUnknown ? {} : { iconRefs }),
    stats: { iconCount: Object.keys(projectIcons).length + Object.keys(agentIcons).length, iconBytes: includedBytes, iconsLeftOut: leftOutCount },
  };
}

type CanvasStateWire = { canvases: unknown[]; activeCanvasId: string; wireDefinitions?: unknown[]; zoneWireDefinitions?: unknown[] };

/** A project's canvases and wires, or the app's with no path. Null when there are none or they can't be read. */
export async function readCanvasState(projectPath?: string): Promise<CanvasStateWire | null> {
  const where = projectPath ? { scope: 'project-local' as const, projectPath } : { scope: 'global' as const };
  try {
    // Every snapshot asks, and canvases seldom change: the callers only send these, never edit them.
    const read = (key: string) => readPluginStorageKey({ pluginId: 'canvas', key, ...where }, { reuseUnchanged: true });
    const [canvases, activeId, wires = [], zoneWires = []] = await Promise.all([
      read('canvas-instances'),
      read('canvas-active-id'),
      // telemetry-exempt: plugin storage reports it. The canvases are still sent, without these.
      ...['canvas-wires', 'canvas-zone-wires'].map((key) => read(key).catch((): null => null)),
    ]);
    if (!canvases || !Array.isArray(canvases) || canvases.length === 0) return null;
    return {
      canvases,
      activeCanvasId: (activeId as string) || (canvases[0] as any)?.id || '',
      // Nothing saved means there are none, and that is said: absent would mean unknown.
      ...(Array.isArray(wires) && { wireDefinitions: wires }),
      ...(Array.isArray(zoneWires) && { zoneWireDefinitions: zoneWires }),
    };
  } catch {
    // telemetry-exempt: optional section: canvas data that can't be read is left out of the snapshot.
    return null;
  }
}

export type SnapshotSources = Awaited<ReturnType<typeof readSnapshotSourcesData>>;

interface SnapshotReadHooks {
  /** What the snapshot counts as knowing: the changes made before its reads began. */
  revision: number;
  /** A project's repo key was worked out after this read answered without it. */
  repoKeysChanged: () => void;
  /** Whether an icon couldn't be read for now, so a later snapshot should try again. */
  iconsUnknown: (unknown: boolean) => void;
}

/** Everything that needs awaiting. Live state comes after, in assembleSnapshot. */
export async function readSnapshotSourcesData({ revision, repoKeysChanged, iconsUnknown }: SnapshotReadHooks) {
  // Sample before list(), which may recover a corrupt primary from a backup.
  const localRead = readLocalQuickProjects();
  const localQuickProjects = localRead ? await localRead : [];
  const projects = await projectStore.list();
  try { await hydrateProjectLinks(); }
  catch (error) { // telemetry-exempt: optional link state must not prevent the phone catalog from loading
    logFailure('core:annex', 'Project links could not be hydrated for a snapshot', error);
  }
  const durablesByProject: Record<string, DurableConfigs> = {};
  const policiesByProject: Record<string, Awaited<ReturnType<typeof catalogOrchestration>>> = {};

  // Fetch agents per project in parallel
  await Promise.all(projects.map(async (proj) => {
    const durables = visibleDurables(await agentConfig.listDurable(proj.path));
    durablesByProject[proj.id] = durables;
    policiesByProject[proj.id] = await catalogOrchestration(proj.path, durables);
  }));

  const iconSet = await buildSnapshotIcons(projects, durablesByProject, iconsUnknown, dispatcherRecord() ?? undefined);
  // Each project's git remote as a key, so another machine can suggest linking the same project (#3066).
  // Never wait on git. Changed keys request a later snapshot through the coalesced refresh path.
  const repoKeys = cachedRepoKeys(projects, Date.now(), repoKeysChanged);

  // Read per-project canvas state in parallel (including wires)
  const canvasState: Record<string, CanvasStateWire> = {};
  await Promise.all(projects.map(async (proj) => {
    const state = await readCanvasState(proj.path);
    if (state) canvasState[proj.id] = state;
  }));

  // Read app-level (global scope) canvas state (including wires)
  const appCanvasState = await readCanvasState();

  // Read group project data
  const groupProjects = await groupProjectRegistry.list();
  let groupProjectActions: import('../../shared/actions/view').RemoteGroupAction[] = [];
  const networkGroups = groupProjects.filter((gp) => gp.scope?.reach === 'network' && groupProjectHost.isThisMachine(gp.host));
  if (networkGroups.length) {
    const actionService = await import('./actions');
    if (actionService.actionsReady()) {
      const { groupActionSummaries } = await import('./actions/group-snapshot');
      groupProjectActions = groupActionSummaries(networkGroups, actionService.listActions(), (gp) => groupProjectHost.isThisMachine(gp.host));
    }
  }
  const bulletinDigests: Record<string, unknown[]> = {};
  await Promise.all(groupProjects.map(async (gp) => {
    try {
      bulletinDigests[gp.id] = await groupProjectHost.readDigest(gp.id);
    } catch {
      // telemetry-exempt: optional section: a bulletin digest that can't be read is left out of the snapshot.
    }
  }));

  return { projects, localQuickProjects, durablesByProject, policiesByProject, iconSet, canvasState, appCanvasState, groupProjects, groupProjectActions, bulletinDigests, repoKeys, revision };
}

/** Agents of a project as already loaded, without its hidden ones. Undefined when they aren't loaded. */
export function loadedDurables(projectPath: string): DurableConfigs | undefined {
  const cached = agentConfig.peekCachedDurableConfigs(projectPath);
  return cached.state === 'loaded' ? visibleDurables(cached.agents) : undefined;
}

/** Disposed helpers (#2224) and controller helpers (#4749) are never exposed in regular Annex project lists. */
export function visibleDurables(agents: readonly DurableConfigs[number][]): DurableConfigs {
  return agents.filter((d) => !isDisposedAgent(d) && !d.controllerHelper);
}
