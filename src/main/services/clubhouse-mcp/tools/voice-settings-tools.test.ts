import { removeTestTempDirSync } from '../../../../../test/temp-dir';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const h = vi.hoisted(() => ({
  dir: '',
  eligible: true,
  followUps: vi.fn(async () => undefined),
  broadcast: vi.fn(),
  micGrants: vi.fn(),
  settingsChanged: vi.fn(),
}));
const SECRET_KEY = 'sk-test-VOICE-SECRET-1234567890';
const ENDPOINT = 'https://private-resource.cognitiveservices.azure.com';

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => h.dir } }));
vi.mock('../mcp-call-gate', async (original) => ({ ...await original<typeof import('../mcp-call-gate')>(), mcpCallAccess: () => 'open' }));
vi.mock('../dispatcher-gate', async (original) => ({ ...await original<typeof import('../dispatcher-gate')>(), isDispatcherAgent: (id: string) => id === 'dispatcher' }));
vi.mock('../../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../../agent-config', () => ({ getDurableConfig: async () => ({ name: 'Agent' }) }));
vi.mock('../../../telemetry/feature-events', () => ({ settingsChanged: h.settingsChanged }));
vi.mock('../../../util/ipc-broadcast', () => ({ broadcastToAllWindows: h.broadcast }));
vi.mock('../../../util/shell', () => ({
  getShellEnvironment: () => ({ OPENAI_API_KEY: SECRET_KEY }),
  readLoginShellEnvironmentUncached: async () => ({ OPENAI_API_KEY: SECRET_KEY }),
}));
vi.mock('../../preview-eligible', () => ({ isPreviewEligible: () => h.eligible, readPreviewEligibility: () => h.eligible }));
vi.mock('../../dispatcher/dispatcher-settings', () => ({ dispatcherEnablement: () => ({ enabled: true, savedOn: true, reason: null }) }));
vi.mock('../../experimental-follow-ups', () => ({ runExperimentalSettingsFollowUps: h.followUps }));
vi.mock('../../voice/mic-token', () => ({ grantMicToken: h.micGrants, revokeMicToken: vi.fn(), lastMicDecision: vi.fn() }));

import { registerVoiceSettingsTools } from './voice-settings-tools';
import { callTool, getScopedToolList, _resetForTesting } from '../tool-registry';
import { agentRegistry } from '../../agent-registry';
import { resetAllSettingsStoresForTests } from '../../settings-store';
import { getSettings, saveSettings } from '../../experimental-settings';
import { readVoiceChoices, saveAzureVoiceEndpoint } from '../../voice/voice-settings';
import { _resetGrantRequestsForTesting, listGrantRequests, takeGrantRequest } from '../../grant-requests';
import { updateAgentGrantChanges } from '../../agent-grants-store';
import { IPC } from '../../../../shared/ipc-channels';

const get = (id = 'dispatcher', args: Record<string, unknown> = {}) => callTool(id, 'get_voice_settings', args);
const update = (args: Record<string, unknown>, id = 'plain') => callTool(id, 'update_voice_settings', args);
interface Body {
  changed: string[];
  providers: Array<{ id: string; voices: Array<{ id: string }> }>;
  [key: string]: unknown;
}
const body = (result: { content: Array<{ text?: string }> }) => JSON.parse(result.content[0].text ?? '') as Body;
const message = (result: { content: Array<{ text?: string }> }) => result.content[0].text ?? '';
const setWrite = (mode: 'allow' | 'ask' | 'off') => updateAgentGrantChanges('plain', () => ({ changes: [{ action: 'settings.app.write', target: { kind: 'app' }, mode }] }));
const allowWrite = () => updateAgentGrantChanges('plain', () => ({ changes: [{ action: 'settings.app.write', target: { kind: 'app' }, mode: 'allow' }] }));

beforeEach(async () => {
  h.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-settings-tools-'));
  h.eligible = true;
  vi.clearAllMocks();
  resetAllSettingsStoresForTests();
  _resetGrantRequestsForTesting();
  _resetForTesting();
  registerVoiceSettingsTools();
  for (const id of ['dispatcher', 'plain']) agentRegistry.register(id, { projectPath: h.dir, orchestrator: 'claude-code', runtime: 'chat' });
});
afterEach(async () => {
  _resetGrantRequestsForTesting();
  await updateAgentGrantChanges('plain', () => undefined);
  for (const id of ['dispatcher', 'plain']) agentRegistry.untrack(id);
  removeTestTempDirSync(h.dir);
});

async function voiceOn(extra: Record<string, boolean> = {}) {
  await saveSettings({ voiceDispatcher: true, ...extra });
  vi.clearAllMocks();
}

describe('get_voice_settings', () => {
  it('reads the effective settings, providers and paired-call support', async () => {
    await voiceOn({ voiceAzureLive: true, voiceRemoteCalls: true });
    const settings = body(await get());
    expect(settings).toMatchObject({
      schema_version: 1,
      enabled: true,
      available_in_this_build: true,
      flags: { voice: true, azure_voice_live: true, paired_calls: true },
      dispatcher_enabled: true,
      provider: 'gpt-live',
      voice: 'marin',
      paired_calls: { allowed: true, selected_provider_can_take: true, usable: true },
    });
    expect(settings.providers.map((p) => p.id)).toEqual(['gpt-live', 'azure-voice-live']);
    const azure = settings.providers.find((p) => p.id === 'azure-voice-live')!;
    expect(azure).toMatchObject({ selected: false, can_take_paired_calls: false, needs_config: true });
    expect(azure.voices.map((v) => v.id)).toEqual(['en-US-AvaNeural', 'en-US-Harper:MAI-Voice-2-Flash']);
    expect(settings.providers[0].voices.length).toBeGreaterThan(10);
  });

  it('reads everything off by default, and a build without Preview as unavailable', async () => {
    expect(body(await get())).toMatchObject({ enabled: false, flags: { voice: false, azure_voice_live: false, paired_calls: false }, paired_calls: { allowed: false } });
    await voiceOn();
    h.eligible = false;
    expect(body(await get())).toMatchObject({ available_in_this_build: false });
  });

  it('never returns a key, token or endpoint, and takes no arguments', async () => {
    await voiceOn({ voiceAzureLive: true });
    await saveAzureVoiceEndpoint(ENDPOINT);
    const out = JSON.stringify(await get());
    for (const secret of [SECRET_KEY, 'OPENAI_API_KEY', ENDPOINT, 'private-resource']) expect(out).not.toContain(secret);
    const refused = await get('dispatcher', { agent: 'a@other-computer' });
    expect(refused.isError).toBe(true);
    expect(message(refused)).toContain('no arguments');
  });
});

describe('update_voice_settings', () => {
  it('asks the Dispatcher first, writes nothing, and applies the same call once approved', async () => {
    await voiceOn();
    const args = { provider: 'gpt-live', voice: 'cedar', paired_calls: true };
    expect(getScopedToolList('dispatcher').map((tool) => tool.name)).toEqual(expect.arrayContaining(['get_voice_settings', 'update_voice_settings']));
    expect(JSON.stringify(await update(args, 'dispatcher'))).toContain('Needs you');
    expect(readVoiceChoices().voices).toEqual({});
    expect(getSettings().voiceRemoteCalls).toBeUndefined();
    const [request] = listGrantRequests();
    expect(request).toMatchObject({ toolName: 'update_voice_settings', argumentsText: JSON.stringify(args, null, 2) });
    takeGrantRequest(request.requestId, true);
    const result = await update(args, 'dispatcher');
    expect(result.isError).toBeFalsy();
    expect(body(result).changed).toEqual(['voice', 'paired_calls']);
    expect(readVoiceChoices().voices).toEqual({ 'gpt-live': 'cedar' });
    expect(getSettings().voiceRemoteCalls).toBe(true);
    expect(h.followUps).toHaveBeenCalledOnce();
    expect(h.settingsChanged).toHaveBeenCalledWith('experimental');
  });

  it('refuses and hides the tool without a grant, and writes nothing', async () => {
    await voiceOn();
    expect(getScopedToolList('plain').map((tool) => tool.name)).not.toContain('update_voice_settings');
    const result = await update({ enabled: false });
    expect(result.isError).toBe(true);
    expect(getSettings().voiceDispatcher).toBe(true);
    expect(h.followUps).not.toHaveBeenCalled();
  });

  it('applies every allowed change with an Allow grant, and reads each back', async () => {
    await allowWrite();
    expect(getScopedToolList('plain').map((tool) => tool.name)).toContain('update_voice_settings');
    // On, with Azure in the list.
    await saveSettings({ voiceAzureLive: true });
    let result = body(await update({ enabled: true }));
    expect(result).toMatchObject({ changed: ['enabled'], settings: { enabled: true } });
    expect(getSettings().voiceDispatcher).toBe(true);
    // Provider (its own voice stays the default), then its other voice.
    result = body(await update({ provider: 'azure-voice-live' }));
    expect(result).toMatchObject({ changed: ['provider'], settings: { provider: 'azure-voice-live', voice: 'en-US-AvaNeural' } });
    result = body(await update({ voice: 'en-US-Harper:MAI-Voice-2-Flash' }));
    expect(result).toMatchObject({ changed: ['voice'], settings: { voice: 'en-US-Harper:MAI-Voice-2-Flash' } });
    expect(h.broadcast).toHaveBeenLastCalledWith(IPC.VOICE.FLAG_CHANGED, true);
    // Back to GPT-Live with a voice and paired calls in one call.
    result = body(await update({ provider: 'gpt-live', voice: 'ash', paired_calls: true }));
    expect(result).toMatchObject({ changed: ['provider', 'voice', 'paired_calls'], settings: { provider: 'gpt-live', voice: 'ash', paired_calls: { allowed: true, usable: true } } });
    result = body(await update({ paired_calls: false }));
    expect(result).toMatchObject({ changed: ['paired_calls'], settings: { paired_calls: { allowed: false } } });
    // Off.
    result = body(await update({ enabled: false }));
    expect(result).toMatchObject({ changed: ['enabled'], settings: { enabled: false } });
    expect(getSettings().voiceDispatcher).toBe(false);
    // The other flags were left as they were.
    expect(getSettings().voiceAzureLive).toBe(true);
    expect(listGrantRequests()).toEqual([]);
  });

  it('writes only what differs, and says so when nothing does', async () => {
    await voiceOn();
    await allowWrite();
    expect(body(await update({ enabled: true, provider: 'gpt-live', paired_calls: false }))).toMatchObject({ changed: [] });
    expect(h.followUps).not.toHaveBeenCalled();
    expect(h.broadcast).not.toHaveBeenCalled();
  });

  it('turns voice on and picks a provider and voice in the same call', async () => {
    await allowWrite();
    expect(body(await update({ enabled: true, voice: 'sage' }))).toMatchObject({ changed: ['enabled', 'voice'], settings: { enabled: true, voice: 'sage' } });
  });

  it.each([
    ['nothing to change', {}, /at least one of/],
    ['an unknown argument', { theme: 'x' }, /doesn't take theme/],
    ['a remote address', { agent: 'a@other-computer', enabled: true }, /this computer only/],
    ['a secret field', { api_key: SECRET_KEY, enabled: true }, /doesn't take api_key/],
    ['a non-boolean enabled', { enabled: 'yes' }, /Invalid type for argument "enabled"/],
    ['a non-boolean paired_calls', { paired_calls: 1 }, /Invalid type for argument "paired_calls"/],
    ['a malformed provider', { provider: 'gpt live!' }, /provider must be an id/],
    ['a malformed voice', { voice: '../x' }, /voice must be an id/],
  ])('refuses %s before asking', async (_label, args, pattern) => {
    await voiceOn();
    const result = await update(args as Record<string, unknown>, 'dispatcher');
    expect(result.isError).toBe(true);
    expect(message(result)).toMatch(pattern);
    expect(message(result)).not.toContain(SECRET_KEY);
    expect(listGrantRequests()).toEqual([]);
  });

  it('refuses unsupported combinations with what to do instead', async () => {
    await allowWrite();
    // Voice off: provider, voice and paired calls need it on.
    for (const args of [{ provider: 'gpt-live' }, { voice: 'ash' }, { paired_calls: true }]) {
      const result = await update(args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
      expect(message(result)).toContain('enabled: true');
    }
    await voiceOn();
    // A provider the build doesn't offer, and one that is behind a flag that is off.
    expect(message(await update({ provider: 'nope' }))).toMatch(/isn't available\. Available: gpt-live\./);
    expect(message(await update({ provider: 'azure-voice-live' }))).toMatch(/isn't available\. Available: gpt-live\./);
    // A voice of another provider.
    expect(message(await update({ voice: 'en-US-AvaNeural' }))).toMatch(/GPT-Live has no voice "en-US-AvaNeural"\. Its voices: .*marin/);
    // Paired calls on a provider that can't take them.
    await saveSettings({ voiceDispatcher: true, voiceAzureLive: true });
    await update({ provider: 'azure-voice-live' });
    const azure = await update({ paired_calls: true });
    expect(azure.isError).toBe(true);
    expect(message(azure)).toContain('Azure Voice Live can\'t take calls from paired devices. Include provider: "gpt-live"');
    expect(body(await update({ provider: 'gpt-live', paired_calls: true }))).toMatchObject({ changed: ['provider', 'paired_calls'] });
    expect(getSettings().voiceRemoteCalls).toBe(true);
  });

  it('refuses every change in a build without Preview, writing nothing', async () => {
    await allowWrite();
    h.eligible = false;
    const result = await update({ enabled: true });
    expect(result.isError).toBe(true);
    expect(message(result)).toContain('preview feature');
    expect(getSettings().voiceDispatcher).toBeUndefined();
  });

  it('refuses a change that was approved and then became invalid, and one whose grant was revoked', async () => {
    await voiceOn();
    expect(JSON.stringify(await update({ voice: 'cedar' }, 'dispatcher'))).toContain('Needs you');
    takeGrantRequest(listGrantRequests()[0].requestId, true);
    await saveSettings({ voiceDispatcher: false });
    const result = await update({ voice: 'cedar' }, 'dispatcher');
    expect(result.isError).toBe(true);
    expect(readVoiceChoices().voices).toEqual({});
  });

  it('never reads or writes a key, token or endpoint, never starts a call or opens the microphone', async () => {
    await voiceOn({ voiceAzureLive: true });
    await saveAzureVoiceEndpoint(ENDPOINT);
    await allowWrite();
    const outputs = [
      JSON.stringify(await update({ provider: 'azure-voice-live', voice: 'en-US-Harper:MAI-Voice-2-Flash' })),
      JSON.stringify(await update({ api_key: SECRET_KEY })),
      JSON.stringify(await get()),
      JSON.stringify(listGrantRequests()),
    ].join('\n');
    for (const secret of [SECRET_KEY, ENDPOINT, 'private-resource']) expect(outputs).not.toContain(secret);
    expect(h.micGrants).not.toHaveBeenCalled();
    // The saved endpoint and tenant are still exactly what they were.
    expect(readVoiceChoices()).toMatchObject({ azureEndpoint: ENDPOINT });
  });
});

describe('update_voice_settings when the grant tightens while the call is queued', () => {
  /** Hold the write queue with a first allowed call, queue the second behind it, tighten the grant, then release. */
  async function queuedBehindOtherWrite(tighten: () => Promise<unknown>, second: Record<string, unknown> = { voice: 'cedar' }) {
    await voiceOn();
    await setWrite('allow');
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    h.followUps.mockImplementationOnce(async () => { await held; });
    const first = update({ paired_calls: true });
    await vi.waitFor(() => expect(h.followUps).toHaveBeenCalledOnce());
    const queued = update(second);
    await tighten();
    release();
    expect((await first).isError).toBeFalsy();
    return queued;
  }

  it('Allow then Ask first: writes nothing and asks the person instead', async () => {
    const result = await queuedBehindOtherWrite(() => setWrite('ask'));
    expect(JSON.stringify(result)).toContain('Needs you');
    expect(readVoiceChoices().voices).toEqual({});
    expect(listGrantRequests()).toHaveLength(1);
    expect(listGrantRequests()[0]).toMatchObject({ toolName: 'update_voice_settings' });
  });

  it('Allow then Ask first, then approved: the same call writes', async () => {
    const asked = await queuedBehindOtherWrite(() => setWrite('ask'));
    expect(JSON.stringify(asked)).toContain('Needs you');
    takeGrantRequest(listGrantRequests()[0].requestId, true);
    const result = await update({ voice: 'cedar' });
    expect(result.isError).toBeFalsy();
    expect(body(result).changed).toEqual(['voice']);
    expect(readVoiceChoices().voices).toEqual({ 'gpt-live': 'cedar' });
  });

  it('Allow then Deny: refused, nothing written', async () => {
    const result = await queuedBehindOtherWrite(() => setWrite('off'));
    expect(result.isError).toBe(true);
    expect(readVoiceChoices().voices).toEqual({});
    expect(listGrantRequests()).toHaveLength(0);
  });

  it('an approval obtained for this call still applies when the grant stays Ask first', async () => {
    await voiceOn();
    await setWrite('ask');
    expect(JSON.stringify(await update({ voice: 'cedar' }))).toContain('Needs you');
    takeGrantRequest(listGrantRequests()[0].requestId, true);
    expect(body(await update({ voice: 'cedar' })).changed).toEqual(['voice']);
  });
});
