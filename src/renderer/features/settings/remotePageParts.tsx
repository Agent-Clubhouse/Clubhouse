/** What every settings page of a paired computer is made of: its props, the computer's settings catalog, and the page around them. */
import type { ReactNode } from 'react';
import type { RemoteAppSettingKey } from '../../../shared/remote-app-settings';
import { Button } from '../../components/Button';
import type { RemoteConnection, RemoteRead } from '../../hooks/useRemoteRead';
import { settingsHelp, SettingsPage } from './SettingsLayout';
import { RemoteAppSettingsStatus, RemoteCatalogField, useRemoteAppSettings } from './useRemoteAppSettings';

export interface RemotePageProps extends RemoteConnection {
  satelliteId: string;
  hostName: string;
}

export type Controller = ReturnType<typeof useRemoteAppSettings>;

export const useHostSettings = (page: RemotePageProps) => useRemoteAppSettings(page.fingerprint, page.hostName, page.connected, page.generation);

export const Status = ({ children }: { children: ReactNode }) => <p role="status" className={settingsHelp}>{children}</p>;

/** A page over the computer's settings catalog. Refresh reads the catalog and `reads` again. */
export function CatalogPage({ page, controller, reads = [], children, ...head }: {
  page: RemotePageProps;
  controller: Controller;
  reads?: Array<Pick<RemoteRead<unknown>, 'loading' | 'saving' | 'reload'>>;
  title: string;
  description: string;
  testId: string;
  children: ReactNode;
}) {
  const busy = controller.busy || reads.some((read) => read.loading || read.saving);
  const refresh = () => {
    controller.reload();
    for (const read of reads) void read.reload();
  };
  return (
    <SettingsPage {...head} actions={<Button kind="ghost" disabled={!page.connected || busy} onClick={refresh}>Refresh</Button>}>
      <RemoteAppSettingsStatus hostName={page.hostName} connected={page.connected} controller={controller} />
      {children}
    </SettingsPage>
  );
}

/** Settings of the catalog, by key; with a label where the page names one differently. */
export function CatalogFields({ page, controller, keys }: {
  page: RemotePageProps;
  controller: Controller;
  keys: ReadonlyArray<RemoteAppSettingKey | readonly [RemoteAppSettingKey, string]>;
}) {
  return keys.map((entry) => {
    const [key, label] = typeof entry === 'string' ? [entry] : entry;
    return <RemoteCatalogField key={key} settingKey={key} labelOverride={label} hostName={page.hostName} controller={controller} connected={page.connected} />;
  });
}

/** Only what the last read answered: nothing is shown while it is read again or after that failed. */
export const lastAnswer = <T,>(read: RemoteRead<T>): T | null => (read.loading || read.error ? null : read.value);
