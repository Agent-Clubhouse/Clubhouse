/**
 * An unchanged agent's status is a lookup, not another read of every part in
 * its setup (#5445). Only the status read uses this: delivery, preview and
 * restart always resolve.
 *
 * Nothing is invalidated by event. The key holds everything the resolved
 * metadata is made from (the setup's lists, the grant-gated skills, and each
 * part's current library entry), read for this call, so a change is a miss.
 * A part's retired-copy mark isn't in it: status never reads that.
 */
import type { DurableAgentConfig } from '../../../shared/types';
import type { CatalogEntry } from '../../../shared/asset-catalog-types';
import { managedGrantedSkillIds, resolveManagedSetup, type ResolvedSetupMetadata } from './delivery';
import { withClubhouseSetup, type ManagedAgentsService } from './service';

export type LibraryHeads = Record<string, CatalogEntry>;

const LIMIT = 500;
const memos = new WeakMap<ManagedAgentsService, Map<string, Promise<ResolvedSetupMetadata>>>();

/** One read of the library's index, shared by every agent that asks through it. */
export function libraryHeadsOnce(service: ManagedAgentsService): () => Promise<LibraryHeads> {
  let heads: Promise<LibraryHeads> | undefined;
  return () => (heads ??= service.liveEntries());
}

function keyFor(agent: DurableAgentConfig, heads: LibraryHeads): string {
  const setup = withClubhouseSetup(agent.managed!);
  const granted = managedGrantedSkillIds(agent);
  const parts = [...setup.blocks, ...setup.skills, ...setup.mcps, ...granted].map((id) => {
    const entry = heads[id];
    return entry ? [entry.kind, entry.source.kind, entry.name, entry.headRevision, entry.revisions[entry.revisions.length - 1]?.contentHash] : null;
  });
  return JSON.stringify([setup.blocks, setup.skills, setup.mcps, granted, parts]);
}

export async function resolveSetupForStatus(
  service: ManagedAgentsService,
  agent: DurableAgentConfig,
  libraryHeads: () => Promise<LibraryHeads> = libraryHeadsOnce(service),
  projectPath?: string,
): Promise<ResolvedSetupMetadata> {
  const setup = withClubhouseSetup(agent.managed!);
  // Plugin selections resolve pinned revisions and projection plans dynamically; never serve stale cached heads.
  if (setup.plugins && setup.plugins.length > 0) {
    const resolved = await resolveManagedSetup(service, agent.managed!, agent, projectPath ? { projectPath } : undefined);
    const bare = ({ id, name, revision, builtin }: ResolvedSetupMetadata['blocks'][number]) => ({ id, name, revision, builtin });
    return {
      blocks: resolved.blocks.map(bare),
      skills: resolved.skills.map(bare),
      mcps: resolved.mcps.map(bare),
      missing: resolved.missing,
      ...(resolved.pluginPlan && { pluginPlan: resolved.pluginPlan }),
    };
  }
  const heads = await libraryHeads();
  let memo = memos.get(service);
  if (!memo) memos.set(service, memo = new Map());
  // No await from here to the resolve, so both see the same grants.
  const key = keyFor(agent, heads);
  const known = memo.get(key);
  if (known) return known;
  const resolving = resolveManagedSetup(service, agent.managed!, agent).then((resolved) => {
    // The library changed while this read its parts: the answer isn't what the key names, so don't keep it.
    const asKeyed = [...resolved.blocks, ...resolved.skills, ...resolved.mcps]
      .every((p) => heads[p.id]?.name === p.name && heads[p.id].headRevision === p.revision)
      && resolved.missing.every((id) => !heads[id]);
    if (!asKeyed) memo.delete(key);
    // Metadata only: part text isn't held here.
    const bare = ({ id, name, revision, builtin }: ResolvedSetupMetadata['blocks'][number]) => ({ id, name, revision, builtin });
    return { blocks: resolved.blocks.map(bare), skills: resolved.skills.map(bare), mcps: resolved.mcps.map(bare), missing: resolved.missing };
  }, (err: unknown) => {
    memo.delete(key);
    throw err;
  });
  memo.set(key, resolving);
  if (memo.size > LIMIT) memo.delete(memo.keys().next().value!);
  return resolving;
}
