/**
 * Scribe MCP tools (#4754):
 * - Schema-validated write tools (anti-drift):
 *   - `scribe_record_episode`
 *   - `scribe_emit_finding`
 *   - `scribe_update_finding`
 * - On-demand bounded read/search tools (`agent.observe`-gated):
 *   - `scribe_search`
 *   - `scribe_read_raw`
 *   - `scribe_read_episodes`
 *   - `scribe_list_findings`
 *
 * All 7 tools require `agent.observe` on `app` (covered by `any` for the
 * Dispatcher controller and by `app`/`any` for scribes and explicitly granted
 * agents such as judge helpers). Scribe helpers bound to a specific scribe are
 * additionally scoped to their own `scribeId`.
 */

import { HELPER_TASK_PROFILES } from '../../../../shared/telemetry/helper-usage-contract';
import { getDispatcherAgentId, isDispatcherEnabled } from '../../dispatcher/dispatcher-service';
import { appLog } from '../../log-service';
import type { ScribeTarget } from '../../scribe/event-collector';
import type { ScribeInactivityAlert } from '../../scribe/inactivity-alerts';
import { getScribeRuntime, ScribeDisabledError, ScribeNotAllowedError } from '../../scribe/scribe-runtime';
import {
  getScribeJudgeEngine,
  ScribeSynthesisBudgetError,
  ScribeSynthesisDisabledError,
  ScribeSynthesisInvalidInputError,
  ScribeSynthesisNotAllowedError,
  type ScribeRunBudgetInput,
} from '../../scribe/scribe-judge';
import { getScribeCalibrationSummary } from '../../scribe/scribe-synthesis';
import {
  getScribeStore,
  type FindingRouteEvent,
  type ScribeSearchTier,
} from '../../scribe/scribe-store';
import {
  FINDING_CATEGORIES,
  FINDING_CONFIDENCES,
  FINDING_SEVERITIES,
  FINDING_STATUSES,
  PROPOSED_CHANGE_TARGETS,
  SCRIBE_STATUSES,
  ScribeValidationError,
  type ScribeFindingCategory,
  type ScribeFindingConfidence,
  type ScribeFindingSeverity,
  type ScribeFindingStatus,
  type ScribeWakePolicy,
} from '../../scribe/scribe-types';
import { callerGrants } from '../grant-check';
import { isMcpCallerScribe, isMcpCallerScribeJudge } from '../mcp-call-gate';
import { registerGlobalTool } from '../tool-registry';
import type { McpToolResult } from '../types';
import { deliverToDispatcher } from './dispatcher-delivery';
import { McpArgError, optionalNumber, optionalString, requireString } from './validation';

const EVIDENCE_REF_ITEM_SCHEMA = {
  type: 'object',
  properties: {
    eventSeq: { type: 'number', minimum: 0, description: 'Raw event sequence number.' },
    eventId: { type: 'string', description: 'Event identifier.' },
    episodeId: { type: 'string', description: 'Episode identifier.' },
    ts: { type: 'number', minimum: 0, description: 'Timestamp in epoch milliseconds.' },
    agentId: { type: 'string', description: 'Observed target agent id.' },
    machineId: { type: 'string', description: 'Observed machine id.' },
    projectId: { type: 'string', description: 'Observed project id.' },
    provider: { type: 'string', nullable: true, description: 'Host-stamped provider id.' },
    model: { type: 'string', nullable: true, description: 'Host-stamped model id.' },
    effort: { type: 'string', nullable: true, description: 'Host-stamped effort level.' },
    contextWindow: { type: 'string', nullable: true, description: 'Host-stamped context window choice.' },
    excerpt: { type: 'string', description: 'Short bounded evidence excerpt.' },
  },
};

const PROPOSED_CHANGE_SCHEMA = {
  type: 'object',
  properties: {
    target: {
      type: 'string',
      enum: [...PROPOSED_CHANGE_TARGETS],
      description: 'Area affected by the proposed change.',
    },
    summary: { type: 'string', description: 'Concise summary of the proposed change.' },
    rationale: { type: 'string', description: 'Optional rationale citing supporting evidence.' },
  },
  required: ['target', 'summary'],
};

const COMMON_FILTER_PROPERTIES = {
  scribeId: { type: 'string', description: 'Filter to a single scribe id.' },
  targetAgentId: { type: 'string', description: 'Filter to a target agent id.' },
  machineId: { type: 'string', description: 'Filter to a machine id.' },
  projectId: { type: 'string', description: 'Filter to a project id.' },
  provider: { type: 'string', description: 'Filter to a host-stamped provider id.' },
  model: { type: 'string', description: 'Filter to a host-stamped model id.' },
  effort: { type: 'string', description: 'Filter to a host-stamped effort level.' },
  fromTs: { type: 'number', description: 'Minimum timestamp in epoch milliseconds.' },
  toTs: { type: 'number', description: 'Maximum timestamp in epoch milliseconds.' },
  query: { type: 'string', description: 'Keyword or quoted-phrase search filter.' },
  limit: { type: 'number', minimum: 1, maximum: 100, description: 'Maximum items to return (default 20, max 100).' },
  offset: { type: 'number', minimum: 0, description: 'Pagination offset (default 0).' },
  maxResponseBytes: { type: 'number', minimum: 256, maximum: 262144, description: 'Maximum UTF-8 payload bytes (default 65536).' },
};

function jsonResult(value: unknown, isError = false): McpToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

function errorResult(code: string, message: string): McpToolResult {
  return jsonResult({ error: { code, message } }, true);
}

function handleToolError(agentId: string, toolName: string, err: unknown): McpToolResult {
  if (err instanceof ScribeValidationError) {
    return jsonResult(err.toJSON(), true);
  }
  if (err instanceof McpArgError) {
    return errorResult('invalid_input', err.message);
  }
  if (err instanceof ScribeDisabledError) {
    return errorResult(err.code, err.message);
  }
  if (err instanceof ScribeNotAllowedError) {
    return errorResult('not_allowed', err.message);
  }
  if (err instanceof ScribeSynthesisDisabledError) {
    return errorResult(err.code, err.message);
  }
  if (err instanceof ScribeSynthesisInvalidInputError) {
    return errorResult(err.code, err.message);
  }
  if (err instanceof ScribeSynthesisBudgetError) {
    return errorResult(err.code, err.message);
  }
  if (err instanceof ScribeSynthesisNotAllowedError) {
    return errorResult(err.code, err.message);
  }
  const msg = err instanceof Error ? err.message : String(err);
  appLog('core:scribe', 'warn', `${toolName} failed`, {
    meta: { agentId, toolName, errorType: err instanceof Error ? err.name : typeof err },
  });
  return errorResult('internal', msg);
}

/**
 * Default host-side router for new/escalated Scribe findings: delivers a
 * scrubbed, untrusted-data-framed notification to the Dispatcher controller first.
 */
async function defaultRouteFindingToDispatcher(event: FindingRouteEvent): Promise<boolean> {
  if (!isDispatcherEnabled()) return false;
  const dispatcherId = getDispatcherAgentId();
  if (!dispatcherId || event.callerAgentId === dispatcherId) return false;
  try {
    const res = await deliverToDispatcher({
      senderId: event.callerAgentId ?? 'scribe',
      targetId: dispatcherId,
      targetName: 'Dispatcher',
      text: event.message,
      routed: [{ text: event.message }],
      taskId: event.finding.id,
      submit: true,
      toolName: 'scribe_emit_finding',
      args: { findingId: event.finding.id, scribeId: event.finding.scribeId },
      wakeAsReceiver: true,
      queueRemoteNews: true,
    });
    return res.delivered;
  } catch {
    // telemetry-exempt: Dispatcher unavailability must never fail persisted findings
    return false;
  }
}

/**
 * If the caller is a Scribe helper bound to a specific scribe record (and does
 * not hold `agent.observe` on `any`), returns its own `scribeId` so reads and
 * writes cannot cross into another scribe's data.
 */
async function resolveScopedScribeId(agentId: string): Promise<string | null> {
  if (isMcpCallerScribeJudge(agentId)) {
    throw new ScribeNotAllowedError('Scribe judge helpers have no access to Scribe tools.');
  }
  if (!isMcpCallerScribe(agentId)) return null;
  const hasAnyObserve = callerGrants(agentId).some(
    (g) => g.action === 'agent.observe' && g.target.kind === 'any' && g.mode === 'allow',
  );
  if (hasAnyObserve) return null;
  const owned = await getScribeStore().findScribeByHelperAgentId(agentId);
  return owned ? owned.id : null;
}

function extractCommonFilters(args: Record<string, unknown>, scopedScribeId: string | null) {
  const requestedScribeId = optionalString(args, 'scribeId');
  if (scopedScribeId && requestedScribeId && requestedScribeId !== scopedScribeId) {
    throw new McpArgError(`Access denied: this scribe is scoped to "${scopedScribeId}".`);
  }
  return {
    scribeId: scopedScribeId ?? requestedScribeId,
    targetAgentId: optionalString(args, 'targetAgentId'),
    machineId: optionalString(args, 'machineId'),
    projectId: optionalString(args, 'projectId'),
    provider: optionalString(args, 'provider'),
    model: optionalString(args, 'model'),
    effort: optionalString(args, 'effort'),
    fromTs: optionalNumber(args, 'fromTs'),
    toTs: optionalNumber(args, 'toTs'),
    query: optionalString(args, 'query'),
    limit: optionalNumber(args, 'limit'),
    offset: optionalNumber(args, 'offset'),
    maxResponseBytes: optionalNumber(args, 'maxResponseBytes'),
  };
}

function optionalEnum<T extends string>(
  args: Record<string, unknown>,
  key: string,
  allowed: readonly T[],
): T | undefined {
  const val = optionalString(args, key);
  if (val === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(val)) {
    throw new McpArgError(`${key} must be one of ${allowed.join(', ')}`);
  }
  return val as T;
}

const SCRIBE_TARGET_ITEM_SCHEMA = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: ['all_readable', 'agent', 'project', 'machine'], description: 'Target kind.' },
    agentId: { type: 'string', description: 'Agent id (required when kind is agent).' },
    projectId: { type: 'string', description: 'Project id (required when kind is project).' },
    machineId: { type: 'string', description: 'Optional machine fingerprint (required when kind is machine).' },
  },
  required: ['kind'],
};

const SCRIBE_WAKE_POLICY_SCHEMA = {
  type: 'object',
  properties: {
    mode: { type: 'string', enum: ['coalesce', 'interval'], description: 'Batched event wake (coalesce) or periodic check (interval).' },
    coalesceSeconds: { type: 'number', minimum: 10, maximum: 600, description: 'Coalesce window in seconds (10-600).' },
    maxQuietMinutes: { type: 'number', minimum: 1, maximum: 1440, description: 'Optional periodic check or heartbeat interval in minutes.' },
    throttle: {
      type: 'object',
      properties: {
        maxRuns: { type: 'number', minimum: 1, maximum: 60, description: 'Maximum passes per sliding window.' },
        perMinutes: { type: 'number', minimum: 1, maximum: 10080, description: 'Sliding window length in minutes.' },
      },
      required: ['maxRuns', 'perMinutes'],
    },
  },
  required: ['mode'],
};

const SCRIBE_INACTIVITY_ALERT_ITEM_SCHEMA = {
  type: 'object',
  properties: {
    id: { type: 'string', description: 'Unique alert id within this scribe.' },
    kind: { type: 'string', enum: ['no_progress', 'waiting_input', 'queue_unpicked'], description: 'Inactivity condition kind.' },
    thresholdMinutes: { type: 'number', minimum: 1, maximum: 10080, description: 'Minutes before alerting the Dispatcher.' },
    notifyOnHostOffline: { type: 'boolean', description: 'Emit a distinct host_offline notice when a remote target host goes offline.' },
  },
  required: ['id', 'kind', 'thresholdMinutes'],
};

function parseTargetsArg(raw: unknown): ScribeTarget[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new McpArgError('targets must be a non-empty array of ScribeTarget objects.');
  }
  const out: ScribeTarget[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') throw new McpArgError('Each target must be an object.');
    const obj = item as Record<string, unknown>;
    const kind = obj.kind;
    const machineId = typeof obj.machineId === 'string' && obj.machineId.trim() ? obj.machineId.trim() : undefined;
    if (kind === 'all_readable') {
      out.push(machineId ? { kind: 'all_readable', machineId } : { kind: 'all_readable' });
    } else if (kind === 'machine') {
      if (!machineId) throw new McpArgError('machine target requires machineId.');
      out.push({ kind: 'machine', machineId });
    } else if (kind === 'agent') {
      if (typeof obj.agentId !== 'string' || !obj.agentId.trim()) throw new McpArgError('agent target requires agentId.');
      out.push(machineId ? { kind: 'agent', agentId: obj.agentId.trim(), machineId } : { kind: 'agent', agentId: obj.agentId.trim() });
    } else if (kind === 'project') {
      if (typeof obj.projectId !== 'string' || !obj.projectId.trim()) throw new McpArgError('project target requires projectId.');
      out.push(machineId ? { kind: 'project', projectId: obj.projectId.trim(), machineId } : { kind: 'project', projectId: obj.projectId.trim() });
    } else {
      throw new McpArgError(`Invalid target kind "${String(kind)}".`);
    }
  }
  return out;
}

function parseInactivityAlertsArg(raw: unknown): ScribeInactivityAlert[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new McpArgError('inactivityAlerts must be an array.');
  const out: ScribeInactivityAlert[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') throw new McpArgError('Each inactivity alert must be an object.');
    const obj = item as Record<string, unknown>;
    if (typeof obj.id !== 'string' || !obj.id.trim()) throw new McpArgError('inactivityAlerts[].id must be a non-empty string.');
    if (obj.kind !== 'no_progress' && obj.kind !== 'waiting_input' && obj.kind !== 'queue_unpicked') {
      throw new McpArgError('inactivityAlerts[].kind must be no_progress, waiting_input, or queue_unpicked.');
    }
    if (typeof obj.thresholdMinutes !== 'number' || !Number.isFinite(obj.thresholdMinutes) || obj.thresholdMinutes <= 0) {
      throw new McpArgError('inactivityAlerts[].thresholdMinutes must be a positive number.');
    }
    out.push({
      id: obj.id.trim(),
      kind: obj.kind,
      thresholdMinutes: obj.thresholdMinutes,
      ...(typeof obj.notifyOnHostOffline === 'boolean' ? { notifyOnHostOffline: obj.notifyOnHostOffline } : {}),
    });
  }
  return out;
}

export function registerScribeTools(): void {
  const OBSERVE_APP_GRANT = { actions: ['agent.observe'] as const, target: 'app' as const };
  // Autonomous Scribe passes require `agent.create` on `my_helpers` to be Allow;
  // handle `Ask first` inside the tool so it refuses cleanly up front instead of
  // raising a dead-end approval prompt that background passes would still refuse.
  const CREATE_HELPER_GRANT = { actions: ['agent.create'] as const, target: 'my_helpers' as const, askHandledByTool: true as const };

  // Ensure the default singleton routes new/escalated findings to the Dispatcher controller first.
  getScribeStore().setFindingRouter(defaultRouteFindingToDispatcher);

  registerGlobalTool(
    'scribe_record_episode',
    {
      description:
        'Record a schema-validated Scribe observation episode for a pass. Host stamps timestamp and spend, ' +
        'scrubs secrets automatically, advances the scribe cursor, and enforces bounded episode retention.',
      inputSchema: {
        type: 'object',
        properties: {
          schemaVersion: { type: 'number', minimum: 1, description: 'Episode schema version (must be 1).' },
          scribeId: { type: 'string', description: 'Target scribe identifier.' },
          pass: { type: 'number', minimum: 1, description: 'Positive pass number.' },
          cursorFrom: { type: 'number', minimum: 0, description: 'Starting raw event cursor sequence.' },
          cursorTo: { type: 'number', minimum: 0, description: 'Ending raw event cursor sequence (>= cursorFrom).' },
          summary: { type: 'string', description: 'Concise summary of observed activity in this pass.' },
          observedCounts: {
            type: 'object',
            description: 'Structured numeric counts observed during the pass (all values must be non-negative numbers).',
            properties: {
              events: { type: 'number', minimum: 0, description: 'Total raw events processed.' },
              turns: { type: 'number', minimum: 0, description: 'Completed turns observed.' },
              failures: { type: 'number', minimum: 0, description: 'Failed turns or tool errors observed.' },
              waiting: { type: 'number', minimum: 0, description: 'Waiting interactions observed.' },
              errors: { type: 'number', minimum: 0, description: 'Agent errors observed.' },
              snapshots: { type: 'number', minimum: 0, description: 'Helper snapshots observed.' },
            },
            additionalProperties: true,
          },
          openThreads: {
            type: 'array',
            items: { type: 'string' },
            description: 'Open threads or hypotheses to carry into the next pass.',
          },
          evidenceRefs: {
            type: 'array',
            items: EVIDENCE_REF_ITEM_SCHEMA,
            description: 'Structured references to raw events or episodes supporting this pass.',
          },
          findingIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'Finding ids created or updated during this pass.',
          },
          workingNotes: {
            type: 'string',
            description: 'Optional bounded working notes persisted for the next pass.',
          },
        },
        required: [
          'schemaVersion',
          'scribeId',
          'pass',
          'cursorFrom',
          'cursorTo',
          'summary',
          'observedCounts',
          'openThreads',
          'evidenceRefs',
          'findingIds',
        ],
      },
    },
    async (agentId, args) => {
      try {
        const scopedScribeId = await resolveScopedScribeId(agentId);
        const requestedId = requireString(args, 'scribeId');
        if (scopedScribeId && requestedId !== scopedScribeId) {
          return errorResult('not_allowed', `This scribe may only record episodes for "${scopedScribeId}".`);
        }
        const episode = await getScribeStore().recordEpisode(args);
        return jsonResult({ episode });
      } catch (err) {
        // telemetry-exempt: validation and tool errors are logged and returned as structured MCP results
        return handleToolError(agentId, 'scribe_record_episode', err);
      }
    },
    { grant: OBSERVE_APP_GRANT },
  );

  registerGlobalTool(
    'scribe_emit_finding',
    {
      description:
        'Persist a schema-validated Scribe finding with evidence references, sample size, and optional dedup signatureKey. ' +
        'Secrets are scrubbed automatically; new or escalated findings route to the Dispatcher first.',
      inputSchema: {
        type: 'object',
        properties: {
          scribeId: { type: 'string', description: 'Owning scribe identifier.' },
          signatureKey: { type: 'string', description: 'Optional normalized key for deduplication and suppression.' },
          severity: { type: 'string', enum: [...FINDING_SEVERITIES], description: 'Finding severity: info, warning, or attention.' },
          category: { type: 'string', enum: [...FINDING_CATEGORIES], description: 'Finding category.' },
          confidence: { type: 'string', enum: [...FINDING_CONFIDENCES], description: 'Epistemic confidence: confirmed or hypothesis.' },
          sampleSize: { type: 'number', minimum: 1, description: 'Sample size n (>= 1).' },
          title: { type: 'string', description: 'Short finding headline.' },
          summary: { type: 'string', description: 'Evidence-backed finding summary.' },
          evidenceRefs: {
            type: 'array',
            minItems: 1,
            items: EVIDENCE_REF_ITEM_SCHEMA,
            description: 'At least one structured evidence reference.',
          },
          proposedChange: PROPOSED_CHANGE_SCHEMA,
          relatedFindingIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional related finding ids.',
          },
          materialNewEvidence: {
            type: 'boolean',
            description: 'Set true only when material new evidence justifies reopening a dismissed signature.',
          },
        },
        required: ['scribeId', 'severity', 'category', 'confidence', 'sampleSize', 'title', 'summary', 'evidenceRefs'],
      },
    },
    async (agentId, args) => {
      try {
        const scopedScribeId = await resolveScopedScribeId(agentId);
        const requestedId = requireString(args, 'scribeId');
        if (scopedScribeId && requestedId !== scopedScribeId) {
          return errorResult('not_allowed', `This scribe may only emit findings for "${scopedScribeId}".`);
        }
        const result = await getScribeStore().emitFinding(args, { callerAgentId: agentId });
        return jsonResult(result);
      } catch (err) {
        // telemetry-exempt: validation and tool errors are logged and returned as structured MCP results
        return handleToolError(agentId, 'scribe_emit_finding', err);
      }
    },
    { grant: OBSERVE_APP_GRANT },
  );

  registerGlobalTool(
    'scribe_update_finding',
    {
      description:
        'Update an existing Scribe finding status, severity, confidence, recurrence, evidence, or append-only correction. ' +
        'Original title and summary are immutable; append corrections instead.',
      inputSchema: {
        type: 'object',
        properties: {
          findingId: { type: 'string', description: 'Target finding identifier.' },
          status: { type: 'string', enum: [...FINDING_STATUSES], description: 'Updated finding status: open, closed, or dismissed.' },
          severity: { type: 'string', enum: [...FINDING_SEVERITIES], description: 'Updated finding severity.' },
          confidence: { type: 'string', enum: [...FINDING_CONFIDENCES], description: 'Updated confidence level.' },
          addSampleSize: { type: 'number', minimum: 1, description: 'Additional sample count to add.' },
          incrementRecurrence: { type: 'boolean', description: 'Increment recurrenceCount by 1.' },
          addEvidenceRefs: {
            type: 'array',
            items: EVIDENCE_REF_ITEM_SCHEMA,
            description: 'Additional structured evidence references to append.',
          },
          addRelatedFindingIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'Additional related finding ids to link.',
          },
          proposedChange: PROPOSED_CHANGE_SCHEMA,
          correction: { type: 'string', description: 'Append-only correction note (never overwrites original summary).' },
        },
        required: ['findingId'],
      },
    },
    async (agentId, args) => {
      try {
        const scopedScribeId = await resolveScopedScribeId(agentId);
        const findingId = requireString(args, 'findingId');
        if (scopedScribeId) {
          const existing = await getScribeStore().getFinding(findingId);
          if (!existing || existing.scribeId !== scopedScribeId) {
            return errorResult('not_allowed', `This scribe may only update findings belonging to "${scopedScribeId}".`);
          }
        }
        const result = await getScribeStore().updateFinding(args, { callerAgentId: agentId });
        return jsonResult(result);
      } catch (err) {
        // telemetry-exempt: validation and tool errors are logged and returned as structured MCP results
        return handleToolError(agentId, 'scribe_update_finding', err);
      }
    },
    { grant: OBSERVE_APP_GRANT },
  );

  registerGlobalTool(
    'scribe_search',
    {
      description:
        'Search Scribe findings, episodes, and raw events on demand with bounded paginated excerpts and filters. ' +
        'Requires agent.observe permission.',
      inputSchema: {
        type: 'object',
        properties: {
          ...COMMON_FILTER_PROPERTIES,
          tiers: {
            type: 'array',
            items: { type: 'string', enum: ['raw', 'episodes', 'findings'] },
            description: 'Optional subset of tiers to search (default: all three).',
          },
          status: { type: 'string', enum: [...FINDING_STATUSES], description: 'Filter findings by status.' },
          severity: { type: 'string', enum: [...FINDING_SEVERITIES], description: 'Filter findings by severity.' },
          category: { type: 'string', enum: [...FINDING_CATEGORIES], description: 'Filter findings by category.' },
          confidence: { type: 'string', enum: [...FINDING_CONFIDENCES], description: 'Filter findings by confidence.' },
        },
      },
    },
    async (agentId, args) => {
      try {
        const scopedScribeId = await resolveScopedScribeId(agentId);
        const base = extractCommonFilters(args, scopedScribeId);
        let tiers: ScribeSearchTier[] | undefined;
        if (args.tiers !== undefined) {
          if (!Array.isArray(args.tiers)) throw new McpArgError('tiers must be an array');
          tiers = args.tiers.map((item) => {
            if (item !== 'raw' && item !== 'episodes' && item !== 'findings') {
              throw new McpArgError('tiers entries must be raw, episodes, or findings');
            }
            return item;
          });
        }
        const result = await getScribeStore().search({
          ...base,
          ...(tiers ? { tiers } : {}),
          status: optionalEnum<ScribeFindingStatus>(args, 'status', FINDING_STATUSES),
          severity: optionalEnum<ScribeFindingSeverity>(args, 'severity', FINDING_SEVERITIES),
          category: optionalEnum<ScribeFindingCategory>(args, 'category', FINDING_CATEGORIES),
          confidence: optionalEnum<ScribeFindingConfidence>(args, 'confidence', FINDING_CONFIDENCES),
        });
        return jsonResult(result);
      } catch (err) {
        // telemetry-exempt: validation and tool errors are logged and returned as structured MCP results
        return handleToolError(agentId, 'scribe_search', err);
      }
    },
    { grant: OBSERVE_APP_GRANT },
  );

  registerGlobalTool(
    'scribe_read_raw',
    {
      description:
        'Read paginated, size-capped raw Scribe events and snapshots on demand with optional sequence, metadata, time, and keyword filters.',
      inputSchema: {
        type: 'object',
        properties: {
          ...COMMON_FILTER_PROPERTIES,
          afterSeq: { type: 'number', minimum: 0, description: 'Return only raw events with sequence > afterSeq.' },
        },
      },
    },
    async (agentId, args) => {
      try {
        const scopedScribeId = await resolveScopedScribeId(agentId);
        const base = extractCommonFilters(args, scopedScribeId);
        const afterSeq = optionalNumber(args, 'afterSeq');
        const result = await getScribeStore().readRaw({
          ...base,
          ...(afterSeq !== undefined ? { afterSeq } : {}),
        });
        return jsonResult(result);
      } catch (err) {
        // telemetry-exempt: validation and tool errors are logged and returned as structured MCP results
        return handleToolError(agentId, 'scribe_read_raw', err);
      }
    },
    { grant: OBSERVE_APP_GRANT },
  );

  registerGlobalTool(
    'scribe_read_episodes',
    {
      description:
        'Read paginated, size-capped Scribe episodes on demand with optional metadata, time, and keyword filters.',
      inputSchema: {
        type: 'object',
        properties: {
          ...COMMON_FILTER_PROPERTIES,
          order: { type: 'string', enum: ['asc', 'desc'], description: 'Sort order by timestamp (default desc).' },
        },
      },
    },
    async (agentId, args) => {
      try {
        const scopedScribeId = await resolveScopedScribeId(agentId);
        const base = extractCommonFilters(args, scopedScribeId);
        const order = optionalEnum(args, 'order', ['asc', 'desc'] as const);
        const result = await getScribeStore().readEpisodes({
          ...base,
          ...(order ? { order } : {}),
        });
        return jsonResult(result);
      } catch (err) {
        // telemetry-exempt: validation and tool errors are logged and returned as structured MCP results
        return handleToolError(agentId, 'scribe_read_episodes', err);
      }
    },
    { grant: OBSERVE_APP_GRANT },
  );

  registerGlobalTool(
    'scribe_list_findings',
    {
      description:
        'List persistent Scribe findings with pagination, size caps, and status, severity, category, confidence, metadata, and keyword filters.',
      inputSchema: {
        type: 'object',
        properties: {
          ...COMMON_FILTER_PROPERTIES,
          status: { type: 'string', enum: [...FINDING_STATUSES], description: 'Filter by finding status.' },
          severity: { type: 'string', enum: [...FINDING_SEVERITIES], description: 'Filter by finding severity.' },
          category: { type: 'string', enum: [...FINDING_CATEGORIES], description: 'Filter by finding category.' },
          confidence: { type: 'string', enum: [...FINDING_CONFIDENCES], description: 'Filter by finding confidence.' },
        },
      },
    },
    async (agentId, args) => {
      try {
        const scopedScribeId = await resolveScopedScribeId(agentId);
        const base = extractCommonFilters(args, scopedScribeId);
        const result = await getScribeStore().listFindings({
          ...base,
          status: optionalEnum<ScribeFindingStatus>(args, 'status', FINDING_STATUSES),
          severity: optionalEnum<ScribeFindingSeverity>(args, 'severity', FINDING_SEVERITIES),
          category: optionalEnum<ScribeFindingCategory>(args, 'category', FINDING_CATEGORIES),
          confidence: optionalEnum<ScribeFindingConfidence>(args, 'confidence', FINDING_CONFIDENCES),
        });
        return jsonResult(result);
      } catch (err) {
        // telemetry-exempt: validation and tool errors are logged and returned as structured MCP results
        return handleToolError(agentId, 'scribe_list_findings', err);
      }
    },
    { grant: OBSERVE_APP_GRANT },
  );

  // ── Dispatcher Controller Lifecycle Tools (#4755) ──────────────────────────

  registerGlobalTool(
    'start_scribe',
    {
      description:
        'Start a time-bounded, observe-only Scribe watching target agents, projects, or machines. ' +
        'Runs on a lightweight minimum-level Auto helper woken by a host-owned hidden wake Action with fresh context on every pass.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Optional safe scribe identifier (generated when omitted).' },
          title: { type: 'string', description: 'Short human-readable label for the Scribe card.' },
          brief: { type: 'string', description: 'Free-form observation brief ("watching X, optionally looking for Y").' },
          goals: { type: 'array', items: { type: 'string' }, description: 'Optional focus items or hypotheses to track.' },
          targets: { type: 'array', items: SCRIBE_TARGET_ITEM_SCHEMA, minItems: 1, description: 'Watched targets.' },
          expiresAt: { type: 'string', description: 'Required finite ISO 8601 expiry timestamp (at most 7 days ahead).' },
          wakePolicy: SCRIBE_WAKE_POLICY_SCHEMA,
          inactivityAlerts: { type: 'array', items: SCRIBE_INACTIVITY_ALERT_ITEM_SCHEMA, description: 'Optional host-owned deterministic inactivity alerts.' },
          provider: { type: 'string', description: 'Optional provider override (resolved at minimum Auto level).' },
          createdBy: { type: 'string', enum: ['user', 'dispatcher'], description: 'Whether requested by the user or started proactively.' },
        },
        required: ['brief', 'targets', 'expiresAt'],
      },
    },
    async (agentId, args) => {
      try {
        const record = await getScribeRuntime().startScribe({
          id: optionalString(args, 'id'),
          title: optionalString(args, 'title'),
          brief: requireString(args, 'brief'),
          goals: Array.isArray(args.goals) ? args.goals.filter((g): g is string => typeof g === 'string') : undefined,
          targets: parseTargetsArg(args.targets),
          expiresAt: requireString(args, 'expiresAt'),
          wakePolicy: args.wakePolicy && typeof args.wakePolicy === 'object' ? (args.wakePolicy as ScribeWakePolicy) : undefined,
          inactivityAlerts: parseInactivityAlertsArg(args.inactivityAlerts),
          provider: optionalString(args, 'provider'),
          createdBy: optionalEnum(args, 'createdBy', ['user', 'dispatcher'] as const),
          callerAgentId: agentId,
        });
        return jsonResult(record);
      } catch (err) {
        // telemetry-exempt: validation and runtime errors are returned as structured MCP results
        return handleToolError(agentId, 'start_scribe', err);
      }
    },
    {
      group: 'dispatcher',
      grant: [OBSERVE_APP_GRANT, CREATE_HELPER_GRANT],
    },
  );

  registerGlobalTool(
    'update_scribe',
    {
      description: 'Update an active or paused Scribe brief, goals, expiry, wake policy, or inactivity alerts.',
      inputSchema: {
        type: 'object',
        properties: {
          scribeId: { type: 'string', description: 'Scribe identifier.' },
          title: { type: 'string', description: 'Updated short title.' },
          brief: { type: 'string', description: 'Updated observation brief.' },
          goals: { type: 'array', items: { type: 'string' }, description: 'Updated goals list.' },
          expiresAt: { type: 'string', description: 'Updated finite ISO 8601 expiry timestamp.' },
          wakePolicy: SCRIBE_WAKE_POLICY_SCHEMA,
          inactivityAlerts: { type: 'array', items: SCRIBE_INACTIVITY_ALERT_ITEM_SCHEMA, description: 'Updated inactivity alerts.' },
        },
        required: ['scribeId'],
      },
    },
    async (agentId, args) => {
      try {
        const record = await getScribeRuntime().updateScribe(requireString(args, 'scribeId'), {
          title: optionalString(args, 'title'),
          brief: optionalString(args, 'brief'),
          goals: Array.isArray(args.goals) ? args.goals.filter((g): g is string => typeof g === 'string') : undefined,
          expiresAt: optionalString(args, 'expiresAt'),
          wakePolicy: args.wakePolicy && typeof args.wakePolicy === 'object' ? (args.wakePolicy as ScribeWakePolicy) : undefined,
          inactivityAlerts: parseInactivityAlertsArg(args.inactivityAlerts),
          callerAgentId: agentId,
        });
        return jsonResult(record);
      } catch (err) {
        // telemetry-exempt: validation and runtime errors are returned as structured MCP results
        return handleToolError(agentId, 'update_scribe', err);
      }
    },
    {
      group: 'dispatcher',
      grant: [OBSERVE_APP_GRANT, CREATE_HELPER_GRANT],
    },
  );

  registerGlobalTool(
    'extend_scribe',
    {
      description: 'Extend a running Scribe expiry by a new ISO 8601 timestamp or additional minutes (capped at 7 days from now).',
      inputSchema: {
        type: 'object',
        properties: {
          scribeId: { type: 'string', description: 'Scribe identifier.' },
          expiresAt: { type: 'string', description: 'New finite ISO 8601 expiry timestamp.' },
          addMinutes: { type: 'number', minimum: 1, maximum: 10080, description: 'Minutes to add to the current expiry.' },
        },
        required: ['scribeId'],
      },
    },
    async (agentId, args) => {
      try {
        const record = await getScribeRuntime().extendScribe(requireString(args, 'scribeId'), {
          expiresAt: optionalString(args, 'expiresAt'),
          addMinutes: optionalNumber(args, 'addMinutes'),
          callerAgentId: agentId,
        });
        return jsonResult(record);
      } catch (err) {
        // telemetry-exempt: validation and runtime errors are returned as structured MCP results
        return handleToolError(agentId, 'extend_scribe', err);
      }
    },
    {
      group: 'dispatcher',
      grant: [OBSERVE_APP_GRANT, CREATE_HELPER_GRANT],
    },
  );

  registerGlobalTool(
    'stop_scribe',
    {
      description:
        'Stop a Scribe early, remove its hidden wake Action, unregister inactivity alerts, and dispose its helper while retaining all open findings.',
      inputSchema: {
        type: 'object',
        properties: {
          scribeId: { type: 'string', description: 'Scribe identifier.' },
          runWrapUp: { type: 'boolean', description: 'Optionally run one final wrap-up pass if unread events remain.' },
        },
        required: ['scribeId'],
      },
    },
    async (agentId, args) => {
      try {
        const record = await getScribeRuntime().stopScribe(requireString(args, 'scribeId'), {
          runWrapUp: args.runWrapUp === true,
          reason: 'stopped',
        });
        return jsonResult(record);
      } catch (err) {
        // telemetry-exempt: validation and runtime errors are returned as structured MCP results
        return handleToolError(agentId, 'stop_scribe', err);
      }
    },
    { group: 'dispatcher', grant: OBSERVE_APP_GRANT },
  );

  registerGlobalTool(
    'list_scribes',
    {
      description: 'List active and recent Scribes with their status, brief, targets, expiry, cursor, pass count, and direct spend.',
      inputSchema: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: [...SCRIBE_STATUSES], description: 'Optional status filter.' },
        },
      },
    },
    async (agentId, args) => {
      try {
        const statusFilter = optionalEnum(args, 'status', SCRIBE_STATUSES);
        const all = await getScribeRuntime().listScribes();
        const items = statusFilter ? all.filter((s) => s.status === statusFilter) : all;
        return jsonResult({ items, total: items.length });
      } catch (err) {
        // telemetry-exempt: validation and runtime errors are returned as structured MCP results
        return handleToolError(agentId, 'list_scribes', err);
      }
    },
    { group: 'dispatcher', grant: OBSERVE_APP_GRANT },
  );

  // ── Tier 2 Zero-Token Observational Calibration Tool (#4758 PR A) ─────────

  registerGlobalTool(
    'scribe_calibration_summary',
    {
      description:
        'Compute a deterministic, zero-token cross-scribe observational calibration and recurring proposal summary from host-stamped metadata. ' +
        'Reports complete denominators, absent spend as unknown (never 0), and 2+ recurrence proposal candidates without spawning a model or mutating memory/presets.',
      inputSchema: {
        type: 'object',
        properties: {
          scribeIds: { type: 'array', items: { type: 'string' }, description: 'Optional list of scribe ids to include.' },
          projectId: { type: 'string', description: 'Optional project filter.' },
          targetAgentId: { type: 'string', description: 'Optional target agent filter.' },
          machineId: { type: 'string', description: 'Optional machine filter.' },
          fromTs: { type: 'number', description: 'Optional minimum timestamp (epoch ms).' },
          toTs: { type: 'number', description: 'Optional maximum timestamp (epoch ms).' },
          includeHelperEvals: { type: 'boolean', description: 'Optional: include deterministic zero-token local helper-eval rollup metrics (default false).' },
          taskProfile: { type: 'string', enum: [...HELPER_TASK_PROFILES], description: 'Optional helper task profile filter when includeHelperEvals is true.' },
        },
      },
    },
    async (agentId, args) => {
      try {
        const scribeIds = Array.isArray(args.scribeIds)
          ? args.scribeIds.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
          : undefined;
        const summary = await getScribeCalibrationSummary({
          ...(scribeIds && scribeIds.length > 0 ? { scribeIds } : {}),
          projectId: optionalString(args, 'projectId'),
          targetAgentId: optionalString(args, 'targetAgentId'),
          machineId: optionalString(args, 'machineId'),
          fromTs: optionalNumber(args, 'fromTs'),
          toTs: optionalNumber(args, 'toTs'),
          ...(args.includeHelperEvals === true ? { includeHelperEvals: true } : {}),
          ...(args.taskProfile !== undefined ? { taskProfile: optionalEnum(args, 'taskProfile', HELPER_TASK_PROFILES) } : {}),
        });
        return jsonResult(summary);
      } catch (err) {
        // telemetry-exempt: validation and runtime errors are returned as structured MCP results
        return handleToolError(agentId, 'scribe_calibration_summary', err);
      }
    },
    { group: 'dispatcher', grant: OBSERVE_APP_GRANT },
  );

  // ── Tier 2 Opt-In Token-Spending Judge & Shadow Tools (#4758 PR B) ────────

  const JUDGE_BUDGET_SCHEMA = {
    type: 'object',
    properties: {
      maxDurationMs: {
        type: 'number',
        minimum: 10000,
        description: 'Wall-clock budget cap in milliseconds.',
      },
      maxTokens: {
        type: 'number',
        minimum: 1000,
        description: 'Live cumulative token budget cap enforced on usage events.',
      },
    },
  };

  const SHADOW_CANDIDATE_SCHEMA = {
    type: 'object',
    properties: {
      provider: { type: 'string', description: 'Candidate provider id.' },
      model: { type: 'string', description: 'Candidate model id.' },
      effort: { type: 'string', nullable: true, description: 'Optional candidate effort level.' },
    },
    required: ['provider', 'model'],
  };

  const parseBudgetArg = (raw: unknown): ScribeRunBudgetInput | undefined => {
    if (raw === undefined) return undefined;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new McpArgError('budget must be an object with optional maxDurationMs and maxTokens.');
    }
    const obj = raw as Record<string, unknown>;
    return {
      maxDurationMs: optionalNumber(obj, 'maxDurationMs'),
      maxTokens: optionalNumber(obj, 'maxTokens'),
    };
  };

  const parseShadowCandidateArg = (raw: unknown, label: string) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new McpArgError(`${label} must be an object with provider and model.`);
    }
    const obj = raw as Record<string, unknown>;
    const provider = requireString(obj, 'provider');
    const model = requireString(obj, 'model');
    const effort = obj.effort === null ? null : optionalString(obj, 'effort');
    return {
      provider,
      model,
      ...(effort !== undefined ? { effort } : {}),
    };
  };

  registerGlobalTool(
    'scribe_run_synthesis',
    {
      description:
        'Run an opt-in, budget-capped, blinded read-only Tier 2 synthesis judge across Scribes to produce playbooks, retrospectives, and proposal-only recommendations. ' +
        'Off by default (requires synthesisEnabled: true in scribe-settings.json); never auto-applies proposals or mutates memory.',
      inputSchema: {
        type: 'object',
        properties: {
          scribeIds: { type: 'array', items: { type: 'string' }, description: 'Optional list of scribe ids to include.' },
          projectId: { type: 'string', description: 'Optional project filter.' },
          targetAgentId: { type: 'string', description: 'Optional target agent filter.' },
          machineId: { type: 'string', description: 'Optional machine filter.' },
          fromTs: { type: 'number', description: 'Optional minimum timestamp (epoch ms).' },
          toTs: { type: 'number', description: 'Optional maximum timestamp (epoch ms).' },
          includeHelperEvals: { type: 'boolean', description: 'Optional: include blinded local helper-eval rollup metrics in the synthesis evidence packet (default false).' },
          taskProfile: { type: 'string', enum: [...HELPER_TASK_PROFILES], description: 'Optional helper task profile filter when includeHelperEvals is true.' },
          preferredProvider: { type: 'string', description: 'Optional enabled read-only-sandboxed judge provider override.' },
          budget: JUDGE_BUDGET_SCHEMA,
        },
      },
    },
    async (agentId, args) => {
      try {
        const scribeIds = Array.isArray(args.scribeIds)
          ? args.scribeIds.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
          : undefined;
        const result = await getScribeJudgeEngine().runSynthesis({
          // Host always stamps initiator; never read or trust any model-supplied initiatedBy argument.
          initiator: 'mcp_agent',
          callerAgentId: agentId,
          filters: {
            ...(scribeIds && scribeIds.length > 0 ? { scribeIds } : {}),
            projectId: optionalString(args, 'projectId'),
            targetAgentId: optionalString(args, 'targetAgentId'),
            machineId: optionalString(args, 'machineId'),
            fromTs: optionalNumber(args, 'fromTs'),
            toTs: optionalNumber(args, 'toTs'),
            ...(args.includeHelperEvals === true ? { includeHelperEvals: true } : {}),
            ...(args.taskProfile !== undefined ? { taskProfile: optionalEnum(args, 'taskProfile', HELPER_TASK_PROFILES) } : {}),
          },
          preferredProvider: optionalString(args, 'preferredProvider'),
          budget: parseBudgetArg(args.budget),
        });
        return jsonResult(result);
      } catch (err) {
        // telemetry-exempt: validation, disabled, budget, and permission errors are returned as structured MCP results
        return handleToolError(agentId, 'scribe_run_synthesis', err);
      }
    },
    {
      group: 'dispatcher',
      grant: [
        OBSERVE_APP_GRANT,
        { actions: ['agent.create'] as const, target: 'my_helpers' as const, askHandledByTool: true },
      ],
    },
  );

  registerGlobalTool(
    'scribe_run_shadow',
    {
      description:
        'Run an opt-in, budget-capped, blinded read-only Tier 2 shadow comparison between two candidate model configurations. ' +
        'Off by default (requires shadowRunsEnabled: true in scribe-settings.json); blinds hypothesis and evidence on the host and never auto-applies proposals.',
      inputSchema: {
        type: 'object',
        properties: {
          hypothesis: { type: 'string', description: 'Comparison hypothesis to test (blinded on host before reaching the judge).' },
          candidateA: SHADOW_CANDIDATE_SCHEMA,
          candidateB: SHADOW_CANDIDATE_SCHEMA,
          scribeIds: { type: 'array', items: { type: 'string' }, description: 'Optional list of scribe ids to include.' },
          projectId: { type: 'string', description: 'Optional project filter.' },
          targetAgentId: { type: 'string', description: 'Optional target agent filter.' },
          machineId: { type: 'string', description: 'Optional machine filter.' },
          fromTs: { type: 'number', description: 'Optional minimum timestamp (epoch ms).' },
          toTs: { type: 'number', description: 'Optional maximum timestamp (epoch ms).' },
          includeHelperEvals: { type: 'boolean', description: 'Optional: include blinded local helper-eval rollup metrics in the shadow comparison evidence packet (default false).' },
          taskProfile: { type: 'string', enum: [...HELPER_TASK_PROFILES], description: 'Optional helper task profile filter when includeHelperEvals is true.' },
          preferredProvider: { type: 'string', description: 'Optional enabled read-only-sandboxed judge provider override.' },
          budget: JUDGE_BUDGET_SCHEMA,
        },
        required: ['hypothesis', 'candidateA', 'candidateB'],
      },
    },
    async (agentId, args) => {
      try {
        const scribeIds = Array.isArray(args.scribeIds)
          ? args.scribeIds.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
          : undefined;
        const result = await getScribeJudgeEngine().runShadowComparison({
          // Host always stamps initiator; never read or trust any model-supplied initiatedBy argument.
          initiator: 'mcp_agent',
          callerAgentId: agentId,
          hypothesis: requireString(args, 'hypothesis'),
          candidateA: parseShadowCandidateArg(args.candidateA, 'candidateA'),
          candidateB: parseShadowCandidateArg(args.candidateB, 'candidateB'),
          filters: {
            ...(scribeIds && scribeIds.length > 0 ? { scribeIds } : {}),
            projectId: optionalString(args, 'projectId'),
            targetAgentId: optionalString(args, 'targetAgentId'),
            machineId: optionalString(args, 'machineId'),
            fromTs: optionalNumber(args, 'fromTs'),
            toTs: optionalNumber(args, 'toTs'),
            ...(args.includeHelperEvals === true ? { includeHelperEvals: true } : {}),
            ...(args.taskProfile !== undefined ? { taskProfile: optionalEnum(args, 'taskProfile', HELPER_TASK_PROFILES) } : {}),
          },
          preferredProvider: optionalString(args, 'preferredProvider'),
          budget: parseBudgetArg(args.budget),
        });
        return jsonResult(result);
      } catch (err) {
        // telemetry-exempt: validation, disabled, budget, and permission errors are returned as structured MCP results
        return handleToolError(agentId, 'scribe_run_shadow', err);
      }
    },
    {
      group: 'dispatcher',
      grant: [
        OBSERVE_APP_GRANT,
        { actions: ['agent.create'] as const, target: 'my_helpers' as const, askHandledByTool: true },
      ],
    },
  );
}
