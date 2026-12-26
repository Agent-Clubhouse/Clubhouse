import { describe, expect, it } from 'vitest';
import {
  executionPlanDigest,
  type AntigravityByteBudgetPreview,
  type ManagedPluginConstituentReceipt,
  type ProjectionPlanSummary,
} from '../../../shared/managed-agents-types';
import { compatibilityReceipt, pluginCarryOverDiff } from './compatibility';

const target = { provider: 'codex', runtime: 'chat', platform: 'darwin', adapterVersion: 1 };
const hash = 'a'.repeat(64);
const otherHash = 'b'.repeat(64);

function item(key: string, patch: Partial<ManagedPluginConstituentReceipt> = {}): ManagedPluginConstituentReceipt {
  return {
    pluginId: 'tools', pluginName: 'Tools', pluginRevision: 1, constituentKey: key,
    constituentKind: 'rule', constituentAssetId: key, constituentRevision: 1, sha256: hash,
    target, selected: true, excluded: false, compatibility: 'supported', reasons: [],
    projection: { destination: 'AGENTS.md' }, approval: 'approved', delivery: 'materialized',
    providerLoaded: 'confirmed', ...patch,
  };
}

function plan(constituents: ManagedPluginConstituentReceipt[] = [], patch: Partial<ProjectionPlanSummary> = {}): ProjectionPlanSummary {
  return {
    target, executionPlanDigest: executionPlanDigest(hash), blocked: false,
    reasons: [], plugins: [], constituents, inertConstituents: [], ...patch,
  };
}

describe('compatibilityReceipt', () => {
  it('preserves separate launch snapshots even when the caller later edits both plans', () => {
    const desired = plan([item('rule')]);
    const materialized = plan([item('rule', { delivery: 'not_materialized' })]);
    const receipt = compatibilityReceipt({ desired, materialized, running: true });
    expect(receipt).toEqual({
      version: 1, desired, materialized, running: materialized,
      matchesDesired: true, setupChanged: false, runningEvidence: 'recorded_at_start',
    });
    desired.constituents[0].projection.destination = 'other';
    materialized.executionPlanDigest.sha256 = otherHash;
    expect(receipt.desired.constituents[0].projection.destination).toBe('AGENTS.md');
    expect(receipt.materialized.executionPlanDigest.sha256).toBe(hash);
    expect(receipt.running.executionPlanDigest.sha256).toBe(hash);
  });

  it.each([{ version: 2 }, { algorithm: 'sha512' }, { sha256: otherHash }])(
    'detects a running plan mismatch in %j independently', (difference) => {
      const materialized = plan();
      // A launch recorded by another schema can carry a different version or algorithm.
      Object.assign(materialized.executionPlanDigest, difference);
      expect(compatibilityReceipt({ desired: plan(), materialized, running: true })).toMatchObject({
        running: materialized, matchesDesired: false, setupChanged: true, runningEvidence: 'recorded_at_start',
      });
    },
  );

  it.each([false, undefined])('compares stopped plans without claiming a running change (running=%s)', (running) => {
    const materialized = plan([], { executionPlanDigest: executionPlanDigest(otherHash) });
    expect(compatibilityReceipt({ desired: plan(), materialized, running })).toMatchObject({
      materialized, matchesDesired: false, setupChanged: false, running: null, runningEvidence: 'not_confirmed',
    });
  });

  it('distinguishes a known empty plan from unknown desired or missing launch evidence', () => {
    const empty = plan();
    expect(compatibilityReceipt({ desired: empty, materialized: empty }).matchesDesired).toBe(true);
    expect(compatibilityReceipt({ materialized: empty, running: true })).toMatchObject({
      desired: null, running: empty, matchesDesired: null, setupChanged: false, runningEvidence: 'recorded_at_start',
    });
    expect(compatibilityReceipt({ desired: empty, running: true })).toMatchObject({
      materialized: null, running: null, matchesDesired: null, setupChanged: false, runningEvidence: 'not_confirmed',
    });
  });

  it('discards failed materialization even if marked running', () => {
    const desired = plan();
    expect(compatibilityReceipt({ desired, materialized: plan(), deliveryFailed: true, running: true })).toEqual({
      version: 1, desired, materialized: null, running: null,
      matchesDesired: null, setupChanged: false, runningEvidence: 'not_confirmed',
    });
  });
});

describe('pluginCarryOverDiff', () => {
  it('reports signed budget changes only with evidence from both plans', () => {
    function budget(bytes: number): AntigravityByteBudgetPreview {
      return {
        file: 'GEMINI.md', bytes, maxBytes: 100, remainingBytes: 100 - bytes, fits: true,
        estimated: false, status: 'within_per_file_limit_aggregate_unverified', contributions: [],
      };
    }
    const before = plan([], { antigravityBudget: budget(70) });
    const after = plan([], { antigravityBudget: budget(0) });
    expect(pluginCarryOverDiff(before, after).antigravityBudgetDelta).toEqual({ before: 70, after: 0, delta: -70 });
    expect(pluginCarryOverDiff(before, plan()).antigravityBudgetDelta).toBeNull();
    expect(pluginCarryOverDiff(plan(), after).antigravityBudgetDelta).toBeNull();
  });

  it('matches by plugin and constituent key, keeping the new receipt for unchanged content', () => {
    // Colons are valid in either field, so joining the pair with ':' would conflate these.
    const gone = item('docs:setup', { pluginId: 'core', constituentAssetId: 'setup' });
    const added = item('setup', { pluginId: 'core:docs' });
    const kept = item('keep', { pluginRevision: 2 });
    const moved = item('move', { projection: { destination: 'other' } });
    expect(pluginCarryOverDiff(plan([gone, item('keep'), item('move')]), plan([moved, kept, added]))).toEqual({
      retained: [kept], destinationChanged: [{ before: item('move'), after: moved }],
      added: [added], removed: [gone], newlyBlocked: [], newlyInert: [], antigravityBudgetDelta: null,
    });
  });

  it('treats changes of digest, asset or revision as replacements before considering moves', () => {
    const before = [item('digest'), item('asset'), item('revision')];
    const after = [
      item('digest', { sha256: otherHash, projection: { destination: 'new' } }),
      item('asset', { constituentAssetId: 'other' }),
      item('revision', { constituentRevision: 2 }),
    ];
    expect(pluginCarryOverDiff(plan(before), plan(after))).toEqual({
      removed: before, added: after, retained: [], destinationChanged: [],
      newlyInert: [], newlyBlocked: [], antigravityBudgetDelta: null,
    });
  });

  it('separates intentional inactivity from blocked delivery, ahead of content and destination changes', () => {
    const inert = [
      item('off', { selected: false }), item('excluded', { excluded: true }),
      item('inert', { compatibility: 'unsupported' }),
    ];
    const blocked = [
      item('partial', { compatibility: 'partial' }),
      item('conflict', { reasons: [{ code: 'scope_violation', message: 'Invalid scope', affectedItems: [] }] }),
      item('missing', { projection: {}, sha256: otherHash }),
      item('inert', { pluginId: 'other', projection: { destination: '' } }),
    ];
    const all = [...inert, ...blocked];
    const before = plan(all.map(i => item(i.constituentKey, { pluginId: i.pluginId })));
    const after = plan(all, { inertConstituents: [{
      pluginId: 'tools', constituentKey: 'inert', kind: 'rule', excluded: false,
      reason: 'scoped_rule_unsupported', message: 'Unsupported rule',
    }] });
    expect(pluginCarryOverDiff(before, after)).toEqual({
      newlyInert: inert, newlyBlocked: blocked, retained: [], destinationChanged: [],
      removed: [], added: [], antigravityBudgetDelta: null,
    });
  });

  it('moves only active items into the global block once and preserves inactive moves and retentions', () => {
    const kept = item('keep');
    const moved = item('move', { projection: { destination: 'new' } });
    const excluded = item('excluded', { excluded: true });
    const inactiveMove = item('inactive', { selected: false });
    const stillInactive = { ...inactiveMove, projection: {} };
    const individual = item('blocked', { compatibility: 'unsupported' });
    const added = item('blocked', { pluginId: 'other' });
    const before = plan([kept, item('move', { projection: {} }), excluded, inactiveMove, item('blocked')]);
    const after = plan([kept, moved, excluded, stillInactive, individual, added, { ...kept }], { blocked: true });
    expect(pluginCarryOverDiff(before, after)).toEqual({
      newlyBlocked: [individual, kept, moved, added], newlyInert: [],
      retained: [excluded], destinationChanged: [{ before: inactiveMove, after: stillInactive }],
      added: [added], removed: [], antigravityBudgetDelta: null,
    });
    expect(pluginCarryOverDiff({ ...before, blocked: true }, after).newlyBlocked).toEqual([individual]);
  });
});
