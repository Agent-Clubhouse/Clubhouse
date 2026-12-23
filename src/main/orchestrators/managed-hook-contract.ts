/** Host-owned semantic contracts, distinct from status-hook availability. */
import type { HookAssetPayload } from '../../shared/asset-catalog-types';
import type { ManagedHookEvent } from '../../shared/managed-hook-types';
import { ANTIGRAVITY_PROVIDER_ID } from '../../shared/providers/antigravity';

const MAPPINGS: Readonly<Record<string, Partial<Record<ManagedHookEvent, string>>>> = {
  'claude-code': { 'session.start': 'SessionStart', 'tool.before': 'PreToolUse', 'tool.after': 'PostToolUse', 'tool.failure': 'PostToolUseFailure',
    'turn.stop': 'Stop', 'user.prompt': 'UserPromptSubmit', 'permission.request': 'PermissionRequest', 'context.after_compact': 'PostCompact' },
  'codex-cli': { 'session.start': 'SessionStart', 'tool.before': 'PreToolUse', 'tool.after': 'PostToolUse', 'turn.stop': 'Stop',
    'session.end': 'SessionEnd', 'user.prompt': 'UserPromptSubmit', 'permission.request': 'PermissionRequest', 'context.after_compact': 'PostCompact' },
  'copilot-cli': { 'session.start': 'sessionStart', 'tool.before': 'preToolUse', 'tool.after': 'postToolUse', 'turn.stop': 'agentStop',
    'session.end': 'sessionEnd', 'user.prompt': 'userPromptSubmitted', 'permission.request': 'permissionRequest' },
  [ANTIGRAVITY_PROVIDER_ID]: { 'session.start': 'SessionStart', 'tool.before': 'PreToolUse', 'tool.after': 'PostToolUse',
    'turn.stop': 'Stop', 'model.before': 'PreInvocation', 'model.after': 'PostInvocation' },
};
export function nativeHookEvent(provider: string, event: HookAssetPayload['event']): string | null {
  return Object.prototype.hasOwnProperty.call(MAPPINGS, provider) ? MAPPINGS[provider][event as ManagedHookEvent] ?? null : null;
}
export function protectedCompositionContract(provider: string) {
  return { version: 'protected-composition-v1', provider, mandatoryFirst: true, pluginCanReplace: false,
    pluginCanExclude: false, pluginCanOverwriteArray: false, callbackCredentials: 'host-only',
    permissionEvent: nativeHookEvent(provider, 'permission.request'),
    mandatoryHandlers: provider === 'codex-cli' ? ['hooks.PermissionRequest:host-array']
      : provider === 'claude-code' ? ['PermissionRequest:host-handler']
        : provider === 'copilot-cli' ? ['permissionRequest:merged-host-handlers'] : ['clubhouse-status:observational'],
    statusIsPermissionEnforcement: false, failure: 'deny', cleanup: 'ownership-receipt-only' };
}
/** Sole constructor for the provider's mandatory permission entries. Plugin entries never enter this array. */
export function protectedMandatoryHandlers<T>(provider: string, nativeEvent: string, mandatory: readonly T[]): T[] {
  if (nativeHookEvent(provider, 'permission.request') !== nativeEvent || mandatory.length === 0) throw new Error('Mandatory permission composition is unavailable.');
  return [...mandatory];
}
