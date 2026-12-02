/** Main-private read-only reconciliation of precisely reviewed, observed metadata transitions. No effect permit. */
import * as path from 'node:path';
import type { DurableAgentConfig } from '../../shared/types';
import { canonical } from '../../shared/canonical';
import { peekCachedDurableConfigs, type CachedDurableConfigsSnapshot } from './agent-config';
import type { PatchOutcomeTarget, PatchMembershipObservation } from './delete-patch-outcomes';
import type { PatchRemovalProgressReceipt } from './delete-patch-removal';
import { createReadOnlyMetadataBudget, readReadOnlyPrimaryMetadata } from './read-only-agent-target-witness';

export interface PatchMembershipInventory { projectPath: string; agents: readonly DurableAgentConfig[] }
export interface PatchMembershipChange { projectPath: string; agentId: string; kind: 'delete' | 'dispose' | 'release' }
export interface PatchMembershipTransition { target: PatchOutcomeTarget; changes: readonly PatchMembershipChange[] }
interface Ports { cache(projectPath: string): CachedDurableConfigsSnapshot }
const MAX_ROWS = 5_000, MAX_BYTES = 8 * 1024 ** 2;
const key = (value: PatchOutcomeTarget['target']) => canonical([value.projectId, value.agentId]);
const rowKey = (projectPath: string, agentId: string) => canonical([projectPath, agentId]);
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown, max = 256): value is string => typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\0');
const fail = (): never => { throw new Error('patch_membership_original_plan_changed'); };
function synchronous(check: () => unknown): void {
  const value = check();
  if (value && typeof (value as { then?: unknown }).then === 'function') {
    void Promise.resolve(value).catch(() => {}); // telemetry-exempt: async checks cannot supply a synchronous final witness.
    fail();
  }
}
// Compare persisted JSON meaning; undefined optional cache properties do not invent a disk disagreement.
const json = (value: unknown): string => canonical(JSON.parse(JSON.stringify(value)));
const inventory = (value: unknown): value is DurableAgentConfig[] => Array.isArray(value) && value.length <= MAX_ROWS
  && value.every(row => record(row) && text(row.id) && text(row.createdAt) && typeof row.name === 'string')
  && new Set(value.map(row => row.id)).size === value.length;
const scopes = (changes: readonly PatchMembershipChange[]) => {
  const groups = new Map<string, string[]>();
  for (const change of changes) { const ids = groups.get(change.projectPath) ?? []; ids.push(change.agentId); groups.set(change.projectPath, ids); }
  return [...groups].map(([projectPath, agentIds]) => ({ projectPath, agentIds: agentIds.sort() })).sort((a, b) => a.projectPath.localeCompare(b.projectPath));
};
const normalizedScopes = (value: PatchOutcomeTarget['membership']) => value.map(scope => ({ projectPath: scope.projectPath, agentIds: [...scope.agentIds].sort() })).sort((a, b) => a.projectPath.localeCompare(b.projectPath));
const releaseKeys = ['parentAgentId', 'parentProjectPath', 'disposable', 'handoff', 'pendingTask', 'requestedAccess', 'effort', 'routing'] as const;
function after(change: PatchMembershipChange, before: DurableAgentConfig, actual: DurableAgentConfig | undefined): boolean {
  if (change.kind === 'delete') return actual === undefined;
  if (!actual) return false;
  const expected = { ...before };
  if (change.kind === 'release') for (const field of releaseKeys) delete expected[field];
  else {
    if (!text(actual.disposedAt, 64) || !Number.isFinite(Date.parse(actual.disposedAt)) || new Date(actual.disposedAt).toISOString() !== actual.disposedAt) return false;
    delete expected.worktreePath; expected.disposedAt = actual.disposedAt;
  }
  return json(expected) === json(actual);
}
function finalCheck(authority: () => void, registration: () => void, caches: Array<Exclude<CachedDurableConfigsSnapshot, { state: 'too_large' }>>, files: Array<{ current(): boolean }>): () => void {
  // This factory retains observation witnesses, never decoded rows or a native write callback.
  let retired = false;
  return () => {
    if (retired) fail();
    try {
      synchronous(authority); synchronous(registration);
      for (const view of caches) if (view.current() !== true) fail();
      for (const file of files) if (file.current() !== true) fail();
      synchronous(authority); synchronous(registration);
      for (const view of caches) if (view.current() !== true) fail();
    } catch (error) { retired = true; throw error; }
  };
}

/** Capture the host plan BEFORE effects. Never rebase this inventory from post-removal cache/disk rows. */
export function createDeletePatchMembershipReader(rawInventories: readonly PatchMembershipInventory[], rawTransitions: readonly PatchMembershipTransition[],
  originalRegistrationCurrent: () => void, ports: Ports = { cache: peekCachedDurableConfigs }) {
  const registration = originalRegistrationCurrent, cache = ports.cache.bind(ports);
  synchronous(registration);
  if (!rawInventories.length || rawInventories.length > 8 || !rawTransitions.length || rawTransitions.length > 8
    || rawInventories.reduce((sum, view) => sum + view.agents.length, 0) > MAX_ROWS
    || Buffer.byteLength(JSON.stringify(rawInventories)) > MAX_BYTES || Buffer.byteLength(JSON.stringify(rawTransitions)) > 64 * 1024) fail();
  const inventories = structuredClone(rawInventories), transitions = structuredClone(rawTransitions);
  if (new Set(inventories.map(view => view.projectPath)).size !== inventories.length
    || new Set(transitions.map(view => key(view.target.target))).size !== transitions.length) fail();
  const originals = new Map<string, DurableAgentConfig>(), changes = new Map<string, { owner: string; change: PatchMembershipChange }>();
  for (const view of inventories) {
    if (!text(view.projectPath, 4096) || !path.isAbsolute(view.projectPath) || !inventory(view.agents)) fail();
    for (const row of view.agents) originals.set(rowKey(view.projectPath, row.id), row);
    const loaded = cache(view.projectPath);
    if (loaded.state === 'too_large' || loaded.state === 'loaded' && json(loaded.agents) !== json(view.agents) || loaded.current() !== true) fail();
  }
  for (const transition of transitions) {
    const target = transition.target, owner = key(target.target), original = target.original;
    if (!transition.changes.length || json(scopes(transition.changes)) !== json(normalizedScopes(target.membership))) fail();
    const selected = originals.get(rowKey(original.projectPath, original.agentId));
    if (!selected || target.target.agentId !== original.agentId || selected.createdAt !== original.createdAt
      || selected.worktreePath !== original.path || selected.branch !== original.branch) fail();
    for (const change of transition.changes) {
      const id = rowKey(change.projectPath, change.agentId), row = originals.get(id);
      if (!row || changes.has(id) || !['delete', 'dispose', 'release'].includes(change.kind)) fail();
      if (change.kind === 'release') {
        if (row.parentAgentId !== original.agentId || (row.parentProjectPath ?? change.projectPath) !== original.projectPath || row.disposedAt) fail();
      } else if (change.agentId !== original.agentId || change.projectPath !== original.projectPath || row.disposedAt) fail();
      changes.set(id, { owner, change });
    }
    if (!transition.changes.some(change => change.kind !== 'release' && change.agentId === original.agentId && change.projectPath === original.projectPath)) fail();
  }
  synchronous(registration);

  return async (rawTarget: Readonly<PatchOutcomeTarget>, originalCurrent: () => void, rawReports: readonly PatchRemovalProgressReceipt[]) => {
    const authority = originalCurrent, target = structuredClone(rawTarget), reports = structuredClone(rawReports);
    synchronous(authority); synchronous(registration);
    const selected = transitions.find(value => key(value.target.target) === key(target.target));
    if (!selected || json(selected.target) !== json(target) || reports.length > transitions.length) fail();
    const observed = new Set<string>(), acknowledged = new Set<string>(), seen = new Set<string>();
    for (const report of reports) {
      const owner = transitions.find(value => json(value.target.original) === json(report.original));
      if (!owner || seen.has(key(owner.target.target))) fail();
      const id = key(owner.target.target); seen.add(id);
      if (report.acknowledged.some(scope => !owner.target.membership.some(expected => json(normalizedScopes([expected])) === json(normalizedScopes([scope]))))) fail();
      if (report.removal?.state === 'observed') {
        if (report.removal.gone !== true || !report.removal.effects.length || report.removal.effects.length > 2
          || report.removal.effects.some((effect, index) => !['git', 'folder'].includes(effect) || index === 1 && (effect !== 'folder' || report.removal!.effects[0] !== 'git'))) fail();
        observed.add(id);
        if (report.membership === 'writes_acknowledged' && json(normalizedScopes(report.acknowledged)) === json(normalizedScopes(owner.target.membership))) acknowledged.add(id);
      } else if (report.acknowledged.length || report.membership === 'writes_acknowledged') fail();
    }
    const selectedOwner = key(selected.target.target);
    let state: PatchMembershipObservation = observed.has(selectedOwner) && acknowledged.has(selectedOwner) ? 'observed' : 'pending';
    const caches: Array<Exclude<CachedDurableConfigsSnapshot, { state: 'too_large' }>> = [], files: Array<{ current(): boolean }> = [];
    const budget = createReadOnlyMetadataBudget(); let cacheBytes = 0, cacheRows = 0, diskRows = 0;
    const unknown = () => { const check = finalCheck(authority, registration, caches, files); check(); return { state: 'unknown' as const, check }; };
    const classify = (projectPath: string, actual: readonly DurableAgentConfig[]) => {
      const baseline = inventories.find(view => view.projectPath === projectPath)!;
      const values = new Map(actual.map(row => [row.id, row])); let selectedAfter = true;
      for (const before of baseline.agents) {
        const change = changes.get(rowKey(projectPath, before.id)), row = values.get(before.id);
        if (row && json(before) === json(row)) { if (change?.owner === selectedOwner) selectedAfter = false; continue; }
        if (!change || !observed.has(change.owner) || !after(change.change, before, row)) return 'conflict';
      }
      // Every unrelated row and the relative order of surviving original rows must remain unchanged.
      if (json(actual.map(row => row.id)) !== json(baseline.agents.filter(row => values.has(row.id)).map(row => row.id))) return 'conflict';
      return selectedAfter ? 'observed' : 'pending';
    };
    try {
      for (const scope of target.membership) {
        synchronous(authority); synchronous(registration);
        const loaded = cache(scope.projectPath);
        if (loaded.state === 'too_large') return unknown();
        caches.push(loaded);
        const disk = readReadOnlyPrimaryMetadata(scope.projectPath, '.clubhouse/agents.json', { budget }); files.push(disk.receipt);
        if (disk.missing || !inventory(disk.raw)) return unknown();
        diskRows += disk.raw.length;
        if (diskRows > MAX_ROWS) return unknown();
        const diskState = classify(scope.projectPath, disk.raw);
        let cacheState = diskState;
        if (loaded.state === 'loaded') {
          cacheBytes += Buffer.byteLength(JSON.stringify(loaded.agents)); cacheRows += loaded.agents.length;
          if (cacheBytes > MAX_BYTES || cacheRows > MAX_ROWS || !inventory(loaded.agents)) return unknown();
          cacheState = classify(scope.projectPath, loaded.agents);
          if (json(loaded.agents) !== json(disk.raw) && state === 'observed') state = 'pending';
        }
        if (diskState === 'conflict' || cacheState === 'conflict') state = 'conflict';
        else if ((diskState === 'pending' || cacheState === 'pending') && state === 'observed') state = 'pending';
      }
    } catch {
      synchronous(authority); synchronous(registration);
      return unknown();
    }
    const check = finalCheck(authority, registration, caches, files); check();
    return { state, check };
  };
}
