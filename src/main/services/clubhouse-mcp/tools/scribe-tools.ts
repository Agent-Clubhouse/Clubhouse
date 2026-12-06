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

import { getDispatcherAgentId, isDispatcherEnabled } from '../../dispatcher/dispatcher-service';
import { appLog } from '../../log-service';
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
  ScribeValidationError,
  type ScribeFindingCategory,
  type ScribeFindingConfidence,
  type ScribeFindingSeverity,
  type ScribeFindingStatus,
} from '../../scribe/scribe-types';
import { callerGrants } from '../grant-check';
import { isMcpCallerScribe } from '../mcp-call-gate';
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

export function registerScribeTools(): void {
  const OBSERVE_APP_GRANT = { actions: ['agent.observe'] as const, target: 'app' as const };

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
}
