import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { RemoteAppSetting } from '../../../shared/remote-app-settings';
import { RemoteCatalogField, type RemoteAppSettingsController } from './useRemoteAppSettings';

describe('Reset Annex Network for a paired computer', () => {
  it('says which computer to remove on the other devices, before and while confirming', () => {
    const row: RemoteAppSetting = { key: 'annex.reset', revision: 'a'.repeat(64), stored: null, effective: false, source: 'default', writable: true };
    const write = vi.fn();
    const controller = { settings: { catalog: [row] }, busy: false, confirmation: null, write } as unknown as RemoteAppSettingsController;
    render(<RemoteCatalogField settingKey="annex.reset" hostName="Studio" controller={controller} connected />);
    const help = 'Remove Studio on your other devices too, including this one, then pair each one again.';
    expect(screen.getByText(help, { exact: false })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Reset Annex' }));
    expect(screen.getByText(help, { exact: false })).toBeInTheDocument();
    expect(write).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm reset' }));
    expect(write).toHaveBeenCalledExactlyOnceWith(row, true);
  });
});
