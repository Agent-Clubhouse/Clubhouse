import { useEffect, useState } from 'react';
import { isRemoteNotificationSnapshot, NOTIFICATION_SETTING_KEYS, type RemoteNotificationSnapshot } from '../../../shared/remote-notification-settings';
import { Button } from '../../components/Button';
import { SettingsSection } from './SettingsLayout';
const labels = { enabled: 'Desktop notifications', permissionNeeded: 'Permission needed', agentIdle: 'Agent idle', agentStopped: 'Agent stopped', agentError: 'Agent error', agentRequestedAttention: 'Agent requested attention', playSound: 'Play notification sound' };

/** Read-only text: no local store, toggle, permission prompt, sound playback or write fallback. */
export function RemoteNotificationSettings({ host, name }: { host: string; name: string }) {
  const [value, setValue] = useState<RemoteNotificationSnapshot | null>(null), [failed, setFailed] = useState(false), [attempt, reload] = useState(0);
  useEffect(() => {
    let current = true; setValue(null); setFailed(false);
    void window.clubhouse.annexClient.getNotificationSettings(host).then(result => {
      if (!current) return;
      if (isRemoteNotificationSnapshot(result)) setValue(result); else setFailed(true);
    }, () => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [host, attempt]);
  return <SettingsSection title={`Notification preferences on ${name}`}>
    <p className="text-xs text-ctp-subtext0">Read-only preferences from this computer’s saved settings file. These values do not verify its running settings cache, OS notification permission or sound playback.</p>
    {!value && !failed && <p role="status">Reading notification preferences on {name}…</p>}
    {failed && <p role="status">Could not read notification preferences on {name}. It may be offline or need a newer Clubhouse.</p>}
    {value?.state === 'unavailable' && <p role="status">Notification preferences on {name} are unavailable ({value.reason}). No On or Off values could be verified.</p>}
    {value?.state === 'available' && <>
      {value.primary === 'missing' && <p className="text-xs text-ctp-subtext0">No saved notification settings file; showing defaults.</p>}
      <dl aria-label={`Saved notification preferences on ${name}`} className="text-xs">
        {NOTIFICATION_SETTING_KEYS.map(key => <div key={key}><dt>{labels[key]}</dt><dd>{value.fields[key].effective ? 'On' : 'Off'} — {value.fields[key].source === 'saved' ? 'saved' : 'default (not saved)'}</dd></div>)}
      </dl>
    </>}
    <Button onClick={() => reload(n => n + 1)}>Reload notification preferences on {name}</Button>
  </SettingsSection>;
}
