import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { ManagedHookReview, ManagedHookStatus } from '../../../shared/managed-hook-types';
import { PluginHookReviewPanel } from './PluginHookReviewPanel';

const status = (): ManagedHookStatus => ({ pluginId: 'plugin', constituentKey: 'guard', executionPlanDigest: { version: 1, algorithm: 'sha256', sha256: 'a'.repeat(64) },
  state: 'unapproved', registration: 'not_registered', lastInvocation: 'never', capability: 'unsupported', reason: 'provider_confinement_evidence_unavailable', reviewId: null, expiresAt: null });
let review: ManagedHookReview;
beforeEach(() => {
  review = { status: { ...status(), state: 'reviewed', reviewId: 'review' }, event: 'tool.before', cadence: 'every-tool', matcher: { language: 'all' }, projectedMatcher: null,
    nativeMapping: 'PreToolUse', sourceContract: 'clubhouse', projectedInput: 'unsupported', projectedOutput: 'unsupported', command: 'node', args: ['guard.js'], interpreter: 'node',
    timeoutSeconds: 30, asynchronous: false, failure: 'deny', cwd: 'bundle-root', envNames: [], writableBindings: [], restrictions: ['private immutable bundle'],
    files: [{ path: 'guard.js', content: '<script>untrusted()</script>', encoding: 'utf8', executable: false, sha256: 'b'.repeat(64) }] };
  window.clubhouse.managed.listPluginHooks = vi.fn<typeof window.clubhouse.managed.listPluginHooks>().mockResolvedValue({ ok: true, value: [status()] });
  window.clubhouse.managed.pluginHookAction = vi.fn<typeof window.clubhouse.managed.pluginHookAction>().mockImplementation(async (_project, _agent, request) => ({ ok: true,
    value: request.action === 'review' ? { review } : { status: { ...status(), reviewId: 'review', state: request.action === 'deny' ? 'denied' : request.action === 'revoke' ? 'revoked' : 'proposed' } } }));
});

describe('complete inert Needs you hook review', () => {
  it('displays full code and digest as inert text, with unsupported approval disabled', async () => {
    const { container } = render(<PluginHookReviewPanel projectPath="/repo" agentId="agent" />);
    await screen.findByText(/guard: unapproved/);
    fireEvent.click(screen.getByRole('button', { name: 'Review complete hook plan' }));
    const region = await screen.findByRole('region', { name: 'Complete inert hook plan' });
    expect(region.textContent).toContain('<script>untrusted()</script>');
    expect(region.textContent).toContain('b'.repeat(64));
    expect(container.querySelector('script')).toBeNull();
    expect((screen.getByRole('button', { name: 'Approve exact hook plan' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Deny hook' }));
    await screen.findByText(/guard: denied/);
  });
  it('can revoke a proposed record without an execution grant', async () => {
    render(<PluginHookReviewPanel projectPath="/repo" agentId="agent" />);
    await screen.findByText(/guard: unapproved/);
    fireEvent.click(screen.getByRole('button', { name: 'Review complete hook plan' }));
    await screen.findByRole('region', { name: 'Complete inert hook plan' });
    fireEvent.click(screen.getByRole('button', { name: 'Revoke hook approval' }));
    await screen.findByText(/guard: revoked/);
    expect(window.clubhouse.managed.pluginHookAction).toHaveBeenLastCalledWith('/repo', 'agent', expect.objectContaining({ action: 'revoke', expectedDigest: 'a'.repeat(64) }));
  });
});
