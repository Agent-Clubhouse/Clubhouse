import { describe, expect, it } from 'vitest';
import { combineHookDecision, dispatchProtectedHook, hookCapability, nativeHookEvent, protectedCompositionContract,
  translateHookMatcher, protectedMandatoryHandlers, type HostHookDecision, type PluginHookDecision } from './managed-hook-contract';
import { hookInput, TEST_HOOK_EVIDENCE } from '../services/managed-agents/__fixtures__/plugin-hooks';
import { MANAGED_HOOK_EVENTS } from '../../shared/managed-hook-types';
import { BUILTIN_PROVIDER_IDS } from '../../shared/providers/descriptors';

describe('protected mandatory host composition', () => {
  const decisions: PluginHookDecision[] = ['allow', 'observe', 'deny', 'failed', 'timed_out', 'malformed', 'cancelled'];
  const hostDecisions: HostHookDecision[] = ['allow', 'deny', 'pending'];
  it.each(hostDecisions)('cannot override host %s with any plugin outcome', host => {
    for (const plugin of decisions) expect(combineHookDecision(host, plugin)).toBe(host === 'allow' ? ['allow', 'observe'].includes(plugin) ? 'allow' : 'deny' : host);
  });
  it('runs mandatory checks before plugin code and accounting after errors/short circuits', async () => {
    const calls: string[] = [];
    const result = await dispatchProtectedHook(async () => { calls.push('mandatory'); return 'allow'; },
      async () => { calls.push('plugin'); throw new Error('untrusted-output'); }, async () => { calls.push('accounted'); });
    expect(result).toBe('deny'); expect(calls).toEqual(['mandatory', 'plugin', 'accounted']);
    calls.length = 0;
    expect(await dispatchProtectedHook(async () => { calls.push('mandatory'); return 'pending'; }, async () => { calls.push('plugin'); return 'allow'; },
      async () => { calls.push('accounted'); })).toBe('pending');
    expect(calls).toEqual(['mandatory', 'accounted']);
  });
  it('denies mandatory-check and accounting failures without exposing native errors', async () => {
    expect(await dispatchProtectedHook(async () => { throw new Error('private-native-error'); }, async () => 'allow', async () => {})).toBe('deny');
    expect(await dispatchProtectedHook(async () => 'allow', async () => 'allow', async () => { throw new Error('accounting-error'); })).toBe('deny');
  });
  it.each(BUILTIN_PROVIDER_IDS)('never treats %s status support as command/permission evidence', provider => {
    for (const event of MANAGED_HOOK_EVENTS) expect(hookCapability({ ...hookInput().hook, event }, { provider, runtime: 'terminal', platform: 'darwin' })).toBeNull();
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
    const input = hookInput();
    const windows = { ...TEST_HOOK_EVIDENCE[0], provider: 'antigravity-cli', event: 'tool.before' as const, platform: 'win32' };
    expect(hookCapability({ ...input.hook, event: 'tool.before' }, { provider: windows.provider, runtime: windows.runtime, platform: windows.platform }, [windows])).toBeNull();
    expect(hookCapability({ ...input.hook, event: 'unknown' }, input.target, TEST_HOOK_EVIDENCE)).toBeNull();
    expect(hookCapability({ ...input.hook, unsupportedFields: { type: 'prompt', continue: true } }, input.target, TEST_HOOK_EVIDENCE)).toBeNull();
    expect(hookCapability({ ...input.hook, outputContract: 'source-specific' }, input.target, TEST_HOOK_EVIDENCE)).toBeNull();
  });
  it('requires explicit tool dialect maps and refuses to widen untranslatable matchers', () => {
    const exact = { language: 'exact' as const, dialect: 'claude', pattern: 'Bash' };
    expect(() => translateHookMatcher(exact, 'claude', 'codex')).toThrow('cannot be translated');
    expect(translateHookMatcher(exact, 'claude', 'codex', { Bash: 'run_command' })).toEqual({ language: 'exact', dialect: 'codex', pattern: 'run_command' });
    expect(() => translateHookMatcher({ language: 'regex', dialect: 'claude', pattern: '^(Bash+)+$' }, 'claude', 'claude')).toThrow('bounded');
    expect(() => translateHookMatcher({ language: 'regex', dialect: 'claude', pattern: '^Bash$' }, 'claude', 'codex')).toThrow('bounded');
  });
});
