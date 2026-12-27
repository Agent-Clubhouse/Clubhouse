import { useState } from 'react';
import { isAgentAppDefaultsSnapshot, type AppPreference, type AppStored } from '../../../shared/remote-agent-app-defaults';
import { providerDescriptor } from '../../../shared/providers/descriptors';
import { accessLabel, isAccessLevel } from '../../../shared/agent-access';
import { textRole } from '../../components/typography';
import { Button } from '../../components/Button';
import { answerOf, useRemoteRead } from '../../hooks/useRemoteRead';
import { SettingsSection } from './SettingsLayout';
type Value = boolean | number | string | string[];
const format = (v: Value): string => Array.isArray(v) ? v.length ? v.map(id => providerDescriptor(id)?.displayName ?? id).join(', ') : 'None'
  : typeof v === 'boolean' ? v ? 'On' : 'Off' : String(v);
const reason = (v: string) => v === 'host-cache-unobserved' ? 'host cache not observed' : v;
function stored(v: AppStored<Value>, display = format): string {
  return v.state === 'stored' ? display(v.value) : v.state === 'absent' ? `Not saved (${v.source === 'missing' ? 'missing file' : 'field absent'})` : `Unavailable (${reason(v.reason)})`;
}
function Preference({ label, value, display = format }: { label: string; value: AppPreference<Value>; display?: (v: Value) => string }) {
  return <tr className="border-t border-surface-0 align-top">
    <th scope="row" className="p-2 text-left">{label}</th><td className="p-2">{stored(value.stored, display)}</td><td className="p-2">{display(value.default)}</td>
    <td className="p-2">{value.resolved.state === 'resolved' ? `${display(value.resolved.value)} (${value.resolved.source})` : `Unavailable (${reason(value.resolved.reason)})`}</td>
    <td className="p-2">{value.effective.state === 'observed' ? `${display(value.effective.value)} (${value.effective.source})` : `Unavailable (${reason(value.effective.reason)})`}</td>
  </tr>;
}
/** Preference evidence only: never CLI detection, running-agent inspection, scope changes or writes. */
export function RemoteAgentAppDefaults({ host, name }: { host: string; name: string }) {
  const [attempt, reload] = useState(0);
  const { value, error } = useRemoteRead({ fingerprint: host, connected: true, generation: attempt },
    () => answerOf(window.clubhouse.annexClient.getAgentAppDefaults(host), isAgentAppDefaultsSnapshot),
    `Could not read agent app defaults on ${name}. It may be offline or need a newer Clubhouse.`);
  return <SettingsSection title={`Agent app defaults on ${name}`}>
    <p className={textRole.caption}>Read-only app preferences. Next-start values resolve the saved files; host-effective evidence can differ or be unavailable. Running agents, CLI availability and project or agent overrides were not inspected. These values grant no access.</p>
    {!value && !error && <p role="status">Reading agent app defaults on {name}…</p>}
    {error && <p role="status">{error}</p>}
    {value?.state === 'unavailable' && <p role="status">Agent app defaults on {name} are unavailable ({reason(value.reason)}). No effective values could be verified.</p>}
    {value?.state === 'recorded' && <>
      <div className="overflow-x-auto"><table aria-label={`Agent app preference evidence on ${name}`} className={`w-full ${textRole.compact} break-words`}>
        <thead><tr>{['Preference', 'Stored', 'Default', 'Next-start (primary)', 'Host-effective evidence'].map(label => <th key={label} scope="col" className="p-2 text-left">{label}</th>)}</tr></thead>
        <tbody>
          <Preference label="Enabled providers" value={value.enabledProviders} />
          <Preference label="Chat enabled" value={value.chatEnabled} />
          {value.providers.map(provider => <Preference key={`${provider.id}-hooks`} label={`${providerDescriptor(provider.id)?.displayName ?? provider.id} hooks`} value={provider.hooks} />)}
          {value.providers.map(provider => <Preference key={`${provider.id}-runtime`} label={`${providerDescriptor(provider.id)?.displayName ?? provider.id} runtime`} value={provider.runtime} />)}
          <Preference label="Quick mode" value={value.quickMode} />
          <Preference label="Default Access" value={value.access} display={v => isAccessLevel(v) ? accessLabel(v) : format(v)} />
          <Preference label="Idle timeout" value={value.idleMinutes} display={v => v === 0 ? 'Never (0 minutes)' : `${format(v)} minutes`} />
          <Preference label="Prompt for session name" value={value.promptForName} />
        </tbody>
      </table></div>
      <p className={textRole.caption}>Legacy quick enabled: {stored(value.legacyQuickEnabled)}. A next-start source of legacy or gate preserves the legacy quick-mode fallback or Chat gate rather than a stored runtime choice.</p>
    </>}
    <Button onClick={() => reload(n => n + 1)}>Reload agent app defaults on {name}</Button>
  </SettingsSection>;
}
