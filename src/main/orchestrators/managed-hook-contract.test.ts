import { describe, expect, it } from 'vitest';
import { nativeHookEvent, protectedCompositionContract, protectedMandatoryHandlers } from './managed-hook-contract';
import { BUILTIN_PROVIDER_IDS } from '../../shared/providers/descriptors';

describe('protected mandatory host composition', () => {
  it.each(BUILTIN_PROVIDER_IDS)('keeps the %s host handlers first and out of a plugin\'s reach', provider => {
    expect(protectedCompositionContract(provider)).toMatchObject({ mandatoryFirst: true, pluginCanReplace: false, pluginCanExclude: false,
      pluginCanOverwriteArray: false, statusIsPermissionEnforcement: false, callbackCredentials: 'host-only' });
  });
  it('keeps mandatory arrays independent of plugin exclusions, updates and same-event collisions', () => {
    const mandatory = [{ id: 'clubhouse-permission', command: 'private-host-callback' }];
    const composed = protectedMandatoryHandlers('claude-code', 'PermissionRequest', mandatory);
    mandatory.length = 0;
    expect(composed).toHaveLength(1);
    expect(composed[0].id).toBe('clubhouse-permission');
    expect(() => protectedMandatoryHandlers('codex-cli', 'PermissionRequest', [])).toThrow('Mandatory');
    expect(() => protectedMandatoryHandlers('copilot-cli', 'wrong-event', composed)).toThrow('Mandatory');
  });
  it('keeps Claude/Codex/Copilot mandatory handlers and observational Antigravity distinct', () => {
    expect(protectedCompositionContract('claude-code').mandatoryHandlers).toContain('PermissionRequest:host-handler');
    expect(protectedCompositionContract('codex-cli').mandatoryHandlers).toContain('hooks.PermissionRequest:host-array');
    expect(protectedCompositionContract('copilot-cli').mandatoryHandlers).toContain('permissionRequest:merged-host-handlers');
    expect(nativeHookEvent('antigravity-cli', 'permission.request')).toBeNull();
  });
});
