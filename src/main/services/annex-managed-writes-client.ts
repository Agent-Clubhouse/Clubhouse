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
import { parseParityJson, readParityRefusal, type ParityRefusal } from './annex-parity-call';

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

async function write<T>(transport: ManagedWritesTransport, fingerprint: string, method: ManagedWritesMethod, urlPath: string, input: unknown,
  label: string, accepts: (value: unknown) => value is T): Promise<T> {
  const response = await transport(fingerprint, method, urlPath, input, { maxResponseBytes: MAX_RESPONSE });
  const tooLarge = response.body.byteLength > MAX_RESPONSE;
  if (response.status !== 200) {
    const { error, message, committed } = tooLarge ? {} as Partial<ParityRefusal> : readParityRefusal(response);
    if (response.status === 409 && committed === true) throw new Error(MANAGED_PARITY_COMMITTED_ERROR);
    if (typeof message === 'string' && message.length > 0 && message.length <= 500) throw new Error(message);
    if (typeof error === 'string' && error.length > 0 && error.length <= 128) throw new Error(`${label} refused (${error})`);
    throw new Error(`${label} failed (${response.status})`);
  }
  if (tooLarge) throw new Error(`${label} response too large`);
  const value = parseParityJson(response.body);
  if (!accepts(value)) throw new Error(`Invalid ${label} response`);
  return value;
}

export async function createRemoteManagedPart(
  transport: ManagedWritesTransport,
  fingerprint: string,
  input: RemoteCreateManagedPartInput,
): Promise<RemoteManagedPartSummary> {
  return (await write(transport, fingerprint, 'POST', MANAGED_PARTS_CREATE_PATH, input, 'create managed part', isRemoteManagedPartSummaryResponse)).part;
}

export async function updateRemoteManagedPart(
  transport: ManagedWritesTransport,
  fingerprint: string,
  partId: string,
  input: RemoteUpdateManagedPartInput,
): Promise<RemoteManagedPartSummary> {
  assertValidPartId(partId, 'partId');
  return (await write(transport, fingerprint, 'PATCH', managedPartUpdatePath(partId), input, 'update managed part', isRemoteManagedPartSummaryResponse)).part;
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
  return (await write(transport, fingerprint, 'POST', managedPartForkPath(partId), input, 'fork managed part', isRemoteManagedPartSummaryResponse)).part;
}

export async function deleteRemoteManagedPart(
  transport: ManagedWritesTransport,
  fingerprint: string,
  partId: string,
  input: RemoteDeleteManagedPartInput,
): Promise<void> {
  assertValidPartId(partId, 'partId');
  await write(transport, fingerprint, 'POST', managedPartDeletePath(partId), input, 'delete managed part', isRemoteManagedDeletedResponse);
}

export async function restoreRemotePartRevision(
  transport: ManagedWritesTransport,
  fingerprint: string,
  partId: string,
  input: RemoteRestorePartRevisionInput,
): Promise<RemoteManagedPartSummary> {
  assertValidPartId(partId, 'partId');
  return (await write(transport, fingerprint, 'POST', managedPartRestoreRevisionPath(partId), input, 'restore part revision', isRemoteManagedPartSummaryResponse)).part;
}

export async function deleteRemoteManagedTemplate(
  transport: ManagedWritesTransport,
  fingerprint: string,
  templateId: string,
): Promise<void> {
  assertValidPartId(templateId, 'templateId');
  await write(transport, fingerprint, 'DELETE', managedTemplateDeletePath(templateId), undefined, 'delete managed template', isRemoteManagedDeletedResponse);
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
  return (await write(transport, fingerprint, 'POST', managedTemplateFromAgentPath(projectId, agentId), input, 'template from agent', isRemoteManagedTemplateResponse)).template;
}

export async function createRemoteManagedAgent(
  transport: ManagedWritesTransport,
  fingerprint: string,
  projectId: string,
  input: RemoteCreateManagedAgentInput,
): Promise<RemoteCreatedManagedAgent> {
  assertValidParityId(projectId, 'projectId');
  return (await write(transport, fingerprint, 'POST', managedCreateAgentPath(projectId), input, 'create managed agent', isRemoteManagedCreatedAgentResponse)).agent;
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
  return (await write(transport, fingerprint, 'POST', managedConvertAgentPath(projectId, agentId), input, 'convert agent to managed', isRemoteManagedSetupResponse)).setup;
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
  await write(transport, fingerprint, 'POST', managedUnmanageAgentPath(projectId, agentId), input, 'unmanage agent', isRemoteManagedUnmanagedResponse);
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
  await write(transport, fingerprint, 'POST', managedApplySettingsPath(projectId, agentId), input, 'apply managed settings', isRemoteManagedSettingsAppliedResponse);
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
  return (await write(transport, fingerprint, 'PATCH', managedClubhouseFeaturesPath(projectId, agentId), input, 'set clubhouse features', isRemoteManagedClubhouseFeaturesResponse)).on;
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
  return (await write(transport, fingerprint, 'POST', managedRemovePersonaCopiesPath(projectId, agentId), input, 'remove persona copies', isRemoteManagedPersonaCopiesRemovalResponse)).removal;
}

export async function reviewRemoteProjectPart(
  transport: ManagedWritesTransport,
  fingerprint: string,
  projectId: string,
  input: RemoteReviewProjectPartInput,
): Promise<ProjectPartReview> {
  assertValidParityId(projectId, 'projectId');
  return (await write(transport, fingerprint, 'POST', managedReviewProjectPartPath(projectId), input, 'review project part', isRemoteProjectPartReviewResponse)).review;
}

export async function addRemoteProjectPart(
  transport: ManagedWritesTransport,
  fingerprint: string,
  projectId: string,
  input: RemoteAddProjectPartInput,
): Promise<RemoteManagedPartSummary> {
  assertValidParityId(projectId, 'projectId');
  return (await write(transport, fingerprint, 'POST', managedAddProjectPartPath(projectId), input, 'add project part', isRemoteManagedPartSummaryResponse)).part;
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
  return (await write(transport, fingerprint, 'POST', managedUpdateProjectPartPath(projectId, partId), input, 'update project part', isRemoteManagedPartSummaryResponse)).part;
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
  await write(transport, fingerprint, 'POST', managedKeepProjectPartPath(projectId, partId), input, 'keep project part', isRemoteManagedKeptResponse);
}

export async function reviewRemoteProjectTemplate(
  transport: ManagedWritesTransport,
  fingerprint: string,
  projectId: string,
  input: RemoteReviewProjectTemplateInput,
): Promise<RemoteProjectTemplateReview> {
  assertValidParityId(projectId, 'projectId');
  return (await write(transport, fingerprint, 'POST', managedReviewProjectTemplatePath(projectId), input, 'review project template', isRemoteProjectTemplateReviewResponse)).review;
}

export async function addRemoteProjectTemplate(
  transport: ManagedWritesTransport,
  fingerprint: string,
  projectId: string,
  input: RemoteAddProjectTemplateInput,
): Promise<ManagedTemplate> {
  assertValidParityId(projectId, 'projectId');
  return (await write(transport, fingerprint, 'POST', managedAddProjectTemplatePath(projectId), input, 'add project template', isRemoteManagedTemplateResponse)).template;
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
  return write(transport, fingerprint, 'POST', managedUpdateProjectTemplatePath(projectId, templateId), input, 'update project template', isRemoteUpdateProjectTemplateResponse);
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
  await write(transport, fingerprint, 'POST', managedKeepProjectTemplatePath(projectId, templateId), input, 'keep project template', isRemoteManagedKeptResponse);
}
