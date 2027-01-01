/**
 * Controller side of #4013 agent parity read:
 * - readRemoteCliConfigScopes (`agent:read-cli-config-scopes`)
 *
 * Strictly validates IDs and response shapes, enforces UTF-8 byte caps,
 * returns exact local result shapes, and never echoes raw host refusal bodies.
 */
import type { CliConfigScopes } from '../../shared/cli-config-scopes';
import {
  agentCliConfigScopesPath,
  isValidParityId,
} from '../../shared/remote-agent-parity';
import { listOf, matching, oneOf, record, text, type Read } from './annex-host-call';
import { parityCall, type ParityTransport } from './annex-parity-call';
import { isPlainRecord, onlyKeys } from '../../shared/records';

export type AgentReadsTransport = ParityTransport;

const MAX_CLI_SCOPES_RESPONSE_BYTES = 256 * 1024 + 1024;

/** A plain object with these fields and no others. */
const exactly = <Fields extends Record<string, Read<unknown>>>(fields: Fields) => {
  const names = Object.keys(fields), read = record(fields);
  const isExact = matching((value): value is object => isPlainRecord(value) && Object.keys(value).length === names.length && onlyKeys(value, names));
  return (value: unknown) => read(isExact(value));
};
const SCOPES = exactly({
  status: oneOf('ok', 'unavailable', 'unsupported'),
  scopes: listOf(exactly({
    scope: oneOf('managed', 'global'), owner: oneOf('admin', 'user'), readOnly: oneOf(true), label: text, file: text,
    state: oneOf('ok', 'missing', 'unsafe', 'too-large', 'directory', 'unreadable', 'invalid', 'unavailable'),
    values: listOf(exactly({ key: text, value: text })),
  })),
});
function isCliConfigScopes(value: unknown): value is CliConfigScopes {
  try { const { status, scopes } = SCOPES(value); return status === 'ok' || !scopes.length; } catch { return false; /* telemetry-exempt: the caller is told; the answer itself is never repeated. */ }
}

function assertStrictId(value: string, label: string): void {
  if (!isValidParityId(value) || value.includes('..')) {
    throw new Error(`Invalid ${label}`);
  }
}

export async function readRemoteCliConfigScopes(
  request: AgentReadsTransport,
  machine: string,
  projectId: string,
  agentId: string,
): Promise<CliConfigScopes> {
  assertStrictId(projectId, 'remote project');
  assertStrictId(agentId, 'remote agent');
  return parityCall(request, machine, {
    method: 'GET', path: agentCliConfigScopesPath(projectId, agentId), maxResponseBytes: MAX_CLI_SCOPES_RESPONSE_BYTES,
    refused: 'the CLI config scopes read', result: 'CLI config scopes', accepts: isCliConfigScopes,
  });
}
