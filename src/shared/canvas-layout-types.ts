/** Shared canvas ELK layout types used by main layout services and renderer controls. */

export type ElkAlgorithm = 'layered' | 'radial' | 'force' | 'mrtree';
export type LayeredDirection = 'RIGHT' | 'DOWN' | 'LEFT' | 'UP';

export interface ElkLayoutOptions {
  algorithm: ElkAlgorithm;
  /** Flow direction for layered algorithm. Default: 'RIGHT'. */
  direction?: LayeredDirection;
  /** Root node ID for radial algorithm. If omitted, auto-picks the most-connected node. */
  rootId?: string;
  /** Preferred center card ID set via "Set as Layout Center" context menu. */
  layoutCenterId?: string;
}

export interface ElkLayoutInput {
  cards: Array<{ id: string; width: number; height: number; zoneId?: string }>;
  edges: Array<{ id: string; source: string; target: string }>;
  zones: Array<{ id: string; width: number; height: number; childIds: string[] }>;
  options?: ElkLayoutOptions;
}

export interface ElkLayoutResult {
  nodes: Array<{ id: string; x: number; y: number }>;
  edges: Array<{ id: string; path: string }>;
}
