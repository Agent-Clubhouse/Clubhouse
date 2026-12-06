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
  type RemoteLegacyDefaultsCopyPreviewResponse,
  type RemoteLegacyDefaultsCopyResponse,
  type RemoteLegacyDefaultsDescribeResponse,
  type RemoteLegacyDefaultsImportPreviewResponse,
  type RemoteLegacyDefaultsImportResponse,
  type RemoteLegacyDefaultsNewAgentCopyPreviewResponse,
} from '../../shared/remote-legacy-defaults';
import type { DurableAgentConfig } from '../../shared/types';
import { getAllProviders } from '../orchestrators';
import { redactSecretValues } from '../telemetry/diag-redaction';
import { redactMcpServerValueJson } from './annex-agent-config-parity';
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

export interface LegacyDefaultsReply {
  status: number;
  body: unknown;
}

export class LegacyDefaultsParityError extends Error {
  constructor(readonly code: string, readonly statusCode: number) {
    super(code);
  }
}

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

function getDefaultDeps(): AnnexLegacyDefaultsHostDeps {
  return {
    describeLegacyDefaults: (projectPath) => describeLegacyDefaults(projectPath),
    previewImportAsParts: (projectPath) => previewImportAsParts(projectPath),
    importAsParts: (projectPath) => importAsParts(projectPath),
    previewCopyIntoAgent: (projectPath, agentId) => previewCopyIntoAgent(projectPath, agentId),
    copyIntoAgent: (projectPath, agentId) => copyIntoAgent(projectPath, agentId),
    previewCopyIntoNewAgent: (projectPath, name, orchestrator) => (
      orchestrator === undefined
        ? previewCopyIntoNewAgent(projectPath, name)
        : previewCopyIntoNewAgent(projectPath, name, orchestrator)
    ),
    getDurableConfig: (projectPath, agentId) => getDurableConfig(projectPath, agentId),
    withAgentTransition: (agentId, fn) => withAgentTransition(agentId, fn),
    getRegisteredProviderIds: () => new Set(getAllProviders().map((p) => p.id)),
  };
}

export function sanitizeLegacyDefaultsSummaryForRemote(summary: LegacyDefaultsSummary): LegacyDefaultsSummary {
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

export function sanitizeLegacyImportPreviewForRemote(preview: LegacyImportPreview): LegacyImportPreview {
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

export function sanitizeLegacyImportResultForRemote(result: LegacyImportResult): LegacyImportResult {
  return {
    created: result.created.map((p) => ({ id: p.id, kind: p.kind, name: redactSecretValues(p.name) })),
    ...(result.pluginParts !== undefined && { pluginParts: result.pluginParts.map((n) => redactSecretValues(n)) }),
    existing: result.existing.map((p) => ({ id: p.id, kind: p.kind, name: redactSecretValues(p.name) })),
    notes: result.notes.map((n) => redactSecretValues(n)),
  };
}

export function sanitizeLegacyCopyPreviewForRemote(preview: LegacyCopyPreview): LegacyCopyPreview {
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

const refuse = (status: number, error: string): LegacyDefaultsReply => ({ status, body: { error } });
const revoked = (): LegacyDefaultsReply => refuse(403, 'authorization_revoked');

function isPlainAgent(agent: DurableAgentConfig): boolean {
  return !agent.managed && !isDisposedAgent(agent);
}

export function createAnnexLegacyDefaultsHost(deps: AnnexLegacyDefaultsHostDeps = getDefaultDeps()) {
  async function describeForRemote(
    project: LegacyDefaultsProjectRef,
    authorized: () => boolean,
  ): Promise<LegacyDefaultsReply> {
    if (!authorized()) return revoked();
    const raw = await deps.describeLegacyDefaults(project.path);
    if (!authorized()) return revoked();
    const body: RemoteLegacyDefaultsDescribeResponse = {
      projectId: project.id,
      summary: sanitizeLegacyDefaultsSummaryForRemote(raw),
    };
    return { status: 200, body };
  }

  async function previewImportForRemote(
    project: LegacyDefaultsProjectRef,
    authorized: () => boolean,
  ): Promise<LegacyDefaultsReply> {
    if (!authorized()) return revoked();
    const raw = await deps.previewImportAsParts(project.path);
    if (!authorized()) return revoked();
    const body: RemoteLegacyDefaultsImportPreviewResponse = {
      projectId: project.id,
      preview: sanitizeLegacyImportPreviewForRemote(raw),
    };
    return { status: 200, body };
  }

  async function importForRemote(
    project: LegacyDefaultsProjectRef,
    authorized: () => boolean,
  ): Promise<LegacyDefaultsReply> {
    if (!authorized()) return revoked();
    const raw = await deps.importAsParts(project.path);
    if (!authorized()) {
      return { status: 409, body: { error: 'legacy_defaults_committed_connection_changed', committed: true } };
    }
    const body: RemoteLegacyDefaultsImportResponse = {
      projectId: project.id,
      result: sanitizeLegacyImportResultForRemote(raw),
    };
    return { status: 200, body };
  }

  async function previewCopyForRemote(
    project: LegacyDefaultsProjectRef,
    agentId: string,
    authorized: () => boolean,
  ): Promise<LegacyDefaultsReply> {
    if (!authorized()) return revoked();
    if (!isSafeRemoteConfigId(agentId)) return refuse(400, 'invalid_id');
    const agent = await deps.getDurableConfig(project.path, agentId);
    if (!authorized()) return revoked();
    if (!agent) return refuse(404, 'agent_not_found');
    if (!isPlainAgent(agent)) return refuse(409, 'agent_not_plain');
    const raw = await deps.previewCopyIntoAgent(project.path, agentId);
    if (!authorized()) return revoked();
    const body: RemoteLegacyDefaultsCopyPreviewResponse = {
      projectId: project.id,
      agentId,
      preview: sanitizeLegacyCopyPreviewForRemote(raw),
    };
    return { status: 200, body };
  }

  async function copyForRemote(
    project: LegacyDefaultsProjectRef,
    agentId: string,
    authorized: () => boolean,
  ): Promise<LegacyDefaultsReply> {
    if (!authorized()) return revoked();
    if (!isSafeRemoteConfigId(agentId)) return refuse(400, 'invalid_id');
    let committed = false;
    try {
      const raw = await deps.withAgentTransition(agentId, async () => {
        if (!authorized()) throw new LegacyDefaultsParityError('authorization_revoked', 403);
        const agent = await deps.getDurableConfig(project.path, agentId);
        if (!authorized()) throw new LegacyDefaultsParityError('authorization_revoked', 403);
        if (!agent) throw new LegacyDefaultsParityError('agent_not_found', 404);
        if (!isPlainAgent(agent)) throw new LegacyDefaultsParityError('agent_not_plain', 409);
        if (agent.creation || !agent.worktreePath) throw new LegacyDefaultsParityError('agent_copy_blocked', 409);
        const done = await deps.copyIntoAgent(project.path, agentId);
        committed = true;
        return done;
      });
      if (!authorized()) {
        return { status: 409, body: { error: 'legacy_defaults_committed_connection_changed', committed: true } };
      }
      const body: RemoteLegacyDefaultsCopyResponse = {
        projectId: project.id,
        agentId,
        result: sanitizeLegacyCopyPreviewForRemote(raw),
      };
      return { status: 200, body };
    } catch (err) {
      if (err instanceof LegacyDefaultsParityError) {
        return refuse(err.statusCode, err.code);
      }
      if (err instanceof AgentTransitionError || (err as { code?: unknown } | null)?.code === 'agent_transition_busy') {
        return refuse(409, 'agent_transition_busy');
      }
      if (committed && !authorized()) {
        return { status: 409, body: { error: 'legacy_defaults_committed_connection_changed', committed: true } };
      }
      throw err;
    }
  }

  async function previewCopyNewForRemote(
    project: LegacyDefaultsProjectRef,
    name: unknown,
    orchestrator: unknown,
    authorized: () => boolean,
  ): Promise<LegacyDefaultsReply> {
    if (!authorized()) return revoked();
    if (!isValidLegacyDefaultsNewAgentName(name)) return refuse(400, 'invalid_name');
    let validatedOrchestrator: string | undefined;
    if (orchestrator !== undefined) {
      if (!isValidLegacyDefaultsOrchestratorId(orchestrator)) return refuse(400, 'invalid_orchestrator');
      const registered = deps.getRegisteredProviderIds();
      if (!registered.has(orchestrator)) {
        return refuse(400, 'unknown_orchestrator');
      }
      validatedOrchestrator = orchestrator;
    }
    const raw = validatedOrchestrator === undefined
      ? await deps.previewCopyIntoNewAgent(project.path, name)
      : await deps.previewCopyIntoNewAgent(project.path, name, validatedOrchestrator);
    if (!authorized()) return revoked();
    const body: RemoteLegacyDefaultsNewAgentCopyPreviewResponse = {
      projectId: project.id,
      preview: sanitizeLegacyCopyPreviewForRemote(raw),
    };
    return { status: 200, body };
  }

  return {
    describeForRemote,
    previewImportForRemote,
    importForRemote,
    previewCopyForRemote,
    copyForRemote,
    previewCopyNewForRemote,
  };
}

export function createDefaultAnnexLegacyDefaultsHost() {
  return createAnnexLegacyDefaultsHost(getDefaultDeps());
}
