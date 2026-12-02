/** Host-only original membership predicates. This module admits no native lifecycle operation by itself. */
import { canonical } from '../../shared/canonical';
import type { DurableAgentConfig } from '../../shared/types';
import type { DeletePatchMetadataOutcome } from '../../shared/delete-patch-command';
import { commitPatchMembership } from './agent-config';
import { createDeletePatchMembershipReader, type PatchMembershipInventory, type PatchMembershipTransition } from './delete-patch-membership';
import type { PatchOutcomeTarget } from './delete-patch-outcomes';
import type { PatchMembershipTarget, PatchRemovalProgressReceipt } from './delete-patch-removal';
export type PatchScopedPublication = DeletePatchMetadataOutcome;
type Reports = readonly PatchRemovalProgressReceipt[];
const json = (value: unknown) => canonical(JSON.parse(JSON.stringify(value)));
const key = (target: PatchOutcomeTarget) => json(target.target);
const scopeKey = (scope: PatchMembershipTarget) => json([scope.projectPath, [...scope.agentIds].sort()]);
const fail = (): never => { throw new Error('patch_native_original_membership_changed'); };
function synchronous(check: () => unknown): void {
  const value = check(); if (value && typeof (value as { then?: unknown }).then === 'function') {
    void Promise.resolve(value).catch(() => {}); fail(); // telemetry-exempt: a final original-membership fence cannot await new authority.
  }
}
const releaseKeys = ['parentAgentId', 'parentProjectPath', 'disposable', 'handoff', 'pendingTask', 'requestedAccess', 'effort', 'routing'] as const;

/**
 * Only projects with represented membership transitions are reserved.
 * Each affected cache/primary must be pristine and available after exit writes settle.
 * It never loads a missing cache, flushes another writer, repairs metadata or re-derives a plan after effects.
 */
export function captureDeletePatchNativeMetadata(rawInventories: readonly PatchMembershipInventory[], rawTransitions: readonly PatchMembershipTransition[],
  originalRegistrationCurrent: () => void, originalMutationCurrent: () => void) {
  const registration = originalRegistrationCurrent, mutation = originalMutationCurrent;
  const authority = () => { synchronous(registration); synchronous(mutation); };
  authority();
  if (!rawInventories.length || rawInventories.length > 31 || rawInventories.reduce((count, inventory) => count + inventory.agents.length, 0) > 5_000
    || Buffer.byteLength(JSON.stringify(rawInventories)) > 8 * 1024 ** 2 || Buffer.byteLength(JSON.stringify(rawTransitions)) > 64 * 1024) fail();
  const inventories = structuredClone([...rawInventories]), transitions = structuredClone(rawTransitions);
  if (new Set(inventories.map(inventory => inventory.projectPath)).size !== inventories.length) fail();
  const affected = new Set(transitions.flatMap(transition => transition.changes.map(change => change.projectPath)));
  // Reuse the existing exact original target/scope/parent/row validation and read-only reconciliation.
  const readMembership = createDeletePatchMembershipReader(inventories.filter(inventory => affected.has(inventory.projectPath)), transitions, registration);
  const expected = new Map(inventories.map(inventory => [inventory.projectPath, structuredClone(inventory.agents)]));
  const writers = new Map<string, ReturnType<typeof commitPatchMembership>>();
  const publications = new Map<string, PatchScopedPublication[]>(), attempted = new Set<string>();
  const prior = new Map<string, PatchRemovalProgressReceipt>();
  let retired = false, checking = false, writing: string | undefined;
  const current = () => {
    if (retired) fail(); authority();
    if (checking) return;
    checking = true;
    try {
      for (const [projectPath, writer] of writers) if (projectPath !== writing) writer.current();
      authority();
    } catch (error) { retired = true; throw error; }
    finally { checking = false; }
  };
  const dispose = () => {
    retired = true; for (const writer of writers.values()) writer.dispose();
    writers.clear(); inventories.length = 0; expected.clear(); prior.clear(); attempted.clear();
    // Keep only the small original target/scope binding and publication history for read-only owner status.
  };
  try {
    for (const inventory of inventories.filter(inventory => affected.has(inventory.projectPath))) { current(); writers.set(inventory.projectPath, commitPatchMembership(inventory.projectPath, inventory.agents, current)); }
    current();
  } catch (error) { dispose(); throw error; }
  const selected = (target: Readonly<PatchOutcomeTarget>) => {
    const transition = transitions.find(transition => key(transition.target) === key(target));
    if (!transition || json(transition.target) !== json(target)) fail(); return transition!;
  };
  const reports = (raw: Reports) => {
    if (raw.length > transitions.length || Buffer.byteLength(JSON.stringify(raw)) > 8 * 256 * 1024) fail();
    const next = new Map<string, PatchRemovalProgressReceipt>();
    for (const report of structuredClone(raw)) {
      const transition = transitions.find(transition => json(transition.target.original) === json(report.original));
      if (!transition || next.has(key(transition.target))) fail();
      const id = key(transition!.target), old = prior.get(id), removal = report.removal;
      if (!['pending', 'writes_acknowledged'].includes(report.membership)
        || report.acknowledged.some(scope => !transition!.target.membership.some(expected => scopeKey(scope) === scopeKey(expected)))
        || new Set(report.acknowledged.map(scopeKey)).size !== report.acknowledged.length
        || old?.removal && json(old.removal) !== json(removal) || old?.branch && json(old.branch) !== json(report.branch)
        || old?.acknowledged.some(scope => !report.acknowledged.some(next => scopeKey(next) === scopeKey(scope)))
        || old?.membership === 'writes_acknowledged' && report.membership !== old.membership) fail();
      if (removal?.state === 'observed') {
        if (removal.gone !== true || !removal.effects.length || removal.effects.length > 2 || removal.effects.some((effect, index) => !['git', 'folder'].includes(effect)
          || index === 1 && (effect !== 'folder' || removal.effects[0] !== 'git'))) fail();
      } else if (report.acknowledged.length || report.membership === 'writes_acknowledged' || report.branch) fail();
      if (removal && (!['observed', 'partial', 'refused', 'already_absent'].includes(removal.state)
        || ![true, false, null].includes(removal.gone) || removal.effects.length > 2 || new Set(removal.effects).size !== removal.effects.length
        || removal.effects.some((effect, index) => !['git', 'folder'].includes(effect) || index === 1 && (effect !== 'folder' || removal.effects[0] !== 'git'))
        || removal.state === 'refused' && removal.effects.length !== 0 || removal.state === 'already_absent' && (removal.gone !== true || removal.effects.length !== 0)
        || removal.state === 'partial' && !removal.effects.length)) fail();
      if (report.membership === 'writes_acknowledged' && report.acknowledged.length !== transition!.target.membership.length) fail();
      next.set(id, report);
    }
    for (const id of prior.keys()) if (!next.has(id)) fail();
    for (const [id, report] of next) prior.set(id, report);
    return next;
  };
  const scoped = (target: Readonly<PatchOutcomeTarget>, scope: Readonly<PatchMembershipTarget>, raw: Reports) => {
    current(); const transition = selected(target), observed = reports(raw).get(key(target));
    const index = target.membership.findIndex(expected => scopeKey(scope) === scopeKey(expected));
    if (index < 0 || observed?.removal?.state !== 'observed') fail();
    return { transition, index };
  };
  const approve = (transition: PatchMembershipTransition, scope: Readonly<PatchMembershipTarget>, before: readonly DurableAgentConfig[], after: readonly DurableAgentConfig[]) => {
    if (json(before) !== json(expected.get(scope.projectPath))) fail();
    const changes = transition.changes.filter(change => change.projectPath === scope.projectPath);
    const actual = new Map(after.map(row => [row.id, row]));
    const changed = before.flatMap(row => {
      const change = changes.find(change => change.agentId === row.id); if (!change) return [row];
      const original = inventories.find(inventory => inventory.projectPath === scope.projectPath)!.agents.find(original => original.id === row.id);
      if (!original || json(original) !== json(row)) fail();
      if (change.kind === 'delete') return [];
      const result = { ...row };
      if (change.kind === 'release') for (const field of releaseKeys) delete result[field];
      else {
        const disposedAt = actual.get(row.id)?.disposedAt;
        if (typeof disposedAt !== 'string' || !Number.isFinite(Date.parse(disposedAt)) || new Date(disposedAt).toISOString() !== disposedAt) fail();
        delete result.worktreePath; result.disposedAt = disposedAt;
      }
      return [result];
    });
    if (!changes.length || changes.some(change => !before.some(row => row.id === change.agentId)) || json(changed) !== json(after)) fail();
  };
  return {
    current,
    /** All affected writers participate in current(); an idle sibling's timer
     * must not indirectly retire the original admitted target mid-settlement. */
    holdTarget(target: Readonly<PatchOutcomeTarget>) {
      current(); selected(target);
      const releases: Array<() => void> = [];
      try { for (const writer of writers.values()) releases.push(writer.holdTarget()); current(); }
      catch (error) { for (const release of releases) release(); throw error; }
      let held = true;
      return () => { if (!held) return; held = false; for (const release of releases) release(); };
    },
    beforeEffect(target: Readonly<PatchOutcomeTarget>, raw: Reports) {
      try { current(); selected(target); if (reports(raw).get(key(target))?.removal) fail(); current(); } catch (error) { retired = true; throw error; }
    },
    beforeMembership(target: Readonly<PatchOutcomeTarget>, scope: Readonly<PatchMembershipTarget>, raw: Reports) {
      try { scoped(target, scope, raw); current(); } catch (error) { retired = true; throw error; }
    },
    beforeBranch(target: Readonly<PatchOutcomeTarget>, raw: Reports) {
      try {
        current(); selected(target); const observed = reports(raw).get(key(target));
        if (observed?.removal?.state !== 'observed' || observed.branch || !target.original.branch) fail(); current();
      } catch (error) { retired = true; throw error; }
    },
    async commit(target: Readonly<PatchOutcomeTarget>, rawScope: Readonly<PatchMembershipTarget>, rawBefore: readonly DurableAgentConfig[], rawAfter: readonly DurableAgentConfig[], rawReports: Reports) {
      const originalTarget = structuredClone(target), scope = structuredClone(rawScope), before = structuredClone(rawBefore), after = structuredClone(rawAfter);
      let binding: ReturnType<typeof scoped>;
      try { binding = scoped(originalTarget, scope, rawReports); } catch (error) { retired = true; throw error; }
      const { transition, index } = binding, id = key(originalTarget), operation = json([id, index]);
      if (writing || attempted.has(operation)) { retired = true; fail(); } attempted.add(operation);
      const writer = writers.get(scope.projectPath)!, initial = writer.observations().length;
      try {
        approve(transition, scope, before, after); current();
        writing = scope.projectPath;
        await writer.commit(after, (held, next) => { approve(transition, scope, held, next); });
        expected.set(scope.projectPath, after);
      } catch (error) { retired = true; throw error; }
      finally {
        writing = undefined;
        const observed = writer.observations().slice(initial);
        if (observed.length) publications.set(id, [...(publications.get(id) ?? []), ...observed.map(value => ({ scope: index, ...value }))]);
      }
      current();
    },
    async settle(target: Readonly<PatchOutcomeTarget>, raw: Reports) {
      const originalTarget = structuredClone(target), originalReports = structuredClone(raw);
      current(); selected(originalTarget); reports(originalReports);
      const values = publications.get(key(originalTarget)) ?? [];
      if (values.length !== originalTarget.membership.length || values.some(value => value.publication !== 'renamed' || value.disk !== 'observed' || value.cache !== 'accepted' || value.stage !== 'removed')) fail();
      const observed = await readMembership(originalTarget, current, originalReports); current();
      if (observed.state !== 'observed') fail(); observed.check(); current();
    },
    /** Immutable original-intent evidence. Read-only owner status remains possible after mutation retirement/disposal. */
    publications(target: Readonly<PatchOutcomeTarget>): PatchScopedPublication[] { selected(target); return structuredClone(publications.get(key(target)) ?? []); },
    dispose,
  };
}
