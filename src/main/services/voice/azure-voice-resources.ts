/**
 * Finds the person's Voice Live-capable Azure resources (#5296). Read-only
 * throughout: `az account list`, `az account get-access-token`, and reads of
 * Azure Resource Manager with that token. One sign-in can reach hundreds of
 * subscriptions, so listing asks Azure Resource Graph once per tenant (paged),
 * never once per subscription. Only when Resource Graph refuses does it read
 * subscriptions one by one, a few at a time and up to a limit. A pasted
 * resource ID needs no listing: it is checked with a single GET.
 *
 * Tokens go only to management.azure.com, are never kept or logged, and no
 * response or error text is logged.
 */
import {
  azureLoginCommand,
  azureVoiceEndpointFromAccount,
  isAzureGuid,
  parseAzureResourceId,
  type AzureVoiceResourceList,
  type AzureVoiceResourceRef,
  type AzureVoiceResourceSummary,
  type ParsedAzureResourceId,
} from '../../../shared/voice-azure-resource';
import {
  fetchAzureCliAccessToken,
  listAzureCliSubscriptions,
  type AzureCliSubscription,
  type AzureCliTokenErrorCode,
} from '../../util/azure-cli-token';
import { appLog } from '../log-service';

const NS = 'voice:azure';
const ARM = 'https://management.azure.com';
const GRAPH_URL = `${ARM}/providers/Microsoft.ResourceGraph/resources?api-version=2022-10-01`;
const ACCOUNTS_API = '2024-10-01';
const SUBSCRIPTIONS_API = '2020-01-01';
const REQUEST_TIMEOUT_MS = 15_000;
export const AZURE_RESOURCE_GRAPH_QUERY = [
  'Resources',
  "| where type =~ 'microsoft.cognitiveservices/accounts' and kind =~ 'AIServices'",
  '| project id, name, resourceGroup, subscriptionId, location',
  // A stable order, with `id` projected, is what lets Resource Graph page.
  '| order by id asc',
].join('\n');
const GRAPH_PAGE_SIZE = 1000;
const MAX_GRAPH_PAGES = 20;
const MAX_ACCOUNT_PAGES = 5;
/** Tenants asked at once. */
const TENANT_PARALLEL = 4;
/** The one-by-one fallback: how many at once, how many in all, and for how long. */
const FALLBACK_PARALLEL = 8;
export const AZURE_FALLBACK_MAX_SUBSCRIPTIONS = 200;
const FALLBACK_BUDGET_MS = 45_000;
export const AZURE_RESOURCE_LIST_TTL_MS = 5 * 60_000;

export type AzureArmFetch = (url: string, init: RequestInit) => Promise<Response>;

let fetchOverride: AzureArmFetch | undefined;
let cached: { at: number; list: AzureVoiceResourceList } | undefined;
let inFlight: Promise<AzureVoiceResourceList> | undefined;

/** Tests only: replace the HTTP client so tests never reach Azure. */
export function _setAzureArmFetchForTesting(fn?: AzureArmFetch): void {
  fetchOverride = fn;
}

export function _resetAzureResourceCacheForTesting(): void {
  cached = undefined;
  inFlight = undefined;
}

/** A request to Azure Resource Manager. The URL's origin is fixed: a token goes nowhere else. */
async function arm(url: string, token: string | null, body?: unknown): Promise<Response> {
  if (!url.startsWith(`${ARM}/`)) throw new Error('Not an Azure Resource Manager URL.');
  const headers: Record<string, string> = {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
  };
  const init: RequestInit = {
    method: body === undefined ? 'GET' : 'POST',
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  };
  return fetchOverride ? fetchOverride(url, init) : fetch(url, init);
}

async function inParallel<T>(items: readonly T[], width: number, work: (item: T) => Promise<void>): Promise<void> {
  const queue = items.values();
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, async () => {
    for (const item of queue) await work(item);
  }));
}

function summaryFrom(raw: unknown, names: ReadonlyMap<string, string>): AzureVoiceResourceSummary | null {
  const { id, location } = (raw ?? {}) as { id?: unknown; location?: unknown };
  const parsed = parseAzureResourceId(id);
  if (!parsed) return null;
  return {
    resourceId: parsed.resourceId,
    name: parsed.name,
    resourceGroup: parsed.resourceGroup,
    subscriptionId: parsed.subscriptionId,
    subscriptionName: names.get(parsed.subscriptionId) ?? parsed.subscriptionId,
    location: typeof location === 'string' ? location : '',
  };
}

/** Every AIServices account the token's tenant lets Resource Graph see, or null when Resource Graph won't answer. */
async function queryResourceGraph(token: string, names: ReadonlyMap<string, string>): Promise<AzureVoiceResourceSummary[] | null> {
  const found: AzureVoiceResourceSummary[] = [];
  let skipToken: string | undefined;
  try {
    for (let page = 0; page < MAX_GRAPH_PAGES; page++) {
      // No `subscriptions` list: the query covers everything the token's tenant grants.
      const response = await arm(GRAPH_URL, token, {
        query: AZURE_RESOURCE_GRAPH_QUERY,
        options: { resultFormat: 'objectArray', $top: GRAPH_PAGE_SIZE, ...(skipToken ? { $skipToken: skipToken } : {}) },
      });
      if (!response.ok) {
        appLog(NS, 'warn', 'Azure Resource Graph refused the query', { meta: { status: response.status } });
        return null;
      }
      const { data, $skipToken: next } = await response.json() as { data?: unknown; $skipToken?: unknown };
      if (!Array.isArray(data)) return null;
      for (const row of data as unknown[]) {
        const summary = summaryFrom(row, names);
        if (summary) found.push(summary);
      }
      if (typeof next !== 'string' || next === '') break;
      skipToken = next;
    }
    return found;
  } catch {
    // telemetry-exempt: a fixed message; the caller falls back to reading subscriptions one by one.
    appLog(NS, 'warn', 'Azure Resource Graph could not be reached');
    return null;
  }
}

/** One subscription's AIServices accounts, or null when it can't be read. */
async function readSubscription(
  token: string,
  subscriptionId: string,
  names: ReadonlyMap<string, string>,
): Promise<AzureVoiceResourceSummary[] | null> {
  const found: AzureVoiceResourceSummary[] = [];
  let url = `${ARM}/subscriptions/${subscriptionId}/providers/Microsoft.CognitiveServices/accounts?api-version=${ACCOUNTS_API}`;
  try {
    for (let page = 0; page < MAX_ACCOUNT_PAGES; page++) {
      const response = await arm(url, token);
      if (!response.ok) return null;
      const { value, nextLink } = await response.json() as { value?: unknown; nextLink?: unknown };
      if (!Array.isArray(value)) return null;
      for (const account of value as unknown[]) {
        const kind = (account as { kind?: unknown } | null)?.kind;
        const summary = kind === 'AIServices' ? summaryFrom(account, names) : null;
        if (summary) found.push(summary);
      }
      if (typeof nextLink !== 'string' || !nextLink.startsWith(`${ARM}/`)) break;
      url = nextLink;
    }
    return found;
  } catch {
    // telemetry-exempt: counted as an unreadable subscription and shown as a count.
    return null;
  }
}

const CLI_MISSING_MESSAGE = 'Azure CLI (az) was not found on this computer. Install it, run az login, then try again.';
const NOT_SIGNED_IN_MESSAGE = 'Azure CLI isn’t signed in. Run az login in your terminal, then try again.';

function cliFailureMessage(code: AzureCliTokenErrorCode): string {
  if (code === 'not_found') return CLI_MISSING_MESSAGE;
  if (code === 'timeout') return 'Azure CLI took too long to answer. Try again.';
  return NOT_SIGNED_IN_MESSAGE;
}

function tenantSignInMessage(tenantId: string): string {
  return `Azure CLI has no usable session for this resource’s tenant. Run ${azureLoginCommand(tenantId)}, then try again.`;
}

async function readResourceList(): Promise<AzureVoiceResourceList> {
  const account = await listAzureCliSubscriptions();
  if (account.ok === false) return { ok: false, message: cliFailureMessage(account.code) };
  if (account.subscriptions.length === 0) return { ok: false, message: NOT_SIGNED_IN_MESSAGE };

  const names = new Map(account.subscriptions.map((s) => [s.id, s.name]));
  const tenants = new Map<string, AzureCliSubscription[]>();
  for (const subscription of account.subscriptions) {
    const group = tenants.get(subscription.tenantId);
    if (group) group.push(subscription);
    else tenants.set(subscription.tenantId, [subscription]);
  }

  const resources = new Map<string, AzureVoiceResourceSummary>();
  const add = (list: readonly AzureVoiceResourceSummary[]) => {
    for (const r of list) resources.set(r.resourceId.toLowerCase(), r);
  };
  let unreadable = 0;
  let unchecked = 0;
  const signInTenants: string[] = [];
  const oneByOne: Array<{ token: string; subscriptionId: string }> = [];

  await inParallel([...tenants], TENANT_PARALLEL, async ([tenantId, subscriptions]) => {
    const token = await fetchAzureCliAccessToken({ tenantId, audience: 'management' });
    if (token.ok === false) {
      signInTenants.push(tenantId);
      unreadable += subscriptions.length;
      return;
    }
    const graph = await queryResourceGraph(token.token, names);
    if (graph) add(graph);
    else for (const s of subscriptions) oneByOne.push({ token: token.token, subscriptionId: s.id });
  });

  if (signInTenants.length === tenants.size) {
    const [first] = signInTenants;
    return { ok: false, message: `Azure CLI couldn’t get a token. Run ${azureLoginCommand(first)}, then try again.` };
  }

  const allowed = oneByOne.slice(0, AZURE_FALLBACK_MAX_SUBSCRIPTIONS);
  unchecked += oneByOne.length - allowed.length;
  const deadline = Date.now() + FALLBACK_BUDGET_MS;
  await inParallel(allowed, FALLBACK_PARALLEL, async ({ token, subscriptionId }) => {
    if (Date.now() >= deadline) {
      unchecked++;
      return;
    }
    const found = await readSubscription(token, subscriptionId, names);
    if (found) add(found);
    else unreadable++;
  });

  const order = (r: AzureVoiceResourceSummary) => `${r.subscriptionName}\n${r.subscriptionId}\n${r.resourceGroup}\n${r.name}`.toLowerCase();
  return {
    ok: true,
    resources: [...resources.values()].sort((a, b) => order(a).localeCompare(order(b))),
    unreadableSubscriptions: unreadable,
    uncheckedSubscriptions: unchecked,
    signInTenants: signInTenants.sort(),
  };
}

/** The list the picker shows: kept for a few minutes, read again on `refresh`. Failures are never kept. */
export async function listAzureVoiceResources(refresh: boolean): Promise<AzureVoiceResourceList> {
  if (!refresh && cached && Date.now() - cached.at < AZURE_RESOURCE_LIST_TTL_MS) return cached.list;
  inFlight ??= readResourceList()
    .catch((): AzureVoiceResourceList => {
      // telemetry-exempt: a fixed message; error text could quote Azure's answer.
      appLog(NS, 'warn', 'Azure resource listing failed unexpectedly');
      return { ok: false, message: 'Couldn’t list Azure resources. Paste the resource ID instead.' };
    })
    .then((list) => {
      if (list.ok) cached = { at: Date.now(), list };
      return list;
    })
    .finally(() => { inFlight = undefined; });
  return inFlight;
}

/**
 * The tenant of a subscription the CLI doesn't list, from Resource Manager's
 * sign-in challenge to a request with no token.
 */
async function discoverTenant(subscriptionId: string): Promise<string | null> {
  try {
    const response = await arm(`${ARM}/subscriptions/${subscriptionId}?api-version=${SUBSCRIPTIONS_API}`, null);
    const challenge = response.headers.get('www-authenticate') ?? '';
    const match = /authorization_uri="https:\/\/login\.(?:windows\.net|microsoftonline\.com)\/([0-9a-fA-F-]{36})\/?"/.exec(challenge);
    if (!match) return null;
    const [, tenantId] = match;
    return isAzureGuid(tenantId) ? tenantId.toLowerCase() : null;
  } catch {
    // telemetry-exempt: the caller says the subscription isn't in the sign-in.
    return null;
  }
}

export type AzureResourceResolution =
  | { ok: true; resource: AzureVoiceResourceRef; endpoint: string }
  | { ok: false; message: string };

async function getAccount(parsed: ParsedAzureResourceId, token: string): Promise<Response> {
  const path = `/subscriptions/${parsed.subscriptionId}/resourceGroups/${encodeURIComponent(parsed.resourceGroup)}`
    + `/providers/Microsoft.CognitiveServices/accounts/${encodeURIComponent(parsed.name)}`;
  return arm(`${ARM}${path}?api-version=${ACCOUNTS_API}`, token);
}

/** Check a resource ID with one GET, and derive its tenant and Voice Live endpoint. */
export async function resolveAzureVoiceResource(resourceId: string): Promise<AzureResourceResolution> {
  const parsed = parseAzureResourceId(resourceId);
  if (!parsed) {
    return { ok: false, message: 'Enter a full resource ID: /subscriptions/…/resourceGroups/…/providers/Microsoft.CognitiveServices/accounts/…' };
  }
  const account = await listAzureCliSubscriptions();
  if (account.ok === false) return { ok: false, message: cliFailureMessage(account.code) };
  const tenantId = account.subscriptions.find((s) => s.id === parsed.subscriptionId)?.tenantId
    ?? await discoverTenant(parsed.subscriptionId);
  if (!tenantId) {
    return {
      ok: false,
      message: account.subscriptions.length === 0
        ? NOT_SIGNED_IN_MESSAGE
        : 'That subscription isn’t in your Azure CLI sign-in. Run az login --tenant with its tenant ID, then try again.',
    };
  }
  const token = await fetchAzureCliAccessToken({ tenantId, audience: 'management' });
  if (token.ok === false) {
    return { ok: false, message: token.code === 'exec_failed' ? tenantSignInMessage(tenantId) : cliFailureMessage(token.code) };
  }
  try {
    const response = await getAccount(parsed, token.token);
    if (response.status === 401) return { ok: false, message: tenantSignInMessage(tenantId) };
    if (response.status === 403) return { ok: false, message: 'Your Azure account isn’t allowed to read that resource.' };
    if (response.status === 404) return { ok: false, message: 'Azure has no resource with that ID.' };
    if (!response.ok) return { ok: false, message: `Azure couldn’t read that resource (HTTP ${response.status}). Try again.` };
    const body = await response.json() as { kind?: unknown; properties?: { endpoint?: unknown; customSubDomainName?: unknown } };
    if (body.kind !== 'AIServices') {
      return { ok: false, message: 'That resource isn’t an Azure AI Foundry (AIServices) resource, so Voice Live can’t use it.' };
    }
    const endpoint = azureVoiceEndpointFromAccount(body.properties ?? {});
    if (!endpoint) {
      return { ok: false, message: 'That resource has no custom subdomain endpoint, which Microsoft Entra sign-in needs.' };
    }
    return { ok: true, resource: { resourceId: parsed.resourceId, tenantId }, endpoint };
  } catch {
    // telemetry-exempt: a fixed message; error text could quote Azure's answer.
    return { ok: false, message: 'Couldn’t reach Azure to check that resource. Try again.' };
  }
}
