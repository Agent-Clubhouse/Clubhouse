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
  shellRead: vi.fn(),
  shellRecheck: vi.fn(),
  azureToken: vi.fn(),
  fetch: vi.fn(),
}));
const SECRET_KEY = 'sk-test-VOICE-SECRET-1234567890';
const ENDPOINT = 'https://private-resource.cognitiveservices.azure.com';
const TENANT = '12345678-9abc-def0-1234-56789abcdef0';
const AZURE_SELECTION = { provider: 'azure-voice-live', voice: 'en-US-Harper:MAI-Voice-2-Flash' };
const AZURE_UPDATE = { ...AZURE_SELECTION, azure_endpoint: ENDPOINT, azure_tenant_id: TENANT };

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => h.dir } }));
vi.mock('../mcp-call-gate', async (original) => ({ ...await original<typeof import('../mcp-call-gate')>(), mcpCallAccess: () => 'open' }));
vi.mock('../dispatcher-gate', async (original) => ({ ...await original<typeof import('../dispatcher-gate')>(), isDispatcherAgent: (id: string) => id === 'dispatcher' }));
vi.mock('../../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../../agent-config', () => ({ getDurableConfig: async () => ({ name: 'Agent' }) }));
vi.mock('../../../telemetry/feature-events', () => ({ settingsChanged: h.settingsChanged }));
vi.mock('../../../util/ipc-broadcast', () => ({ broadcastToAllWindows: h.broadcast }));
vi.mock('../../../util/shell', () => ({
  getShellEnvironment: () => { h.shellRead(); return { OPENAI_API_KEY: SECRET_KEY }; },
  readLoginShellEnvironmentUncached: async () => { h.shellRecheck(); return { OPENAI_API_KEY: SECRET_KEY }; },
}));
vi.mock('../../../util/azure-cli-token', async (original) => ({
  ...await original<typeof import('../../../util/azure-cli-token')>(),
  fetchAzureCliAccessToken: h.azureToken,
}));
vi.mock('../../preview-eligible', () => ({ isPreviewEligible: () => h.eligible, readPreviewEligibility: () => h.eligible }));
vi.mock('../../dispatcher/dispatcher-settings', () => ({ dispatcherEnablement: () => ({ enabled: true, savedOn: true, reason: null }) }));
vi.mock('../../../ipc/app-handlers', () => ({ runExperimentalSettingsFollowUps: h.followUps }));
vi.mock('../../voice/mic-token', () => ({ grantMicToken: h.micGrants, revokeMicToken: vi.fn(), lastMicDecision: vi.fn() }));

import { registerVoiceSettingsTools } from './voice-settings-tools';
import { callTool, getScopedToolList, _resetForTesting } from '../tool-registry';
import { agentRegistry } from '../../agent-registry';
import { resetAllSettingsStoresForTests, setSettingsStoreAuditor } from '../../settings-store';
import { _resetSettingsAuditForTesting, currentSettingsOrigin, enableSettingsAudit } from '../../settings-audit';
import { captureAuditEvents } from '../../../telemetry/__test-utils__/audit-capture';
import { appLog } from '../../log-service';
import { getSettings, saveSettings } from '../../experimental-settings';
import { readVoiceChoices, saveVoiceChoices } from '../../voice/voice-settings';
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
  vi.stubGlobal('fetch', h.fetch);
  resetAllSettingsStoresForTests();
  _resetGrantRequestsForTesting();
  _resetForTesting();
  registerVoiceSettingsTools();
  for (const id of ['dispatcher', 'plain']) agentRegistry.register(id, { projectPath: h.dir, orchestrator: 'claude-code', runtime: 'chat' });
});
afterEach(async () => {
  expect(h.shellRead).not.toHaveBeenCalled();
  expect(h.shellRecheck).not.toHaveBeenCalled();
  expect(h.azureToken).not.toHaveBeenCalled();
  expect(h.fetch).not.toHaveBeenCalled();
  expect(h.micGrants).not.toHaveBeenCalled();
  _resetSettingsAuditForTesting();
  vi.unstubAllGlobals();
  _resetGrantRequestsForTesting();
  await updateAgentGrantChanges('plain', () => undefined);
  for (const id of ['dispatcher', 'plain']) agentRegistry.untrack(id);
  removeTestTempDirSync(h.dir);
});

/** Voice on. Azure Voice Live is offered with it; a saved voiceAzureLive is ignored since v1.0. */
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

  it.each([true, false])('with nothing saved reads voice and Azure on and paired calls off, Preview %s: voice left Experimental (v1.0)', async (eligible) => {
    h.eligible = eligible;
    const settings = body(await get());
    expect(settings).toMatchObject({
      enabled: true, available_in_this_build: true, provider: 'gpt-live',
      flags: { voice: true, azure_voice_live: true, paired_calls: false }, paired_calls: { allowed: false },
    });
    // Offered is not chosen: GPT-Live stays the default provider.
    expect(settings.providers.map((p) => p.id)).toEqual(['gpt-live', 'azure-voice-live']);
    expect(settings.providers.find((p) => p.id === 'azure-voice-live')).toMatchObject({ selected: false });
  });

  it('reads a saved voice false as off in a build without Preview too, and ignores a leftover Azure false', async () => {
    await saveSettings({ voiceDispatcher: false, voiceAzureLive: false });
    h.eligible = false;
    expect(body(await get())).toMatchObject({ enabled: false, available_in_this_build: true, flags: { voice: false, azure_voice_live: true, paired_calls: false } });
    await voiceOn({ voiceAzureLive: false });
    const settings = body(await get());
    expect(settings).toMatchObject({ enabled: true, provider: 'gpt-live', flags: { voice: true, azure_voice_live: true } });
    expect(settings.providers.map((p) => p.id)).toEqual(['gpt-live', 'azure-voice-live']);
  });

  it('reads flags.voice off, the same as enabled, while the saved flags can\'t be read', async () => {
    fs.writeFileSync(path.join(h.dir, 'experimental-settings.json'), '{"voiceDispatcher": tr');
    resetAllSettingsStoresForTests();
    expect(body(await get())).toMatchObject({ enabled: false, flags: { voice: false, paired_calls: false } });
  });

  it('reads GPT-Live for an Azure pick saved in preview where the Azure switch was turned off, until Azure is picked again', async () => {
    await voiceOn({ voiceAzureLive: false });
    fs.writeFileSync(path.join(h.dir, 'voice-settings.json'), JSON.stringify({ provider: 'azure-voice-live', voices: {} }));
    resetAllSettingsStoresForTests();
    let settings = body(await get());
    expect(settings).toMatchObject({ provider: 'gpt-live', paired_calls: { selected_provider_can_take: true } });
    expect(settings.providers.find((p) => p.id === 'azure-voice-live')).toMatchObject({ selected: false });
    expect(readVoiceChoices().provider).toBe('azure-voice-live');
    await allowWrite();
    expect(body(await update({ provider: 'azure-voice-live' }))).toMatchObject({ changed: ['provider'] });
    settings = body(await get());
    expect(settings).toMatchObject({ provider: 'azure-voice-live' });
    expect(readVoiceChoices()).toMatchObject({ provider: 'azure-voice-live', providerChoiceVersion: 1 });
    expect(getSettings().voiceAzureLive).toBe(false);
  });

  it('never returns a key, token or endpoint, and takes no arguments', async () => {
    await voiceOn({ voiceAzureLive: true });
    await saveVoiceChoices({ azureEndpoint: ENDPOINT });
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
    await saveSettings({ voiceDispatcher: false, voiceAzureLive: true });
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
    await saveSettings({ voiceDispatcher: false });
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
    await saveSettings({ voiceDispatcher: false });
    await allowWrite();
    // Voice off: provider, voice and paired calls need it on.
    for (const args of [{ provider: 'gpt-live' }, { voice: 'ash' }, { paired_calls: true }]) {
      const result = await update(args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
      expect(message(result)).toContain('enabled: true');
    }
    await voiceOn();
    // A provider the build doesn't offer.
    expect(message(await update({ provider: 'nope' }))).toMatch(/isn't available\. Available: gpt-live, azure-voice-live\./);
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

  it('applies changes in a build without Preview too: voice left Experimental (v1.0)', async () => {
    await saveSettings({ voiceDispatcher: false });
    await allowWrite();
    h.eligible = false;
    const result = await update({ enabled: true, paired_calls: true });
    expect(result.isError).toBeFalsy();
    expect(body(result).changed).toEqual(['enabled', 'paired_calls']);
    expect(getSettings()).toMatchObject({ voiceDispatcher: true, voiceRemoteCalls: true });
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

  it('never reads or writes credentials or exposes saved endpoint values, starts a call or opens the microphone', async () => {
    await voiceOn({ voiceAzureLive: true });
    await saveVoiceChoices({ azureEndpoint: ENDPOINT });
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

describe('Azure nonsecret voice configuration', () => {
  it('saves endpoint, tenant, provider and Harper in one audited store write and reads status only', async () => {
    await voiceOn({ voiceAzureLive: true });
    await allowWrite();
    const saved = vi.fn();
    setSettingsStoreAuditor((event) => saved(event, currentSettingsOrigin()));
    const result = await update(AZURE_UPDATE);
    expect(result.isError).toBeFalsy();
    expect(body(result)).toMatchObject({
      changed: ['provider', 'voice', 'azure_endpoint', 'azure_tenant_id'],
      settings: { ...AZURE_SELECTION, providers: expect.arrayContaining([expect.objectContaining({
        id: 'azure-voice-live',
        azure_config: { configured: true, tenant_configured: true },
      })]) },
    });
    expect(saved).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      key: 'voice',
      after: { provider: AZURE_SELECTION.provider, voices: { [AZURE_SELECTION.provider]: AZURE_SELECTION.voice }, azureEndpoint: ENDPOINT, azureTenantId: TENANT, providerChoiceVersion: 1 },
    }), { surface: 'mcp', actorId: 'plain' });
    expect(readVoiceChoices()).toEqual(saved.mock.calls[0][0].after);
    const azure = body(await get()).providers.find((p) => p.id === 'azure-voice-live')!;
    expect(azure).not.toHaveProperty('needs_config');
    for (const value of [ENDPOINT, TENANT, SECRET_KEY]) expect(JSON.stringify(result)).not.toContain(value);
    expect(h.broadcast).toHaveBeenCalledExactlyOnceWith(IPC.VOICE.FLAG_CHANGED, true);
  });

  it('asks with exact nonsecret arguments, writes nothing before approval, and binds approval to those arguments', async () => {
    await voiceOn({ voiceAzureLive: true });
    const args = { ...AZURE_UPDATE, azure_endpoint: `${ENDPOINT.toUpperCase()}/`, azure_tenant_id: ` ${TENANT.toUpperCase()} ` };
    const before = readVoiceChoices();
    expect(message(await update(args, 'dispatcher'))).toContain('Needs you');
    expect(readVoiceChoices()).toEqual(before);
    expect(fs.existsSync(path.join(h.dir, 'voice-settings.json'))).toBe(false);
    const [request] = listGrantRequests();
    expect(request.argumentsText).toBe(JSON.stringify(args, null, 2));
    expect(request.detail).toContain('set the nonsecret Azure Foundry resource endpoint');
    expect(request.detail).toContain('set the nonsecret Azure tenant GUID');
    takeGrantRequest(request.requestId, true);
    expect(message(await update({ ...args, azure_tenant_id: '' }, 'dispatcher'))).toContain('Needs you');
    expect(readVoiceChoices()).toEqual(before);
    expect((await update(args, 'dispatcher')).isError).toBeFalsy();
    expect(readVoiceChoices()).toMatchObject({ azureEndpoint: ENDPOINT, azureTenantId: TENANT, provider: AZURE_SELECTION.provider });
  });

  it('refuses invalid endpoint/tenant values before asking, without writing or reflecting their content', async () => {
    await voiceOn({ voiceAzureLive: true });
    const badEndpoints: unknown[] = [
      'http://resource.cognitiveservices.azure.com',
      'https://example.com',
      'https://resource.services.ai.azure.com/api/projects/project',
      `https://user:${SECRET_KEY}@resource.cognitiveservices.azure.com`,
      `https://resource.cognitiveservices.azure.com/?api-key=${SECRET_KEY}`,
      `https://resource.cognitiveservices.azure.com/#${SECRET_KEY}`,
      'https://resource.cognitiveservices.azure.com:8443',
      'https://cognitiveservices.azure.com',
      'https://resource.cognitiveservices.azure.com.evil.example',
      'x'.repeat(257), null, 42,
    ];
    const invalid = [
      ...badEndpoints.map((azure_endpoint) => ({ ...AZURE_UPDATE, azure_endpoint })),
      ...['not-a-guid', SECRET_KEY, 'x'.repeat(65), null, 42].map((azure_tenant_id) => ({ ...AZURE_UPDATE, azure_tenant_id })),
    ];
    for (const args of invalid) {
      const result = await update({ enabled: true, ...args }, 'dispatcher');
      expect(result.isError, JSON.stringify(args)).toBe(true);
      expect(message(result)).not.toContain(SECRET_KEY);
      expect(readVoiceChoices()).toEqual({ provider: '', voices: {} });
      expect(listGrantRequests()).toEqual([]);
    }
    expect(fs.existsSync(path.join(h.dir, 'voice-settings.json'))).toBe(false);
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain(SECRET_KEY);
  });

  it('rejects all credential/resource/test fields without asking or leaking their values', async () => {
    await voiceOn({ voiceAzureLive: true });
    const schema = getScopedToolList('dispatcher').find((tool) => tool.name === 'update_voice_settings')!.inputSchema;
    expect(schema.additionalProperties).toBe(false);
    expect(Object.keys(schema.properties ?? {})).toEqual(['enabled', 'provider', 'voice', 'paired_calls', 'azure_endpoint', 'azure_tenant_id']);
    for (const field of ['api_key', 'azure_api_key', 'token', 'access_token', 'credentials', 'subscription_id', 'resource_group', 'start', 'test']) {
      const result = await update({ ...AZURE_UPDATE, [field]: SECRET_KEY }, 'dispatcher');
      expect(result.isError).toBe(true);
      expect(message(result)).not.toContain(SECRET_KEY);
    }
    expect(listGrantRequests()).toEqual([]);
    expect(readVoiceChoices()).toEqual({ provider: '', voices: {} });
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain(SECRET_KEY);
  });

  it('does not even enable Voice when a combined request contains invalid Azure configuration', async () => {
    await saveSettings({ voiceDispatcher: false, voiceAzureLive: true });
    const before = getSettings();
    for (const invalid of [{ azure_endpoint: 'https://example.com' }, { azure_tenant_id: 'not-a-guid' }]) {
      expect((await update({ enabled: true, ...AZURE_UPDATE, ...invalid }, 'dispatcher')).isError).toBe(true);
      expect(getSettings()).toEqual(before);
      expect(readVoiceChoices()).toEqual({ provider: '', voices: {} });
      expect(listGrantRequests()).toEqual([]);
    }
    expect(h.followUps).not.toHaveBeenCalled();
  });

  it('preserves omitted fields, clears each field independently, and makes needs_config follow the endpoint', async () => {
    await voiceOn({ voiceAzureLive: true });
    await allowWrite();
    await update(AZURE_UPDATE);
    expect(body(await update({ azure_endpoint: `${ENDPOINT}/`, azure_tenant_id: TENANT.toUpperCase() })).changed).toEqual([]);
    expect(body(await update({ azure_tenant_id: '' })).changed).toEqual(['azure_tenant_id']);
    expect(readVoiceChoices()).toMatchObject({ azureEndpoint: ENDPOINT, provider: AZURE_SELECTION.provider });
    expect(readVoiceChoices()).not.toHaveProperty('azureTenantId');
    await update({ azure_tenant_id: TENANT });
    expect(body(await update({ azure_endpoint: '' })).changed).toEqual(['azure_endpoint']);
    expect(readVoiceChoices()).toMatchObject({ azureTenantId: TENANT, voices: { [AZURE_SELECTION.provider]: AZURE_SELECTION.voice } });
    expect(readVoiceChoices()).not.toHaveProperty('azureEndpoint');
    expect(body(await get()).providers.find((p) => p.id === 'azure-voice-live')).toMatchObject({
      needs_config: true, azure_config: { configured: false, tenant_configured: true },
    });
    expect(body(await update({ azure_endpoint: '', azure_tenant_id: '  ' })).changed).toEqual(['azure_tenant_id']);
    expect(body(await get()).providers.find((p) => p.id === 'azure-voice-live')).toMatchObject({
      needs_config: true, azure_config: { configured: false, tenant_configured: false },
    });
  });

  it('keeps Azure configuration behind Voice and the write grant', async () => {
    await saveSettings({ voiceDispatcher: false, voiceAzureLive: true });
    expect((await update({ azure_endpoint: ENDPOINT }, 'dispatcher')).isError).toBe(true);
    await voiceOn();
    expect((await update(AZURE_UPDATE)).isError).toBe(true);
    expect(readVoiceChoices()).toEqual({ provider: '', voices: {} });
    expect(listGrantRequests()).toEqual([]);
  });

  it('revalidates Voice before consuming an approval and writes nothing if it changed', async () => {
    await voiceOn();
    expect(message(await update(AZURE_UPDATE, 'dispatcher'))).toContain('Needs you');
    takeGrantRequest(listGrantRequests()[0].requestId, true);
    await saveSettings({ voiceDispatcher: false });
    expect((await update(AZURE_UPDATE, 'dispatcher')).isError).toBe(true);
    expect(readVoiceChoices()).toEqual({ provider: '', voices: {} });
  });

  it('audits nonsecret configuration changes without recording endpoint or tenant values', async () => {
    await voiceOn({ voiceAzureLive: true });
    await allowWrite();
    enableSettingsAudit();
    const capture = captureAuditEvents();
    try {
      await update(AZURE_UPDATE);
      await vi.waitFor(() => expect(capture.settings()).toEqual(expect.arrayContaining([
        expect.objectContaining({ surface: 'mcp', key: 'voice.azureEndpoint', changed: true, outcome: 'ok' }),
        expect.objectContaining({ surface: 'mcp', key: 'voice.azureTenantId', changed: true, outcome: 'ok' }),
      ])));
      const audit = JSON.stringify(capture.settings());
      for (const value of [ENDPOINT, TENANT, SECRET_KEY]) expect(audit).not.toContain(value);
    } finally {
      capture.stop();
    }
  });
});

describe('update_voice_settings when the grant tightens while the call is queued', () => {
  /** Hold the write queue with a first allowed call, queue the second behind it, tighten the grant, then release. */
  async function queuedBehindOtherWrite(tighten: () => Promise<unknown>, second: Record<string, unknown> = { voice: 'cedar' }) {
    await voiceOn({ voiceAzureLive: true });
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

  it.each(['ask', 'off'] as const)('protects the entire Azure configuration/selection when Allow tightens to %s', async (mode) => {
    const result = await queuedBehindOtherWrite(() => setWrite(mode), AZURE_UPDATE);
    expect(readVoiceChoices()).toEqual({ provider: '', voices: {} });
    if (mode === 'off') {
      expect(result.isError).toBe(true);
      expect(listGrantRequests()).toEqual([]);
      return;
    }
    expect(message(result)).toContain('Needs you');
    const [request] = listGrantRequests();
    expect(request.argumentsText).toBe(JSON.stringify(AZURE_UPDATE, null, 2));
    takeGrantRequest(request.requestId, true);
    expect((await update(AZURE_UPDATE)).isError).toBeFalsy();
    expect(readVoiceChoices()).toMatchObject({ azureEndpoint: ENDPOINT, azureTenantId: TENANT, provider: AZURE_SELECTION.provider });
  });
});
