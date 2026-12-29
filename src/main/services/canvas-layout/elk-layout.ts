import ELK, { type ElkExtendedEdge, type ElkNode, type ElkPoint } from 'elkjs/lib/elk.bundled.js';
import type {
  ElkAlgorithm,
  ElkLayoutInput,
  ElkLayoutOptions,
  ElkLayoutResult,
} from '../../../shared/canvas-layout-types';
import { snapToGrid } from './canvas-layout';

// ---------------------------------------------------------------------------
// Algorithm-specific ELK option sets
// ---------------------------------------------------------------------------

const SHARED_OPTIONS: Record<string, string> = {
  'elk.separateConnectedComponents': 'true',
  'elk.padding': '[top=40,left=40,bottom=40,right=40]',
};

const LAYERED_OPTIONS: Record<string, string> = {
  ...SHARED_OPTIONS,
  'elk.algorithm': 'elk.layered',
  'elk.direction': 'RIGHT',
  'elk.edgeRouting': 'SPLINES',
  'elk.portConstraints': 'FIXED_SIDE',
  // Spacing
  'elk.spacing.nodeNode': '100',
  'elk.spacing.edgeEdge': '40',
  'elk.spacing.edgeNode': '50',
  'elk.spacing.componentComponent': '140',
  'elk.layered.spacing.nodeNodeBetweenLayers': '160',
  'elk.layered.spacing.edgeNodeBetweenLayers': '60',
  'elk.layered.spacing.edgeEdgeBetweenLayers': '35',
  // Quality
  'elk.layered.thoroughness': '10',
  'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
  'elk.layered.crossingMinimization.greedySwitch.type': 'TWO_SIDED',
  'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX',
  'elk.layered.nodePlacement.networkSimplex.nodeFlexibility.default': 'NODE_SIZE',
  'elk.layered.compaction.postCompaction.strategy': 'LEFT_RIGHT_DIRECTED',
  'elk.layered.wrapping.strategy': 'OFF',
  'elk.layered.mergeEdges': 'false',
};

const RADIAL_OPTIONS: Record<string, string> = {
  ...SHARED_OPTIONS,
  'elk.algorithm': 'elk.radial',
  'elk.spacing.nodeNode': '120',
  'elk.spacing.componentComponent': '140',
  'elk.radial.compactor': 'WEDGE_COMPACTION',
  'elk.radial.centerOnRoot': 'true',
  'elk.radial.orderId': 'true',
  // Ensure radial rings have enough room for large cards
  'elk.radial.radius': '0',
};

const FORCE_OPTIONS: Record<string, string> = {
  ...SHARED_OPTIONS,
  'elk.algorithm': 'elk.force',
  'elk.spacing.nodeNode': '100',
  'elk.force.temperature': '0.001',
  'elk.force.iterations': '300',
  'elk.force.repulsion': '20.0',
};

const MRTREE_OPTIONS: Record<string, string> = {
  ...SHARED_OPTIONS,
  'elk.algorithm': 'elk.mrtree',
  'elk.direction': 'DOWN',
  'elk.spacing.nodeNode': '60',
  'elk.mrtree.weighting': 'CONSTRAINT',
  'elk.mrtree.searchOrder': 'DFS',
};

const ALGORITHM_OPTIONS: Record<ElkAlgorithm, Record<string, string>> = {
  layered: LAYERED_OPTIONS,
  radial: RADIAL_OPTIONS,
  force: FORCE_OPTIONS,
  mrtree: MRTREE_OPTIONS,
};

function getElkOptions({ algorithm, direction }: Partial<ElkLayoutOptions> = {}): Record<string, string> {
  const options = { ...(ALGORITHM_OPTIONS[algorithm ?? 'layered'] ?? LAYERED_OPTIONS) };
  if (direction && 'elk.direction' in options) options['elk.direction'] = direction;
  return options;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Auto-pick the most-connected node as the root for radial layout.
 * @internal Exported for testing.
 */
export function pickRootNode(
  cards: Array<{ id: string }>,
  edges: Array<{ source: string; target: string }>,
): string | undefined {
  if (cards.length === 0) return undefined;
  const degree = new Map<string, number>();
  for (const card of cards) degree.set(card.id, 0);
  for (const edge of edges) {
    degree.set(edge.source, (degree.get(edge.source) ?? 0) + 1);
    degree.set(edge.target, (degree.get(edge.target) ?? 0) + 1);
  }

  let maxId = cards[0].id;
  let maxDeg = 0;
  for (const [id, deg] of degree) {
    if (deg > maxDeg) {
      maxDeg = deg;
      maxId = id;
    }
  }
  return maxId;
}

/**
 * Resolve overlapping nodes after ELK layout.
 * Pushes overlapping cards apart along the vector from the center
 * of the layout to the card, preserving radial structure.
 */
export function resolveOverlaps(
  nodes: Array<{ id: string; x: number; y: number }>,
  cardSizes: Map<string, { width: number; height: number }>,
  padding = 20,
  maxIterations = 10,
): Array<{ id: string; x: number; y: number }> {
  // Work with mutable copies
  const positions = nodes.map(n => ({ ...n }));
  if (positions.length <= 1) return positions;
  const sizes = positions.map(n => cardSizes.get(n.id) ?? { width: 300, height: 200 });

  for (let iter = 0; iter < maxIterations; iter++) {
    let hadOverlap = false;

    for (let i = 0; i < positions.length; i++) {
      for (let j = i + 1; j < positions.length; j++) {
        const a = positions[i];
        const b = positions[j];
        const sizeA = sizes[i];
        const sizeB = sizes[j];

        // Check AABB overlap with padding
        let dx = (b.x + sizeB.width / 2) - (a.x + sizeA.width / 2);
        let dy = (b.y + sizeB.height / 2) - (a.y + sizeA.height / 2);
        const overlapX = (sizeA.width / 2 + sizeB.width / 2 + padding) - Math.abs(dx);
        const overlapY = (sizeA.height / 2 + sizeB.height / 2 + padding) - Math.abs(dy);

        if (overlapX > 0 && overlapY > 0) {
          hadOverlap = true;

          // Push apart along the axis of least overlap
          const dist = Math.sqrt(dx * dx + dy * dy);

          if (dist < 1) {
            // Cards are at nearly the same position — push apart arbitrarily
            dx = 1;
            dy = 0;
          } else {
            dx /= dist;
            dy /= dist;
          }

          // Use the smaller overlap to determine push distance
          const push = Math.min(overlapX, overlapY) / 2 + 1;
          a.x -= dx * push;
          a.y -= dy * push;
          b.x += dx * push;
          b.y += dy * push;
        }
      }
    }

    if (!hadOverlap) break;
  }

  return positions;
}

/** Translate as we emit each section. ELK paths keep their unsnapped coordinates. */
function edgePath(edge: ElkExtendedEdge, offsetX: number, offsetY: number): string {
  const point = ({ x, y }: ElkPoint) => `${x + offsetX} ${y + offsetY}`;
  const parts: string[] = [];
  for (const { startPoint, endPoint, bendPoints } of edge.sections ?? []) {
    parts.push(`M ${point(startPoint)}`);
    if (!bendPoints?.length) {
      parts.push(`L ${point(endPoint)}`);
      continue;
    }
    // The endpoint follows the bends and fills any unused slots in the last cubic.
    const at = (i: number) => point(bendPoints[i] ?? endPoint);
    for (let i = 0; i <= bendPoints.length; i += 3) {
      parts.push(`C ${at(i)} ${at(i + 1)} ${at(i + 2)}`);
    }
  }
  return parts.join(' ');
}

function readLayout(root: ElkNode): ElkLayoutResult {
  const result: ElkLayoutResult = { nodes: [], edges: [] };
  function visit(node: ElkNode, x: number, y: number) {
    for (const edge of node.edges ?? []) {
      const path = edgePath(edge, x, y);
      if (path) result.edges.push({ id: edge.id, path });
    }
    for (const child of node.children ?? []) {
      const cx = x + (child.x ?? 0);
      const cy = y + (child.y ?? 0);
      if (!child.children?.length) result.nodes.push({ id: child.id, x: snapToGrid(cx), y: snapToGrid(cy) });
      if (child.children?.length || child.edges?.length) visit(child, cx, cy);
    }
  }
  visit(root, 0, 0);
  return result;
}

function box({ id, width, height }: ElkLayoutInput['cards'][number]): ElkNode {
  return { id, width, height };
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

export async function layoutElk(input: ElkLayoutInput): Promise<ElkLayoutResult> {
  const { cards, edges, zones, options } = input;

  if (cards.length === 0 && zones.length === 0) {
    return { nodes: [], edges: [] };
  }

  const elkOptions = getElkOptions(options);

  let rootId: string | undefined;
  if (options?.algorithm === 'radial') {
    // Ensure nodeNode spacing is at least as large as the biggest card + padding
    elkOptions['elk.spacing.nodeNode'] = String(Math.max(120, ...cards.flatMap((c) => [c.width + 40, c.height + 40])));
    // The selected or stored center card, or the one with the most connections.
    rootId = options.rootId ?? pickRootNode(cards, edges);
  }

  const children: ElkNode[] = [];
  const zoned = new Set<string>();
  if (zones.length) {
    const byId = new Map<string, typeof cards[number]>();
    for (const card of cards) {
      if (!byId.has(card.id)) byId.set(card.id, card);
    }
    for (const zone of zones) {
      const members: ElkNode[] = [];
      for (const id of zone.childIds) {
        const card = byId.get(id);
        if (!card) continue;
        zoned.add(id);
        members.push(box(card));
      }
      children.push({ ...box(zone), children: members, layoutOptions: { ...elkOptions } });
    }
  }
  for (const card of cards) {
    if (zoned.has(card.id)) continue;
    const node = box(card);
    if (rootId && card.id === rootId) node.layoutOptions = { 'elk.radial.centerOnRoot': 'true' };
    children.push(node);
  }

  const graph: ElkNode = {
    id: 'root',
    children,
    edges: edges.map(({ id, source, target }) => ({ id, sources: [source], targets: [target] })),
    layoutOptions: elkOptions,
  };
  const result = readLayout(await new ELK().layout(graph));
  if (options?.algorithm === 'radial') {
    // Moving differently sized cards apart can take them off the grid again.
    const sizes = new Map(cards.map(c => [c.id, c]));
    result.nodes = resolveOverlaps(result.nodes, sizes).map(({ id, x, y }) => ({ id, x: snapToGrid(x), y: snapToGrid(y) }));
  }
  return result;
}
