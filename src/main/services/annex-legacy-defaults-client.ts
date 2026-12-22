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
import { parityCall, type ParityTransport, type ParityRefusal } from './annex-parity-call';

export type LegacyDefaultsParityTransport = ParityTransport;

const MAX_RESPONSE = LEGACY_DEFAULTS_PARITY_LIMITS.maxResponseBytes + 1024;

function explain({ status, error, committed }: ParityRefusal): string | undefined {
  if (status !== 409) return undefined;
  if (committed === true) return 'legacy_defaults_committed_connection_changed';
  return error === 'agent_transition_busy' ? 'The agent is changing state. Refresh before trying again.' : undefined;
}

export async function describeRemoteLegacyDefaults(
  request: LegacyDefaultsParityTransport,
  machine: string,
  projectId: string,
): Promise<LegacyDefaultsSummary> {
  if (!isSafeRemoteConfigId(projectId)) throw new Error('Invalid remote project');
  return (await parityCall(request, machine, {
    method: 'GET', path: remoteLegacyDefaultsDescribePath(projectId), maxResponseBytes: MAX_RESPONSE,
    refused: 'reading legacy defaults', result: 'legacy defaults summary', accepts: (value) => isRemoteLegacyDefaultsDescribeResponse(value, projectId),
  })).summary;
}

export async function previewRemoteLegacyDefaultsImport(
  request: LegacyDefaultsParityTransport,
  machine: string,
  projectId: string,
): Promise<LegacyImportPreview> {
  if (!isSafeRemoteConfigId(projectId)) throw new Error('Invalid remote project');
  return (await parityCall(request, machine, {
    method: 'GET', path: remoteLegacyDefaultsPreviewImportPath(projectId), maxResponseBytes: MAX_RESPONSE,
    refused: 'previewing the legacy defaults import', result: 'legacy defaults import preview', accepts: (value) => isRemoteLegacyDefaultsImportPreviewResponse(value, projectId),
  })).preview;
}

export async function importRemoteLegacyDefaults(
  request: LegacyDefaultsParityTransport,
  machine: string,
  projectId: string,
): Promise<LegacyImportResult> {
  if (!isSafeRemoteConfigId(projectId)) throw new Error('Invalid remote project');
  return (await parityCall(request, machine, {
    method: 'POST', path: remoteLegacyDefaultsImportPath(projectId), body: '{}', timeoutMs: 30_000, maxResponseBytes: MAX_RESPONSE,
    refused: 'importing legacy defaults', result: 'legacy defaults import result', accepts: (value) => isRemoteLegacyDefaultsImportResponse(value, projectId), explain,
  })).result;
}

export async function previewRemoteLegacyDefaultsCopy(
  request: LegacyDefaultsParityTransport,
  machine: string,
  projectId: string,
  agentId: string,
): Promise<LegacyCopyPreview> {
  if (!isSafeRemoteConfigId(projectId)) throw new Error('Invalid remote project');
  if (!isSafeRemoteConfigId(agentId)) throw new Error('Invalid remote agent');
  return (await parityCall(request, machine, {
    method: 'GET', path: remoteLegacyDefaultsPreviewCopyPath(projectId, agentId), maxResponseBytes: MAX_RESPONSE,
    refused: 'previewing the legacy defaults copy', result: 'legacy defaults copy preview', accepts: (value) => isRemoteLegacyDefaultsCopyPreviewResponse(value, projectId, agentId),
  })).preview;
}

export async function copyRemoteLegacyDefaultsIntoAgent(
  request: LegacyDefaultsParityTransport,
  machine: string,
  projectId: string,
  agentId: string,
): Promise<LegacyCopyPreview> {
  if (!isSafeRemoteConfigId(projectId)) throw new Error('Invalid remote project');
  if (!isSafeRemoteConfigId(agentId)) throw new Error('Invalid remote agent');
  return (await parityCall(request, machine, {
    method: 'POST', path: remoteLegacyDefaultsCopyPath(projectId, agentId), body: '{}', timeoutMs: 30_000, maxResponseBytes: MAX_RESPONSE,
    refused: 'copying legacy defaults into the agent', result: 'legacy defaults copy result', accepts: (value) => isRemoteLegacyDefaultsCopyResponse(value, projectId, agentId), explain,
  })).result;
}

export async function previewRemoteLegacyDefaultsCopyNew(
  request: LegacyDefaultsParityTransport,
  machine: string,
  projectId: string,
  name: string,
  orchestrator?: string,
): Promise<LegacyCopyPreview> {
  if (!isSafeRemoteConfigId(projectId)) throw new Error('Invalid remote project');
  if (!isValidLegacyDefaultsNewAgentName(name)) throw new Error('Invalid agent name');
  if (orchestrator !== undefined && !isValidLegacyDefaultsOrchestratorId(orchestrator)) {
    throw new Error('Invalid orchestrator');
  }
  return (await parityCall(request, machine, {
    method: 'GET', path: remoteLegacyDefaultsPreviewCopyNewPath(projectId, name, orchestrator), maxResponseBytes: MAX_RESPONSE,
    refused: 'previewing legacy defaults for a new agent', result: 'new agent legacy defaults copy preview', accepts: (value) => isRemoteLegacyDefaultsNewAgentCopyPreviewResponse(value, projectId),
  })).preview;
}
