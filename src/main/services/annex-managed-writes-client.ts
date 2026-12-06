/**
 * Client wrappers for managed-library and template write remote parity (#4662).
 *
 * Uses strict request validation, bounded JSON parsing, response shape
 * verification, and surfaces post-commit 409 revocation errors explicitly.
 */
import type { ManagedAgentSetup, ManagedPersonaCopiesRemoval, ManagedTemplate, ProjectPartReview } from '../../shared/managed-agents-types';
import { isValidParityId } from '../../shared/remote-agent-parity';
import { isValidManagedPartId, type RemoteManagedPartSummary } from '../../shared/remote-managed-reads';
import {
  isRemoteManagedClubhouseFeaturesResponse,
  isRemoteManagedCreatedAgentResponse,
  isRemoteManagedDeletedResponse,
  isRemoteManagedKeptResponse,
  isRemoteManagedPartSummaryResponse,
  isRemoteManagedPersonaCopiesRemovalResponse,
  isRemoteManagedSettingsAppliedResponse,
  isRemoteManagedSetupResponse,
  isRemoteManagedTemplateResponse,
  isRemoteManagedUnmanagedResponse,
  isRemoteProjectPartReviewResponse,
  isRemoteProjectTemplateReviewResponse,
  isRemoteUpdateProjectTemplateResponse,
  MANAGED_PARTS_CREATE_PATH,
  MANAGED_WRITES_LIMITS,
  managedAddProjectPartPath,
  managedAddProjectTemplatePath,
  managedApplySettingsPath,
  managedClubhouseFeaturesPath,
  managedConvertAgentPath,
  managedCreateAgentPath,
  managedKeepProjectPartPath,
  managedKeepProjectTemplatePath,
  managedPartDeletePath,
  managedPartForkPath,
  managedPartRestoreRevisionPath,
  managedPartUpdatePath,
  managedRemovePersonaCopiesPath,
  managedReviewProjectPartPath,
  managedReviewProjectTemplatePath,
  managedTemplateDeletePath,
  managedTemplateFromAgentPath,
  managedUnmanageAgentPath,
  managedUpdateProjectPartPath,
  managedUpdateProjectTemplatePath,
  type RemoteAddProjectPartInput,
  type RemoteAddProjectTemplateInput,
  type RemoteApplyManagedSettingsInput,
  type RemoteConvertManagedAgentInput,
  type RemoteCreateManagedAgentInput,
  type RemoteCreateManagedPartInput,
  type RemoteCreatedManagedAgent,
  type RemoteDeleteManagedPartInput,
  type RemoteForkManagedPartInput,
  type RemoteKeepProjectPartInput,
  type RemoteKeepProjectTemplateInput,
  type RemoteProjectTemplateReview,
  type RemoteRemovePersonaCopiesInput,
  type RemoteRestorePartRevisionInput,
  type RemoteReviewProjectPartInput,
  type RemoteReviewProjectTemplateInput,
  type RemoteSetClubhouseFeaturesInput,
  type RemoteTemplateFromAgentInput,
  type RemoteUnmanageAgentInput,
  type RemoteUpdateManagedPartInput,
  type RemoteUpdateProjectPartInput,
  type RemoteUpdateProjectTemplateInput,
  type RemoteUpdateProjectTemplateResponse,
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

export async function createRemoteManagedAgent(
  transport: ManagedWritesTransport,
  fingerprint: string,
  projectId: string,
  input: RemoteCreateManagedAgentInput,
): Promise<RemoteCreatedManagedAgent> {
  assertValidParityId(projectId, 'projectId');
  const response = await transport(fingerprint, 'POST', managedCreateAgentPath(projectId), input, { maxResponseBytes: MAX_RESPONSE });
  if (response.status !== 200) throwWriteRefusal(response, 'create managed agent');
  const parsed = parseJson(response.body, 'create managed agent');
  if (!isRemoteManagedCreatedAgentResponse(parsed)) throw new Error('Invalid create managed agent response');
  return parsed.agent;
}

export async function convertRemoteAgentToManaged(
  transport: ManagedWritesTransport,
  fingerprint: string,
  projectId: string,
  agentId: string,
  input: RemoteConvertManagedAgentInput,
): Promise<ManagedAgentSetup> {
  assertValidParityId(projectId, 'projectId');
  assertValidParityId(agentId, 'agentId');
  const response = await transport(fingerprint, 'POST', managedConvertAgentPath(projectId, agentId), input, { maxResponseBytes: MAX_RESPONSE });
  if (response.status !== 200) throwWriteRefusal(response, 'convert agent to managed');
  const parsed = parseJson(response.body, 'convert agent to managed');
  if (!isRemoteManagedSetupResponse(parsed)) throw new Error('Invalid convert agent response');
  return parsed.setup;
}

export async function unmanageRemoteAgent(
  transport: ManagedWritesTransport,
  fingerprint: string,
  projectId: string,
  agentId: string,
  input: RemoteUnmanageAgentInput,
): Promise<void> {
  assertValidParityId(projectId, 'projectId');
  assertValidParityId(agentId, 'agentId');
  const response = await transport(fingerprint, 'POST', managedUnmanageAgentPath(projectId, agentId), input, { maxResponseBytes: MAX_RESPONSE });
  if (response.status !== 200) throwWriteRefusal(response, 'unmanage agent');
  const parsed = parseJson(response.body, 'unmanage agent');
  if (!isRemoteManagedUnmanagedResponse(parsed)) throw new Error('Invalid unmanage agent response');
}

export async function applyRemoteManagedSettings(
  transport: ManagedWritesTransport,
  fingerprint: string,
  projectId: string,
  agentId: string,
  input: RemoteApplyManagedSettingsInput,
): Promise<void> {
  assertValidParityId(projectId, 'projectId');
  assertValidParityId(agentId, 'agentId');
  const response = await transport(fingerprint, 'POST', managedApplySettingsPath(projectId, agentId), input, { maxResponseBytes: MAX_RESPONSE });
  if (response.status !== 200) throwWriteRefusal(response, 'apply managed settings');
  const parsed = parseJson(response.body, 'apply managed settings');
  if (!isRemoteManagedSettingsAppliedResponse(parsed)) throw new Error('Invalid apply managed settings response');
}

export async function setRemoteClubhouseFeatures(
  transport: ManagedWritesTransport,
  fingerprint: string,
  projectId: string,
  agentId: string,
  input: RemoteSetClubhouseFeaturesInput,
): Promise<boolean> {
  assertValidParityId(projectId, 'projectId');
  assertValidParityId(agentId, 'agentId');
  const response = await transport(fingerprint, 'PATCH', managedClubhouseFeaturesPath(projectId, agentId), input, { maxResponseBytes: MAX_RESPONSE });
  if (response.status !== 200) throwWriteRefusal(response, 'set clubhouse features');
  const parsed = parseJson(response.body, 'set clubhouse features');
  if (!isRemoteManagedClubhouseFeaturesResponse(parsed)) throw new Error('Invalid set clubhouse features response');
  return parsed.on;
}

export async function removeRemotePersonaCopies(
  transport: ManagedWritesTransport,
  fingerprint: string,
  projectId: string,
  agentId: string,
  input: RemoteRemovePersonaCopiesInput,
): Promise<ManagedPersonaCopiesRemoval> {
  assertValidParityId(projectId, 'projectId');
  assertValidParityId(agentId, 'agentId');
  assertValidPartId(input.id, 'partId');
  const response = await transport(fingerprint, 'POST', managedRemovePersonaCopiesPath(projectId, agentId), input, { maxResponseBytes: MAX_RESPONSE });
  if (response.status !== 200) throwWriteRefusal(response, 'remove persona copies');
  const parsed = parseJson(response.body, 'remove persona copies');
  if (!isRemoteManagedPersonaCopiesRemovalResponse(parsed)) throw new Error('Invalid remove persona copies response');
  return parsed.removal;
}

export async function reviewRemoteProjectPart(
  transport: ManagedWritesTransport,
  fingerprint: string,
  projectId: string,
  input: RemoteReviewProjectPartInput,
): Promise<ProjectPartReview> {
  assertValidParityId(projectId, 'projectId');
  const response = await transport(fingerprint, 'POST', managedReviewProjectPartPath(projectId), input, { maxResponseBytes: MAX_RESPONSE });
  if (response.status !== 200) throwWriteRefusal(response, 'review project part');
  const parsed = parseJson(response.body, 'review project part');
  if (!isRemoteProjectPartReviewResponse(parsed)) throw new Error('Invalid review project part response');
  return parsed.review;
}

export async function addRemoteProjectPart(
  transport: ManagedWritesTransport,
  fingerprint: string,
  projectId: string,
  input: RemoteAddProjectPartInput,
): Promise<RemoteManagedPartSummary> {
  assertValidParityId(projectId, 'projectId');
  const response = await transport(fingerprint, 'POST', managedAddProjectPartPath(projectId), input, { maxResponseBytes: MAX_RESPONSE });
  if (response.status !== 200) throwWriteRefusal(response, 'add project part');
  const parsed = parseJson(response.body, 'add project part');
  if (!isRemoteManagedPartSummaryResponse(parsed)) throw new Error('Invalid add project part response');
  return parsed.part;
}

export async function updateRemoteProjectPart(
  transport: ManagedWritesTransport,
  fingerprint: string,
  projectId: string,
  partId: string,
  input: RemoteUpdateProjectPartInput,
): Promise<RemoteManagedPartSummary> {
  assertValidParityId(projectId, 'projectId');
  assertValidPartId(partId, 'partId');
  const response = await transport(fingerprint, 'POST', managedUpdateProjectPartPath(projectId, partId), input, { maxResponseBytes: MAX_RESPONSE });
  if (response.status !== 200) throwWriteRefusal(response, 'update project part');
  const parsed = parseJson(response.body, 'update project part');
  if (!isRemoteManagedPartSummaryResponse(parsed)) throw new Error('Invalid update project part response');
  return parsed.part;
}

export async function keepRemoteProjectPart(
  transport: ManagedWritesTransport,
  fingerprint: string,
  projectId: string,
  partId: string,
  input: RemoteKeepProjectPartInput,
): Promise<void> {
  assertValidParityId(projectId, 'projectId');
  assertValidPartId(partId, 'partId');
  const response = await transport(fingerprint, 'POST', managedKeepProjectPartPath(projectId, partId), input, { maxResponseBytes: MAX_RESPONSE });
  if (response.status !== 200) throwWriteRefusal(response, 'keep project part');
  const parsed = parseJson(response.body, 'keep project part');
  if (!isRemoteManagedKeptResponse(parsed)) throw new Error('Invalid keep project part response');
}

export async function reviewRemoteProjectTemplate(
  transport: ManagedWritesTransport,
  fingerprint: string,
  projectId: string,
  input: RemoteReviewProjectTemplateInput,
): Promise<RemoteProjectTemplateReview> {
  assertValidParityId(projectId, 'projectId');
  const response = await transport(fingerprint, 'POST', managedReviewProjectTemplatePath(projectId), input, { maxResponseBytes: MAX_RESPONSE });
  if (response.status !== 200) throwWriteRefusal(response, 'review project template');
  const parsed = parseJson(response.body, 'review project template');
  if (!isRemoteProjectTemplateReviewResponse(parsed)) throw new Error('Invalid review project template response');
  return parsed.review;
}

export async function addRemoteProjectTemplate(
  transport: ManagedWritesTransport,
  fingerprint: string,
  projectId: string,
  input: RemoteAddProjectTemplateInput,
): Promise<ManagedTemplate> {
  assertValidParityId(projectId, 'projectId');
  const response = await transport(fingerprint, 'POST', managedAddProjectTemplatePath(projectId), input, { maxResponseBytes: MAX_RESPONSE });
  if (response.status !== 200) throwWriteRefusal(response, 'add project template');
  const parsed = parseJson(response.body, 'add project template');
  if (!isRemoteManagedTemplateResponse(parsed)) throw new Error('Invalid add project template response');
  return parsed.template;
}

export async function updateRemoteProjectTemplate(
  transport: ManagedWritesTransport,
  fingerprint: string,
  projectId: string,
  templateId: string,
  input: RemoteUpdateProjectTemplateInput,
): Promise<RemoteUpdateProjectTemplateResponse> {
  assertValidParityId(projectId, 'projectId');
  assertValidPartId(templateId, 'templateId');
  const response = await transport(fingerprint, 'POST', managedUpdateProjectTemplatePath(projectId, templateId), input, { maxResponseBytes: MAX_RESPONSE });
  if (response.status !== 200) throwWriteRefusal(response, 'update project template');
  const parsed = parseJson(response.body, 'update project template');
  if (!isRemoteUpdateProjectTemplateResponse(parsed)) throw new Error('Invalid update project template response');
  return parsed;
}

export async function keepRemoteProjectTemplate(
  transport: ManagedWritesTransport,
  fingerprint: string,
  projectId: string,
  templateId: string,
  input: RemoteKeepProjectTemplateInput,
): Promise<void> {
  assertValidParityId(projectId, 'projectId');
  assertValidPartId(templateId, 'templateId');
  const response = await transport(fingerprint, 'POST', managedKeepProjectTemplatePath(projectId, templateId), input, { maxResponseBytes: MAX_RESPONSE });
  if (response.status !== 200) throwWriteRefusal(response, 'keep project template');
  const parsed = parseJson(response.body, 'keep project template');
  if (!isRemoteManagedKeptResponse(parsed)) throw new Error('Invalid keep project template response');
}
