import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { settingsInput } from './SettingsLayout';
import { RemoteAppSettingsPanel } from './RemoteAppSettingsPanel';
import { RemoteFolderSettings } from './RemoteFolderSettings';
import { RemoteHostAvailabilityPanel } from './RemoteHostAvailabilityPanel';
import { RemoteStartupStatusPanel } from './RemoteStartupStatusPanel';
import { RemoteSoundPackImport } from './RemoteSoundPackImport';
import { RemotePairingRecoveryPanel } from './RemotePairingRecoveryPanel';
import { RemoteManagedLibrary } from './RemoteManagedLibrary';
import { RemoteManagedTemplates } from './RemoteManagedTemplates';

const EXPECTED_SELECT_CLASSES = settingsInput.split(' ');

describe('Paired-computer selector typography (#4742)', () => {
  beforeEach(() => {
    useAnnexClientStore.setState({
      satellites: [{ fingerprint: 'host-a-12345678', alias: 'Studio', state: 'connected', connectionGeneration: 1 }],
    } as never);
    Object.assign(window.clubhouse.annexClient, {
      getManagedLibrary: vi.fn(() => new Promise(() => {})),
      managedTemplateRead: vi.fn(() => new Promise(() => {})),
    });
  });

  it.each([
    ['RemoteAppSettingsPanel', () => render(<RemoteAppSettingsPanel />), 'Computer for app settings', 'Computer'],
    ['RemoteFolderSettings', () => render(<RemoteFolderSettings />), 'Computer for folder settings', 'Computer'],
    ['RemoteHostAvailabilityPanel', () => render(<RemoteHostAvailabilityPanel />), 'Computer for host availability', 'Computer'],
    ['RemoteStartupStatusPanel', () => render(<RemoteStartupStatusPanel />), 'Computer for startup status', 'Computer'],
    ['RemoteSoundPackImport', () => render(<RemoteSoundPackImport />), 'Sound import computer', 'Import sound files to a paired computer'],
    ['RemotePairingRecoveryPanel', () => render(<RemotePairingRecoveryPanel />), 'Pairing recovery computer', 'Computer to pair with'],
    ['RemoteManagedLibrary', () => render(<RemoteManagedLibrary host="host-a-12345678" name="Studio" />), 'Library category on Studio', 'Library category on Studio'],
    ['RemoteManagedTemplates', () => render(<RemoteManagedTemplates host="host-a-12345678" name="Studio" />), 'Template on Studio', 'Host template'],
  ])('%s styles its selector and label with standard Settings classes', (_name, mount, selectName, labelText) => {
    mount();
    const select = screen.getByRole('combobox', { name: selectName });
    for (const cls of EXPECTED_SELECT_CLASSES) {
      expect(select).toHaveClass(cls);
    }
    const label = screen.getByText(labelText);
    expect(label).toHaveClass('text-[13px]', 'text-ctp-text');
  });
});
