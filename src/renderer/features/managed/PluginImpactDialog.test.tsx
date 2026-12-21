import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { executionPlanDigest, type ManagedPluginImpactPreview, type ProjectionPlanSummary } from '../../../shared/managed-agents-types';
import { ANTIGRAVITY_PROVIDER_ID } from '../../../shared/providers/antigravity';
import { PluginImpactDialog } from './ImpactDialog';

function impact(blocked = false): ManagedPluginImpactPreview {
  const plan: ProjectionPlanSummary = {
    target: { provider: ANTIGRAVITY_PROVIDER_ID, platform: 'darwin', runtime: 'terminal', adapterVersion: 1 },
    executionPlanDigest: executionPlanDigest('a'.repeat(64)), blocked,
    reasons: blocked ? [{ code: 'skill_folder_collision', message: 'Review skill folder collision', affectedItems: ['shared:review'] }] : [],
    plugins: [{ id: 'shared', name: 'Shared', enabled: true, blocked: false, revision: 2, bundleSha256: 'b'.repeat(64), excludedConstituents: ['hook'] }],
    constituents: [], inertConstituents: [{ pluginId: 'shared', constituentKey: 'hook', excluded: true, kind: 'hook', reason: 'hook_execution_disabled', message: 'Hooks remain inert.' }],
    instructionOrder: ['block', 'shared:style'],
    antigravityBudget: { file: 'AGENTS.md', bytes: 24000, maxBytes: 24000, remainingBytes: 0, estimated: false, fits: true,
      status: 'within_per_file_limit_aggregate_unverified', contributions: [] },
  };
  return { pluginId: 'shared', operation: 'reimport', expectedSourceDigest: 'c'.repeat(64), targetPlanDigest: 'd'.repeat(64),
    blocked, unknownImpact: false, ...(blocked ? {} : { confirmationToken: 'review-token' }),
    consumers: [{ kind: 'agent', id: 'agent', name: 'Running agent', projectId: 'project', running: true,
      paths: ['direct', 'template'], consumerDigest: 'e'.repeat(64), before: [plan], after: [plan],
      carryOver: [{ retained: [], destinationChanged: [], newlyBlocked: [], newlyInert: [], removed: [], added: [],
        antigravityBudgetDelta: { before: 23999, after: 24000, delta: 1 } }] }],
  };
}

describe('shared plugin impact review', () => {
  it('shows exact consumer paths, UTF-8 budget, order, inert count and plan identity before confirming', () => {
    const confirm = vi.fn();
    render(<PluginImpactDialog preview={impact()} onConfirm={confirm} onCancel={() => {}} />);
    const dialog = screen.getByTestId('plugin-impact-dialog');
    expect(dialog.textContent).toContain('Running agent');
    expect(dialog.textContent).toContain('Referenced via direct and template');
    expect(dialog.textContent).toContain('24,000 / 24,000');
    expect(dialog.textContent).toContain('block → shared:style');
    expect(dialog.textContent).toContain('1 inert');
    expect(dialog.textContent).toContain('a'.repeat(64));
    expect(within(dialog).queryByRole('checkbox')).toBeNull();
    expect(confirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm reimport' }));
    expect(confirm).toHaveBeenCalledOnce();
  });

  it.each(['blocked', 'unknown', 'missing-token'] as const)('disables confirmation for %s impact', state => {
    const preview = impact(state === 'blocked');
    if (state === 'unknown') { preview.unknownImpact = true; preview.blocked = true; }
    if (state === 'missing-token') delete preview.confirmationToken;
    const confirm = vi.fn();
    render(<PluginImpactDialog preview={preview} onConfirm={confirm} onCancel={() => {}} />);
    const button = screen.getByRole('button', { name: 'Confirm reimport' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true); fireEvent.click(button); expect(confirm).not.toHaveBeenCalled();
    if (state === 'blocked') expect(screen.getByText('Review skill folder collision')).toBeTruthy();
    if (state === 'unknown') expect(screen.getByText(/Consumer impact could not be verified/)).toBeTruthy();
  });
});
