import * as fs from 'fs';
import { ANTIGRAVITY_EXPERIMENTAL_FLAG } from '../../shared/providers/antigravity';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The stable-mode gates against the real stores and a temp userData: a packaged
 * build that isn't preview-eligible honours none of the preview-only flags, and
 * nothing it does changes what is saved.
 */

const h = vi.hoisted(() => ({ userData: '', isPackaged: true, version: '0.42.0' }));

vi.mock('electron', async (importActual) => ({
  ...(await importActual<typeof import('electron')>()),
  app: {
    getPath: () => h.userData,
    get isPackaged() { return h.isPackaged; },
    getVersion: () => h.version,
    getName: () => 'clubhouse-test',
    on: () => {},
  },
}));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./dispatcher/dispatcher-service', async () => {
  const settings = await vi.importActual<typeof import('./dispatcher/dispatcher-settings')>('./dispatcher/dispatcher-settings');
  return {
    getDispatcherState: () => {
      const { enabled, savedOn, reason } = settings.dispatcherEnablement();
      return { enabled, savedOn, offReason: reason, flagOn: true, classic: false, running: false, agentId: null, path: null, config: null };
    },
    isDispatcherAgentId: () => false,
    isDispatcherChatAgentId: () => false,
    getDispatcherChatConfig: () => null,
    onDispatcherChanged: () => () => {},
  };
});

import { resetAllSettingsStoresForTests } from './settings-store';
import { getSettings, getSettingsForRenderer, getStoredSettings, isGraduatedFeatureOn, saveSettings } from './experimental-settings';
import { isPreviewEligible } from './preview-eligible';
import { isChatEnabled } from './chat-runtime-settings';
import { resolveLaunchRuntimePreference } from './agent-runtime/launch-runtime-preference';
import { dispatcherEnablement, isDispatcherEnabled } from './dispatcher/dispatcher-settings';
import { dispatcherCapability } from './mobile-dispatcher';
import { applyExportGraduation, getTelemetrySettings } from '../telemetry/settings';
import { isTelemetryConfigured, uiChrome } from '../telemetry/bootstrap';
import { newChromeEnabled } from '../window-chrome';
import { NEW_CHROME_FLAG } from '../../shared/chrome-flag';
import { COPILOT_SDK_FLAG, RICH_CHAT_CONTENT_FLAG } from '../../shared/chat';
import { isGraduatedFlagOn } from '../../shared/graduated-flags';
import { TELEMETRY_CONSENT_VERSION } from '../../shared/telemetry/settings-types';
import { COPILOT_ACP_REMOVED_NOTICE_KEY, DISPATCHER_DEBUG_FLAG, PREVIEW_ONLY_EXPERIMENTAL_FLAGS, STRUCTURED_MODE_REMOVED_NOTICE_KEY } from '../../shared/types';
import { VOICE_AZURE_FLAG, VOICE_DISPATCHER_FLAG, VOICE_REMOTE_CALLS_FLAG } from '../../shared/voice';
import { VOICE_GROUP_CALLS_FLAG } from '../../shared/voice-group';
import { isRemoteVoiceCallsAllowed, isVoiceAzureEnabled, isVoiceEnabled } from './voice/voice-credentials';
import { isVoiceGroupCallsEnabled } from './voice/group/group-call-flag';

const ALL_SAVED = {
  newChrome: true,
  goobers: true,
  [VOICE_DISPATCHER_FLAG]: true,
  chat: true,
  richChatContent: true,
  copilotSdk: true,
  telemetry: true,
  themeGradients: true,
  [STRUCTURED_MODE_REMOVED_NOTICE_KEY]: true,
};

const UPDATE_FILE = 'update-settings.json';
const EXPERIMENTAL_FILE = 'experimental-settings.json';
const DISPATCHER_FILE = 'dispatcher-settings.json';
const TELEMETRY_FILE = 'telemetry-settings.json';
const CHAT_RUNTIME_FILE = 'chat-runtime-settings.json';

function write(name: string, value: unknown): void {
  fs.writeFileSync(path.join(h.userData, name), JSON.stringify(value, null, 2));
}
function bytes(name: string): string {
  return fs.readFileSync(path.join(h.userData, name), 'utf-8');
}

/** A saved beta profile. Each launch starts from the files, as the next launch would. */
function seed({ previewChannel }: { previewChannel: boolean }): void {
  write(UPDATE_FILE, { autoUpdate: false, previewChannel, lastCheck: null, dismissedVersion: null, lastSeenVersion: null });
  write(EXPERIMENTAL_FILE, ALL_SAVED);
  write(DISPATCHER_FILE, { enabled: true });
  write(CHAT_RUNTIME_FILE, { 'claude-code': { mode: 'chat' } });
  relaunch();
}
function relaunch(): void {
  resetAllSettingsStoresForTests();
}

beforeEach(() => {
  h.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-stable-gates-'));
  h.isPackaged = true;
  h.version = '0.42.0';
});

afterEach(() => {
  relaunch();
  fs.rmSync(h.userData, { recursive: true, force: true });
});

describe('chat and rich content, in any build', () => {
  const corrupt = () => {
    fs.writeFileSync(path.join(h.userData, EXPERIMENTAL_FILE), '{ "chat": fal');
    relaunch();
  };

  it('are on with the file or key missing', () => {
    expect(isChatEnabled()).toBe(true);
    expect(isGraduatedFeatureOn(RICH_CHAT_CONTENT_FLAG)).toBe(true);
    write(EXPERIMENTAL_FILE, { goobers: true });
    relaunch();
    expect(isChatEnabled()).toBe(true);
    expect(isGraduatedFeatureOn(RICH_CHAT_CONTENT_FLAG)).toBe(true);
    expect(getSettingsForRenderer()).not.toHaveProperty('chat');
  });

  it('are off when saved false', () => {
    write(EXPERIMENTAL_FILE, { chat: false, [RICH_CHAT_CONTENT_FLAG]: false });
    relaunch();
    expect(isChatEnabled()).toBe(false);
    expect(isGraduatedFeatureOn(RICH_CHAT_CONTENT_FLAG)).toBe(false);
    expect(resolveLaunchRuntimePreference('claude-code', 'chat')).toEqual({ mode: 'terminal' });
  });

  it('are off while the file can\'t be read, since a saved false may be in it', () => {
    corrupt();
    expect(getSettings()).toEqual({});
    expect(isChatEnabled()).toBe(false);
    expect(isGraduatedFeatureOn(RICH_CHAT_CONTENT_FLAG)).toBe(false);
    expect(resolveLaunchRuntimePreference('claude-code', 'chat')).toEqual({ mode: 'terminal' });
  });

  it('an unrelated save over the file still saves the layout as false, and the new layout opens either way (#3983)', async () => {
    corrupt();
    expect(newChromeEnabled()).toBe(true);
    await saveSettings({ ...getSettingsForRenderer(), themeGradients: true });
    expect(JSON.parse(bytes(EXPERIMENTAL_FILE))).toMatchObject({ [NEW_CHROME_FLAG]: false, themeGradients: true });

    relaunch();
    expect(newChromeEnabled()).toBe(true);
    expect(uiChrome()).toBe('v2');
  });

  it('read the same way in the renderer, and only they are forced off', () => {
    corrupt();
    expect(getSettingsForRenderer()).toEqual({ chat: false, [RICH_CHAT_CONTENT_FLAG]: false, [NEW_CHROME_FLAG]: false, [VOICE_DISPATCHER_FLAG]: false, dispatcher: false });
    expect(isGraduatedFlagOn(getSettingsForRenderer(), 'themeGradients')).toBe(true);
  });

  it('come back once the file is readable again', () => {
    corrupt();
    write(EXPERIMENTAL_FILE, { goobers: true });
    relaunch();
    expect(isChatEnabled()).toBe(true);
    expect(isGraduatedFeatureOn(RICH_CHAT_CONTENT_FLAG)).toBe(true);
  });
});

describe('the preview-only list', () => {
  it('names each feature by the same key its reader uses', () => {
    expect([...PREVIEW_ONLY_EXPERIMENTAL_FLAGS].sort()).toEqual([
      'goobers', COPILOT_SDK_FLAG, DISPATCHER_DEBUG_FLAG, VOICE_GROUP_CALLS_FLAG,
    ].sort());
    // Graduated for v1.0: every build honours them as saved.
    for (const flag of [ANTIGRAVITY_EXPERIMENTAL_FLAG, VOICE_DISPATCHER_FLAG, VOICE_AZURE_FLAG, VOICE_REMOTE_CALLS_FLAG]) expect(PREVIEW_ONLY_EXPERIMENTAL_FLAGS).not.toContain(flag);
  });
});

/**
 * v1.0 graduation of voice, Azure Voice Live and calls from paired devices: the
 * same answer in a stable build and with Preview on, from the real store. A saved
 * voiceAzureLive or antigravityProvider is ignored (Antigravity's listing is
 * covered in experimental-settings.antigravity.test). Group voice calls stay preview-only.
 */
describe.each([
  ['a packaged stable build with Preview off', false],
  ['a packaged stable build with Preview on', true],
])('graduated flags in %s', (_name, previewChannel) => {
  const launch = (saved: Record<string, boolean> | null) => {
    write(UPDATE_FILE, { autoUpdate: false, previewChannel, lastCheck: null, dismissedVersion: null, lastSeenVersion: null });
    if (saved) write(EXPERIMENTAL_FILE, saved);
    relaunch();
    expect(isPreviewEligible()).toBe(previewChannel);
  };

  it('with no file: voice on, Azure offered, paired calls off, and nothing is written', () => {
    launch(null);
    expect([isVoiceEnabled(), isVoiceAzureEnabled(), isRemoteVoiceCallsAllowed()]).toEqual([true, true, false]);
    expect(fs.existsSync(path.join(h.userData, EXPERIMENTAL_FILE))).toBe(false);
  });

  it('with the keys missing from a saved file: the same', () => {
    launch({ themeGradients: true });
    expect([isVoiceEnabled(), isVoiceAzureEnabled(), isRemoteVoiceCallsAllowed()]).toEqual([true, true, false]);
  });

  it('with each saved false: voice and paired calls off, and every saved false is kept on disk', () => {
    const saved = { [VOICE_DISPATCHER_FLAG]: false, [VOICE_AZURE_FLAG]: false, [VOICE_REMOTE_CALLS_FLAG]: false, [ANTIGRAVITY_EXPERIMENTAL_FLAG]: false };
    launch(saved);
    expect([isVoiceEnabled(), isVoiceAzureEnabled(), isRemoteVoiceCallsAllowed()]).toEqual([false, false, false]);
    expect(getStoredSettings()).toMatchObject(saved);
    expect(JSON.parse(bytes(EXPERIMENTAL_FILE))).toEqual(saved);
  });

  it('with voice saved false only: Azure needs voice, so it is off too', () => {
    launch({ [VOICE_DISPATCHER_FLAG]: false });
    expect([isVoiceEnabled(), isVoiceAzureEnabled()]).toEqual([false, false]);
  });

  it('a leftover voiceAzureLive false is ignored: Azure is still offered while voice is on', () => {
    launch({ [VOICE_AZURE_FLAG]: false });
    expect([isVoiceEnabled(), isVoiceAzureEnabled()]).toEqual([true, true]);
    expect(getStoredSettings()).toEqual({ [VOICE_AZURE_FLAG]: false });
  });

  it('with each saved true: on, and paired calls only now', () => {
    launch({ [VOICE_DISPATCHER_FLAG]: true, [VOICE_AZURE_FLAG]: true, [VOICE_REMOTE_CALLS_FLAG]: true, [ANTIGRAVITY_EXPERIMENTAL_FLAG]: true });
    expect([isVoiceEnabled(), isVoiceAzureEnabled(), isRemoteVoiceCallsAllowed()]).toEqual([true, true, true]);
    expect(getSettings()).toMatchObject({ [VOICE_REMOTE_CALLS_FLAG]: true, [ANTIGRAVITY_EXPERIMENTAL_FLAG]: true });
  });

  it('paired calls saved true still need voice', () => {
    launch({ [VOICE_DISPATCHER_FLAG]: false, [VOICE_REMOTE_CALLS_FLAG]: true });
    expect(isRemoteVoiceCallsAllowed()).toBe(false);
  });

  it('while the file can\'t be read: voice, Azure and paired calls off; the renderer reads voice off', () => {
    fs.writeFileSync(path.join(h.userData, EXPERIMENTAL_FILE), '{"voiceRemoteCalls": tr');
    launch(null);
    expect([isVoiceEnabled(), isVoiceAzureEnabled(), isRemoteVoiceCallsAllowed()]).toEqual([false, false, false]);
    expect(getSettingsForRenderer()[VOICE_DISPATCHER_FLAG]).toBe(false);
  });

  it('a write keeps the graduated flags as given, in this build too', async () => {
    launch({});
    await saveSettings({ [VOICE_DISPATCHER_FLAG]: false, [VOICE_REMOTE_CALLS_FLAG]: true });
    relaunch();
    expect(getStoredSettings()).toEqual({ [VOICE_DISPATCHER_FLAG]: false, [VOICE_REMOTE_CALLS_FLAG]: true });
    expect([isVoiceEnabled(), isRemoteVoiceCallsAllowed()]).toEqual([false, false]);
  });

  it('group voice calls are unchanged: preview-only, off unless saved on, and needing voice', () => {
    launch({ [VOICE_GROUP_CALLS_FLAG]: true });
    expect(isVoiceGroupCallsEnabled()).toBe(previewChannel);
    expect(getSettings()[VOICE_GROUP_CALLS_FLAG] === true).toBe(previewChannel);
    launch({});
    expect(isVoiceGroupCallsEnabled()).toBe(false);
    launch({ [VOICE_DISPATCHER_FLAG]: false, [VOICE_GROUP_CALLS_FLAG]: true });
    expect(isVoiceGroupCallsEnabled()).toBe(false);
  });
});

describe('the removed legacy Copilot ACP opt-in, in a packaged stable build (#2868)', () => {
  it.each([false, true])('Preview %s: the flag is dropped, with a notice only when it selected ACP', (previewChannel) => {
    write(UPDATE_FILE, { autoUpdate: false, previewChannel, lastCheck: null, dismissedVersion: null, lastSeenVersion: null });
    write(EXPERIMENTAL_FILE, { goobers: true, copilotLegacyAcp: true });
    relaunch();
    const stored = getStoredSettings();
    expect(stored).not.toHaveProperty('copilotLegacyAcp');
    expect(stored.goobers).toBe(true);
    expect(stored[COPILOT_ACP_REMOVED_NOTICE_KEY] === true).toBe(previewChannel);
  });
});

describe('the Dispatcher with the real layout default and a saved classic layout', () => {
  const ON = { enabled: true, savedOn: true, reason: null };
  const exists = (name: string) => fs.existsSync(path.join(h.userData, name));

  it.each([false, true])('a fresh profile has it on, with nothing saved (Preview %s)', (previewChannel) => {
    if (previewChannel) write(UPDATE_FILE, { autoUpdate: false, previewChannel, lastCheck: null, dismissedVersion: null, lastSeenVersion: null });
    relaunch();
    expect(newChromeEnabled()).toBe(true);
    expect(dispatcherEnablement()).toEqual(ON);
    for (const name of [EXPERIMENTAL_FILE, DISPATCHER_FILE, 'mcp-settings.json']) expect(exists(name)).toBe(false);
  });

  it('ignores an MCP switch saved off before the Clubhouse MCP was always on', () => {
    write('mcp-settings.json', { enabled: false, projectDefault: false });
    relaunch();
    expect(dispatcherEnablement()).toEqual(ON);
    expect(exists(DISPATCHER_FILE)).toBe(false);
  });

  it('a saved classic layout with nothing saved for it has it on, and the phone is told the new layout runs', () => {
    write(EXPERIMENTAL_FILE, { newChrome: false });
    relaunch();
    expect(dispatcherEnablement()).toEqual(ON);
    expect(dispatcherCapability()).toMatchObject({ newLayout: true, flagOn: true, enabled: true });
    expect(exists(DISPATCHER_FILE)).toBe(false);
  });

  it('a saved classic layout honours a saved switch both ways', () => {
    write(EXPERIMENTAL_FILE, { newChrome: false });
    write(DISPATCHER_FILE, { enabled: true });
    relaunch();
    expect(dispatcherEnablement()).toEqual(ON);

    write(DISPATCHER_FILE, { enabled: false });
    relaunch();
    expect(dispatcherEnablement()).toEqual({ enabled: false, savedOn: false, reason: 'switch_off' });
  });

  const EXPERIMENTAL_OFF = { enabled: false, savedOn: false, reason: 'experimental_off' };

  it.each([
    ['holding only the layout', '{"newChrome": tr'],
    ['holding a saved opt-out', '{"dispatcher": false, "newChrome": fal'],
  ])('unreadable flags %s open the new layout with it off, since an opt-out may be in them', (_name, content) => {
    fs.writeFileSync(path.join(h.userData, EXPERIMENTAL_FILE), content);
    relaunch();
    expect(newChromeEnabled()).toBe(true);
    expect(dispatcherEnablement()).toEqual(EXPERIMENTAL_OFF);
    expect(bytes(EXPERIMENTAL_FILE)).toBe(content);
    expect(exists(DISPATCHER_FILE)).toBe(false);
  });

  it('a save over unreadable flags keeps it off, until its switch turns it on', async () => {
    fs.writeFileSync(path.join(h.userData, EXPERIMENTAL_FILE), '{"dispatcher": false, "newChrome": fal');
    relaunch();
    await saveSettings({ ...getSettingsForRenderer(), themeGradients: true });
    expect(JSON.parse(bytes(EXPERIMENTAL_FILE))).toMatchObject({ dispatcher: false, themeGradients: true });
    expect(dispatcherEnablement()).toEqual(EXPERIMENTAL_OFF);
    relaunch();
    expect(dispatcherEnablement()).toEqual(EXPERIMENTAL_OFF);

    write(DISPATCHER_FILE, { enabled: true });
    relaunch();
    expect(dispatcherEnablement()).toEqual(ON);
  });

  it('an explicit switch on wins over unreadable flags', () => {
    fs.writeFileSync(path.join(h.userData, EXPERIMENTAL_FILE), '{"dispatcher": fal');
    write(DISPATCHER_FILE, { enabled: true });
    relaunch();
    expect(newChromeEnabled()).toBe(true);
    expect(dispatcherEnablement()).toEqual(ON);
  });

  it('a layout written by an older paired computer is saved, and changes nothing here (#3983)', async () => {
    for (const newChrome of [false, true]) {
      await saveSettings({ newChrome });
      expect(JSON.parse(bytes(EXPERIMENTAL_FILE))).toEqual({ newChrome });
      expect(newChromeEnabled()).toBe(true);
      relaunch();
      expect(newChromeEnabled()).toBe(true);
      expect(dispatcherEnablement()).toEqual(ON);
    }
    expect(exists(DISPATCHER_FILE)).toBe(false);
  });
});

describe('a packaged stable build with Preview off', () => {
  beforeEach(() => seed({ previewChannel: false }));

  it('is not eligible', () => {
    expect(isPreviewEligible()).toBe(false);
  });

  it('reads each preview-only flag as off', () => {
    const flags = getSettings();
    for (const flag of PREVIEW_ONLY_EXPERIMENTAL_FLAGS) expect(flags).not.toHaveProperty(flag);
  });

  it('keeps honouring the saved layout, the graduated flags and the structured-mode notice marker, and reads through the saved telemetry flag', () => {
    expect(getSettings()).toEqual({ newChrome: true, chat: true, [RICH_CHAT_CONTENT_FLAG]: true, themeGradients: true, telemetry: true, [VOICE_DISPATCHER_FLAG]: true, [STRUCTURED_MODE_REMOVED_NOTICE_KEY]: true });
  });

  it('still reports what is saved through getStoredSettings', () => {
    expect(getStoredSettings()).toEqual(ALL_SAVED);
  });

  it('starts on the new layout, for main, telemetry and the phone', () => {
    expect(newChromeEnabled()).toBe(true);
    expect(uiChrome()).toBe('v2');
    expect(dispatcherCapability()).toMatchObject({ newLayout: true, flagOn: true, enabled: true });
  });

  it('starts on the new layout with a saved false too, for main, telemetry and the phone (#3983)', () => {
    write(EXPERIMENTAL_FILE, { ...ALL_SAVED, newChrome: false });
    relaunch();
    expect(newChromeEnabled()).toBe(true);
    expect(uiChrome()).toBe('v2');
    expect(dispatcherCapability()).toMatchObject({ newLayout: true, flagOn: true, enabled: true });
  });

  it('leaves the saved layout as it is on the way through a launch, and through other saves', async () => {
    write(EXPERIMENTAL_FILE, { newChrome: false });
    relaunch();
    const saved = bytes(EXPERIMENTAL_FILE);
    expect(newChromeEnabled()).toBe(true);
    expect(getStoredSettings()).toEqual({ newChrome: false });
    expect(bytes(EXPERIMENTAL_FILE)).toBe(saved);
    await saveSettings({ ...getSettingsForRenderer(), themeGradients: true });
    expect(JSON.parse(bytes(EXPERIMENTAL_FILE))).toEqual({ newChrome: false, themeGradients: true });
  });

  it('runs a Chat-mode agent in chat, with the standard Copilot SDK, and leaves its saved choices alone', () => {
    const saved = bytes(CHAT_RUNTIME_FILE);
    expect(isChatEnabled()).toBe(true);
    expect(resolveLaunchRuntimePreference('copilot-cli', 'chat')).toEqual({ mode: 'chat', driver: 'copilot_sdk' });
    expect(resolveLaunchRuntimePreference('claude-code', 'chat')).toEqual({ mode: 'chat' });
    expect(resolveLaunchRuntimePreference('claude-code')).toEqual({ mode: 'chat' });
    expect(bytes(CHAT_RUNTIME_FILE)).toBe(saved);
  });

  it('runs a Chat-mode agent in the terminal once Chat is saved off, and leaves its saved choices alone', () => {
    write(EXPERIMENTAL_FILE, { ...ALL_SAVED, chat: false });
    relaunch();
    const saved = bytes(CHAT_RUNTIME_FILE);
    expect(isChatEnabled()).toBe(false);
    expect(resolveLaunchRuntimePreference('claude-code', 'chat')).toEqual({ mode: 'terminal' });
    expect(bytes(CHAT_RUNTIME_FILE)).toBe(saved);
  });

  it('keeps the Dispatcher on with an MCP switch saved off from before, without changing its saved switch', () => {
    write('mcp-settings.json', { enabled: false, projectDefault: false });
    relaunch();
    const saved = bytes(DISPATCHER_FILE);
    expect(isDispatcherEnabled()).toBe(true);
    expect(bytes(DISPATCHER_FILE)).toBe(saved);
  });

  it('switches a dormant telemetry setup off for good, keeping consent and the confirmed host', async () => {
    const file = {
      consentVersion: TELEMETRY_CONSENT_VERSION,
      sampleRate: 1,
      destinations: [
        { id: 'azure', kind: 'azure', enabled: true, level: 'standard', preset: 'all', confirmedHost: 'example.in.applicationinsights.azure.com' },
        { id: 'otlp', kind: 'otlp', enabled: false, level: 'standard', preset: 'all', otlp: { endpoint: '', headerNames: [], temporality: 'cumulative' } },
      ],
    };
    write(TELEMETRY_FILE, file);
    relaunch();

    expect(isTelemetryConfigured()).toBe(false);
    const loaded = getTelemetrySettings();
    expect(loaded.consentVersion).toBe(TELEMETRY_CONSENT_VERSION);
    expect(loaded.destinations.find((d) => d.id === 'azure')).toMatchObject({ enabled: false, confirmedHost: file.destinations[0].confirmedHost });
    await applyExportGraduation()?.saved;

    // Turning Preview on later doesn't bring it back: the flag was the old gate, and it's gone.
    write(UPDATE_FILE, { autoUpdate: false, previewChannel: true, lastCheck: null, dismissedVersion: null, lastSeenVersion: null });
    relaunch();
    expect(getTelemetrySettings().destinations.some((d) => d.enabled)).toBe(false);
    expect(isTelemetryConfigured()).toBe(false);
  });

  describe('a write', () => {
    it('keeps every saved flag when the renderer writes back what it read', async () => {
      const { [STRUCTURED_MODE_REMOVED_NOTICE_KEY]: _shown, ...rest } = getSettings();
      await saveSettings(rest);

      const { [STRUCTURED_MODE_REMOVED_NOTICE_KEY]: _gone, ...expected } = ALL_SAVED;
      expect(JSON.parse(bytes(EXPERIMENTAL_FILE))).toEqual(expected);
    });

    it('still drops a stale flag', async () => {
      write(EXPERIMENTAL_FILE, { ...ALL_SAVED, sessions: true });
      relaunch();
      const { sessions: _stale, ...cleaned } = getSettings();
      await saveSettings(cleaned);
      expect(JSON.parse(bytes(EXPERIMENTAL_FILE))).toEqual(ALL_SAVED);
    });

    it('cannot turn on or change a preview-only flag', async () => {
      write(EXPERIMENTAL_FILE, { copilotSdk: false });
      relaunch();
      await saveSettings({ copilotSdk: true });
      expect(JSON.parse(bytes(EXPERIMENTAL_FILE))).toEqual({ copilotSdk: false });
    });

    it('can change a graduated flag, so a saved false has a way back', async () => {
      write(EXPERIMENTAL_FILE, { chat: false, [RICH_CHAT_CONTENT_FLAG]: false, themeGradients: false, goobers: true });
      relaunch();
      await saveSettings({ ...getSettings(), chat: true, [RICH_CHAT_CONTENT_FLAG]: true, themeGradients: true });
      expect(JSON.parse(bytes(EXPERIMENTAL_FILE))).toEqual({ chat: true, [RICH_CHAT_CONTENT_FLAG]: true, themeGradients: true, goobers: true });
    });

    it('saves a layout choice, as a paired computer can, and keeps the preview-only flags', async () => {
      await saveSettings({ ...getSettings(), newChrome: false });
      expect(JSON.parse(bytes(EXPERIMENTAL_FILE))).toEqual({ ...ALL_SAVED, newChrome: false });
      relaunch();
      expect(newChromeEnabled()).toBe(true);
    });

    it('never touches the Preview opt-in', async () => {
      const saved = bytes(UPDATE_FILE);
      await saveSettings(getSettings());
      expect(bytes(UPDATE_FILE)).toBe(saved);
      expect(isPreviewEligible()).toBe(false);
    });

    it('serializes with the store, so two writes in a row both land and keep the flags', async () => {
      await Promise.all([saveSettings({ newChrome: true, themeGradients: false }), saveSettings({ newChrome: true, themeGradients: true })]);
      // Graduated flags are saved as given (voice included); only preview-only ones and telemetry keep their saved value.
      const { [STRUCTURED_MODE_REMOVED_NOTICE_KEY]: _shown, chat: _chat, richChatContent: _rich, [VOICE_DISPATCHER_FLAG]: _voice, ...expected } = ALL_SAVED;
      expect(JSON.parse(bytes(EXPERIMENTAL_FILE))).toEqual(expected);
    });
  });

  it('gets everything back on the next launch with Preview on', async () => {
    await saveSettings(getSettings());
    const experimental = bytes(EXPERIMENTAL_FILE);

    write(UPDATE_FILE, { autoUpdate: false, previewChannel: true, lastCheck: null, dismissedVersion: null, lastSeenVersion: null });
    relaunch();

    expect(bytes(EXPERIMENTAL_FILE)).toBe(experimental);
    expect(getSettings()).toEqual(ALL_SAVED);
    expect(newChromeEnabled()).toBe(true);
    expect(isChatEnabled()).toBe(true);
    expect(isDispatcherEnabled()).toBe(true);
  });
});

describe('with no saved flags, a packaged stable build', () => {
  it('starts on the new layout with Chat and the Dispatcher on, the Preview features off, and writes nothing', () => {
    expect(getSettings()).toEqual({});
    expect(newChromeEnabled()).toBe(true);
    expect(uiChrome()).toBe('v2');
    expect(isChatEnabled()).toBe(true);
    expect(isDispatcherEnabled()).toBe(true);
    expect(fs.readdirSync(h.userData)).toEqual([]);
  });

  it('with Preview on and no saved flags, is eligible on the new layout with empty flags and Chat/Dispatcher on', () => {
    write(UPDATE_FILE, { autoUpdate: false, previewChannel: true, lastCheck: null, dismissedVersion: null, lastSeenVersion: null });
    relaunch();
    expect(isPreviewEligible()).toBe(true);
    expect(getSettings()).toEqual({});
    expect(getSettingsForRenderer()).toEqual({});
    expect(newChromeEnabled()).toBe(true);
    expect(uiChrome()).toBe('v2');
    expect(isChatEnabled()).toBe(true);
    expect(isDispatcherEnabled()).toBe(true);
  });

  it('with 0.41 structuredMode flags and Preview off, strips structuredMode while defaulting agents to Chat', () => {
    write(UPDATE_FILE, { autoUpdate: false, previewChannel: false, lastCheck: null, dismissedVersion: null, lastSeenVersion: null });
    write(EXPERIMENTAL_FILE, { structuredMode: true, themeGradients: true });
    relaunch();
    expect(isPreviewEligible()).toBe(false);
    expect(isChatEnabled()).toBe(true);
    expect(resolveLaunchRuntimePreference('claude-code')).toEqual({ mode: 'chat' });
    const flags = getSettingsForRenderer();
    expect(flags).not.toHaveProperty('chat');
    expect(flags).not.toHaveProperty('structuredMode');
    expect(flags.themeGradients).toBe(true);
    expect(flags[STRUCTURED_MODE_REMOVED_NOTICE_KEY]).toBe(true);
  });
});

describe.each([
  ['truncated JSON', '{"newChrome": fal'],
  ['an empty file', ''],
  ['null', 'null'],
  ['an array', '[]'],
])('with %s for saved flags', (_name, content) => {
  it('starts on the new layout, and leaves the file (#3983)', () => {
    fs.writeFileSync(path.join(h.userData, EXPERIMENTAL_FILE), content);
    relaunch();
    expect(newChromeEnabled()).toBe(true);
    expect(uiChrome()).toBe('v2');
    expect(bytes(EXPERIMENTAL_FILE)).toBe(content);
  });
});

describe.each([
  ['a packaged stable build with Preview on', { isPackaged: true, version: '0.42.0', previewChannel: true }],
  ['a packaged beta with Preview off', { isPackaged: true, version: '0.42.0-beta.14', previewChannel: false }],
  ['a packaged beta with Preview on', { isPackaged: true, version: '0.42.0-beta.14', previewChannel: true }],
  ['an unpackaged dev build', { isPackaged: false, version: '0.42.0', previewChannel: false }],
])('%s', (_name, build) => {
  beforeEach(() => {
    h.isPackaged = build.isPackaged;
    h.version = build.version;
    seed({ previewChannel: build.previewChannel });
  });

  it('honours every saved flag', () => {
    expect(getSettings()).toEqual(ALL_SAVED);
    expect(newChromeEnabled()).toBe(true);
    expect(uiChrome()).toBe('v2');
    expect(isChatEnabled()).toBe(true);
    expect(resolveLaunchRuntimePreference('copilot-cli', 'chat')).toEqual({ mode: 'chat', driver: 'copilot_sdk' });
    expect(resolveLaunchRuntimePreference('claude-code').mode).toBe('chat');
    expect(isDispatcherEnabled()).toBe(true);
    expect(dispatcherCapability()).toMatchObject({ newLayout: true, flagOn: true, enabled: true });
  });

  it('saves what it is given, except the telemetry flag, which main owns', async () => {
    await saveSettings({ chat: false, telemetry: false });
    expect(JSON.parse(bytes(EXPERIMENTAL_FILE))).toEqual({ chat: false, telemetry: true });
  });
});
