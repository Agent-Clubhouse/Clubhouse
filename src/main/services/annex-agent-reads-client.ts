/**
 * Controller side of #4013 agent parity reads:
 * - readRemoteSummaryInstruction (`agent:get-summary-instruction`)
 * - readRemoteCliConfigScopes (`agent:read-cli-config-scopes`)
 *
 * Strictly validates IDs and response shapes, enforces UTF-8 byte caps,
 * returns exact local result shapes, and never echoes raw host refusal bodies.
 */
import type { CliConfigScope, CliConfigScopes, CliConfigState } from '../../shared/cli-config-scopes';
import {
  agentCliConfigScopesPath,
  agentSummaryInstructionPath,
  isValidParityId,
} from '../../shared/remote-agent-parity';

export interface AgentReadsRequest {
  method: 'GET';
  path: string;
  timeoutMs: number;
  maxResponseBytes: number;
}

export type AgentReadsTransport = (
  machine: string,
  input: AgentReadsRequest,
) => Promise<{ status: number; body: Buffer }>;

const MAX_SUMMARY_RESPONSE_BYTES = 8 * 1024 + 1024;
const MAX_CLI_SCOPES_RESPONSE_BYTES = 256 * 1024 + 1024;
const VALID_STATUSES = new Set<CliConfigScopes['status']>(['ok', 'unavailable', 'unsupported']);
const VALID_SCOPE_STATES = new Set<CliConfigState>([
  'ok',
  'missing',
  'unsafe',
  'too-large',
  'directory',
  'unreadable',
  'invalid',
  'unavailable',
]);
const SUMMARY_KEYS = new Set(['instruction']);
const SCOPES_KEYS = new Set(['status', 'scopes']);
const SCOPE_KEYS = new Set(['scope', 'owner', 'readOnly', 'label', 'file', 'state', 'values']);
const VALUE_KEYS = new Set(['key', 'value']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasExactKeys(record: Record<string, unknown>, expected: ReadonlySet<string>): boolean {
  const keys = Object.keys(record);
  return keys.length === expected.size && keys.every((key) => expected.has(key));
}

function assertMachine(machine: string): void {
  if (!machine || machine.length > 256 || /[\0\r\n]/.test(machine)) {
    throw new Error('Invalid remote host');
  }
}

function assertStrictId(value: string, label: string): void {
  if (!isValidParityId(value) || value.includes('..')) {
    throw new Error(`Invalid ${label}`);
  }
}

function parseJson(body: Buffer, label: string): unknown {
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    throw new Error(`Invalid ${label} from the other computer`);
  }
}

function isValidCliConfigScope(value: unknown): value is CliConfigScope {
  if (!isPlainRecord(value) || !hasExactKeys(value, SCOPE_KEYS)) return false;
  if (value.scope !== 'managed' && value.scope !== 'global') return false;
  if (value.owner !== 'admin' && value.owner !== 'user') return false;
  if (value.readOnly !== true) return false;
  if (typeof value.label !== 'string' || typeof value.file !== 'string') return false;
  if (typeof value.state !== 'string' || !VALID_SCOPE_STATES.has(value.state as CliConfigState)) return false;
  if (!Array.isArray(value.values)) return false;
  return value.values.every(
    (entry) => isPlainRecord(entry) && hasExactKeys(entry, VALUE_KEYS)
      && typeof entry.key === 'string' && typeof entry.value === 'string',
  );
}

function isValidCliConfigScopes(value: unknown): value is CliConfigScopes {
  if (!isPlainRecord(value) || !hasExactKeys(value, SCOPES_KEYS)) return false;
  if (typeof value.status !== 'string' || !VALID_STATUSES.has(value.status as CliConfigScopes['status'])) return false;
  if (!Array.isArray(value.scopes)) return false;
  if (value.status !== 'ok' && value.scopes.length > 0) return false;
  return value.scopes.every(isValidCliConfigScope);
}

export async function readRemoteSummaryInstruction(
  request: AgentReadsTransport,
  machine: string,
  agentId: string,
): Promise<string> {
  assertMachine(machine);
  assertStrictId(agentId, 'remote agent');
  const response = await request(machine, {
    method: 'GET',
    path: agentSummaryInstructionPath(agentId),
    timeoutMs: 15_000,
    maxResponseBytes: MAX_SUMMARY_RESPONSE_BYTES,
  });
  if (response.status !== 200 || response.body.byteLength > MAX_SUMMARY_RESPONSE_BYTES) {
    throw new Error(`The other computer refused the summary instruction read (HTTP ${response.status})`);
  }
  const parsed = parseJson(response.body, 'summary instruction');
  if (!isPlainRecord(parsed) || !hasExactKeys(parsed, SUMMARY_KEYS) || typeof parsed.instruction !== 'string' || !parsed.instruction) {
    throw new Error('Invalid summary instruction from the other computer');
  }
  return parsed.instruction;
}

export async function readRemoteCliConfigScopes(
  request: AgentReadsTransport,
  machine: string,
  projectId: string,
  agentId: string,
): Promise<CliConfigScopes> {
  assertMachine(machine);
  assertStrictId(projectId, 'remote project');
  assertStrictId(agentId, 'remote agent');
  const response = await request(machine, {
    method: 'GET',
    path: agentCliConfigScopesPath(projectId, agentId),
    timeoutMs: 15_000,
    maxResponseBytes: MAX_CLI_SCOPES_RESPONSE_BYTES,
  });
  if (response.status !== 200 || response.body.byteLength > MAX_CLI_SCOPES_RESPONSE_BYTES) {
    throw new Error(`The other computer refused the CLI config scopes read (HTTP ${response.status})`);
  }
  const parsed = parseJson(response.body, 'CLI config scopes');
  if (!isValidCliConfigScopes(parsed)) {
    throw new Error('Invalid CLI config scopes from the other computer');
  }
  return parsed;
}
