/**
 * Host side of remote legacy-defaults parity routes (#4667):
 * - GET  /api/v1/projects/:id/legacy-defaults
 * - GET  /api/v1/projects/:id/legacy-defaults/import-preview
 * - POST /api/v1/projects/:id/legacy-defaults/import
 * - GET  /api/v1/projects/:id/agents/:agentId/legacy-defaults/copy-preview
 * - POST /api/v1/projects/:id/agents/:agentId/legacy-defaults/copy
 * - GET  /api/v1/projects/:id/legacy-defaults/new-agent-copy-preview
 *
 * Delegates to the exact same host functions as local IPC handlers in
 * src/main/ipc/legacy-defaults-handlers.ts while enforcing strict input
 * validation, agent transition locking, authorization re-checks, and secret
 * redaction. Saved legacy values are never modified or deleted.
 */
import { isDisposedAgent } from '../../shared/agent-helpers';
import type {
  LegacyCopyPreview,
  LegacyDefaultsSummary,
  LegacyImportPreview,
  LegacyImportResult,
} from '../../shared/legacy-defaults-types';
import {
  isSafeRemoteConfigId,
  isValidLegacyDefaultsNewAgentName,
  isValidLegacyDefaultsOrchestratorId,
} from '../../shared/remote-legacy-defaults';
import type { DurableAgentConfig } from '../../shared/types';
import { getAllProviders } from '../orchestrators';
import { redactSecretValues } from '../telemetry/diag-redaction';
import { redactMcpServerValueJson } from './annex-agent-config-parity';
import { answerWith, refuse, whileAuthorized } from './annex-parity-access';
import { invalidId } from './annex-parity-input';
import type { ParityReply } from './annex-parity-routes';
import { getDurableConfig } from './agent-config';
import { AgentTransitionError, withAgentTransition } from './agent-transition';
import {
  copyIntoAgent,
  describeLegacyDefaults,
  importAsParts,
  previewCopyIntoAgent,
  previewCopyIntoNewAgent,
  previewImportAsParts,
} from './legacy-defaults';

export type LegacyDefaultsReply = ParityReply;

export interface LegacyDefaultsProjectRef {
  id: string;
  path: string;
}

export interface AnnexLegacyDefaultsHostDeps {
  describeLegacyDefaults: (projectPath: string) => Promise<LegacyDefaultsSummary>;
  previewImportAsParts: (projectPath: string) => Promise<LegacyImportPreview>;
  importAsParts: (projectPath: string) => Promise<LegacyImportResult>;
  previewCopyIntoAgent: (projectPath: string, agentId: string) => Promise<LegacyCopyPreview>;
  copyIntoAgent: (projectPath: string, agentId: string) => Promise<LegacyCopyPreview>;
  previewCopyIntoNewAgent: (projectPath: string, name: string, orchestrator?: string) => Promise<LegacyCopyPreview>;
  getDurableConfig: (projectPath: string, agentId: string) => Promise<DurableAgentConfig | null>;
  withAgentTransition: <T>(agentId: string, fn: () => Promise<T>) => Promise<T>;
  getRegisteredProviderIds: () => ReadonlySet<string>;
}

const getDefaultDeps = (): AnnexLegacyDefaultsHostDeps => ({
  describeLegacyDefaults,
  previewImportAsParts,
  importAsParts,
  previewCopyIntoAgent,
  copyIntoAgent,
  previewCopyIntoNewAgent,
  getDurableConfig,
  withAgentTransition,
  getRegisteredProviderIds: () => new Set(getAllProviders().map((p) => p.id)),
});

function sanitizeLegacyDefaultsSummaryForRemote(summary: LegacyDefaultsSummary): LegacyDefaultsSummary {
  return {
    hasValues: summary.hasValues,
    instructions: redactSecretValues(summary.instructions),
    pluginInstructions: summary.pluginInstructions.map((item) => ({
      pluginId: item.pluginId,
      label: redactSecretValues(item.label),
    })),
    permissions: {
      allow: summary.permissions.allow.map((rule) => redactSecretValues(rule)),
      deny: summary.permissions.deny.map((rule) => redactSecretValues(rule)),
    },
    mcpServers: summary.mcpServers.map((s) => ({
      key: s.key,
      ...(s.pluginId !== undefined && { pluginId: s.pluginId }),
    })),
    mcpJsonValid: summary.mcpJsonValid,
    mcpJson: summary.mcpJson ? redactMcpServerValueJson(summary.mcpJson) : '',
    commands: {
      ...(summary.commands.buildCommand !== undefined && { buildCommand: redactSecretValues(summary.commands.buildCommand) }),
      ...(summary.commands.testCommand !== undefined && { testCommand: redactSecretValues(summary.commands.testCommand) }),
      ...(summary.commands.lintCommand !== undefined && { lintCommand: redactSecretValues(summary.commands.lintCommand) }),
    },
    inheritingMcp: summary.inheritingMcp.map((a) => ({ id: a.id, name: a.name })),
    pluginsWithParts: [...summary.pluginsWithParts],
    plainAgents: summary.plainAgents.map((a) => ({ id: a.id, name: a.name, cli: a.cli })),
  };
}

function sanitizeLegacyImportPreviewForRemote(preview: LegacyImportPreview): LegacyImportPreview {
  return {
    parts: preview.parts.map((part) => ({
      kind: part.kind,
      name: redactSecretValues(part.name),
      status: part.status,
      ...(part.pluginId !== undefined && { pluginId: part.pluginId }),
    })),
    notes: preview.notes.map((n) => redactSecretValues(n)),
  };
}

function sanitizeLegacyImportResultForRemote(result: LegacyImportResult): LegacyImportResult {
  return {
    created: result.created.map((p) => ({ id: p.id, kind: p.kind, name: redactSecretValues(p.name) })),
    ...(result.pluginParts !== undefined && { pluginParts: result.pluginParts.map((n) => redactSecretValues(n)) }),
    existing: result.existing.map((p) => ({ id: p.id, kind: p.kind, name: redactSecretValues(p.name) })),
    notes: result.notes.map((n) => redactSecretValues(n)),
  };
}

function sanitizeLegacyCopyPreviewForRemote(preview: LegacyCopyPreview): LegacyCopyPreview {
  return {
    agentName: preview.agentName,
    cli: preview.cli,
    changes: preview.changes.map((c) => ({
      item: c.item,
      target: c.target,
      action: c.action,
      detail: redactSecretValues(c.detail),
    })),
    blocked: preview.blocked === null ? null : redactSecretValues(preview.blocked),
  };
}

const COMMITTED_CHANGED: ParityReply = { status: 409, body: { error: 'legacy_defaults_committed_connection_changed', committed: true } };

/** An agent that has its own files, or the answer why nothing can be copied into it. */
function plainAgent(agent: DurableAgentConfig | null): DurableAgentConfig {
  if (!agent) return answerWith(refuse(404, 'agent_not_found'));
  return agent.managed || isDisposedAgent(agent) ? answerWith(refuse(409, 'agent_not_plain')) : agent;
}

const safeId = (agentId: string): string => (isSafeRemoteConfigId(agentId) ? agentId : invalidId());

type Authorized = () => boolean;

export function createAnnexLegacyDefaultsHost(deps: AnnexLegacyDefaultsHostDeps = getDefaultDeps()) {
  function registeredCli(id: unknown): string {
    if (!isValidLegacyDefaultsOrchestratorId(id)) return answerWith(refuse(400, 'invalid_orchestrator'));
    return deps.getRegisteredProviderIds().has(id) ? id : answerWith(refuse(400, 'unknown_orchestrator'));
  }
  return {
    describeForRemote: ({ id: projectId, path }: LegacyDefaultsProjectRef, authorized: Authorized) => whileAuthorized(authorized, async ({ step }) => {
      const summary = await step(() => deps.describeLegacyDefaults(path));
      return { status: 200, body: { projectId, summary: sanitizeLegacyDefaultsSummaryForRemote(summary) } };
    }),
    previewImportForRemote: ({ id: projectId, path }: LegacyDefaultsProjectRef, authorized: Authorized) => whileAuthorized(authorized, async ({ step }) => {
      const preview = await step(() => deps.previewImportAsParts(path));
      return { status: 200, body: { projectId, preview: sanitizeLegacyImportPreviewForRemote(preview) } };
    }),
    importForRemote: ({ id: projectId, path }: LegacyDefaultsProjectRef, authorized: Authorized) => whileAuthorized(authorized, async ({ step }) => {
      const result = await step(() => deps.importAsParts(path), undefined, (succeeded) => (succeeded ? COMMITTED_CHANGED : undefined));
      return { status: 200, body: { projectId, result: sanitizeLegacyImportResultForRemote(result) } };
    }),
    previewCopyForRemote: ({ id: projectId, path }: LegacyDefaultsProjectRef, agentId: string, authorized: Authorized) => whileAuthorized(authorized, async ({ step }) => {
      safeId(agentId);
      plainAgent(await step(() => deps.getDurableConfig(path, agentId)));
      const preview = await step(() => deps.previewCopyIntoAgent(path, agentId));
      return { status: 200, body: { projectId, agentId, preview: sanitizeLegacyCopyPreviewForRemote(preview) } };
    }),
    copyForRemote: ({ id: projectId, path }: LegacyDefaultsProjectRef, agentId: string, authorized: Authorized) => whileAuthorized(authorized, async ({ step, check }) => {
      safeId(agentId);
      let copied = false;
      const result = await step(() => deps.withAgentTransition(agentId, async () => {
        check();
        const agent = plainAgent(await step(() => deps.getDurableConfig(path, agentId)));
        if (agent.creation || !agent.worktreePath) answerWith(refuse(409, 'agent_copy_blocked'));
        const done = await deps.copyIntoAgent(path, agentId);
        copied = true;
        return done;
      }), (error) => (error instanceof AgentTransitionError ? refuse(409, error.code) : undefined), () => (copied ? COMMITTED_CHANGED : undefined));
      return { status: 200, body: { projectId, agentId, result: sanitizeLegacyCopyPreviewForRemote(result) } };
    }),
    previewCopyNewForRemote: ({ id: projectId, path }: LegacyDefaultsProjectRef, name: unknown, orchestrator: unknown, authorized: Authorized) => whileAuthorized(authorized, async ({ step }) => {
      if (!isValidLegacyDefaultsNewAgentName(name)) return refuse(400, 'invalid_name');
      const cli = orchestrator === undefined ? [] as const : [registeredCli(orchestrator)] as const;
      const preview = await step(() => deps.previewCopyIntoNewAgent(path, name, ...cli));
      return { status: 200, body: { projectId, preview: sanitizeLegacyCopyPreviewForRemote(preview) } };
    }),
  };
}

export const createDefaultAnnexLegacyDefaultsHost = () => createAnnexLegacyDefaultsHost();
