import { FieldLabel, textareaClass } from '../agentSettingsUi';
import type { PermissionRulesSettings } from './usePermissionRules';

export function PermissionsPage({ supported, permissions, disabled }: {
  /** Whether the agent's CLI has allow and deny rules. */
  supported: boolean;
  permissions: PermissionRulesSettings;
  disabled: boolean;
}) {
  if (!supported) return <p>Allow and deny rules are not supported by this CLI. Use its native access controls.</p>;
  if (permissions.source === 'failed') return <p role="alert">Permission rules are unavailable. Check the settings file and file access, then refresh before editing.</p>;
  if (permissions.source !== 'ready') return null;
  return (
    <div className="mt-1.5">
      <FieldLabel htmlFor="agent-settings-perm-allow">Allowed tools, one per line</FieldLabel>
      <textarea
        id="agent-settings-perm-allow"
        value={permissions.value.allow}
        onChange={(e) => permissions.edit({ allow: e.target.value })}
        disabled={disabled}
        placeholder={'Bash(git checkout:*)\nBash(git pull:*)\nBash(npm run:*)'}
        className={`${textareaClass} h-[104px]`}
        spellCheck={false}
      />
      <div className="h-3.5" />
      <FieldLabel htmlFor="agent-settings-perm-deny">Denied tools, one per line</FieldLabel>
      <textarea
        id="agent-settings-perm-deny"
        value={permissions.value.deny}
        onChange={(e) => permissions.edit({ deny: e.target.value })}
        disabled={disabled}
        placeholder={'WebFetch\nBash(curl *)\nRead(./.env)'}
        className={`${textareaClass} h-[82px]`}
        spellCheck={false}
      />
      {permissions.error && <p role="alert" className="text-xs text-ctp-error mt-1">{permissions.error}</p>}
    </div>
  );
}
