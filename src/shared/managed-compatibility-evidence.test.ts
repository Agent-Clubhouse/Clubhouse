import { describe, expect, it } from 'vitest';
import { executionPlanDigest, type ManagedCompatibilityReceipt, type ManagedPluginCarryOverDiff } from './managed-agents-types';
import { BUILTIN_PROVIDER_IDS } from './providers/descriptors';
import { isManagedCompatibilityReceipt, isManagedPluginCarryOverDiff } from './managed-compatibility-evidence';

function receipt(): ManagedCompatibilityReceipt {
  return { version: 1, desired: { target: { provider: BUILTIN_PROVIDER_IDS[0], runtime: 'terminal', platform: 'darwin', adapterVersion: 1 },
    executionPlanDigest: executionPlanDigest('a'.repeat(64)), blocked: false, reasons: [], plugins: [], constituents: [], inertConstituents: [], instructionOrder: [] },
  materialized: null, running: null, matchesDesired: null, setupChanged: false, runningEvidence: 'not_confirmed' };
}
describe('compatibility evidence metadata boundary', () => {
  it('accepts complete safe metadata and refuses future or incomplete receipts', () => {
    expect(isManagedCompatibilityReceipt(receipt())).toBe(true);
    expect(isManagedCompatibilityReceipt({ ...receipt(), version: 2 })).toBe(false);
    expect(isManagedCompatibilityReceipt({ ...receipt(), executionApprovals: ['private'] })).toBe(false);
    const value = receipt();
    expect(isManagedCompatibilityReceipt({ ...value, desired: { ...value.desired!, executionPlanDigest: undefined } })).toBe(false);
  });
  it('accepts the hook review rows a paired beta may still send, and nothing beyond them', () => {
    const value = receipt();
    const row = { pluginId: 'plugin', constituentKey: 'hook:0', executionPlanDigest: executionPlanDigest('b'.repeat(64)), state: 'proposed',
      registration: 'not_registered', lastInvocation: 'never', capability: 'unsupported', reason: 'needs_you_exact_plan', reviewId: 'review-1', expiresAt: 1 };
    const withHooks = (hooks: unknown[]) => isManagedCompatibilityReceipt({ ...value, desired: { ...value.desired!, hooks } });
    expect(withHooks([])).toBe(true);
    expect(withHooks([row])).toBe(true);
    expect(withHooks([{ ...row, secretSettingId: 'forbidden' }])).toBe(false);
    expect(withHooks([{ state: 'approved' }])).toBe(false);
  });
  it('validates every item and the exact budget delta without silently dropping future fields', () => {
    const diff: ManagedPluginCarryOverDiff = { retained: [], destinationChanged: [], newlyBlocked: [], newlyInert: [], removed: [], added: [],
      antigravityBudgetDelta: { before: 23999, after: 24000, delta: 1 } };
    expect(isManagedPluginCarryOverDiff(diff)).toBe(true);
    expect(isManagedPluginCarryOverDiff({ ...diff, retained: [{ unknown: true }] })).toBe(false);
    expect(isManagedPluginCarryOverDiff({ ...diff, antigravityBudgetDelta: { before: 23999, after: 24000, delta: 0 } })).toBe(false);
    expect(isManagedPluginCarryOverDiff({ ...diff, executionApprovals: ['private'] })).toBe(false);
  });
});
