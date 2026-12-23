/** What the part, payload and template sources share: the host's own library files and a project's agents, never a requested path. */
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { ASSET_CATALOG_VERSION } from '../../shared/asset-catalog-types';
import type { DurableAgentConfig } from '../../shared/types';
import type { ManagedPartKind } from '../../shared/managed-agents-types';
import { MANAGED_SETUP_PREFIX } from '../../shared/remote-managed-setup';
import type { ManagedPartAction } from '../../shared/remote-managed-parts';
import { isRecord } from '../../shared/records';
import type { peekCachedDurableConfigs } from './agent-config';
import { HostOperationError } from './annex-host-operations';
import { nameIssues } from './asset-catalog/validation';
import { builtinPart, ManagedError, type ManagedAgentsService } from './managed-agents/service';
import { builtinTemplates } from './managed-agents/builtins';
import { readTemplatePrimary } from './managed-template-files';

export type Fail = (reason: string) => never;
type Rows = Record<string, unknown>;
export const jsonHash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** The setup target's refusal under the caller's own prefix; any other error as it is. */
export function setupRefusal(fail: Fail, error: unknown): never {
  if (error instanceof HostOperationError && error.code.startsWith(`${MANAGED_SETUP_PREFIX}_`)) return fail(error.code.slice(MANAGED_SETUP_PREFIX.length + 1));
  throw error;
}

/** The refusal for an edit that failed before it changed anything. */
export function notApplied(fail: Fail, error: unknown): never {
  if (error instanceof HostOperationError) throw error;
  if (error instanceof ManagedError) return fail(error.code === 'stale' ? 'stale' : 'invalid');
  return fail('not_applied');
}

/** The saved catalog and state, once their outer shape is known to be readable. */
export function checkedLibrary(fail: Fail, index: unknown, state: unknown) {
  if (!isRecord(index) || (index.version !== 2 && index.version !== ASSET_CATALOG_VERSION) || !isRecord(index.assets)
    || state !== null && (!isRecord(state) || state.version !== 1 || state.parts !== undefined && !isRecord(state.parts) || state.templates !== undefined && !isRecord(state.templates))) return fail('unavailable');
  const saved = isRecord(state) ? state : {};
  return { assets: index.assets, parts: (saved.parts ?? {}) as Rows, templates: (saved.templates ?? {}) as Rows };
}

/** A live part's catalog entry, its head revision and the hash that revision must have. */
export function checkedHead(fail: Fail, assets: Rows, partId: string, kind: ManagedPartKind) {
  const entry = assets[partId];
  if (!isRecord(entry) || entry.id !== partId || entry.kind !== kind || entry.deletedAt || !Number.isSafeInteger(entry.headRevision) || Number(entry.headRevision) < 1
    || !isRecord(entry.source) || !Array.isArray(entry.revisions)) return fail('target_unavailable');
  const heads = entry.revisions.filter(r => isRecord(r) && r.revision === entry.headRevision);
  if (heads.length !== 1 || !isRecord(heads[0])) return fail('unavailable');
  return { name: entry.name as string, revision: Number(entry.headRevision), builtin: entry.source.kind === 'builtin', contentHash: heads[0].contentHash };
}

/** Who a change to a shared part reaches: the agents that use it and the templates that list it. */
export async function partUse(partId: string | undefined, list: 'blocks' | 'skills' | 'mcps', templates: Rows, consumersOf: ManagedAgentsService['consumers']) {
  if (!partId) return { consumers: [], templates: [] };
  const consumers = (await consumersOf(partId)).map(c => ({ name: c.agentName, project: c.projectName, running: c.running }));
  const listing = [...builtinTemplates(), ...Object.values(templates)].filter(t => {
    const ids = isRecord(t) && isRecord(t.setup) ? t.setup[list] : undefined;
    return Array.isArray(ids) && ids.includes(partId);
  });
  return { consumers, templates: listing.map(t => (t as { name: string }).name) };
}

/** Whether the action doesn't fit the part: creating over one, editing a built-in, or going back without a shared original. */
export function actionMismatch(action: ManagedPartAction, part: { builtin: boolean; forkedFrom?: string } | null): boolean {
  if (!part) return action !== 'create';
  return action === 'create' || action === 'update' && part.builtin || action === 'back_to_shared' && !part.forkedFrom;
}

export function checkPartName(fail: Fail, assets: Rows, kind: ManagedPartKind, name: string, partId: string | undefined): void {
  if (nameIssues(name).length) return fail('invalid');
  const taken = Object.values(assets).some(e => isRecord(e) && e.kind === kind && !e.deletedAt && e.id !== partId
    && !(isRecord(e.source) && e.source.kind === 'builtin' && builtinPart(e.id as string)?.retired) && typeof e.name === 'string' && e.name.toLowerCase() === name.toLowerCase());
  if (taken) return fail('name_taken');
}

/** A project's agents.json with the rows expected in it. Once a save of ours is accepted, a file holding exactly those rows is current too. */
export interface AgentsReceipt {
  file: ReturnType<typeof readTemplatePrimary>;
  expected: DurableAgentConfig[];
  sameEntry?: () => boolean;
  accepted: boolean;
}

export const agentsFile = (projectPath: string) => path.join(projectPath, '.clubhouse', 'agents.json');

/** Refuse unless the file and the cached copy still hold what the receipt expects. */
export function agentsCurrent(fail: Fail, receipt: AgentsReceipt, projectPath: string, cached: typeof peekCachedDurableConfigs): void {
  receipt.file.namespaceCurrent();
  try { receipt.file.current(); } catch (error) {
    if (!receipt.accepted) throw error;
    const observed = readTemplatePrimary(agentsFile(projectPath));
    if (jsonHash(observed.value) !== jsonHash(receipt.expected)) throw error;
    receipt.file = observed;
  }
  const latest = cached(projectPath);
  if (latest.state === 'too_large' || receipt.sameEntry && !receipt.sameEntry()) return fail('stale');
  if (latest.state === 'loaded') {
    if (jsonHash(latest.agents) !== jsonHash(receipt.expected)) return fail('stale');
    receipt.sameEntry ??= latest.sameEntry;
  } else if (receipt.sameEntry) return fail('stale');
}
