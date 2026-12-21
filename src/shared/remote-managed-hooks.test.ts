import { describe, expect, it } from 'vitest';
import { MANAGED_HOOK_REMOTE_CAPABILITIES, isManagedHookRequest, isRemoteHookReply, isRemoteHookRequest, isHookReview, isHookFinalPlan, isHookStatus } from './remote-managed-hooks';
import { MANAGED_HOOK_CAPABILITIES } from './managed-hook-types';
import { hookInput } from '../main/services/managed-agents/__fixtures__/plugin-hooks';

describe('strict hook wire contract', () => {
  it('refuses paths, content, bindings, authority tokens and unknown operations in control requests', () => {
    const request = { version: 1, action: 'propose', pluginId: 'plugin', constituentKey: 'hook' };
    expect(isRemoteHookRequest(request)).toBe(true);
    for (const field of ['path', 'command', 'env', 'approval', 'confirmationToken', 'bindings', 'script', 'secretSettingId']) expect(isRemoteHookRequest({ ...request, [field]: 'forbidden' })).toBe(false);
    expect(isRemoteHookRequest({ ...request, pluginId: '../other' })).toBe(false);
    expect(isRemoteHookRequest({ ...request, action: 'execute' })).toBe(false);
    expect(isManagedHookRequest({ action: 'propose', pluginId: 'plugin', constituentKey: 'hook' })).toBe(true);
    expect(isManagedHookRequest({ action: 'approve', pluginId: 'plugin', constituentKey: 'hook', reviewId: 'record', expectedDigest: 'a'.repeat(64) })).toBe(true);
  });
  it('requires the complete closed final-plan schema and excludes host paths/bindings', () => {
    const plan = hookInput().finalPlan;
    expect(isHookFinalPlan(plan)).toBe(true);
    for (const key of ['binding', 'admissionBinding', 'secretSettingId', 'callbackChannel', 'path']) expect(isHookFinalPlan({ ...plan, [key]: 'forbidden' })).toBe(false);
    expect(isHookFinalPlan({ ...plan, target: { ...plan.target, path: '/Users/private' } })).toBe(false);
    expect(isHookFinalPlan({ ...plan, nativeIsolation: { ...plan.nativeIsolation, witness: 'host-generation' } })).toBe(false);
    expect(isHookFinalPlan({ ...plan, projection: { ...plan.projection, instructions: { ...plan.projection.instructions, destination: '/Users/private/CLAUDE.md' } } })).toBe(false);
    expect(isHookFinalPlan({ ...plan, provenance: [{ ...plan.provenance[0], repositoryUrl: 'https://user:secret@example.test/repository' }] })).toBe(false);
    const { target, ...incomplete } = plan;
    expect(isHookFinalPlan(incomplete)).toBe(false);
    expect(target.provider).toBe('claude-code');
  });
  it('keeps status and content surfaces distinct and rejects unbounded or open replies', () => {
    expect(isRemoteHookReply({ version: 1, capabilities: MANAGED_HOOK_REMOTE_CAPABILITIES, statuses: [] })).toBe(true);
    expect(isRemoteHookReply({ version: 1, capabilities: MANAGED_HOOK_CAPABILITIES, statuses: [] })).toBe(false);
    expect(isRemoteHookReply({ version: 1, capabilities: { ...MANAGED_HOOK_REMOTE_CAPABILITIES, completeContentRequired: false }, statuses: [] })).toBe(false);
    expect(isRemoteHookReply({ version: 1, capabilities: MANAGED_HOOK_REMOTE_CAPABILITIES, statuses: [], script: 'hidden' })).toBe(false);
    expect(isRemoteHookReply({ version: 1, capabilities: MANAGED_HOOK_REMOTE_CAPABILITIES, chunk: { offset: 0, data: 'A'.repeat(100000), nextOffset: 99999, complete: false } })).toBe(false);
    expect(isHookReview({ status: { state: 'approved' }, files: [] })).toBe(false);
    expect(isHookStatus({ state: 'approved', secretSettingId: 'forbidden' })).toBe(false);
  });
});
