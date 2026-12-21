import { isHookStatus } from './remote-managed-hooks';
/** Strict safe metadata readers for itemized compatibility returned by a target host. */
import type { ManagedCompatibilityReceipt, ManagedPluginCarryOverDiff, ManagedPluginConstituentReceipt, ProjectionPlanSummary } from './managed-agents-types';
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const closed = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).every(key => keys.includes(key));
const text = (value: unknown): value is string => typeof value === 'string' && value.length <= 4096;
const integer = (value: unknown): value is number => Number.isSafeInteger(value);
const hash = (value: unknown) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const list = (value: unknown, check: (item: unknown) => boolean) => Array.isArray(value) && value.length <= 200000 && value.every(check);
const target = (value: unknown) => record(value) && closed(value, ['provider', 'runtime', 'platform', 'adapterVersion']) && text(value.provider) && text(value.runtime) && text(value.platform) && integer(value.adapterVersion) && value.adapterVersion > 0;
const reason = (value: unknown) => record(value) && closed(value, ['code', 'message', 'affectedItems']) && text(value.code) && text(value.message) && list(value.affectedItems, text);
const relative = (value: unknown) => text(value) && !/^(?:[\\/]|[A-Za-z]:)/.test(value) && !value.split(/[\\/]/).includes('..');
function constituent(value: unknown): value is ManagedPluginConstituentReceipt {
  return record(value) && closed(value, ['pluginId', 'pluginName', 'pluginRevision', 'constituentKey', 'constituentKind', 'constituentAssetId', 'constituentRevision', 'sha256', 'target', 'compatibility', 'reasons', 'projection', 'selected', 'excluded', 'approval', 'delivery', 'providerLoaded']) && text(value.pluginId) && text(value.pluginName) && integer(value.pluginRevision) && value.pluginRevision >= 0
    && text(value.constituentKey) && ['skill', 'rule', 'mcp', 'hook'].includes(String(value.constituentKind))
    && text(value.constituentAssetId) && integer(value.constituentRevision) && value.constituentRevision >= 1 && hash(value.sha256)
    && target(value.target) && ['supported', 'partial', 'unsupported'].includes(String(value.compatibility)) && list(value.reasons, reason)
    && record(value.projection) && closed(value.projection, ['destination', 'semanticConversion', 'instructionBytes']) && (value.projection.destination === undefined || relative(value.projection.destination))
    && (value.projection.semanticConversion === undefined || text(value.projection.semanticConversion))
    && (value.projection.instructionBytes === undefined || integer(value.projection.instructionBytes) && value.projection.instructionBytes >= 0)
    && typeof value.selected === 'boolean' && typeof value.excluded === 'boolean'
    && ['not_required', 'needs_review', 'approved', 'stale', 'denied'].includes(String(value.approval))
    && ['not_materialized', 'materialized', 'failed'].includes(String(value.delivery))
    && ['confirmed', 'not_in_report', 'awaiting_report', 'not_confirmed'].includes(String(value.providerLoaded));
}
export function isProjectionPlanSummary(value: unknown): value is ProjectionPlanSummary {
  if (!record(value) || !closed(value, ['target', 'executionPlanDigest', 'blocked', 'reasons', 'plugins', 'constituents', 'inertConstituents', 'antigravityBudget', 'instructionOrder', 'hooks']) || !target(value.target) || !record(value.executionPlanDigest) || !closed(value.executionPlanDigest, ['version', 'algorithm', 'sha256']) || value.executionPlanDigest.version !== 1
    || value.executionPlanDigest.algorithm !== 'sha256' || !hash(value.executionPlanDigest.sha256) || typeof value.blocked !== 'boolean'
    || !list(value.reasons, reason) || !list(value.constituents, constituent)
    || !list(value.plugins, item => record(item) && closed(item, ['id', 'name', 'revision', 'bundleSha256', 'enabled', 'excludedConstituents', 'blocked']) && text(item.id) && text(item.name) && integer(item.revision) && item.revision >= 0
      && (item.bundleSha256 === '' || hash(item.bundleSha256)) && typeof item.enabled === 'boolean' && typeof item.blocked === 'boolean' && list(item.excludedConstituents, text))
    || !list(value.inertConstituents, item => record(item) && closed(item, ['pluginId', 'constituentKey', 'kind', 'excluded', 'reason', 'message']) && text(item.pluginId) && text(item.constituentKey)
      && ['rule', 'mcp', 'hook'].includes(String(item.kind)) && typeof item.excluded === 'boolean' && text(item.reason) && text(item.message))
    || value.hooks !== undefined && !list(value.hooks, isHookStatus)
    || value.instructionOrder !== undefined && !list(value.instructionOrder, text)) return false;
  if (value.antigravityBudget !== undefined) {
    const budget = value.antigravityBudget;
    if (!record(budget) || !closed(budget, ['file', 'bytes', 'maxBytes', 'remainingBytes', 'fits', 'estimated', 'status', 'contributions']) || !relative(budget.file) || !integer(budget.bytes) || budget.bytes < 0 || !integer(budget.maxBytes) || budget.maxBytes <= 0
      || !integer(budget.remainingBytes) || budget.remainingBytes !== budget.maxBytes - budget.bytes || typeof budget.fits !== 'boolean'
      || budget.fits !== (budget.bytes <= budget.maxBytes) || typeof budget.estimated !== 'boolean'
      || !['within_per_file_limit_aggregate_unverified', 'exceeds_per_file_limit'].includes(String(budget.status))
      || !list(budget.contributions, item => record(item) && closed(item, ['source', 'id', 'name', 'pluginId', 'constituentKey', 'bytes']) && ['block', 'plugin_rule'].includes(String(item.source)) && text(item.id) && text(item.name)
        && integer(item.bytes) && item.bytes >= 0 && (item.pluginId === undefined || text(item.pluginId)) && (item.constituentKey === undefined || text(item.constituentKey)))) return false;
  }
  return true;
}
export function isManagedCompatibilityReceipt(value: unknown): value is ManagedCompatibilityReceipt {
  return record(value) && closed(value, ['version', 'desired', 'materialized', 'running', 'matchesDesired', 'setupChanged', 'runningEvidence']) && value.version === 1 && [value.desired, value.materialized, value.running].every(item => item === null || isProjectionPlanSummary(item))
    && (value.matchesDesired === null || typeof value.matchesDesired === 'boolean') && typeof value.setupChanged === 'boolean'
    && ['recorded_at_start', 'not_confirmed'].includes(String(value.runningEvidence));
}
export function isManagedPluginCarryOverDiff(value: unknown): value is ManagedPluginCarryOverDiff {
  if (!record(value) || !closed(value, ['retained', 'destinationChanged', 'newlyBlocked', 'newlyInert', 'removed', 'added', 'antigravityBudgetDelta']) || !['retained', 'newlyBlocked', 'newlyInert', 'removed', 'added'].every(key => list(value[key], constituent))
    || !list(value.destinationChanged, item => record(item) && closed(item, ['before', 'after']) && constituent(item.before) && constituent(item.after))) return false;
  const budget = value.antigravityBudgetDelta;
  return budget === null || record(budget) && closed(budget, ['before', 'after', 'delta']) && integer(budget.before) && integer(budget.after) && integer(budget.delta) && budget.delta === budget.after - budget.before;
}
