/**
 * Controller side of remote legacy-defaults parity routes (#4667).
 *
 * Validates all IDs, names and orchestrator IDs before calling transport and
 * never echoes raw host refusal bodies.
 */
import type {
  LegacyCopyPreview,
  LegacyDefaultsSummary,
  LegacyImportPreview,
  LegacyImportResult,
} from '../../shared/legacy-defaults-types';
import {
  isRemoteLegacyDefaultsCopyPreviewResponse,
  isRemoteLegacyDefaultsCopyResponse,
  isRemoteLegacyDefaultsDescribeResponse,
  isRemoteLegacyDefaultsImportPreviewResponse,
  isRemoteLegacyDefaultsImportResponse,
  isRemoteLegacyDefaultsNewAgentCopyPreviewResponse,
  isSafeRemoteConfigId,
  isValidLegacyDefaultsNewAgentName,
  isValidLegacyDefaultsOrchestratorId,
  LEGACY_DEFAULTS_PARITY_LIMITS,
  remoteLegacyDefaultsCopyPath,
  remoteLegacyDefaultsDescribePath,
  remoteLegacyDefaultsImportPath,
  remoteLegacyDefaultsPreviewCopyNewPath,
  remoteLegacyDefaultsPreviewCopyPath,
  remoteLegacyDefaultsPreviewImportPath,
} from '../../shared/remote-legacy-defaults';

export interface LegacyDefaultsParityRequest {
  method: 'GET' | 'POST';
  path: string;
  body?: string;
  headers?: Record<string, string>;
  timeoutMs: number;
  maxResponseBytes: number;
}

export type LegacyDefaultsParityTransport = (
  machine: string,
  input: LegacyDefaultsParityRequest,
) => Promise<{ status: number; body: Buffer }>;

const MAX_RESPONSE = LEGACY_DEFAULTS_PARITY_LIMITS.maxResponseBytes + 1024;

function assertMachine(machine: string): void {
  if (!machine || machine.length > 256 || /[\0\r\n]/.test(machine)) {
    throw new Error('Invalid remote host');
  }
}

function parseJson(body: Buffer, label: string): unknown {
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    throw new Error(`Invalid ${label} from the other computer`);
  }
}

function throwWriteRefusal(response: { status: number; body: Buffer }, defaultMessage: string): never {
  if (response.status === 409 && response.body.byteLength <= MAX_RESPONSE) {
    let parsed: { error?: unknown; committed?: unknown } | null = null;
    try {
      const raw: unknown = JSON.parse(response.body.toString('utf8'));
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        parsed = raw as { error?: unknown; committed?: unknown };
      }
    } catch {
      // telemetry-exempt: malformed refusal body falls back to generic status error
    }
    if (parsed?.committed === true) {
      throw new Error('legacy_defaults_committed_connection_changed');
    }
    if (parsed?.error === 'agent_transition_busy') {
      throw new Error('The agent is changing state. Refresh before trying again.');
    }
  }
  throw new Error(`${defaultMessage} (HTTP ${response.status})`);
}

export async function describeRemoteLegacyDefaults(
  request: LegacyDefaultsParityTransport,
  machine: string,
  projectId: string,
): Promise<LegacyDefaultsSummary> {
  assertMachine(machine);
  if (!isSafeRemoteConfigId(projectId)) throw new Error('Invalid remote project');
  const response = await request(machine, {
    method: 'GET',
    path: remoteLegacyDefaultsDescribePath(projectId),
    timeoutMs: 15_000,
    maxResponseBytes: MAX_RESPONSE,
  });
  if (response.status !== 200 || response.body.byteLength > MAX_RESPONSE) {
    throw new Error(`The other computer refused reading legacy defaults (HTTP ${response.status})`);
  }
  const parsed = parseJson(response.body, 'legacy defaults summary');
  if (!isRemoteLegacyDefaultsDescribeResponse(parsed, projectId)) {
    throw new Error('Invalid legacy defaults summary from the other computer');
  }
  return parsed.summary;
}

export async function previewRemoteLegacyDefaultsImport(
  request: LegacyDefaultsParityTransport,
  machine: string,
  projectId: string,
): Promise<LegacyImportPreview> {
  assertMachine(machine);
  if (!isSafeRemoteConfigId(projectId)) throw new Error('Invalid remote project');
  const response = await request(machine, {
    method: 'GET',
    path: remoteLegacyDefaultsPreviewImportPath(projectId),
    timeoutMs: 15_000,
    maxResponseBytes: MAX_RESPONSE,
  });
  if (response.status !== 200 || response.body.byteLength > MAX_RESPONSE) {
    throw new Error(`The other computer refused previewing the legacy defaults import (HTTP ${response.status})`);
  }
  const parsed = parseJson(response.body, 'legacy defaults import preview');
  if (!isRemoteLegacyDefaultsImportPreviewResponse(parsed, projectId)) {
    throw new Error('Invalid legacy defaults import preview from the other computer');
  }
  return parsed.preview;
}

export async function importRemoteLegacyDefaults(
  request: LegacyDefaultsParityTransport,
  machine: string,
  projectId: string,
): Promise<LegacyImportResult> {
  assertMachine(machine);
  if (!isSafeRemoteConfigId(projectId)) throw new Error('Invalid remote project');
  const response = await request(machine, {
    method: 'POST',
    path: remoteLegacyDefaultsImportPath(projectId),
    body: '{}',
    headers: { 'content-type': 'application/json' },
    timeoutMs: 30_000,
    maxResponseBytes: MAX_RESPONSE,
  });
  if (response.status !== 200 || response.body.byteLength > MAX_RESPONSE) {
    throwWriteRefusal(response, 'The other computer refused importing legacy defaults');
  }
  const parsed = parseJson(response.body, 'legacy defaults import result');
  if (!isRemoteLegacyDefaultsImportResponse(parsed, projectId)) {
    throw new Error('Invalid legacy defaults import result from the other computer');
  }
  return parsed.result;
}

export async function previewRemoteLegacyDefaultsCopy(
  request: LegacyDefaultsParityTransport,
  machine: string,
  projectId: string,
  agentId: string,
): Promise<LegacyCopyPreview> {
  assertMachine(machine);
  if (!isSafeRemoteConfigId(projectId)) throw new Error('Invalid remote project');
  if (!isSafeRemoteConfigId(agentId)) throw new Error('Invalid remote agent');
  const response = await request(machine, {
    method: 'GET',
    path: remoteLegacyDefaultsPreviewCopyPath(projectId, agentId),
    timeoutMs: 15_000,
    maxResponseBytes: MAX_RESPONSE,
  });
  if (response.status !== 200 || response.body.byteLength > MAX_RESPONSE) {
    throw new Error(`The other computer refused previewing the legacy defaults copy (HTTP ${response.status})`);
  }
  const parsed = parseJson(response.body, 'legacy defaults copy preview');
  if (!isRemoteLegacyDefaultsCopyPreviewResponse(parsed, projectId, agentId)) {
    throw new Error('Invalid legacy defaults copy preview from the other computer');
  }
  return parsed.preview;
}

export async function copyRemoteLegacyDefaultsIntoAgent(
  request: LegacyDefaultsParityTransport,
  machine: string,
  projectId: string,
  agentId: string,
): Promise<LegacyCopyPreview> {
  assertMachine(machine);
  if (!isSafeRemoteConfigId(projectId)) throw new Error('Invalid remote project');
  if (!isSafeRemoteConfigId(agentId)) throw new Error('Invalid remote agent');
  const response = await request(machine, {
    method: 'POST',
    path: remoteLegacyDefaultsCopyPath(projectId, agentId),
    body: '{}',
    headers: { 'content-type': 'application/json' },
    timeoutMs: 30_000,
    maxResponseBytes: MAX_RESPONSE,
  });
  if (response.status !== 200 || response.body.byteLength > MAX_RESPONSE) {
    throwWriteRefusal(response, 'The other computer refused copying legacy defaults into the agent');
  }
  const parsed = parseJson(response.body, 'legacy defaults copy result');
  if (!isRemoteLegacyDefaultsCopyResponse(parsed, projectId, agentId)) {
    throw new Error('Invalid legacy defaults copy result from the other computer');
  }
  return parsed.result;
}

export async function previewRemoteLegacyDefaultsCopyNew(
  request: LegacyDefaultsParityTransport,
  machine: string,
  projectId: string,
  name: string,
  orchestrator?: string,
): Promise<LegacyCopyPreview> {
  assertMachine(machine);
  if (!isSafeRemoteConfigId(projectId)) throw new Error('Invalid remote project');
  if (!isValidLegacyDefaultsNewAgentName(name)) throw new Error('Invalid agent name');
  if (orchestrator !== undefined && !isValidLegacyDefaultsOrchestratorId(orchestrator)) {
    throw new Error('Invalid orchestrator');
  }
  const response = await request(machine, {
    method: 'GET',
    path: remoteLegacyDefaultsPreviewCopyNewPath(projectId, name, orchestrator),
    timeoutMs: 15_000,
    maxResponseBytes: MAX_RESPONSE,
  });
  if (response.status !== 200 || response.body.byteLength > MAX_RESPONSE) {
    throw new Error(`The other computer refused previewing legacy defaults for a new agent (HTTP ${response.status})`);
  }
  const parsed = parseJson(response.body, 'new agent legacy defaults copy preview');
  if (!isRemoteLegacyDefaultsNewAgentCopyPreviewResponse(parsed, projectId)) {
    throw new Error('Invalid new agent legacy defaults copy preview from the other computer');
  }
  return parsed.preview;
}
