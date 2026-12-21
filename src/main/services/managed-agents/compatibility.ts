import type {
  ManagedCompatibilityReceipt,
  ManagedPluginCarryOverDiff,
  ManagedPluginConstituentReceipt,
  ProjectionPlanSummary,
} from '../../../shared/managed-agents-types';

/** Delivery records describe the launch; absent desired evidence is unknown, while an empty canonical plan is known. */
export function compatibilityReceipt(input: {
  desired?: ProjectionPlanSummary | null;
  materialized?: ProjectionPlanSummary | null;
  running?: boolean;
  deliveryFailed?: boolean;
}): ManagedCompatibilityReceipt {
  const desired = input.desired ? structuredClone(input.desired) : null;
  const materialized = !input.deliveryFailed && input.materialized ? structuredClone(input.materialized) : null;
  const running = input.running ? materialized : null;
  const matchesDesired = desired && materialized
    ? desired.executionPlanDigest.version === materialized.executionPlanDigest.version
      && desired.executionPlanDigest.algorithm === materialized.executionPlanDigest.algorithm
      && desired.executionPlanDigest.sha256 === materialized.executionPlanDigest.sha256
    : null;
  return {
    version: 1, desired, materialized, running, matchesDesired,
    setupChanged: input.running === true && matchesDesired === false,
    runningEvidence: running ? 'recorded_at_start' : 'not_confirmed',
  };
}

const identity = (item: ManagedPluginConstituentReceipt) => JSON.stringify([item.pluginId, item.constituentKey]);
const active = (item: ManagedPluginConstituentReceipt) => item.selected && !item.excluded
  && item.compatibility === 'supported' && item.reasons.length === 0 && !!item.projection.destination;

/** Each source item remains visible, including exclusions and items removed by a shared edit. */
export function pluginCarryOverDiff(before: ProjectionPlanSummary, after: ProjectionPlanSummary): ManagedPluginCarryOverDiff {
  const result: ManagedPluginCarryOverDiff = {
    retained: [], destinationChanged: [], newlyBlocked: [], newlyInert: [], removed: [], added: [],
    antigravityBudgetDelta: before.antigravityBudget && after.antigravityBudget ? {
      before: before.antigravityBudget.bytes, after: after.antigravityBudget.bytes,
      delta: after.antigravityBudget.bytes - before.antigravityBudget.bytes,
    } : null,
  };
  const previous = new Map(before.constituents.map(item => [identity(item), item]));
  const next = new Map(after.constituents.map(item => [identity(item), item]));
  for (const item of before.constituents) {
    const target = next.get(identity(item));
    if (!target) { result.removed.push(item); continue; }
    if (active(item) && !active(target)) {
      if (!target.selected || target.excluded || after.inertConstituents.some(i => i.pluginId === target.pluginId && i.constituentKey === target.constituentKey)) result.newlyInert.push(target);
      else result.newlyBlocked.push(target);
      continue;
    }
    if (item.sha256 !== target.sha256 || item.constituentAssetId !== target.constituentAssetId || item.constituentRevision !== target.constituentRevision) {
      result.removed.push(item); result.added.push(target); continue;
    }
    if (item.projection.destination !== target.projection.destination) result.destinationChanged.push({ before: item, after: target });
    else result.retained.push(target);
  }
  for (const item of after.constituents) if (!previous.has(identity(item))) result.added.push(item);
  // A global collision/budget failure can prevent delivery even when individual items are supported.
  if (after.blocked && !before.blocked) {
    for (const item of after.constituents.filter(active)) {
      if (!result.newlyBlocked.some(blocked => identity(blocked) === identity(item))) result.newlyBlocked.push(item);
    }
    result.retained = result.retained.filter(item => !active(item));
    result.destinationChanged = result.destinationChanged.filter(item => !active(item.after));
  }
  return result;
}
