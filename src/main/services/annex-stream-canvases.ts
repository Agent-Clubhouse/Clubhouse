/**
 * Canvases of a paired computer that were too large to come with its snapshot or
 * in one frame. They are fetched one project at a time, and changes that arrive
 * meanwhile go on top of what comes back.
 */
import type { SatelliteSnapshot } from './annex-client';
import { logFailure } from './log-failure';
import { canvasesAfterChange, type CanvasChange } from '../../shared/canvas-change';

/** A `canvas:state` event. */
export interface CanvasStateEvent {
  projectId?: string | null;
  scope?: string;
  /** The change was too large for a frame, so this only says what changed. */
  stateOmitted?: { version: number; bytes: number };
  state?: CanvasChange;
}
interface CanvasStateRecord { canvases: Array<{ id: string }>; activeCanvasId: string; wireDefinitions?: unknown[]; zoneWireDefinitions?: unknown[] }

/** The computer whose canvases these are, over one connection to it. */
export interface CanvasHost {
  snapshot: SatelliteSnapshot | null;
  /** Whether that connection is still the one in use. */
  current(): boolean;
  /** One project's canvases, or without a project the app's. Empty if it has none. */
  fetch(projectId?: string): Promise<unknown>;
  /** The snapshot has more canvases now: tell the windows. */
  show(): void;
}

/** One canvas change too large to send: a fetch running, and what's come since. */
interface Refetch { changes: CanvasStateEvent[]; again: boolean; superseded: boolean }

/** What to fetch again for a change: a project, or '' for the app's canvases. */
const canvasKey = ({ projectId, scope }: CanvasStateEvent): string => (scope === 'global' ? '' : projectId ?? '');

export class StreamCanvases {
  /** The first fetch has started. Later changes come as `canvas:state`. */
  private started = false;
  /** The projects asked for, once the first fetch is done. */
  private asked: Set<string> | null = null;
  /** Changes that arrive while a fetch of left-out canvases is running. */
  private during: CanvasStateEvent[] | null = null;
  private readonly refetches = new Map<string, Refetch>();

  constructor(private readonly host: CanvasHost) {}

  /** A snapshot came with every canvas, from after any fetch still running began. */
  complete(): void {
    for (const refetch of this.refetches.values()) refetch.superseded = true;
  }

  /** One canvas changed. False if the change itself was too large to send: it's fetched, and shown then. */
  changed(event: CanvasStateEvent): boolean {
    // Kept too: a snapshot that leaves canvases out is refilled from here, and would otherwise put old ones back.
    this.during?.push(event);
    this.refetches.get(canvasKey(event))?.changes.push(event);
    if (event.stateOmitted) {
      void this.refetch(event);
      return false;
    }
    if (this.host.snapshot) this.host.snapshot = withCanvasEvent(this.host.snapshot, event);
    return true;
  }

  /**
   * Fetch the canvases a snapshot left out for size, once per connection, one
   * project at a time, then send them on as a snapshot the renderer already reads.
   */
  async fetchLeftOut(): Promise<void> {
    if (this.started) {
      void this.fetchNewProjects();
      return;
    }
    this.started = true;
    const changes: CanvasStateEvent[] = [];
    this.during = changes;
    const canvasState: Record<string, unknown> = {};
    let appCanvasState: unknown = null;
    const projects = (this.host.snapshot?.projects ?? []) as Array<{ id: string }>;
    try {
      for (const project of projects) {
        const state = await this.host.fetch(project.id);
        if (state) canvasState[project.id] = state;
      }
      appCanvasState = await this.host.fetch();
    } catch (err) {
      // telemetry-exempt: logged with logFailure; the fetch is tried again on the next snapshot.
      // Try again on the next snapshot that leaves them out. Until then it keeps what it has.
      this.started = false;
      this.during = null;
      logFailure('core:annex', 'Could not fetch canvases a satellite left out of its snapshot', err);
      return;
    }
    this.during = null;
    this.asked = new Set(projects.map((project) => project.id));
    if (!this.stillLeftOut()) return;
    this.add({ canvasState, ...(appCanvasState ? { appCanvasState } : {}) }, changes);
    void this.fetchNewProjects();
  }

  /**
   * Canvases for projects that appeared since the first fetch and aren't known.
   * Each is asked for once, one at a time, however many snapshots name it. One that
   * fails waits for the next snapshot that leaves canvases out, as a first fetch does.
   */
  private async fetchNewProjects(): Promise<void> {
    const { asked, host } = this;
    if (!asked || this.during) return;
    const changes: CanvasStateEvent[] = [];
    this.during = changes;
    try {
      while (this.stillLeftOut()) {
        const projects = host.snapshot!.projects as Array<{ id: string }>;
        const projectId = projects.find((project) => !asked.has(project.id))?.id;
        if (!projectId) return;
        asked.add(projectId);
        if (host.snapshot!.canvasState?.[projectId]) continue;
        changes.length = 0;
        let state: unknown;
        try {
          state = await host.fetch(projectId);
        } catch (err) {
          // telemetry-exempt: logged with logFailure; the project is asked again later.
          asked.delete(projectId);
          logFailure('core:annex', 'Could not fetch canvases for a new project on a satellite', err);
          return;
        }
        if (!state || !this.stillLeftOut()) continue;
        this.add({ canvasState: { ...host.snapshot!.canvasState, [projectId]: state } }, changes.filter((change) => change.projectId === projectId));
      }
    } finally {
      this.during = null;
    }
  }

  /**
   * Fetch one project's canvases, or the app's, after a marker said they changed. One at
   * a time for each: a marker during a fetch means one more after it. Changes meanwhile go
   * on top, and a failure keeps what's known until the next marker.
   */
  private async refetch(marker: CanvasStateEvent): Promise<void> {
    const key = canvasKey(marker);
    if (!key && marker.scope !== 'global') return;
    const running = this.refetches.get(key);
    if (running) {
      running.again = true;
      return;
    }
    const refetch: Refetch = { changes: [], again: false, superseded: false };
    this.refetches.set(key, refetch);
    let state: unknown;
    try {
      state = await this.host.fetch(key || undefined);
    } catch (err) {
      // telemetry-exempt: logged with logFailure; the canvas keeps what it has.
      logFailure('core:annex', 'Could not fetch a canvas too large for a frame', err);
      return;
    } finally {
      this.refetches.delete(key);
    }
    const { host } = this;
    if (!host.current()) return;
    if (host.snapshot && !refetch.superseded && state) {
      this.add(key ? { canvasState: { ...host.snapshot.canvasState, [key]: state } } : { appCanvasState: state }, refetch.changes, false);
    }
    if (refetch.again && host.current()) void this.refetch(marker);
  }

  /** Puts fetched canvases on the snapshot, then the changes that arrived meanwhile. */
  private add(fetched: Partial<SatelliteSnapshot>, changes: CanvasStateEvent[], refetchMarked = true): void {
    this.host.snapshot = changes.reduce(withCanvasEvent, { ...this.host.snapshot, ...fetched } as SatelliteSnapshot);
    this.host.show();
    // A marker while this ran: what came back may be from before that change.
    if (refetchMarked) for (const change of changes) if (change.stateOmitted) void this.refetch(change);
  }

  /** Only onto a snapshot still missing them: a full one that arrived meanwhile is newer. */
  private stillLeftOut(): boolean {
    return this.host.current() && !!this.host.snapshot?.snapshotTruncated?.omitted?.includes('canvasState');
  }
}

/**
 * One canvas's change on top of everything known, as the renderer merges it, without
 * its id namespacing. With nothing known it's left out: it holds one canvas of perhaps
 * several, so it can't stand for the whole set, and absent keeps what a renderer has.
 */
function mergeCanvasEvent(known: CanvasStateRecord | null | undefined, cs: CanvasChange): CanvasStateRecord | null | undefined {
  if (!known) return known;
  return {
    ...known,
    canvases: canvasesAfterChange(known.canvases, cs),
    activeCanvasId: cs.activeCanvasId ?? known.activeCanvasId,
    ...(cs.wireDefinitions && { wireDefinitions: cs.wireDefinitions }),
    ...(cs.zoneWireDefinitions && { zoneWireDefinitions: cs.zoneWireDefinitions }),
  };
}

function withCanvasEvent(snapshot: SatelliteSnapshot, { projectId, scope, state }: CanvasStateEvent): SatelliteSnapshot {
  if (!state) return snapshot;
  if (scope === 'global') return { ...snapshot, appCanvasState: mergeCanvasEvent(snapshot.appCanvasState as CanvasStateRecord | null | undefined, state) };
  if (!projectId) return snapshot;
  const merged = mergeCanvasEvent(snapshot.canvasState?.[projectId] as CanvasStateRecord | undefined, state);
  return merged ? { ...snapshot, canvasState: { ...snapshot.canvasState, [projectId]: merged } } : snapshot;
}
