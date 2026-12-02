import { captureRemoteNotificationSettings } from './remote-notification-settings-source';
import { isRemoteNotificationSnapshot } from '../../shared/remote-notification-settings';

/** No operation ledger or mutation capability. Retain only a private publication witness. */
export function createAnnexNotificationSettingsRead(capture = captureRemoteNotificationSettings) {
  return (authorized: () => void) => {
    authorized();
    const source = capture();
    const data = structuredClone(source.value);
    if (!isRemoteNotificationSnapshot(data)) throw new Error('notification_settings_unavailable');
    const current = () => {
      authorized();
      // Unavailable contains only a bounded reason. It must remain displayable even when no file witness exists.
      if (data.state === 'available' && !source.current()) throw new Error('notification_settings_changed');
    };
    current();
    return { data, assertRecoveryCurrent: current };
  };
}
