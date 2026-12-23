import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { FolderSettingsPanel, clearFolderSettingIntentsForTesting } from './RemoteFolderSettings';
import type { FolderSettingRow } from '../../../shared/remote-folder-setting';

// Every wait here crosses several async hops and a full render. Testing Library's default 1 s
// wait is too short on loaded CI runners (Windows and Ubuntu both timed out on it), so each
// wait names its own limit, and the tests may run longer than the default 5 s.
const WAIT = { timeout: 8000 };
vi.setConfig({ testTimeout: 20_000 });

type Client = typeof window.clubhouse.annexClient;
let api: { read: Client['folderSettingsRead']; review: Client['folderSettingReview']; submit: Client['folderSettingSubmit']; status: Client['folderSettingOutcome'] }, rows: FolderSettingRow[], next: number;
const appRow: FolderSettingRow = { target: { kind: 'plugin.directory', pluginId: 'dirs', scope: 'app', key: 'dir' }, label: 'Dirs: Output', scope: 'App', value: '', revision: 'a'.repeat(64) };
const props = (over = {}) => ({ host: 'host', label: 'Studio Mac', generation: 'one', connected: true, ...over });
const receipt = (operation: string, over = {}) => ({ operation, subject: appRow.target, state: 'settled' as const, applied: true as boolean | null, ...over });
const input = () => screen.findByLabelText('Dirs: Output on Studio Mac', undefined, WAIT);
beforeEach(() => {
  clearFolderSettingIntentsForTesting(); next = 0; rows = [appRow];
  api = {
    read: vi.fn(async () => ({ version: 1 as const, settings: rows, truncated: false })),
    review: vi.fn(async (_h, c) => ({ operation: `00000000-0000-4000-8000-00000000000${++next}`, admission: 'b'.repeat(64), summary: { value: c.value } })),
    submit: vi.fn(async (_h, _t, a) => { rows = [{ ...appRow, value: '/host/instance', revision: 'd'.repeat(64) }]; return receipt(a.operation); }),
    status: vi.fn(async (_h, _t, op) => receipt(op)),
  };
  Object.assign(window.clubhouse.annexClient, { folderSettingsRead: api.read, folderSettingReview: api.review, folderSettingSubmit: api.submit, folderSettingOutcome: api.status });
});

it('types a path for the host, reviews it against the read revision and shows the host-saved value', async () => {
  render(<FolderSettingsPanel {...props()} />);
  fireEvent.change(await input(), { target: { value: ' /host/instance ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save on Studio Mac' }));
  await screen.findByText(/The host applied the folder change/, undefined, WAIT);
  expect(api.review).toHaveBeenCalledExactlyOnceWith('host', { target: appRow.target, revision: appRow.revision, expected: '', value: '/host/instance' });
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
  await screen.findByText(MAY_HAVE_REACHED, undefined, WAIT);
  fireEvent.click(await screen.findByRole('button', { name: 'Check original outcome' }, WAIT));
  await screen.findByText(/The host applied the folder change/, undefined, WAIT);
  expect(api.submit).toHaveBeenCalledTimes(1); expect(api.status).toHaveBeenCalledTimes(1);
});

it('shows a project-scoped plugin row with its scope', async () => {
  rows = [{ ...appRow, value: '/x' },
    { target: { kind: 'plugin.directory', pluginId: 'dirs', scope: 'proj', key: 'dir' }, label: 'Dirs: Output', scope: 'My project', value: '', revision: 'e'.repeat(64) }];
  render(<FolderSettingsPanel {...props()} />);
  await screen.findByLabelText('Dirs: Output for My project on Studio Mac', undefined, WAIT);
});

const MAY_HAVE_REACHED = 'This change may have reached the host. Its outcome is unknown. Check the original outcome; it will not be sent again.';
const NOT_SENT = 'The host review did not finish, so this change was not sent. Read the current host state and choose again.';
const HELD = /Check the original outcome before saving this setting again/;
const RELOAD = /If you reload the app, you can no longer check this outcome/;
const READ_FAILED = /The host applied the folder change\. Reading the settings again failed\./;
const saveButton = () => screen.getByRole('button', { name: 'Save on Studio Mac' });
const type = async (value: string) => fireEvent.change(await input(), { target: { value } });
const save = async (value = '/host/instance') => { await type(value); fireEvent.click(saveButton()); };
const check = async () => {
  const button = await screen.findByRole('button', { name: 'Check original outcome' }, WAIT);
  await waitFor(() => expect(button).toBeEnabled(), WAIT); fireEvent.click(button);
};
/** The host applies the change, and the read that follows it fails once. */
const applyThenFailRead = () => { vi.mocked(api.read).mockRejectedValueOnce(new Error('private read text')); };

it('holds a new save for an unresolved setting, across remounts, until the original is checked', async () => {
  const other: FolderSettingRow = { target: { kind: 'plugin.directory', pluginId: 'dirs', scope: 'proj', key: 'dir' }, label: 'Dirs: Output', scope: 'My project', value: '', revision: 'e'.repeat(64) };
  rows = [appRow, other];
  vi.mocked(api.submit).mockRejectedValueOnce(new Error('lost'));
  const first = render(<FolderSettingsPanel {...props()} />);
  await type('/host/instance'); fireEvent.click(screen.getAllByRole('button', { name: 'Save on Studio Mac' })[0]);
  await screen.findByText(MAY_HAVE_REACHED, undefined, WAIT);
  first.unmount();render(<FolderSettingsPanel {...props()} />);
  await type('/host/second');
  const [held, free] = screen.getAllByRole('button', { name: 'Save on Studio Mac' });
  expect(held).toBeDisabled(); expect(screen.getByText(HELD)).toBeTruthy(); expect(screen.getByText(RELOAD)).toBeTruthy();
  expect(screen.getByText(HELD).textContent?.trim()).toBe('Check the original outcome before saving this setting again. If it cannot be checked, reload the app to save again.');
  fireEvent.change(screen.getByLabelText('Dirs: Output for My project on Studio Mac'), { target: { value: '/host/other' } });
  expect(free).toBeEnabled();
  await check(); await screen.findByText(/The host applied the folder change/, undefined, WAIT);
  expect(screen.queryByText(HELD)).toBeNull(); expect(screen.queryByText(RELOAD)).toBeNull();
  expect(api.status).toHaveBeenCalledExactlyOnceWith('host', appRow.target, '00000000-0000-4000-8000-000000000001');
  expect(api.review).toHaveBeenCalledTimes(1); expect(api.submit).toHaveBeenCalledTimes(1);
});

it('keeps holding after a failed or pending check, and releases on the final answer for a fresh review', async () => {
  vi.mocked(api.submit).mockImplementationOnce(async (_h, _t, a) => receipt(a.operation, { applied: null }));
  vi.mocked(api.status).mockRejectedValueOnce(new Error('offline'))
    .mockImplementationOnce(async (_h, _t, op) => receipt(op, { state: 'pending', applied: null }))
    .mockImplementationOnce(async (_h, _t, op) => receipt(op, { applied: null }));
  render(<FolderSettingsPanel {...props()} />);
  await save(); await screen.findByText(/could not confirm the folder change/, undefined, WAIT);
  expect(saveButton()).toBeDisabled();
  await check(); await screen.findByText(/original outcome is unavailable/, undefined, WAIT); expect(saveButton()).toBeDisabled();
  await check(); await screen.findByText(/change is pending on the host/, undefined, WAIT); expect(saveButton()).toBeDisabled();
  await check(); await waitFor(() => expect(saveButton()).toBeEnabled(), WAIT);
  expect(screen.queryByText(HELD)).toBeNull(); expect(screen.getByText(RELOAD)).toBeTruthy();
  expect(api.review).toHaveBeenCalledTimes(1); expect(api.submit).toHaveBeenCalledTimes(1);
  fireEvent.click(saveButton());
  await waitFor(() => expect(api.submit).toHaveBeenCalledTimes(2), WAIT); expect(api.review).toHaveBeenCalledTimes(2);
});

it('keeps an applied result on screen, not saveable, when the read after it fails', async () => {
  vi.mocked(api.submit).mockImplementationOnce(async (_h, _t, a) => { applyThenFailRead(); rows = [{ ...appRow, value: '/host/instance', revision: 'd'.repeat(64) }]; return receipt(a.operation); });
  render(<FolderSettingsPanel {...props()} />);
  await save();
  await screen.findByText(READ_FAILED, undefined, WAIT);
  expect(screen.getByRole('alert').textContent).toContain('could not be read on Studio Mac');
  await type('/host/third'); expect(saveButton()).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Read folder settings again' }));
  await waitFor(() => expect(screen.queryByText(READ_FAILED)).toBeNull(), WAIT);
  expect(screen.getByText(/The host applied the folder change/)).toBeTruthy(); expect(screen.queryByRole('alert')).toBeNull();
  await type('/host/third'); expect(saveButton()).toBeEnabled(); expect(api.submit).toHaveBeenCalledTimes(1);
});

it('keeps an applied result on screen when the read after a status check fails', async () => {
  vi.mocked(api.submit).mockRejectedValueOnce(new Error('lost'));
  render(<FolderSettingsPanel {...props()} />);
  await save(); await screen.findByText(MAY_HAVE_REACHED, undefined, WAIT);
  applyThenFailRead(); await check();
  await screen.findByText(READ_FAILED, undefined, WAIT); expect(screen.queryByText(MAY_HAVE_REACHED)).toBeNull();
});

/** The read that follows the next applied save stays open until the returned function fails it. */
const holdNextResultRead = () => {
  let fail!: (error: Error) => void;
  vi.mocked(api.submit).mockImplementationOnce(async (_h, _t, a) => {
    vi.mocked(api.read).mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    return receipt(a.operation);
  });
  return () => act(async () => fail(new Error('private read text')));
};
const readAgain = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Read folder settings again' })); });

it('keeps the result when a manual read succeeds and the earlier read after the save then fails', async () => {
  const failResultRead = holdNextResultRead();
  render(<FolderSettingsPanel {...props()} />);
  await save(); await waitFor(() => expect(api.read).toHaveBeenCalledTimes(2), WAIT);
  await readAgain(); expect(api.read).toHaveBeenCalledTimes(3);
  await failResultRead();
  expect(screen.getByText(READ_FAILED)).toBeTruthy(); expect(screen.getByRole('alert').textContent).toContain('could not be read');
});

it('keeps both results when two rows save close together and the first read fails last', async () => {
  rows = [appRow, { target: { kind: 'plugin.directory', pluginId: 'dirs', scope: 'proj', key: 'dir' }, label: 'Dirs: Output', scope: 'My project', value: '', revision: 'e'.repeat(64) }];
  vi.mocked(api.submit).mockImplementation(async (_h, _t, a) => receipt(a.operation));
  const failResultRead = holdNextResultRead();
  render(<FolderSettingsPanel {...props()} />);
  await type('/host/instance');
  const [first, second] = screen.getAllByRole('button', { name: 'Save on Studio Mac' });
  fireEvent.click(first); await waitFor(() => expect(api.read).toHaveBeenCalledTimes(2), WAIT);
  fireEvent.change(screen.getByLabelText('Dirs: Output for My project on Studio Mac'), { target: { value: '/host/other' } });
  fireEvent.click(second); await waitFor(() => expect(api.read).toHaveBeenCalledTimes(3), WAIT);
  await waitFor(() => expect(screen.getAllByText(/The host applied the folder change/)).toHaveLength(2), WAIT);
  await failResultRead();
  expect(screen.getAllByText(READ_FAILED)).toHaveLength(2);
});

it('keeps the result when a manual read fails while the read after the save is still open', async () => {
  const failResultRead = holdNextResultRead();
  render(<FolderSettingsPanel {...props()} />);
  await save(); await waitFor(() => expect(api.read).toHaveBeenCalledTimes(2), WAIT);
  vi.mocked(api.read).mockRejectedValueOnce(new Error('offline')); await readAgain();
  expect(screen.getByText(READ_FAILED)).toBeTruthy();
  await failResultRead(); expect(screen.getByText(READ_FAILED)).toBeTruthy();
});

it('does not blame the host for a change this app finds invalid', async () => {
  vi.mocked(api.review).mockRejectedValueOnce(new Error("Error invoking remote method 'x': Error: folder_setting_invalid"));
  render(<FolderSettingsPanel {...props()} />);
  await save();
  expect((await screen.findByRole('alert', undefined, WAIT)).textContent?.trim()).toBe('Not sent. This folder path is not valid.');
  expect(api.submit).not.toHaveBeenCalled();
});

it('still clears the rows when a read with no result to show fails', async () => {
  render(<FolderSettingsPanel {...props()} />); await input();
  vi.mocked(api.read).mockRejectedValueOnce(new Error('offline'));
  fireEvent.click(screen.getByRole('button', { name: 'Read folder settings again' }));
  await screen.findByRole('alert', undefined, WAIT); expect(screen.queryByLabelText('Dirs: Output on Studio Mac')).toBeNull();
});

it.each([
  ['a lost review reply', 'socket hang up', NOT_SENT],
  ['a retired connection', 'folder_setting_transport_retired', NOT_SENT],
  ['a host refusal', 'folder_setting_stale', 'Not sent. The host did not accept the folder change because it changed on the host after you read it.'],
])('says the change was not sent after %s', async (_name, thrown, expected) => {
  vi.mocked(api.review).mockRejectedValueOnce(new Error(thrown));
  render(<FolderSettingsPanel {...props()} />);
  await save();
  expect((await screen.findByRole('alert', undefined, WAIT)).textContent).toContain(expected);
  expect(screen.queryByText(RELOAD)).toBeNull(); expect(screen.queryByRole('button', { name: 'Check original outcome' })).toBeNull();
  expect(api.submit).not.toHaveBeenCalled(); expect(saveButton()).toBeEnabled();
});

it('does not claim a change was sent when submit refuses before sending', async () => {
  vi.mocked(api.submit).mockRejectedValueOnce(new Error('folder_setting_transport_retired'));
  render(<FolderSettingsPanel {...props()} />);
  await save();
  expect((await screen.findByRole('alert', undefined, WAIT)).textContent?.trim()).toBe(MAY_HAVE_REACHED);
});

it('does not read or write while the host is offline', async () => {
  render(<FolderSettingsPanel {...props({ connected: false })} />);
  expect(await screen.findByText(/Host offline/, undefined, WAIT)).toBeTruthy(); expect(api.read).not.toHaveBeenCalled();
});
