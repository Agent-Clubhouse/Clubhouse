import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { FolderSettingsPanel, clearFolderSettingIntentsForTesting, type FolderSettingsPort } from './RemoteFolderSettings';
import type { FolderSettingRow } from '../../../shared/remote-folder-setting';

// Every wait here crosses several async hops and a full render. Testing Library's default 1 s
// wait is too short on loaded CI runners (Windows and Ubuntu both timed out on it), so each
// wait names its own limit, and the tests may run longer than the default 5 s.
const WAIT = { timeout: 8000 };
vi.setConfig({ testTimeout: 20_000 });

let api: FolderSettingsPort, rows: FolderSettingRow[], next: number;
const goobers: FolderSettingRow = { target: { kind: 'goobers.instanceRoot' }, label: 'Goobers instance root', scope: 'App', value: '', revision: 'a'.repeat(64) };
const props = (over = {}) => ({ host: 'host', label: 'Studio Mac', generation: 'one', connected: true, api, ...over });
const receipt = (operation: string, over = {}) => ({ operation, subject: goobers.target, state: 'settled' as const, applied: true as boolean | null, ...over });
const input = () => screen.findByLabelText('Goobers instance root on Studio Mac', undefined, WAIT);
beforeEach(() => {
  clearFolderSettingIntentsForTesting(); next = 0; rows = [goobers];
  api = {
    read: vi.fn(async () => ({ version: 1 as const, settings: rows, truncated: false })),
    review: vi.fn(async (_h, c) => ({ operation: `00000000-0000-4000-8000-00000000000${++next}`, admission: 'b'.repeat(64), summary: { value: c.value } })),
    submit: vi.fn(async (_h, _t, a) => { rows = [{ ...goobers, value: '/host/instance', revision: 'd'.repeat(64) }]; return receipt(a.operation); }),
    status: vi.fn(async (_h, _t, op) => receipt(op)),
  };
});

it('types a path for the host, reviews it against the read revision and shows the host-saved value', async () => {
  render(<FolderSettingsPanel {...props()} />);
  fireEvent.change(await input(), { target: { value: ' /host/instance ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save on Studio Mac' }));
  await screen.findByText(/The host applied the folder change/, undefined, WAIT);
  expect(api.review).toHaveBeenCalledExactlyOnceWith('host', { target: goobers.target, revision: goobers.revision, expected: '', value: '/host/instance' });
  await waitFor(async () => expect(await input()).toHaveValue('/host/instance'), WAIT);
  expect(api.submit).toHaveBeenCalledTimes(1);
});

it('has no local browse button and sends nothing until the draft differs', async () => {
  render(<FolderSettingsPanel {...props()} />); await input();
  expect(screen.queryByText(/Browse/)).toBeNull(); expect(screen.getByRole('button', { name: 'Save on Studio Mac' })).toBeDisabled();
});

it('shows a host refusal in plain words and keeps the draft', async () => {
  vi.mocked(api.review).mockRejectedValueOnce(new Error('Error: folder_setting_path_not_found /private/x'));
  render(<FolderSettingsPanel {...props()} />);
  fireEvent.change(await input(), { target: { value: '/nope' } }); fireEvent.click(screen.getByRole('button', { name: 'Save on Studio Mac' }));
  const alert = await screen.findByRole('alert', undefined, WAIT);
  expect(alert.textContent).toContain('that path does not exist on the host'); expect(alert.textContent).not.toContain('private');
  expect(await input()).toHaveValue('/nope'); expect(api.submit).not.toHaveBeenCalled();
});

it('never resubmits after a lost reply; status is the only recovery', async () => {
  vi.mocked(api.submit).mockRejectedValueOnce(new Error('lost'));
  render(<FolderSettingsPanel {...props()} />);
  fireEvent.change(await input(), { target: { value: '/host/instance' } }); fireEvent.click(screen.getByRole('button', { name: 'Save on Studio Mac' }));
  await screen.findByText(/did not confirm this change/, undefined, WAIT);
  fireEvent.click(await screen.findByRole('button', { name: 'Check original outcome' }, WAIT));
  await screen.findByText(/The host applied the folder change/, undefined, WAIT);
  expect(api.submit).toHaveBeenCalledTimes(1); expect(api.status).toHaveBeenCalledTimes(1);
});

it('shows the Goobers host check and a project-scoped plugin row with its scope', async () => {
  rows = [{ ...goobers, value: '/x', check: { ok: false, message: 'No instance.yaml' } },
    { target: { kind: 'plugin.directory', pluginId: 'dirs', scope: 'proj', key: 'dir' }, label: 'Dirs: Output', scope: 'My project', value: '', revision: 'e'.repeat(64) }];
  render(<FolderSettingsPanel {...props()} />);
  await screen.findByText('No instance.yaml', undefined, WAIT);
  expect(screen.getByLabelText('Dirs: Output for My project on Studio Mac')).toBeTruthy();
});

it('does not read or write while the host is offline', async () => {
  render(<FolderSettingsPanel {...props({ connected: false })} />);
  expect(await screen.findByText(/Host offline/, undefined, WAIT)).toBeTruthy(); expect(api.read).not.toHaveBeenCalled();
});
