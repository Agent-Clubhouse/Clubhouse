/** The part lists of a managed setup, an agent's or a template's. */
import {
  CLUBHOUSE_MCP_PART_ID, managedPluginSelections, type ManagedAgentSetup, type ManagedPartKind,
} from '../../../shared/managed-agents-types';
import { ManagedError } from './managed-errors';

/** The three part lists of a setup, an agent's or a template's. */
export type PartLists = Pick<ManagedAgentSetup, 'blocks' | 'skills' | 'mcps'>;
export const LIST_OF_KIND = { block: 'blocks', skill: 'skills', mcp: 'mcps' } as const satisfies Record<ManagedPartKind, keyof PartLists>;
export const KINDS = Object.keys(LIST_OF_KIND) as ManagedPartKind[];

export function isKind(kind: string): kind is ManagedPartKind {
  return (KINDS as string[]).includes(kind);
}

/**
 * The Clubhouse MCP part is in every managed setup and template, first, and
 * can't be left out: the Clubhouse MCP always runs (the maintainer, 2026-11-07).
 */
export function withClubhousePart(mcps: readonly string[]): string[] {
  return mcps.includes(CLUBHOUSE_MCP_PART_ID) ? [...mcps] : [CLUBHOUSE_MCP_PART_ID, ...mcps];
}

/**
 * A saved setup as every reader sees it: one saved before the part was
 * required reads as having it, so the delivery fingerprint, status, "used
 * by" counts and get_agent_setup all agree with what the next save writes.
 */
export function withClubhouseSetup(setup: ManagedAgentSetup): ManagedAgentSetup {
  if (setup.version !== 1 && setup.version !== 2) throw new ManagedError('invalid', 'This managed setup version is unsupported.');
  const plugins = managedPluginSelections(setup.plugins);
  return { ...setup, version: plugins.length ? 2 : setup.version, plugins, mcps: withClubhousePart(setup.mcps) };
}

export function withClubhousePartIn<T extends { setup: PartLists }>(t: T): T {
  return t.setup.mcps.includes(CLUBHOUSE_MCP_PART_ID) ? t : { ...t, setup: { ...t.setup, mcps: withClubhousePart(t.setup.mcps) } };
}

export type SetupParts = PartLists & Pick<ManagedAgentSetup, 'plugins'>;

export function sameParts(a: SetupParts, b: SetupParts): boolean {
  const key = (x: SetupParts) => JSON.stringify([x.blocks, x.skills, withClubhousePart(x.mcps), x.plugins ?? []]);
  return key(a) === key(b);
}

export function listOf(setup: PartLists, kind: ManagedPartKind): string[] {
  return setup[LIST_OF_KIND[kind]];
}

export function mapLists<T extends PartLists>(setup: T, change: (ids: string[]) => string[]): T {
  return { ...setup, blocks: change(setup.blocks), skills: change(setup.skills), mcps: change(setup.mcps) };
}

export function replaceIn<T extends PartLists>(setup: T, from: string, to: string | null): T {
  return mapLists(setup, (ids) => {
    const out: string[] = [];
    for (const id of ids) {
      const next = id === from ? to : id;
      if (next && !out.includes(next)) out.push(next);
    }
    return out;
  });
}
