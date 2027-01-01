/**
 * A remote MCP server one agent signs in to: what a person sets, and what the
 * app shows about it. Tokens are never part of these types: they stay in the
 * main process, encrypted, under the agent and the entry.
 */
import { isPlainRecord } from './records';

export const REMOTE_MCP_LIMITS = {
  perAgent: 20,
  name: 60,
  url: 2048,
  scopes: 1000,
  tool: 128,
  path: 200,
  argsJson: 8 * 1024,
  idleMinutes: { min: 1, max: 60, default: 10 },
  burstSeconds: { min: 15, max: 60, default: 30 },
} as const;

/** `all`: every tool, including ones that send, change or delete. `read`: only tools the service marks as read only. */
export type RemoteMcpToolAccess = 'read' | 'all';
export type RemoteMcpStatus = 'connected' | 'not_connected' | 'reconnect_needed';
export type RemoteMcpCheckMethod = 'GET' | 'POST' | 'HEAD';

/** `tool`: the MCP tool or event to check; empty picks the service's first event that needs no arguments. */
export interface RemoteMcpToolCheck { mode: 'tool'; tool: string; args: Record<string, unknown>; field: string }
export interface RemoteMcpEndpointCheck { mode: 'endpoint'; url: string; method: RemoteMcpCheckMethod; field: string }
export type RemoteMcpCheck = RemoteMcpToolCheck | RemoteMcpEndpointCheck;

export interface RemoteMcpWake {
  enabled: boolean;
  idleMinutes: number;
  burstSeconds: number;
  check: RemoteMcpCheck;
}

export interface RemoteMcpServerInput {
  name: string;
  url: string;
  scopes: string;
  toolAccess: RemoteMcpToolAccess;
  wake: RemoteMcpWake;
}

export interface RemoteMcpServerView extends RemoteMcpServerInput {
  id: string;
  status: RemoteMcpStatus;
  signingIn: boolean;
  /** Tools the service has, and how many of them this agent may use. */
  toolCount: number;
  allowedToolCount: number;
  /** When it was last checked for new activity, in this run of the app. */
  lastCheckedAt?: number;
  /** What went wrong last, in plain words. */
  problem?: string;
}

export const REMOTE_MCP_STATUS_LABELS: Record<RemoteMcpStatus, string> = {
  connected: 'Connected',
  not_connected: 'Not connected',
  reconnect_needed: 'Reconnect needed',
};

export function defaultRemoteMcpInput(): RemoteMcpServerInput {
  return {
    name: '', url: '', scopes: '', toolAccess: 'all',
    wake: {
      enabled: false,
      idleMinutes: REMOTE_MCP_LIMITS.idleMinutes.default,
      burstSeconds: REMOTE_MCP_LIMITS.burstSeconds.default,
      check: { mode: 'tool', tool: '', args: {}, field: '' },
    },
  };
}

/** A setting a person has to fix. The message is shown as it is. */
export class RemoteMcpInputError extends Error {
  readonly telemetryName = 'RemoteMcpInputError';
}

const bad = (message: string): never => { throw new RemoteMcpInputError(message); };

function text(value: unknown, label: string, max: number, required = false): string {
  if (typeof value !== 'string') return bad(`${label} must be text.`);
  const trimmed = value.trim();
  if (required && !trimmed) return bad(`Enter ${label === 'Name' ? 'a name' : `the ${label.toLowerCase()}`}.`);
  if (trimmed.length > max) return bad(`${label} is too long. Use ${max} characters or fewer.`);
  if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(trimmed)) return bad(`${label} has characters that can't be used.`);
  return trimmed;
}

function wholeNumber(value: unknown, label: string, unit: string, { min, max }: { min: number; max: number }): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    return bad(`${label} must be a whole number from ${min} to ${max} ${unit}.`);
  }
  return value;
}

interface UrlRules { allowLoopbackHttp?: boolean }

/** An address the sign-in may go to: https, with no user name, password or fragment. */
export function remoteMcpUrl(value: unknown, label: string, rules: UrlRules = {}): string {
  const raw = text(value, label, REMOTE_MCP_LIMITS.url, true);
  let url: URL;
  try { url = new URL(raw); } catch {
    // telemetry-exempt: shown to the person as a field error
    return bad(`${label} isn't a web address.`);
  }
  const loopback = rules.allowLoopbackHttp === true && url.protocol === 'http:' && url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !loopback) return bad(`${label} must start with https://.`);
  if (url.username || url.password) return bad(`${label} can't hold a user name or password.`);
  if (raw.includes('#')) return bad(`${label} can't have a # part.`);
  return url.href;
}

/** A field in an answer, as `unreadCount`, `data.latestId` or `items.0.id`. Empty: the whole answer. */
export function remoteMcpField(value: unknown): string {
  const field = text(value, 'Field to watch', REMOTE_MCP_LIMITS.path);
  if (field && !/^[^\s.]+(\.[^\s.]+)*$/.test(field)) return bad('Field to watch must be names joined by dots, like data.latestId.');
  return field;
}

/** Tool arguments typed as JSON. */
export function parseRemoteMcpArgs(json: string): Record<string, unknown> {
  if (!json.trim()) return {};
  let value: unknown;
  try { value = JSON.parse(json); } catch {
    // telemetry-exempt: shown to the person as a field error
    return bad('Arguments must be valid JSON.');
  }
  return isPlainRecord(value) ? value : bad('Arguments must be a JSON object, like {"limit": 5}.');
}

function checkOf(value: unknown, serverUrl: string, enabled: boolean, rules: UrlRules): RemoteMcpCheck {
  if (!isPlainRecord(value)) return bad('Choose how to check for new activity.');
  const field = remoteMcpField(value.field ?? '');
  if (value.mode === 'tool') {
    const args = value.args ?? {};
    if (!isPlainRecord(args)) return bad('Arguments must be a JSON object, like {"limit": 5}.');
    if (JSON.stringify(args).length > REMOTE_MCP_LIMITS.argsJson) return bad('Arguments are too long.');
    return { mode: 'tool', tool: text(value.tool ?? '', 'Tool or event', REMOTE_MCP_LIMITS.tool), args, field };
  }
  if (value.mode !== 'endpoint') return bad('Choose how to check for new activity.');
  if (value.method !== 'GET' && value.method !== 'POST' && value.method !== 'HEAD') return bad('Choose GET, POST or HEAD.');
  const { method } = value;
  // An unfinished address may be kept while checking is off.
  if (!enabled && !String(value.url ?? '').trim()) return { mode: 'endpoint', url: '', method, field };
  const url = remoteMcpUrl(value.url, 'Address to check', rules);
  if (new URL(url).origin !== new URL(serverUrl).origin) return bad('The address to check must be on the same site as the server address, so the sign-in is never sent anywhere else.');
  if (method === 'HEAD' && field) return bad('HEAD has no answer to read a field from. Use GET, or clear the field.');
  return { mode: 'endpoint', url, method, field };
}

/** Settings from the window, checked field by field. Unknown fields are dropped. */
export function remoteMcpInput(value: unknown, rules: UrlRules = {}): RemoteMcpServerInput {
  if (!isPlainRecord(value) || !isPlainRecord(value.wake)) return bad('The settings are incomplete.');
  const { wake } = value;
  const url = remoteMcpUrl(value.url, 'Server address', rules);
  if (value.toolAccess !== 'read' && value.toolAccess !== 'all') return bad('Choose which tools the agent can use.');
  if (typeof wake.enabled !== 'boolean') return bad('The settings are incomplete.');
  const scopes = text(value.scopes ?? '', 'Scopes', REMOTE_MCP_LIMITS.scopes).split(/ +/).filter(Boolean);
  // RFC 6749 scope-token characters.
  if (scopes.some((scope) => !/^[\x21\x23-\x5B\x5D-\x7E]+$/.test(scope))) return bad('Scopes must be words separated by spaces.');
  return {
    name: text(value.name, 'Name', REMOTE_MCP_LIMITS.name, true),
    url,
    scopes: scopes.join(' '),
    toolAccess: value.toolAccess,
    wake: {
      enabled: wake.enabled,
      idleMinutes: wholeNumber(wake.idleMinutes, 'The usual interval', 'minutes', REMOTE_MCP_LIMITS.idleMinutes),
      burstSeconds: wholeNumber(wake.burstSeconds, 'The busy interval', 'seconds', REMOTE_MCP_LIMITS.burstSeconds),
      check: checkOf(wake.check, url, wake.enabled, rules),
    },
  };
}
