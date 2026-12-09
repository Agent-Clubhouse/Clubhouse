/**
 * Which Azure resource Voice Live uses (#5296): the resource ID's shape, the
 * endpoint derived from it and what the Settings picker is told. Nothing here
 * ever holds a key or token.
 */
import { normalizeAzureVoiceEndpoint } from './voice';

/** The saved choice: which resource, and the tenant its token is requested for. */
export interface AzureVoiceResourceRef {
  resourceId: string;
  tenantId: string;
}

export interface ParsedAzureResourceId {
  /** Canonical casing of the fixed segments; the person's names are kept. */
  resourceId: string;
  subscriptionId: string;
  resourceGroup: string;
  name: string;
}

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RESOURCE_ID_RE = /^\/subscriptions\/([^/]+)\/resourceGroups\/([^/]+)\/providers\/Microsoft\.CognitiveServices\/accounts\/([^/]+)\/?$/i;
const RESOURCE_GROUP_RE = /^[\p{L}\p{N}_().-]{0,89}[\p{L}\p{N}_()-]$/u;
const ACCOUNT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}[A-Za-z0-9]$/;

/** Longest resource ID accepted from the window. */
export const AZURE_RESOURCE_ID_MAX_CHARS = 512;

export function isAzureGuid(value: unknown): value is string {
  return typeof value === 'string' && GUID_RE.test(value);
}

/** A full Cognitive Services account resource ID, or null for anything else. */
export function parseAzureResourceId(raw: unknown): ParsedAzureResourceId | null {
  if (typeof raw !== 'string' || raw.length > AZURE_RESOURCE_ID_MAX_CHARS) return null;
  const match = RESOURCE_ID_RE.exec(raw.trim());
  if (!match) return null;
  const [, subscription, resourceGroup, name] = match;
  if (!GUID_RE.test(subscription) || !RESOURCE_GROUP_RE.test(resourceGroup) || !ACCOUNT_NAME_RE.test(name)) return null;
  const subscriptionId = subscription.toLowerCase();
  return {
    resourceId: `/subscriptions/${subscriptionId}/resourceGroups/${resourceGroup}/providers/Microsoft.CognitiveServices/accounts/${name}`,
    subscriptionId,
    resourceGroup,
    name,
  };
}

/**
 * The Voice Live endpoint of an account, from what Azure reports for it.
 * Entra sign-in needs a custom subdomain, so a regional endpoint gives null.
 */
export function azureVoiceEndpointFromAccount(properties: { endpoint?: unknown; customSubDomainName?: unknown }): string | null {
  const reported = typeof properties.endpoint === 'string' ? normalizeAzureVoiceEndpoint(properties.endpoint) : null;
  if (reported) return reported;
  const subdomain = properties.customSubDomainName;
  return typeof subdomain === 'string' && subdomain !== ''
    ? normalizeAzureVoiceEndpoint(`https://${subdomain}.cognitiveservices.azure.com`)
    : null;
}

/** One Voice Live-capable resource, as the picker lists it. */
export interface AzureVoiceResourceSummary {
  resourceId: string;
  name: string;
  resourceGroup: string;
  subscriptionId: string;
  subscriptionName: string;
  location: string;
}

export type AzureVoiceResourceList =
  | {
    ok: true;
    resources: AzureVoiceResourceSummary[];
    /** Subscriptions that were tried and couldn't be read. */
    unreadableSubscriptions: number;
    /** Subscriptions left unread because the one-by-one fallback has a limit. */
    uncheckedSubscriptions: number;
    /** Tenants the Azure CLI couldn't get a token for. */
    signInTenants: string[];
  }
  | { ok: false; message: string };

/** A change of resource: a full resource ID, or '' to stop using one (the endpoint stays). */
export interface AzureVoiceResourceUpdate {
  resourceId: string;
}

export function isAzureVoiceResourceUpdate(value: unknown): value is AzureVoiceResourceUpdate {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return Object.keys(v).length === 1 && typeof v.resourceId === 'string' && v.resourceId.length <= AZURE_RESOURCE_ID_MAX_CHARS;
}

/** The sign-in command for a tenant. */
export function azureLoginCommand(tenantId?: string): string {
  return isAzureGuid(tenantId) ? `az login --tenant ${tenantId}` : 'az login';
}
