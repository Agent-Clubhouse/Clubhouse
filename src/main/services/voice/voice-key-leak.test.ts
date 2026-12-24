/**
 * Where an OpenAI key from the environment can end up, end to end: the real
 * IPC handlers and the real experimental settings store against a temp app
 * home. The key may exist only in the environment it came from and in main's
 * memory. Never a file (settings, logs, local telemetry), a log line, settings
 * or what Annex reads of them, the network, or an IPC answer to the renderer.
 *
 * Fake values only. Nothing here is, or looks up, a real key.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const h = vi.hoisted(() => ({ root: '', env: {} as Record<string, string>, fresh: null as Record<string, string> | null }));

vi.mock('electron', async (importActual) => ({
  ...(await importActual<typeof import('electron')>()),
  app: {
    getPath: (name: string) => `${h.root}/${name}`,
    isPackaged: false,
    getVersion: () => '0.43.0',
    getName: () => 'clubhouse-test',
    on: () => {},
  },
  BrowserWindow: { fromWebContents: vi.fn(() => ({ isDestroyed: () => false })) },
  ipcMain: { handle: vi.fn() },
}));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../preview-eligible', () => ({ isPreviewEligible: () => true }));
vi.mock('../../util/shell', () => ({
  getShellEnvironment: vi.fn(() => h.env),
  readLoginShellEnvironmentUncached: vi.fn(async () => h.fresh),
}));
vi.mock('./dispatcher-port', () => ({
  createDispatcherPort: () => ({
    available: () => true,
    displayName: () => 'Navi',
    personality: () => ({ preset: 'friendly', text: '' }),
    waitingOnPerson: () => null,
    onDispatcherEvent: () => () => undefined,
    sendVoiceMessage: vi.fn(async () => ({ kind: 'sent', messageId: 'm1' })),
    sendCallContextRequest: vi.fn(() => ({ sent: Promise.resolve({ kind: 'unavailable' as const }), cancel: vi.fn() })),
    turnCarries: () => false,
    turnIsNews: () => false,
  }),
}));

import { ipcMain } from 'electron';
import { appLog } from '../log-service';
import { getShellEnvironment, readLoginShellEnvironmentUncached } from '../../util/shell';
import { IPC } from '../../../shared/ipc-channels';
import { VOICE_AZURE_FLAG, VOICE_DISPATCHER_FLAG, type VoiceSettingsState } from '../../../shared/voice';
import { registerVoiceHandlers } from '../../ipc/voice-handlers';
import { createMockHostEvent, installTestHostEntryUrl } from '../../ipc/__test-utils__/mock-host-event';
import { getSettingsForRenderer, getStoredSettings, saveSettings } from '../experimental-settings';
import { resetAllSettingsStoresForTests } from '../settings-store';
import { _setAzureCliEnvForTesting, _setAzureCliExecForTesting, _setAzureCliResolverForTesting } from '../../util/azure-cli-token';
import { _resetVoiceKeyForTesting, resolveVoiceKey } from './voice-credentials';
import { _resetAzureSignInStatusForTesting } from './voice-backends';
import { _resetVoiceSettingsForTesting } from './voice-settings';
import { _resetVoiceDisclosureForTesting } from './disclosure';
import { _resetVoiceDataPortsForTesting } from './voice-data-port';
import { _resetVoiceOwnerForTesting } from '../../ipc/voice-handlers';

const MARK = 'LEAKSENTINEL';
const ENV_KEY = `sk-test-${MARK}-environment-33333333333`;
const LATER_KEY = `sk-test-${MARK}-added-later-4444444444`;
/** The status names where the key is looked for: the variable's name, never its value. */
const SOURCE = { source: 'env', name: 'OPENAI_API_KEY' };

type Handler = (event: unknown, ...args: unknown[]) => unknown;
const handlers = new Map<string, Handler>();
const event = createMockHostEvent() as unknown;
const call = (channel: string, ...args: unknown[]) => Promise.resolve(handlers.get(channel)!(event, ...args));
const fetchCalls: unknown[] = [];

/** What the settings page is told about the environment key. */
function shownKey(answer: unknown): unknown {
  const state = answer as VoiceSettingsState;
  const provider = state.providers.find(({ keySource }) => keySource.source === 'env');
  return { enabled: state.enabled, key: provider?.key, keySource: provider?.keySource };
}

/** Every file under the temp app home, with its bytes as text. */
function filesUnder(dir: string): Array<{ file: string; text: string }> {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const file = path.join(entry.parentPath, entry.name);
      return { file, text: fs.readFileSync(file).toString('latin1') };
    });
}

function expectNoKey(value: unknown, where: string): void {
  const text = typeof value === 'string' ? value : JSON.stringify(value) ?? String(value);
  expect(text, where).not.toContain(MARK);
}

function expectNowhere(): void {
  const files = filesUnder(h.root);
  // Positive control: the flag's save landed under the home this scans.
  expect(files.some(({ text }) => text.includes(VOICE_DISPATCHER_FLAG))).toBe(true);
  for (const { file, text } of files) expectNoKey(text, `file ${path.relative(h.root, file)}`);
  expectNoKey(vi.mocked(appLog).mock.calls, 'log lines');
  expectNoKey(getStoredSettings(), 'saved settings');
  expectNoKey(getSettingsForRenderer(), 'settings the renderer and Annex read');
  expect(fetchCalls).toEqual([]);
}

beforeAll(() => {
  vi.stubGlobal('fetch', vi.fn(async (...args: unknown[]) => { fetchCalls.push(args); throw new Error('network refused in tests'); }));
});
afterAll(() => {
  vi.unstubAllGlobals();
});

beforeEach(async () => {
  h.root = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-leak-'));
  fs.mkdirSync(path.join(h.root, 'userData'));
  h.env = {};
  h.fresh = null;
  fetchCalls.length = 0;
  vi.mocked(appLog).mockClear();
  resetAllSettingsStoresForTests();
  _resetVoiceKeyForTesting();
  _resetVoiceSettingsForTesting();
  _resetVoiceDisclosureForTesting();
  _resetAzureSignInStatusForTesting();
  _resetVoiceDataPortsForTesting();
  _resetVoiceOwnerForTesting();
  _setAzureCliExecForTesting(undefined);
  _setAzureCliResolverForTesting(undefined);
  _setAzureCliEnvForTesting(undefined);
  installTestHostEntryUrl();
  handlers.clear();
  vi.mocked(ipcMain.handle).mockImplementation(((channel: string, handler: Handler) => { handlers.set(channel, handler); }) as never);
  registerVoiceHandlers();
  await saveSettings({ [VOICE_DISPATCHER_FLAG]: true });
  return () => fs.rmSync(h.root, { recursive: true, force: true });
});

describe('a key in the environment', () => {
  it('reaches the renderer as found, and nowhere else', async () => {
    h.env = { OPENAI_API_KEY: ENV_KEY };
    const answer = await call(IPC.VOICE.GET_SETTINGS);
    expect(shownKey(answer)).toEqual({ enabled: true, key: 'found', keySource: SOURCE });
    expectNoKey(answer, 'IPC answer');
    // Main has it, wrapped so a stray log or serialisation prints nothing.
    const key = resolveVoiceKey();
    expect(key?.reveal()).toBe(ENV_KEY);
    expectNoKey(key, 'the resolved key, serialised');
    expectNowhere();
  });

  it('added after launch, is found by Check again and still goes nowhere', async () => {
    h.fresh = { OPENAI_API_KEY: LATER_KEY };
    expect(shownKey(await call(IPC.VOICE.GET_SETTINGS))).toEqual({ enabled: true, key: 'missing', keySource: SOURCE });
    const answer = await call(IPC.VOICE.CHECK_KEY_AGAIN);
    expect(answer).toEqual({ enabled: true, key: 'found', keySource: SOURCE });
    expect(resolveVoiceKey()?.reveal()).toBe(LATER_KEY);
    expectNowhere();
  });

  it('is not taken from the renderer: arguments are ignored and never echoed', async () => {
    const answer = await call(IPC.VOICE.CHECK_KEY_AGAIN, { OPENAI_API_KEY: ENV_KEY });
    expect(answer).toEqual({ enabled: true, key: 'missing', keySource: SOURCE });
    expect(resolveVoiceKey()).toBeNull();
    expectNowhere();
  });
});

describe('the IPC surface', () => {
  it('has only the reviewed voice channels and no channel taking or returning a key or token', () => {
    expect([...handlers.keys()].filter((c) => c.startsWith('voice:')).sort()).toEqual(
      [
        IPC.VOICE.CHECK_KEY_AGAIN, IPC.VOICE.START_SESSION, IPC.VOICE.STOP_SESSION, IPC.VOICE.PLAYBACK_DRAINED,
        IPC.VOICE.GET_DISCLOSURE, IPC.VOICE.GET_DISCLOSURE_PROMPT, IPC.VOICE.ACCEPT_DISCLOSURE,
        IPC.VOICE.PREPARE, IPC.VOICE.GET_USAGE, IPC.VOICE.MIC_STATUS,
        IPC.VOICE.GET_SETTINGS, IPC.VOICE.SAVE_CHOICE, IPC.VOICE.SAVE_AZURE_CONFIG,
        IPC.VOICE.DATA_PORT_OPEN, IPC.VOICE.DATA_PORT_FRAME, IPC.VOICE.DATA_PORT_ACK, IPC.VOICE.DATA_PORT_CLOSE,
        IPC.VOICE.PLAY_SAMPLE, IPC.VOICE.STOP_SAMPLE,
      ].sort(),
    );
  });

  it('never leaks an Azure Entra token into IPC, files, consent records, settings or logs (including failing az stderr and call start)', async () => {
    const FAKE_ENTRA_TOKEN = `eyJ0eXAiOiJKV1Qi.${MARK}-entra-bearer-5555555555.c2ln`;
    const execSpy = vi.fn(async () => JSON.stringify({ accessToken: FAKE_ENTRA_TOKEN }));
    _setAzureCliExecForTesting(execSpy);
    await saveSettings({ [VOICE_DISPATCHER_FLAG]: true, [VOICE_AZURE_FLAG]: true });
    const configured = await call(IPC.VOICE.SAVE_AZURE_CONFIG, { endpoint: 'https://sample-foundry.services.ai.azure.com' });
    expectNoKey(configured, 'save azure config IPC answer');
    const chosen = await call(IPC.VOICE.SAVE_CHOICE, { provider: 'azure-voice-live', voice: 'en-US-Harper:MAI-Voice-2-Flash' });
    expectNoKey(chosen, 'save choice IPC answer');
    const checked = await call(IPC.VOICE.CHECK_KEY_AGAIN);
    expectNoKey(checked, 'check key again IPC answer');
    // Assert the fake az runner ACTUALLY executed!
    expect(execSpy).toHaveBeenCalledTimes(1);

    const prompt = await call(IPC.VOICE.GET_DISCLOSURE_PROMPT) as Record<string, unknown>;
    expectNoKey(prompt, 'disclosure prompt IPC answer');
    await call(IPC.VOICE.ACCEPT_DISCLOSURE, {
      provider: prompt.provider,
      version: prompt.version,
      noticeHash: prompt.noticeHash,
      intendedHost: prompt.intendedHost,
      session: prompt.session,
    });
    const settings = await call(IPC.VOICE.GET_SETTINGS);
    expectNoKey(settings, 'get settings IPC answer');

    // Failing az with stderr carrying the token sentinel must also leak nothing (during check AND during call start).
    const failingExec = vi.fn(async () => {
      throw Object.assign(new Error(`az failed: ${FAKE_ENTRA_TOKEN}`), { stderr: `ERROR: bearer ${FAKE_ENTRA_TOKEN}` });
    });
    _setAzureCliExecForTesting(failingExec);
    const failedCheck = await call(IPC.VOICE.CHECK_KEY_AGAIN);
    expectNoKey(failedCheck, 'failed check key again IPC answer');
    expect(failingExec).toHaveBeenCalledTimes(1);

    // Call start path with failing az (prepares per-call data port, reaches Azure credential step, runs az once, fails closed without leaking).
    failingExec.mockClear();
    const prepared = await call(IPC.VOICE.PREPARE) as { ok: boolean; dataChannel?: { portId: string } };
    expect(prepared.ok).toBe(true);
    expect(prepared.dataChannel?.portId).toBeDefined();
    const startResult = await call(IPC.VOICE.START_SESSION, {
      transport: 'webrtc',
      offerSdp: 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n',
      dataPortId: prepared.dataChannel!.portId,
    });
    expect(failingExec).toHaveBeenCalledTimes(1);
    expectNoKey(startResult, 'start session IPC answer');
    expect(startResult).toMatchObject({ ok: false, code: 'no_key' });
    expectNowhere();
  });

  it('the settings state carries whether the key was found and the variable name, never the key', async () => {
    h.env = { OPENAI_API_KEY: ENV_KEY };
    const state = await call(IPC.VOICE.GET_SETTINGS);
    expectNoKey(JSON.stringify(state), 'settings state');
    expect(JSON.stringify(state)).toContain('"name":"OPENAI_API_KEY"');
  });

  it('refuses a sender that is not the app window, before reading anything', async () => {
    h.env = { OPENAI_API_KEY: ENV_KEY };
    const stranger = createMockHostEvent({ url: 'https://example.com/' });
    const refusal = await Promise.resolve().then(() => handlers.get(IPC.VOICE.CHECK_KEY_AGAIN)!(stranger)).then(() => null, (e: Error) => e);
    expect(refusal).toBeInstanceOf(Error);
    expectNoKey(refusal?.message, 'refusal');
  });
});

describe('with the flag off', () => {
  it('answers missing without reading the environment', async () => {
    h.env = { OPENAI_API_KEY: ENV_KEY };
    h.fresh = { OPENAI_API_KEY: ENV_KEY };
    // Voice is on unless saved off since v1.0, so off means a saved false.
    await saveSettings({ [VOICE_DISPATCHER_FLAG]: false });
    vi.mocked(getShellEnvironment).mockClear();
    vi.mocked(readLoginShellEnvironmentUncached).mockClear();
    expect(await call(IPC.VOICE.CHECK_KEY_AGAIN)).toEqual({ enabled: false, key: 'missing', keySource: SOURCE });
    expect(resolveVoiceKey()).toBeNull();
    expect(getShellEnvironment).not.toHaveBeenCalled();
    expect(readLoginShellEnvironmentUncached).not.toHaveBeenCalled();
  });
});
