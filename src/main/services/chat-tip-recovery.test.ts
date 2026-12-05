import { removeTestTempDirSync } from '../../../test/temp-dir';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({ dir: '', toast: vi.fn() }));
vi.mock('electron', () => ({ app: { getPath: () => fixture.dir, isPackaged: false } }));
vi.mock('../../renderer/stores/toastStore', () => ({ useToastStore: { getState: () => ({ addToast: fixture.toast }) } }));
vi.mock('../../renderer/stores/uiStore', () => ({ useUIStore: { getState: () => ({ openRuntimeSettings: vi.fn() }) } }));

import * as flags from './experimental-settings';
import { resetAllSettingsStoresForTests } from './settings-store';
import { showChatDefaultTip, CHAT_MESSAGE_SHOWN_KEY, CHAT_TIP_RULED_OUT_KEY } from '../../renderer/features/agents/chat/chat-default-tip';

beforeEach(() => {
  fixture.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-tip-'));
  fixture.toast.mockClear();
  const values = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => values.set(k, v) });
  vi.stubGlobal('window', { clubhouse: {
    app: { isChatTipReadUncertain: async () => flags.isChatTipExperimentalReadUncertain(), isExperimentalSettingsUnreadable: async () => flags.savedSettingsUnreadable(), getExperimentalSettings: async () => flags.getSettingsForRenderer() },
    chat: { getRuntimeSettings: async () => ({}), getAgentRuntime: async () => ({ chat: true }) },
    project: { list: async () => [{ path: '/synthetic' }] },
    agent: { listDurable: async () => [{ id: 'a1' }] },
  } });
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetAllSettingsStoresForTests();
  removeTestTempDirSync(fixture.dir);
});

it('keeps the decision pending through a corrupt flags launch, then shows once after recovery', async () => {
  const filename = path.join(fixture.dir, 'experimental-settings.json');
  fs.writeFileSync(filename, '{broken');
  await showChatDefaultTip();
  expect(fixture.toast).not.toHaveBeenCalled();
  expect(localStorage.getItem(CHAT_MESSAGE_SHOWN_KEY)).toBeNull();
  expect(localStorage.getItem(CHAT_TIP_RULED_OUT_KEY)).toBeNull();
  expect(fs.readFileSync(filename, 'utf8')).toBe('{broken');

  fs.writeFileSync(filename, '{}');
  resetAllSettingsStoresForTests(); // next launch
  await showChatDefaultTip();
  expect(fixture.toast).toHaveBeenCalledTimes(1);
  resetAllSettingsStoresForTests(); // another launch
  await showChatDefaultTip();
  expect(fixture.toast).toHaveBeenCalledTimes(1);
});


it('does not decide using cached defaults after a transient flags read failure', async () => {
  const file = path.join(fixture.dir, 'experimental-settings.json');
  fs.writeFileSync(file, '{broken');
  flags.getStoredSettings();
  fs.writeFileSync(file, JSON.stringify({ chat: false }));
  await showChatDefaultTip();
  expect(fixture.toast).not.toHaveBeenCalled();
  expect(localStorage.getItem(CHAT_TIP_RULED_OUT_KEY)).toBeNull();
  expect(localStorage.getItem(CHAT_MESSAGE_SHOWN_KEY)).toBeNull();
  resetAllSettingsStoresForTests();
  await showChatDefaultTip();
  expect(fixture.toast).not.toHaveBeenCalled();
  expect(localStorage.getItem(CHAT_TIP_RULED_OUT_KEY)).toBe('saved_choice');
});

it('shows the tip once on a 0.41 upgrade with legacy structuredMode flags and agents', async () => {
  const file = path.join(fixture.dir, 'experimental-settings.json');
  fs.writeFileSync(file, JSON.stringify({ structuredMode: true, themeGradients: true }));
  vi.stubGlobal('window', { clubhouse: {
    app: { isChatTipReadUncertain: async () => flags.isChatTipExperimentalReadUncertain(), isExperimentalSettingsUnreadable: async () => flags.savedSettingsUnreadable(), getExperimentalSettings: async () => flags.getSettingsForRenderer() },
    chat: { getRuntimeSettings: async () => ({}), getAgentRuntime: async () => ({ chat: true }) },
    project: { list: async () => [{ path: '/synthetic' }] },
    agent: { listDurable: async () => [{ id: 'a1', structuredMode: true }] },
  } });
  resetAllSettingsStoresForTests();

  const rendererFlags = flags.getSettingsForRenderer();
  expect(rendererFlags).not.toHaveProperty('chat');
  expect(rendererFlags).not.toHaveProperty('structuredMode');

  await showChatDefaultTip();
  expect(localStorage.getItem(CHAT_MESSAGE_SHOWN_KEY)).toBe('true');
  expect(localStorage.getItem(CHAT_TIP_RULED_OUT_KEY)).toBeNull();
  expect(fixture.toast).toHaveBeenCalledTimes(1);

  resetAllSettingsStoresForTests();
  await showChatDefaultTip();
  expect(fixture.toast).toHaveBeenCalledTimes(1);
});
