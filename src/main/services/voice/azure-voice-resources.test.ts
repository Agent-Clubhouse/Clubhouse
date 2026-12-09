/**
 * Choosing the Azure resource Voice Live uses (#5296). Offline: `az` and Azure
 * Resource Manager are fixtures, so nothing runs a process or reaches Azure.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const h = vi.hoisted(() => ({
  disk: new Map<string, unknown>(),
  flags: { voiceDispatcher: true, voiceAzureLive: true } as Record<string, boolean>,
  logs: [] as unknown[][],
}));

vi.mock('../log-service', () => ({ appLog: vi.fn((...args: unknown[]) => { h.logs.push(args); }) }));
vi.mock('../settings-store', () => ({
  createSettingsStore: <T>(file: string, defaults: T, migrate?: (raw: Record<string, unknown>) => T) => ({
    get: () => (h.disk.has(file) ? (migrate ? migrate(h.disk.get(file) as Record<string, unknown>) : h.disk.get(file)) : defaults) as T,
    save: async (value: T) => { h.disk.set(file, value); },
  }),
}));
vi.mock('../experimental-settings', () => ({ getSettings: () => ({ ...h.flags }) }));
vi.mock('../../util/shell', () => ({
  getShellEnvironment: () => ({}),
  readLoginShellEnvironmentUncached: async () => ({}),
}));

import {
  azureLoginCommand,
  azureVoiceEndpointFromAccount,
  isAzureVoiceResourceUpdate,
  parseAzureResourceId,
} from '../../../shared/voice-azure-resource';
import {
  AZURE_CLI_ACCOUNT_LIST_ARGS,
  AZURE_CLI_TOKEN_ARGS,
  _setAzureCliExecForTesting,
  azureCliTokenArgs,
  fetchAzureCliAccessToken,
  listAzureCliSubscriptions,
} from '../../util/azure-cli-token';
import {
  AZURE_FALLBACK_MAX_SUBSCRIPTIONS,
  AZURE_RESOURCE_LIST_TTL_MS,
  _resetAzureResourceCacheForTesting,
  _setAzureArmFetchForTesting,
  listAzureVoiceResources,
  resolveAzureVoiceResource,
} from './azure-voice-resources';
import { _resetVoiceSettingsForTesting, readVoiceChoices } from './voice-settings';
import {
  _resetAzureSignInStatusForTesting,
  listAzureVoiceResourceChoices,
  saveAzureVoiceSettingsConfig,
  saveVoiceSettingsChoice,
  selectAzureVoiceResource,
  voiceSettingsState,
} from './voice-backends';
import { resolveAzureEntraCredential } from './azure-voice-wiring';

const TENANT_A = 'aaaaaaaa-0000-4000-8000-000000000001';
const TENANT_B = 'bbbbbbbb-0000-4000-8000-000000000002';
const SENTINEL = 'AZURETOKENSENTINEL';
const sub = (n: number) => `11111111-0000-4000-8000-${String(n).padStart(12, '0')}`;
const idOf = (n: number, group: string, name: string) =>
  `/subscriptions/${sub(n)}/resourceGroups/${group}/providers/Microsoft.CognitiveServices/accounts/${name}`;
const account = (n: number, tenantId = TENANT_A, over: Record<string, unknown> = {}) =>
  ({ id: sub(n), name: `Subscription ${n}`, tenantId, state: 'Enabled', isDefault: n === 1, ...over });
const row = (n: number, group: string, name: string) => ({ id: idOf(n, group, name), name, location: 'eastus2' });
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });
const aiAccount = (name: string, over: Record<string, unknown> = {}) => ({
  kind: 'AIServices',
  properties: { endpoint: `https://${name}.cognitiveservices.azure.com/`, customSubDomainName: name },
  ...over,
});

/** `az` as the fixtures describe it. Records every argument list it was given. */
function fakeAz(subscriptions: unknown[], noSession: string[] = []) {
  const calls: string[][] = [];
  _setAzureCliExecForTesting(async (_file, args) => {
    calls.push([...args]);
    if (args[1] === 'list') return JSON.stringify(subscriptions);
    const tenant = args.includes('--tenant') ? args[args.indexOf('--tenant') + 1] : '';
    if (noSession.includes(tenant)) throw new Error(`AADSTS ${SENTINEL}`);
    return JSON.stringify({ accessToken: `${SENTINEL}.${tenant || 'default'}` });
  });
  return calls;
}

function fakeArm(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const spy = vi.fn(async (url: string, init: RequestInit) => handler(url, init));
  _setAzureArmFetchForTesting(spy);
  return spy;
}

const bearer = (init: RequestInit) => (init.headers as Record<string, string>).Authorization;
const isGraph = (url: string) => url.includes('/providers/Microsoft.ResourceGraph/');

beforeEach(() => {
  h.disk.clear();
  h.flags = { voiceDispatcher: true, voiceAzureLive: true };
  h.logs = [];
  _resetVoiceSettingsForTesting();
  _resetAzureResourceCacheForTesting();
  _resetAzureSignInStatusForTesting();
  _setAzureCliExecForTesting(undefined);
  // Any request a test didn't expect fails rather than reaching Azure.
  _setAzureArmFetchForTesting(async () => { throw new Error('unexpected request'); });
});

afterEach(() => {
  vi.useRealTimers();
  _setAzureCliExecForTesting(undefined);
  _setAzureArmFetchForTesting(undefined);
});

describe('resource IDs and endpoints', () => {
  it('parses a full resource ID, canonicalizing the fixed segments', () => {
    const pasted = `  /SUBSCRIPTIONS/${sub(1).toUpperCase()}/resourcegroups/My_Group.(a)/providers/microsoft.cognitiveservices/Accounts/my-foundry/ `;
    expect(parseAzureResourceId(pasted)).toEqual({
      resourceId: idOf(1, 'My_Group.(a)', 'my-foundry'),
      subscriptionId: sub(1),
      resourceGroup: 'My_Group.(a)',
      name: 'my-foundry',
    });
  });

  it.each([
    ['empty', ''],
    ['not a path', 'my-foundry'],
    ['a bad subscription', '/subscriptions/not-a-guid/resourceGroups/g/providers/Microsoft.CognitiveServices/accounts/name'],
    ['another provider', `/subscriptions/${sub(1)}/resourceGroups/g/providers/Microsoft.Storage/accounts/name`],
    ['a child resource', `${idOf(1, 'g', 'name')}/deployments/d`],
    ['a dot-dot group', idOf(1, '..', 'name')],
    ['a query', `${idOf(1, 'g', 'name')}?api-version=1`],
    ['shell characters', idOf(1, 'g', 'name&calc')],
    ['a space in the name', idOf(1, 'g', 'na me')],
  ])('refuses %s', (_label, value) => {
    expect(parseAzureResourceId(value)).toBeNull();
  });

  it('derives the endpoint from the reported endpoint, else the custom subdomain, never a regional host', () => {
    expect(azureVoiceEndpointFromAccount({ endpoint: 'https://Res.services.ai.azure.com/' })).toBe('https://res.services.ai.azure.com');
    expect(azureVoiceEndpointFromAccount({ endpoint: 'https://eastus2.api.cognitive.microsoft.com/', customSubDomainName: 'res' }))
      .toBe('https://res.cognitiveservices.azure.com');
    expect(azureVoiceEndpointFromAccount({ endpoint: 'https://eastus2.api.cognitive.microsoft.com/' })).toBeNull();
    expect(azureVoiceEndpointFromAccount({ customSubDomainName: 'evil.example.com/x' })).toBeNull();
  });

  it('accepts only a resource ID from the window, and names the tenant in the sign-in command', () => {
    expect(isAzureVoiceResourceUpdate({ resourceId: '' })).toBe(true);
    expect(isAzureVoiceResourceUpdate({ resourceId: 'x', tenantId: TENANT_A })).toBe(false);
    expect(isAzureVoiceResourceUpdate({ resourceId: 'x'.repeat(513) })).toBe(false);
    expect(azureLoginCommand(TENANT_A)).toBe(`az login --tenant ${TENANT_A}`);
    expect(azureLoginCommand('x; rm -rf /')).toBe('az login');
  });
});

describe('az arguments', () => {
  it('adds --tenant only when a tenant is given, and refuses anything but a GUID', async () => {
    expect(azureCliTokenArgs()).toEqual([...AZURE_CLI_TOKEN_ARGS]);
    expect(azureCliTokenArgs({ tenantId: TENANT_A })).toEqual([...AZURE_CLI_TOKEN_ARGS, '--tenant', TENANT_A]);
    expect(azureCliTokenArgs({ audience: 'management', tenantId: TENANT_A })).toEqual(
      ['account', 'get-access-token', '--scope', 'https://management.azure.com/.default', '--output', 'json', '--tenant', TENANT_A],
    );
    const calls = fakeAz([]);
    for (const bad of ['', 'contoso.onmicrosoft.com', `${TENANT_A} --debug`, '$(whoami)']) {
      expect(await fetchAzureCliAccessToken({ tenantId: bad })).toEqual({ ok: false, code: 'exec_failed' });
    }
    expect(calls).toEqual([]);
  });

  it('reads enabled subscriptions from `az account list`, even a very large list', async () => {
    const many = Array.from({ length: 900 }, (_, i) => account(i + 1, TENANT_A, { user: { name: 'x'.repeat(400) } }));
    const execSpy = vi.fn(async () => JSON.stringify([
      ...many,
      account(901, TENANT_A, { state: 'Disabled' }),
      { id: TENANT_B, tenantId: TENANT_B, name: 'N/A(tenant level account)', state: 'Enabled' },
      { id: 'junk', tenantId: TENANT_A },
    ]));
    _setAzureCliExecForTesting(execSpy);
    const result = await listAzureCliSubscriptions();
    expect(result.ok && result.subscriptions).toHaveLength(900);
    expect(execSpy).toHaveBeenCalledWith('az', [...AZURE_CLI_ACCOUNT_LIST_ARGS], expect.objectContaining({ shell: false, maxBuffer: 16 * 1024 * 1024 }));
  });
});

describe('listing with Azure Resource Graph', () => {
  it('asks once per tenant, never once per subscription, and follows skip tokens', async () => {
    const calls = fakeAz(Array.from({ length: 300 }, (_, i) => account(i + 1)));
    const arm = fakeArm((_url, init) => {
      const { options } = JSON.parse(init.body as string) as { options: { $skipToken?: string } };
      if (!options.$skipToken) return json({ data: [row(7, 'rg-b', 'two'), row(7, 'rg-a', 'one')], $skipToken: 'page-2' });
      expect(options.$skipToken).toBe('page-2');
      return json({ data: [row(3, 'rg', 'three')] });
    });

    const list = await listAzureVoiceResources(false);
    expect(list.ok && list.resources.map((r) => `${r.subscriptionName}/${r.resourceGroup}/${r.name}`)).toEqual([
      'Subscription 3/rg/three', 'Subscription 7/rg-a/one', 'Subscription 7/rg-b/two',
    ]);
    expect(list).toMatchObject({ unreadableSubscriptions: 0, uncheckedSubscriptions: 0, signInTenants: [] });
    expect(arm).toHaveBeenCalledTimes(2);
    for (const [url, init] of arm.mock.calls) {
      expect(url).toBe('https://management.azure.com/providers/Microsoft.ResourceGraph/resources?api-version=2022-10-01');
      expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
      const body = JSON.parse(init.body as string) as { query: string; subscriptions?: unknown };
      expect(body.query).toContain("kind =~ 'AIServices'");
      expect(body.subscriptions).toBeUndefined();
    }
    expect(calls).toEqual([
      ['account', 'list', '--output', 'json'],
      ['account', 'get-access-token', '--scope', 'https://management.azure.com/.default', '--output', 'json', '--tenant', TENANT_A],
    ]);
  });

  it('counts a tenant with no session as unreadable and lists the others', async () => {
    fakeAz([account(1), account(2, TENANT_B), account(3, TENANT_B)], [TENANT_B]);
    fakeArm(() => json({ data: [row(1, 'rg', 'one')] }));
    const list = await listAzureVoiceResources(false);
    expect(list).toMatchObject({ ok: true, unreadableSubscriptions: 2, signInTenants: [TENANT_B] });
    expect(list.ok && list.resources).toHaveLength(1);
  });

  it('keeps the list briefly, and reads it again on refresh or after the time is up', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    fakeAz([account(1)]);
    const arm = fakeArm(() => json({ data: [] }));
    await listAzureVoiceResources(false);
    await listAzureVoiceResources(false);
    expect(arm).toHaveBeenCalledTimes(1);
    await listAzureVoiceResources(true);
    expect(arm).toHaveBeenCalledTimes(2);
    vi.setSystemTime(Date.now() + AZURE_RESOURCE_LIST_TTL_MS + 1);
    await listAzureVoiceResources(false);
    expect(arm).toHaveBeenCalledTimes(3);
  });

  it('says what to do when az is missing, signed out or has no token, and keeps no failure', async () => {
    _setAzureCliExecForTesting(async () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); });
    expect(await listAzureVoiceResources(false)).toMatchObject({ ok: false, message: expect.stringContaining('was not found') });
    fakeAz([]);
    expect(await listAzureVoiceResources(false)).toMatchObject({ ok: false, message: expect.stringContaining('Run az login') });
    fakeAz([account(1)], [TENANT_A]);
    expect(await listAzureVoiceResources(false)).toMatchObject({ ok: false, message: expect.stringContaining(`az login --tenant ${TENANT_A}`) });
    fakeAz([account(1)]);
    fakeArm(() => json({ data: [] }));
    expect(await listAzureVoiceResources(false)).toMatchObject({ ok: true });
  });
});

describe('fallback when Resource Graph is not available', () => {
  it('reads subscriptions a few at a time and skips the ones it cannot read', async () => {
    fakeAz(Array.from({ length: 30 }, (_, i) => account(i + 1)));
    let open = 0;
    let most = 0;
    const arm = fakeArm(async (url) => {
      if (isGraph(url)) return json({ error: { code: 'AuthorizationFailed' } }, 403);
      open++;
      most = Math.max(most, open);
      await new Promise((resolve) => setImmediate(resolve));
      open--;
      if (url.includes(sub(2)) || url.includes(sub(3))) return json({}, 403);
      if (url.includes(sub(1))) {
        return url.includes('page2')
          ? json({ value: [{ ...row(1, 'rg', 'second'), kind: 'AIServices' }] })
          : json({
            value: [{ ...row(1, 'rg', 'first'), kind: 'AIServices' }, { ...row(1, 'rg', 'speech-only'), kind: 'SpeechServices' }],
            nextLink: `https://management.azure.com/subscriptions/${sub(1)}/page2`,
          });
      }
      return json({ value: [] });
    });

    const list = await listAzureVoiceResources(false);
    expect(list).toMatchObject({ ok: true, unreadableSubscriptions: 2, uncheckedSubscriptions: 0 });
    expect(list.ok && list.resources.map((r) => r.name)).toEqual(['first', 'second']);
    expect(most).toBeGreaterThan(1);
    expect(most).toBeLessThanOrEqual(8);
    expect(arm).toHaveBeenCalledTimes(1 + 30 + 1);
  });

  it('stops at a limit and says how many were left, also when Resource Graph cannot be reached', async () => {
    fakeAz(Array.from({ length: AZURE_FALLBACK_MAX_SUBSCRIPTIONS + 25 }, (_, i) => account(i + 1)));
    fakeArm((url) => {
      if (isGraph(url)) throw new Error('offline');
      return json({ value: [] });
    });
    expect(await listAzureVoiceResources(false)).toMatchObject({ ok: true, resources: [], uncheckedSubscriptions: 25 });
  });

  it('never follows a next link off management.azure.com', async () => {
    fakeAz([account(1)]);
    const arm = fakeArm((url) => (isGraph(url) ? json({}, 404) : json({ value: [], nextLink: 'https://example.com/steal' })));
    await listAzureVoiceResources(false);
    expect(arm.mock.calls.every(([url]) => url.startsWith('https://management.azure.com/'))).toBe(true);
  });
});

describe('a pasted resource ID', () => {
  it('needs no listing: one GET gives the endpoint, with a token for the subscription’s tenant', async () => {
    const calls = fakeAz([account(1), account(2, TENANT_B)]);
    const arm = fakeArm(() => json(aiAccount('my-foundry')));
    expect(await resolveAzureVoiceResource(idOf(2, 'rg', 'my-foundry'))).toEqual({
      ok: true,
      resource: { resourceId: idOf(2, 'rg', 'my-foundry'), tenantId: TENANT_B },
      endpoint: 'https://my-foundry.cognitiveservices.azure.com',
    });
    expect(arm).toHaveBeenCalledTimes(1);
    const [url, init] = arm.mock.calls[0];
    expect(url).toBe(`https://management.azure.com${idOf(2, 'rg', 'my-foundry')}?api-version=2024-10-01`);
    expect(init.method).toBe('GET');
    expect(bearer(init)).toBe(`Bearer ${SENTINEL}.${TENANT_B}`);
    expect(calls.map((args) => args.slice(0, 2).join(' '))).toEqual(['account list', 'account get-access-token']);
  });

  it('finds the tenant of a subscription the CLI does not list, and says to sign in to it', async () => {
    fakeAz([account(1)], [TENANT_B]);
    const arm = fakeArm(() => json({}, 401, {
      'www-authenticate': `Bearer authorization_uri="https://login.windows.net/${TENANT_B}", error="invalid_token"`,
    }));
    expect(await resolveAzureVoiceResource(idOf(9, 'rg', 'name'))).toMatchObject({
      ok: false, message: expect.stringContaining(`Run az login --tenant ${TENANT_B}`),
    });
    expect(arm).toHaveBeenCalledTimes(1);
    expect(bearer(arm.mock.calls[0][1])).toBeUndefined();
  });

  it.each([
    [401, `az login --tenant ${TENANT_A}`],
    [403, 'isn’t allowed to read'],
    [404, 'no resource with that ID'],
    [500, 'HTTP 500'],
  ])('explains HTTP %i', async (status, message) => {
    fakeAz([account(1)]);
    fakeArm(() => json({ error: { message: SENTINEL } }, status));
    expect(await resolveAzureVoiceResource(idOf(1, 'rg', 'name'))).toEqual({ ok: false, message: expect.stringContaining(message) });
  });

  it('refuses another kind of resource, one with no custom subdomain, and a bad ID without running az', async () => {
    const calls = fakeAz([account(1)]);
    expect(await resolveAzureVoiceResource('nonsense')).toMatchObject({ ok: false, message: expect.stringContaining('full resource ID') });
    expect(calls).toEqual([]);
    fakeArm(() => json(aiAccount('name', { kind: 'SpeechServices' })));
    expect(await resolveAzureVoiceResource(idOf(1, 'rg', 'name'))).toMatchObject({ ok: false, message: expect.stringContaining('AIServices') });
    fakeArm(() => json({ kind: 'AIServices', properties: { endpoint: 'https://eastus.api.cognitive.microsoft.com/' } }));
    expect(await resolveAzureVoiceResource(idOf(1, 'rg', 'name'))).toMatchObject({ ok: false, message: expect.stringContaining('custom subdomain') });
  });
});

describe('the saved choice', () => {
  const RESOURCE = idOf(2, 'rg', 'my-foundry');
  const ENDPOINT = 'https://my-foundry.cognitiveservices.azure.com';
  const azure = () => voiceSettingsState().providers.find((p) => p.id === 'azure-voice-live');

  async function choose() {
    const calls = fakeAz([account(1), account(2, TENANT_B)]);
    fakeArm(() => json(aiAccount('my-foundry')));
    await selectAzureVoiceResource({ resourceId: RESOURCE });
    return calls;
  }

  it('round-trips resource, tenant and endpoint, and nothing else about Azure', async () => {
    await choose();
    _resetVoiceSettingsForTesting();
    expect(readVoiceChoices()).toMatchObject({ azureEndpoint: ENDPOINT, azureResource: { resourceId: RESOURCE, tenantId: TENANT_B } });
    expect(azure()).toMatchObject({ azureEndpoint: ENDPOINT, azureResource: { resourceId: RESOURCE, tenantId: TENANT_B }, needsConfig: false });
    await saveVoiceSettingsChoice({ provider: 'azure-voice-live' });
    await saveAzureVoiceSettingsConfig({ endpoint: `${ENDPOINT}/` });
    expect(readVoiceChoices().azureResource).toEqual({ resourceId: RESOURCE, tenantId: TENANT_B });
    expect(JSON.stringify([...h.disk.values()])).not.toContain(SENTINEL);
  });

  it('requests the voice token for the resource’s tenant, and never changes the az default', async () => {
    const calls = await choose();
    calls.length = 0;
    expect((await resolveAzureEntraCredential())?.kind).toBe('entra');
    expect(calls).toEqual([[...AZURE_CLI_TOKEN_ARGS, '--tenant', TENANT_B]]);
    await listAzureVoiceResources(true);
    expect(calls.some((args) => args.includes('set') || args.includes('--subscription'))).toBe(false);
    expect(JSON.stringify(h.logs)).not.toContain(SENTINEL);
  });

  it('goes back to the default tenant on Stop using (keeping the endpoint) or on a different endpoint', async () => {
    const calls = await choose();
    await selectAzureVoiceResource({ resourceId: '' });
    expect(readVoiceChoices()).toMatchObject({ azureEndpoint: ENDPOINT });
    expect(readVoiceChoices().azureResource).toBeUndefined();
    calls.length = 0;
    await resolveAzureEntraCredential();
    expect(calls).toEqual([[...AZURE_CLI_TOKEN_ARGS]]);

    await choose();
    await saveAzureVoiceSettingsConfig({ endpoint: 'https://other.services.ai.azure.com' });
    expect(readVoiceChoices().azureResource).toBeUndefined();
  });

  it('saves nothing when Azure refuses the resource or the flag is off', async () => {
    fakeAz([account(1)]);
    fakeArm(() => json({}, 404));
    await expect(selectAzureVoiceResource({ resourceId: idOf(1, 'rg', 'gone') })).rejects.toThrow('no resource with that ID');
    h.flags = { voiceDispatcher: true, voiceAzureLive: false };
    const calls = fakeAz([account(1)]);
    await expect(selectAzureVoiceResource({ resourceId: idOf(1, 'rg', 'x') })).rejects.toThrow('turned off');
    expect(await listAzureVoiceResourceChoices(false)).toMatchObject({ ok: false });
    expect(calls).toEqual([]);
    expect(h.disk.size).toBe(0);
  });

  it('never logs a token, also when az and Azure fail', async () => {
    fakeAz([account(1), account(2, TENANT_B)], [TENANT_B]);
    fakeArm(() => { throw new Error(`socket ${SENTINEL}`); });
    const list = await listAzureVoiceResources(false);
    const resolved = await resolveAzureVoiceResource(idOf(1, 'rg', 'name'));
    expect(resolved.ok).toBe(false);
    expect(JSON.stringify([list, resolved, h.logs])).not.toContain(SENTINEL);
  });
});
