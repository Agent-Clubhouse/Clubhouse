import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { settingsInput } from './SettingsLayout';
import { RemotePairingRecoveryPanel } from './RemotePairingRecoveryPanel';
import { ManagedTemplatesField } from './RemoteManagedTemplates';

const EXPECTED_SELECT_CLASSES = settingsInput.split(' ');

describe('Paired-computer selector typography (#4742)', () => {
  beforeEach(() => {
    useAnnexClientStore.setState({
      satellites: [{ fingerprint: 'host-a-12345678', alias: 'Studio', state: 'connected', connectionGeneration: 1 }],
    } as never);
    Object.assign(window.clubhouse.annexClient, {
      managedTemplateRead: vi.fn(() => new Promise(() => {})),
    });
  });

  it.each([
    ['RemotePairingRecoveryPanel', () => render(<RemotePairingRecoveryPanel />), 'Pairing recovery computer', 'Computer to pair with'],
    ['ManagedTemplatesField', () => render(<ManagedTemplatesField host="host-a-12345678" name="Studio" />), 'Template on Studio', 'Host template'],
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
