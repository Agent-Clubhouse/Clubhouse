/**
 * Client wrappers for managed-library and template write remote parity (#4662).
 *
 * Uses strict request validation, bounded JSON parsing, response shape
 * verification, and surfaces post-commit 409 revocation errors explicitly.
 */
import type { ManagedTemplate } from '../../shared/managed-agents-types';
import { isValidParityId } from '../../shared/remote-agent-parity';
import { isValidManagedPartId, type RemoteManagedPartSummary } from '../../shared/remote-managed-reads';
import {
  isRemoteManagedDeletedResponse,
  isRemoteManagedPartSummaryResponse,
  isRemoteManagedTemplateResponse,
  MANAGED_PARTS_CREATE_PATH,
  MANAGED_WRITES_LIMITS,
  managedPartDeletePath,
  managedPartForkPath,
  managedPartRestoreRevisionPath,
  managedPartUpdatePath,
  managedTemplateDeletePath,
  managedTemplateFromAgentPath,
  type RemoteCreateManagedPartInput,
  type RemoteDeleteManagedPartInput,
  type RemoteForkManagedPartInput,
  type RemoteRestorePartRevisionInput,
  type RemoteTemplateFromAgentInput,
  type RemoteUpdateManagedPartInput,
} from '../../shared/remote-managed-writes';
import { MANAGED_PARITY_COMMITTED_ERROR } from './annex-managed-writes';

export type ManagedWritesMethod = 'POST' | 'PATCH' | 'DELETE';

export type ManagedWritesTransport = (
  fingerprint: string,
  method: ManagedWritesMethod,
  urlPath: string,
  body?: unknown,
  options?: { maxResponseBytes?: number },
) => Promise<{ status: number; body: Buffer }>;

const MAX_RESPONSE = MANAGED_WRITES_LIMITS.maxResponseBytes;

function assertValidPartId(partId: string, label: string): void {
  if (!isValidManagedPartId(partId)) throw new Error(`Invalid ${label}`);
}

function assertValidParityId(id: string, label: string): void {
  if (!isValidParityId(id)) throw new Error(`Invalid ${label}`);
}

function parseJson(body: Buffer, label: string): unknown {
  if (body.byteLength > MAX_RESPONSE) throw new Error(`${label} response too large`);
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    // telemetry-exempt: malformed remote JSON surfaces a bounded client error.
    throw new Error(`Invalid ${label} response`);
  }
}

function throwWriteRefusal(response: { status: number; body: Buffer }, label: string): never {
  if (response.body.byteLength > 0 && response.body.byteLength <= MAX_RESPONSE) {
    let parsed: { error?: unknown; message?: unknown; committed?: unknown } | null = null;
    try {
      const raw: unknown = JSON.parse(response.body.toString('utf8'));
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        parsed = raw as { error?: unknown; message?: unknown; committed?: unknown };
      }
    } catch {
      // telemetry-exempt: non-JSON refusal body falls back to generic status error.
    }
    if (response.status === 409 && parsed?.committed === true) {
      throw new Error(MANAGED_PARITY_COMMITTED_ERROR);
    }
    if (typeof parsed?.message === 'string' && parsed.message.length > 0 && parsed.message.length <= 500) {
      throw new Error(parsed.message);
    }
    if (typeof parsed?.error === 'string' && parsed.error.length > 0 && parsed.error.length <= 128) {
      throw new Error(`${label} refused (${parsed.error})`);
    }
  }
  throw new Error(`${label} failed (${response.status})`);
}

export async function createRemoteManagedPart(
  transport: ManagedWritesTransport,
  fingerprint: string,
  input: RemoteCreateManagedPartInput,
): Promise<RemoteManagedPartSummary> {
  const response = await transport(fingerprint, 'POST', MANAGED_PARTS_CREATE_PATH, input, { maxResponseBytes: MAX_RESPONSE });
  if (response.status !== 200) throwWriteRefusal(response, 'create managed part');
  const parsed = parseJson(response.body, 'create managed part');
  if (!isRemoteManagedPartSummaryResponse(parsed)) throw new Error('Invalid create managed part response');
  return parsed.part;
}

export async function updateRemoteManagedPart(
  transport: ManagedWritesTransport,
  fingerprint: string,
  partId: string,
  input: RemoteUpdateManagedPartInput,
): Promise<RemoteManagedPartSummary> {
  assertValidPartId(partId, 'partId');
  const response = await transport(fingerprint, 'PATCH', managedPartUpdatePath(partId), input, { maxResponseBytes: MAX_RESPONSE });
  if (response.status !== 200) throwWriteRefusal(response, 'update managed part');
  const parsed = parseJson(response.body, 'update managed part');
  if (!isRemoteManagedPartSummaryResponse(parsed)) throw new Error('Invalid update managed part response');
  return parsed.part;
}

export async function forkRemoteManagedPart(
  transport: ManagedWritesTransport,
  fingerprint: string,
  partId: string,
  input: RemoteForkManagedPartInput = {},
): Promise<RemoteManagedPartSummary> {
  assertValidPartId(partId, 'partId');
  if (input.agent) {
    assertValidParityId(input.agent.projectId, 'projectId');
    assertValidParityId(input.agent.agentId, 'agentId');
  }
  const response = await transport(fingerprint, 'POST', managedPartForkPath(partId), input, { maxResponseBytes: MAX_RESPONSE });
  if (response.status !== 200) throwWriteRefusal(response, 'fork managed part');
  const parsed = parseJson(response.body, 'fork managed part');
  if (!isRemoteManagedPartSummaryResponse(parsed)) throw new Error('Invalid fork managed part response');
  return parsed.part;
}

export async function deleteRemoteManagedPart(
  transport: ManagedWritesTransport,
  fingerprint: string,
  partId: string,
  input: RemoteDeleteManagedPartInput,
): Promise<void> {
  assertValidPartId(partId, 'partId');
  const response = await transport(fingerprint, 'POST', managedPartDeletePath(partId), input, { maxResponseBytes: MAX_RESPONSE });
  if (response.status !== 200) throwWriteRefusal(response, 'delete managed part');
  const parsed = parseJson(response.body, 'delete managed part');
  if (!isRemoteManagedDeletedResponse(parsed)) throw new Error('Invalid delete managed part response');
}

export async function restoreRemotePartRevision(
  transport: ManagedWritesTransport,
  fingerprint: string,
  partId: string,
  input: RemoteRestorePartRevisionInput,
): Promise<RemoteManagedPartSummary> {
  assertValidPartId(partId, 'partId');
  const response = await transport(fingerprint, 'POST', managedPartRestoreRevisionPath(partId), input, { maxResponseBytes: MAX_RESPONSE });
  if (response.status !== 200) throwWriteRefusal(response, 'restore part revision');
  const parsed = parseJson(response.body, 'restore part revision');
  if (!isRemoteManagedPartSummaryResponse(parsed)) throw new Error('Invalid restore part revision response');
  return parsed.part;
}

export async function deleteRemoteManagedTemplate(
  transport: ManagedWritesTransport,
  fingerprint: string,
  templateId: string,
): Promise<void> {
  assertValidPartId(templateId, 'templateId');
  const response = await transport(fingerprint, 'DELETE', managedTemplateDeletePath(templateId), undefined, { maxResponseBytes: MAX_RESPONSE });
  if (response.status !== 200) throwWriteRefusal(response, 'delete managed template');
  const parsed = parseJson(response.body, 'delete managed template');
  if (!isRemoteManagedDeletedResponse(parsed)) throw new Error('Invalid delete managed template response');
}

export async function createRemoteTemplateFromAgent(
  transport: ManagedWritesTransport,
  fingerprint: string,
  projectId: string,
  agentId: string,
  input: RemoteTemplateFromAgentInput,
): Promise<ManagedTemplate> {
  assertValidParityId(projectId, 'projectId');
  assertValidParityId(agentId, 'agentId');
  const response = await transport(fingerprint, 'POST', managedTemplateFromAgentPath(projectId, agentId), input, { maxResponseBytes: MAX_RESPONSE });
  if (response.status !== 200) throwWriteRefusal(response, 'template from agent');
  const parsed = parseJson(response.body, 'template from agent');
  if (!isRemoteManagedTemplateResponse(parsed)) throw new Error('Invalid template from agent response');
  return parsed.template;
}
