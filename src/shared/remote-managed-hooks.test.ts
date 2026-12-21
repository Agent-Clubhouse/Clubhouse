import { describe, expect, it } from 'vitest';
import { isManagedHookRequest, isRemoteHookReply, isRemoteHookRequest, isHookReview, isHookStatus } from './remote-managed-hooks';
import { MANAGED_HOOK_CAPABILITIES } from './managed-hook-types';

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
  it('keeps status and content surfaces distinct and rejects unbounded or open replies', () => {
    expect(isRemoteHookReply({ version: 1, capabilities: MANAGED_HOOK_CAPABILITIES, statuses: [] })).toBe(true);
    expect(isRemoteHookReply({ version: 1, capabilities: MANAGED_HOOK_CAPABILITIES, statuses: [], script: 'hidden' })).toBe(false);
    expect(isRemoteHookReply({ version: 1, capabilities: MANAGED_HOOK_CAPABILITIES, chunk: { offset: 0, data: 'A'.repeat(100000), nextOffset: 99999, complete: false } })).toBe(false);
    expect(isHookReview({ status: { state: 'approved' }, files: [] })).toBe(false);
    expect(isHookStatus({ state: 'approved', secretSettingId: 'forbidden' })).toBe(false);
  });
});
