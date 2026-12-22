/**
 * A connected computer's canvases, as this desktop keeps them.
 *
 * They arrive with that computer's own agent, project and group ids. Here those need the ids this
 * desktop gives its agents and projects, or cards and wires can't find what they point to. A snapshot
 * and a live change go through the same rewriting.
 */
import { canvasesAfterChange, type CanvasChange } from '../../shared/canvas-change';

export interface RemoteCanvasState {
  canvases: unknown[];
  activeCanvasId: string;
  wireDefinitions?: unknown[];
  zoneWireDefinitions?: unknown[];
}

type Fields = Record<string, unknown>;

/** `record` with the ids in `fields` rewritten. Empty ids and ids that are already rewritten stay. */
function withRemoteIds(satelliteId: string, record: Fields, fields: readonly string[]): Fields {
  const out = { ...record };
  for (const field of fields) {
    const id = out[field];
    if (typeof id === 'string' && id && !id.startsWith('remote||')) out[field] = `remote||${satelliteId}||${id}`;
  }
  return out;
}

function remoteView(satelliteId: string, view: Fields): Fields {
  const out = withRemoteIds(satelliteId, view, ['agentId', 'projectId']);
  if (out.metadata && typeof out.metadata === 'object') {
    out.metadata = withRemoteIds(satelliteId, out.metadata as Fields, ['agentId', 'projectId', 'groupProjectId']);
  }
  return out;
}

const remoteViews = (satelliteId: string, views: unknown[]) => (views as Fields[]).map((view) => remoteView(satelliteId, view));

/** Wires join agents. Zone wires start at a zone, whose id stays, and may end at an agent or a group. */
function remoteWires(satelliteId: string, { wireDefinitions, zoneWireDefinitions }: Pick<RemoteCanvasState, 'wireDefinitions' | 'zoneWireDefinitions'>) {
  const rewrite = (wires: unknown, idsOf: (wire: Fields) => readonly string[]) =>
    (Array.isArray(wires) ? wires.map((wire: Fields) => withRemoteIds(satelliteId, wire, idsOf({ ...wire }))) : undefined);
  return {
    wireDefinitions: rewrite(wireDefinitions, () => ['agentId', 'targetId']),
    zoneWireDefinitions: rewrite(zoneWireDefinitions, ({ targetType }) => (targetType === 'agent' || targetType === 'group-project' ? ['targetId'] : [])),
  };
}

/** The canvases a snapshot lists. */
export function remoteCanvasState(satelliteId: string, state: RemoteCanvasState): RemoteCanvasState {
  const { wireDefinitions, zoneWireDefinitions } = remoteWires(satelliteId, state);
  return {
    ...state,
    canvases: (state.canvases as Fields[]).map((canvas) => (Array.isArray(canvas.views) ? { ...canvas, views: remoteViews(satelliteId, canvas.views) } : canvas)),
    ...(wireDefinitions && { wireDefinitions }),
    ...(zoneWireDefinitions && { zoneWireDefinitions }),
  };
}

/** The canvases after a live change to one of them. */
export function remoteCanvasAfterChange(satelliteId: string, change: CanvasChange, known?: RemoteCanvasState): RemoteCanvasState {
  const { wireDefinitions, zoneWireDefinitions } = remoteWires(satelliteId, change);
  const canvases = canvasesAfterChange((known?.canvases ?? []) as Array<{ id: string }>, { ...change, views: remoteViews(satelliteId, change.views) });
  // A change that lists the tabs also carries every wire. Without the tabs, missing wires mean unchanged.
  if (change.allCanvasTabs || !known) {
    return { canvases, activeCanvasId: (change.allCanvasTabs && change.activeCanvasId) || change.canvasId, wireDefinitions, zoneWireDefinitions };
  }
  return {
    canvases,
    activeCanvasId: known.activeCanvasId,
    wireDefinitions: wireDefinitions ?? known.wireDefinitions,
    zoneWireDefinitions: zoneWireDefinitions ?? known.zoneWireDefinitions,
  };
}
