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
import { callerGrants, checkScribeToolsCaller } from '../grant-check';
import { isMcpCallerScribe } from '../mcp-call-gate';
import { registerGlobalTool } from '../tool-registry';
import type { McpToolResult } from '../types';
import { deliverToDispatcher } from './dispatcher-delivery';
import { McpArgError, optionalNumber, optionalString, requireString } from './validation';
import { jsonResult } from '../tool-result';
import { booleanField, enumField, numberField, objectSchema, stringField, stringListField } from '../input-schema';

const EVIDENCE_REF_ITEM_SCHEMA = objectSchema({
  eventSeq: numberField('Raw event sequence number.', { minimum: 0 }),
  eventId: stringField('Event identifier.'),
  episodeId: stringField('Episode identifier.'),
  ts: numberField('Timestamp in epoch milliseconds.', { minimum: 0 }),
  agentId: stringField('Observed target agent id.'),
  machineId: stringField('Observed machine id.'),
  projectId: stringField('Observed project id.'),
  provider: { type: 'string', nullable: true, description: 'Host-stamped provider id.' },
  model: { type: 'string', nullable: true, description: 'Host-stamped model id.' },
  effort: { type: 'string', nullable: true, description: 'Host-stamped effort level.' },
  contextWindow: { type: 'string', nullable: true, description: 'Host-stamped context window choice.' },
  excerpt: stringField('Short bounded evidence excerpt.'),
});

const PROPOSED_CHANGE_SCHEMA = objectSchema({
  target: enumField([...PROPOSED_CHANGE_TARGETS], 'Area affected by the proposed change.'),
  summary: stringField('Concise summary of the proposed change.'),
  rationale: stringField('Optional rationale citing supporting evidence.'),
}, ['target', 'summary']);

const COMMON_FILTER_PROPERTIES = {
  scribeId: stringField('Filter to a single scribe id.'),
  targetAgentId: stringField('Filter to a target agent id.'),
  machineId: stringField('Filter to a machine id.'),
  projectId: stringField('Filter to a project id.'),
  provider: stringField('Filter to a host-stamped provider id.'),
  model: stringField('Filter to a host-stamped model id.'),
  effort: stringField('Filter to a host-stamped effort level.'),
  fromTs: numberField('Minimum timestamp in epoch milliseconds.'),
  toTs: numberField('Maximum timestamp in epoch milliseconds.'),
  query: stringField('Keyword or quoted-phrase search filter.'),
  limit: numberField('Maximum items to return (default 20, max 100).', { minimum: 1, maximum: 100 }),
  offset: numberField('Pagination offset (default 0).', { minimum: 0 }),
  maxResponseBytes: numberField('Maximum UTF-8 payload bytes (default 65536).', { minimum: 256, maximum: 262144 }),
};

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
  if (err instanceof ScribeNotAllowedError) {
    return errorResult('not_allowed', err.message);
  }
  if (err instanceof ScribeDisabledError || err instanceof ScribeSynthesisDisabledError || err instanceof ScribeSynthesisInvalidInputError
    || err instanceof ScribeSynthesisBudgetError || err instanceof ScribeSynthesisNotAllowedError) {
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
  const refusal = checkScribeToolsCaller(agentId);
  if (refusal) throw new ScribeNotAllowedError(refusal);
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

function findingFilters(args: Record<string, unknown>) {
  return {
    status: optionalEnum<ScribeFindingStatus>(args, 'status', FINDING_STATUSES),
    severity: optionalEnum<ScribeFindingSeverity>(args, 'severity', FINDING_SEVERITIES),
    category: optionalEnum<ScribeFindingCategory>(args, 'category', FINDING_CATEGORIES),
    confidence: optionalEnum<ScribeFindingConfidence>(args, 'confidence', FINDING_CONFIDENCES),
  };
}

/** A Scribe bound to its own record writes only there. */
function requireOwnScribe(args: Record<string, unknown>, scopedScribeId: string | null, does: string): void {
  const requestedId = requireString(args, 'scribeId');
  if (scopedScribeId && requestedId !== scopedScribeId) {
    throw new ScribeNotAllowedError(`This scribe may only ${does} "${scopedScribeId}".`);
  }
}

/** The evidence filters the summary and judge tools share. `helperEvals` says what including them adds. */
function evidenceFilterProperties(helperEvals: string) {
  return {
    scribeIds: stringListField('Optional list of scribe ids to include.'),
    projectId: stringField('Optional project filter.'),
    targetAgentId: stringField('Optional target agent filter.'),
    machineId: stringField('Optional machine filter.'),
    fromTs: numberField('Optional minimum timestamp (epoch ms).'),
    toTs: numberField('Optional maximum timestamp (epoch ms).'),
    includeHelperEvals: booleanField(`Optional: include ${helperEvals} (default false).`),
    taskProfile: enumField([...HELPER_TASK_PROFILES], 'Optional helper task profile filter when includeHelperEvals is true.'),
  };
}

function evidenceFilters(args: Record<string, unknown>) {
  const scribeIds = Array.isArray(args.scribeIds)
    ? args.scribeIds.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    : [];
  return {
    ...(scribeIds.length > 0 ? { scribeIds } : {}),
    projectId: optionalString(args, 'projectId'),
    targetAgentId: optionalString(args, 'targetAgentId'),
    machineId: optionalString(args, 'machineId'),
    fromTs: optionalNumber(args, 'fromTs'),
    toTs: optionalNumber(args, 'toTs'),
    ...(args.includeHelperEvals === true ? { includeHelperEvals: true } : {}),
    ...(args.taskProfile !== undefined ? { taskProfile: optionalEnum(args, 'taskProfile', HELPER_TASK_PROFILES) } : {}),
  };
}

const SCRIBE_TARGET_ITEM_SCHEMA = objectSchema({
  kind: enumField(['all_readable', 'agent', 'project', 'machine'], 'Target kind.'),
  agentId: stringField('Agent id (required when kind is agent).'),
  projectId: stringField('Project id (required when kind is project).'),
  machineId: stringField('Optional machine fingerprint (required when kind is machine).'),
}, ['kind']);

const SCRIBE_WAKE_POLICY_SCHEMA = objectSchema({
  mode: enumField(['coalesce', 'interval'], 'Batched event wake (coalesce) or periodic check (interval).'),
  coalesceSeconds: numberField('Coalesce window in seconds (10-600).', { minimum: 10, maximum: 600 }),
  maxQuietMinutes: numberField('Optional periodic check or heartbeat interval in minutes.', { minimum: 1, maximum: 1440 }),
  throttle: objectSchema({
    maxRuns: numberField('Maximum passes per sliding window.', { minimum: 1, maximum: 60 }),
    perMinutes: numberField('Sliding window length in minutes.', { minimum: 1, maximum: 10080 }),
  }, ['maxRuns', 'perMinutes']),
}, ['mode']);

const SCRIBE_INACTIVITY_ALERT_ITEM_SCHEMA = objectSchema({
  id: stringField('Unique alert id within this scribe.'),
  kind: enumField(['no_progress', 'waiting_input', 'queue_unpicked'], 'Inactivity condition kind.'),
  thresholdMinutes: numberField('Minutes before alerting the Dispatcher.', { minimum: 1, maximum: 10080 }),
  notifyOnHostOffline: booleanField('Emit a distinct host_offline notice when a remote target host goes offline.'),
}, ['id', 'kind', 'thresholdMinutes']);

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

/** What `start_scribe` and `update_scribe` both take. */
function planArgs(args: Record<string, unknown>) {
  return {
    goals: Array.isArray(args.goals) ? args.goals.filter((g): g is string => typeof g === 'string') : undefined,
    wakePolicy: args.wakePolicy && typeof args.wakePolicy === 'object' ? (args.wakePolicy as ScribeWakePolicy) : undefined,
    inactivityAlerts: parseInactivityAlertsArg(args.inactivityAlerts),
  };
}

const JUDGE_BUDGET_SCHEMA = objectSchema({
  maxDurationMs: numberField('Wall-clock budget cap in milliseconds.', { minimum: 10000 }),
  maxTokens: numberField('Live cumulative token budget cap enforced on usage events.', { minimum: 1000 }),
});

const SHADOW_CANDIDATE_SCHEMA = objectSchema({
  provider: stringField('Candidate provider id.'),
  model: stringField('Candidate model id.'),
  effort: { type: 'string', nullable: true, description: 'Optional candidate effort level.' },
}, ['provider', 'model']);

function parseBudgetArg(raw: unknown): ScribeRunBudgetInput | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new McpArgError('budget must be an object with optional maxDurationMs and maxTokens.');
  }
  const obj = raw as Record<string, unknown>;
  return {
    maxDurationMs: optionalNumber(obj, 'maxDurationMs'),
    maxTokens: optionalNumber(obj, 'maxTokens'),
  };
}

function parseShadowCandidateArg(raw: unknown, label: string) {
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
}

function judgeRequest(agentId: string, args: Record<string, unknown>) {
  return {
    // Host always stamps initiator; never read or trust any model-supplied initiatedBy argument.
    initiator: 'mcp_agent' as const,
    callerAgentId: agentId,
    filters: evidenceFilters(args),
    preferredProvider: optionalString(args, 'preferredProvider'),
    budget: parseBudgetArg(args.budget),
  };
}

type Definition = Parameters<typeof registerGlobalTool>[1];
type Access = Parameters<typeof registerGlobalTool>[3];
type Run<Scope extends unknown[] = []> = (agentId: string, args: Record<string, unknown>, ...scope: Scope) => Promise<unknown>;

/** Register a Scribe tool. `run` gives the value to answer with; whatever it throws is reported by its code. */
function registerScribeTool(name: string, definition: Definition, access: Access, run: Run): void {
  registerGlobalTool(name, definition, async (agentId, args) => {
    try {
      return jsonResult(await run(agentId, args));
    } catch (err) {
      // telemetry-exempt: validation, permission and runtime errors are returned as structured MCP results; the rest is logged there
      return handleToolError(agentId, name, err);
    }
  }, access);
}

export function registerScribeTools(): void {
  const OBSERVE_APP_GRANT = { actions: ['agent.observe'] as const, target: 'app' as const };
  // Autonomous Scribe passes require `agent.create` on `my_helpers` to be Allow;
  // handle `Ask first` inside the tool so it refuses cleanly up front instead of
  // raising a dead-end approval prompt that background passes would still refuse.
  const CREATE_HELPER_GRANT = { actions: ['agent.create'] as const, target: 'my_helpers' as const, askHandledByTool: true as const };

  /** A tool over recorded data. A Scribe with its own record gets that record's id as `scopedScribeId`, before its arguments are read. */
  const dataTool = (name: string, definition: Definition, run: Run<[scopedScribeId: string | null]>) =>
    registerScribeTool(name, definition, { grant: OBSERVE_APP_GRANT }, async (agentId, args) => run(agentId, args, await resolveScopedScribeId(agentId)));
  /** A tool only the Dispatcher controller has. */
  const dispatcherTool = (name: string, grant: Access['grant'], definition: Definition, run: Run) =>
    registerScribeTool(name, definition, { group: 'dispatcher', grant }, run);

  // Ensure the default singleton routes new/escalated findings to the Dispatcher controller first.
  getScribeStore().setFindingRouter(defaultRouteFindingToDispatcher);

  dataTool('scribe_record_episode',
    {
      description:
        'Record a schema-validated Scribe observation episode for a pass. Host stamps timestamp and spend, ' +
        'scrubs secrets automatically, advances the scribe cursor, and enforces bounded episode retention.',
      inputSchema: objectSchema({
        schemaVersion: numberField('Episode schema version (must be 1).', { minimum: 1 }),
        scribeId: stringField('Target scribe identifier.'),
        pass: numberField('Positive pass number.', { minimum: 1 }),
        cursorFrom: numberField('Starting raw event cursor sequence.', { minimum: 0 }),
        cursorTo: numberField('Ending raw event cursor sequence (>= cursorFrom).', { minimum: 0 }),
        summary: stringField('Concise summary of observed activity in this pass.'),
        observedCounts: {
          type: 'object',
          description: 'Structured numeric counts observed during the pass (all values must be non-negative numbers).',
          properties: {
            events: numberField('Total raw events processed.', { minimum: 0 }),
            turns: numberField('Completed turns observed.', { minimum: 0 }),
            failures: numberField('Failed turns or tool errors observed.', { minimum: 0 }),
            waiting: numberField('Waiting interactions observed.', { minimum: 0 }),
            errors: numberField('Agent errors observed.', { minimum: 0 }),
            snapshots: numberField('Helper snapshots observed.', { minimum: 0 }),
          },
          additionalProperties: true,
        },
        openThreads: stringListField('Open threads or hypotheses to carry into the next pass.'),
        evidenceRefs: {
          type: 'array',
          items: EVIDENCE_REF_ITEM_SCHEMA,
          description: 'Structured references to raw events or episodes supporting this pass.',
        },
        findingIds: stringListField('Finding ids created or updated during this pass.'),
        workingNotes: stringField('Optional bounded working notes persisted for the next pass.'),
      }, [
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
      ]),
    },
    async (agentId, args, scopedScribeId) => {
      requireOwnScribe(args, scopedScribeId, 'record episodes for');
      return { episode: await getScribeStore().recordEpisode(args) };
    },
  );

  dataTool('scribe_emit_finding',
    {
      description:
        'Persist a schema-validated Scribe finding with evidence references, sample size, and optional dedup signatureKey. ' +
        'Secrets are scrubbed automatically; new or escalated findings route to the Dispatcher first.',
      inputSchema: objectSchema({
        scribeId: stringField('Owning scribe identifier.'),
        signatureKey: stringField('Optional normalized key for deduplication and suppression.'),
        severity: enumField([...FINDING_SEVERITIES], 'Finding severity: info, warning, or attention.'),
        category: enumField([...FINDING_CATEGORIES], 'Finding category.'),
        confidence: enumField([...FINDING_CONFIDENCES], 'Epistemic confidence: confirmed or hypothesis.'),
        sampleSize: numberField('Sample size n (>= 1).', { minimum: 1 }),
        title: stringField('Short finding headline.'),
        summary: stringField('Evidence-backed finding summary.'),
        evidenceRefs: {
          type: 'array',
          minItems: 1,
          items: EVIDENCE_REF_ITEM_SCHEMA,
          description: 'At least one structured evidence reference.',
        },
        proposedChange: PROPOSED_CHANGE_SCHEMA,
        relatedFindingIds: stringListField('Optional related finding ids.'),
        materialNewEvidence: booleanField('Set true only when material new evidence justifies reopening a dismissed signature.'),
      }, ['scribeId', 'severity', 'category', 'confidence', 'sampleSize', 'title', 'summary', 'evidenceRefs']),
    },
    async (agentId, args, scopedScribeId) => {
      requireOwnScribe(args, scopedScribeId, 'emit findings for');
      return await getScribeStore().emitFinding(args, { callerAgentId: agentId });
    },
  );

  dataTool('scribe_update_finding',
    {
      description:
        'Update an existing Scribe finding status, severity, confidence, recurrence, evidence, or append-only correction. ' +
        'Original title and summary are immutable; append corrections instead.',
      inputSchema: objectSchema({
        findingId: stringField('Target finding identifier.'),
        status: enumField([...FINDING_STATUSES], 'Updated finding status: open, closed, or dismissed.'),
        severity: enumField([...FINDING_SEVERITIES], 'Updated finding severity.'),
        confidence: enumField([...FINDING_CONFIDENCES], 'Updated confidence level.'),
        addSampleSize: numberField('Additional sample count to add.', { minimum: 1 }),
        incrementRecurrence: booleanField('Increment recurrenceCount by 1.'),
        addEvidenceRefs: {
          type: 'array',
          items: EVIDENCE_REF_ITEM_SCHEMA,
          description: 'Additional structured evidence references to append.',
        },
        addRelatedFindingIds: stringListField('Additional related finding ids to link.'),
        proposedChange: PROPOSED_CHANGE_SCHEMA,
        correction: stringField('Append-only correction note (never overwrites original summary).'),
      }, ['findingId']),
    },
    async (agentId, args, scopedScribeId) => {
      const findingId = requireString(args, 'findingId');
      if (scopedScribeId) {
        const existing = await getScribeStore().getFinding(findingId);
        if (!existing || existing.scribeId !== scopedScribeId) {
          throw new ScribeNotAllowedError(`This scribe may only update findings belonging to "${scopedScribeId}".`);
        }
      }
      return await getScribeStore().updateFinding(args, { callerAgentId: agentId });
    },
  );

  dataTool('scribe_search',
    {
      description:
        'Search Scribe findings, episodes, and raw events on demand with bounded paginated excerpts and filters. ' +
        'Requires agent.observe permission.',
      inputSchema: objectSchema({
        ...COMMON_FILTER_PROPERTIES,
        tiers: {
          type: 'array',
          items: { type: 'string', enum: ['raw', 'episodes', 'findings'] },
          description: 'Optional subset of tiers to search (default: all three).',
        },
        status: enumField([...FINDING_STATUSES], 'Filter findings by status.'),
        severity: enumField([...FINDING_SEVERITIES], 'Filter findings by severity.'),
        category: enumField([...FINDING_CATEGORIES], 'Filter findings by category.'),
        confidence: enumField([...FINDING_CONFIDENCES], 'Filter findings by confidence.'),
      }),
    },
    async (agentId, args, scopedScribeId) => {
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
      return await getScribeStore().search({
        ...base,
        ...(tiers ? { tiers } : {}),
        ...findingFilters(args),
      });
    },
  );

  dataTool('scribe_read_raw',
    {
      description:
        'Read paginated, size-capped raw Scribe events and snapshots on demand with optional sequence, metadata, time, and keyword filters.',
      inputSchema: objectSchema({
        ...COMMON_FILTER_PROPERTIES,
        afterSeq: numberField('Return only raw events with sequence > afterSeq.', { minimum: 0 }),
      }),
    },
    async (agentId, args, scopedScribeId) => {
      const base = extractCommonFilters(args, scopedScribeId);
      const afterSeq = optionalNumber(args, 'afterSeq');
      return await getScribeStore().readRaw({
        ...base,
        ...(afterSeq !== undefined ? { afterSeq } : {}),
      });
    },
  );

  dataTool('scribe_read_episodes',
    {
      description:
        'Read paginated, size-capped Scribe episodes on demand with optional metadata, time, and keyword filters.',
      inputSchema: objectSchema({
        ...COMMON_FILTER_PROPERTIES,
        order: enumField(['asc', 'desc'], 'Sort order by timestamp (default desc).'),
      }),
    },
    async (agentId, args, scopedScribeId) => {
      const base = extractCommonFilters(args, scopedScribeId);
      const order = optionalEnum(args, 'order', ['asc', 'desc'] as const);
      return await getScribeStore().readEpisodes({
        ...base,
        ...(order ? { order } : {}),
      });
    },
  );

  dataTool('scribe_list_findings',
    {
      description:
        'List persistent Scribe findings with pagination, size caps, and status, severity, category, confidence, metadata, and keyword filters.',
      inputSchema: objectSchema({
        ...COMMON_FILTER_PROPERTIES,
        status: enumField([...FINDING_STATUSES], 'Filter by finding status.'),
        severity: enumField([...FINDING_SEVERITIES], 'Filter by finding severity.'),
        category: enumField([...FINDING_CATEGORIES], 'Filter by finding category.'),
        confidence: enumField([...FINDING_CONFIDENCES], 'Filter by finding confidence.'),
      }),
    },
    (agentId, args, scopedScribeId) => getScribeStore().listFindings({
      ...extractCommonFilters(args, scopedScribeId),
      ...findingFilters(args),
    }),
  );

  // ── Dispatcher Controller Lifecycle Tools (#4755) ──────────────────────────

  dispatcherTool('start_scribe', [OBSERVE_APP_GRANT, CREATE_HELPER_GRANT],
    {
      description:
        'Start a time-bounded, observe-only Scribe watching target agents, projects, or machines. ' +
        'Runs on a lightweight minimum-level Auto helper woken by a host-owned hidden wake Action with fresh context on every pass.',
      inputSchema: objectSchema({
        id: stringField('Optional safe scribe identifier (generated when omitted).'),
        title: stringField('Short human-readable label for the Scribe card.'),
        brief: stringField('Free-form observation brief ("watching X, optionally looking for Y").'),
        goals: stringListField('Optional focus items or hypotheses to track.'),
        targets: { type: 'array', items: SCRIBE_TARGET_ITEM_SCHEMA, minItems: 1, description: 'Watched targets.' },
        expiresAt: stringField('Required finite ISO 8601 expiry timestamp (at most 7 days ahead).'),
        wakePolicy: SCRIBE_WAKE_POLICY_SCHEMA,
        inactivityAlerts: { type: 'array', items: SCRIBE_INACTIVITY_ALERT_ITEM_SCHEMA, description: 'Optional host-owned deterministic inactivity alerts.' },
        provider: stringField('Optional provider override (resolved at minimum Auto level).'),
        createdBy: enumField(['user', 'dispatcher'], 'Whether requested by the user or started proactively.'),
      }, ['brief', 'targets', 'expiresAt']),
    },
    (agentId, args) => getScribeRuntime().startScribe({
      id: optionalString(args, 'id'),
      title: optionalString(args, 'title'),
      brief: requireString(args, 'brief'),
      targets: parseTargetsArg(args.targets),
      expiresAt: requireString(args, 'expiresAt'),
      ...planArgs(args),
      provider: optionalString(args, 'provider'),
      createdBy: optionalEnum(args, 'createdBy', ['user', 'dispatcher'] as const),
      callerAgentId: agentId,
    }),
  );

  dispatcherTool('update_scribe', [OBSERVE_APP_GRANT, CREATE_HELPER_GRANT],
    {
      description: 'Update an active or paused Scribe brief, goals, expiry, wake policy, or inactivity alerts.',
      inputSchema: objectSchema({
        scribeId: stringField('Scribe identifier.'),
        title: stringField('Updated short title.'),
        brief: stringField('Updated observation brief.'),
        goals: stringListField('Updated goals list.'),
        expiresAt: stringField('Updated finite ISO 8601 expiry timestamp.'),
        wakePolicy: SCRIBE_WAKE_POLICY_SCHEMA,
        inactivityAlerts: { type: 'array', items: SCRIBE_INACTIVITY_ALERT_ITEM_SCHEMA, description: 'Updated inactivity alerts.' },
      }, ['scribeId']),
    },
    (agentId, args) => getScribeRuntime().updateScribe(requireString(args, 'scribeId'), {
      title: optionalString(args, 'title'),
      brief: optionalString(args, 'brief'),
      expiresAt: optionalString(args, 'expiresAt'),
      ...planArgs(args),
      callerAgentId: agentId,
    }),
  );

  dispatcherTool('extend_scribe', [OBSERVE_APP_GRANT, CREATE_HELPER_GRANT],
    {
      description: 'Extend a running Scribe expiry by a new ISO 8601 timestamp or additional minutes (capped at 7 days from now).',
      inputSchema: objectSchema({
        scribeId: stringField('Scribe identifier.'),
        expiresAt: stringField('New finite ISO 8601 expiry timestamp.'),
        addMinutes: numberField('Minutes to add to the current expiry.', { minimum: 1, maximum: 10080 }),
      }, ['scribeId']),
    },
    (agentId, args) => getScribeRuntime().extendScribe(requireString(args, 'scribeId'), {
      expiresAt: optionalString(args, 'expiresAt'),
      addMinutes: optionalNumber(args, 'addMinutes'),
      callerAgentId: agentId,
    }),
  );

  dispatcherTool('stop_scribe', OBSERVE_APP_GRANT,
    {
      description:
        'Stop a Scribe early, remove its hidden wake Action, unregister inactivity alerts, and dispose its helper while retaining all open findings.',
      inputSchema: objectSchema({
        scribeId: stringField('Scribe identifier.'),
        runWrapUp: booleanField('Optionally run one final wrap-up pass if unread events remain.'),
      }, ['scribeId']),
    },
    (agentId, args) => getScribeRuntime().stopScribe(requireString(args, 'scribeId'), {
      runWrapUp: args.runWrapUp === true,
      reason: 'stopped',
    }),
  );

  dispatcherTool('list_scribes', OBSERVE_APP_GRANT,
    {
      description: 'List active and recent Scribes with their status, brief, targets, expiry, cursor, pass count, and direct spend.',
      inputSchema: objectSchema({
        status: enumField([...SCRIBE_STATUSES], 'Optional status filter.'),
      }),
    },
    async (agentId, args) => {
      const statusFilter = optionalEnum(args, 'status', SCRIBE_STATUSES);
      const all = await getScribeRuntime().listScribes();
      const items = statusFilter ? all.filter((s) => s.status === statusFilter) : all;
      return { items, total: items.length };
    },
  );

  // ── Tier 2 Zero-Token Observational Calibration Tool (#4758 PR A) ─────────

  dispatcherTool('scribe_calibration_summary', OBSERVE_APP_GRANT,
    {
      description:
        'Compute a deterministic, zero-token cross-scribe observational calibration and recurring proposal summary from host-stamped metadata. ' +
        'Reports complete denominators, absent spend as unknown (never 0), and 2+ recurrence proposal candidates without spawning a model or mutating memory/presets.',
      inputSchema: objectSchema({
        ...evidenceFilterProperties('deterministic zero-token local helper-eval rollup metrics, with later changes that may have fixed merged work (candidates from local git history, not confirmed defects: roughly 4 to 5 in 10 ordinary merged pull requests have one)'),
      }),
    },
    (agentId, args) => getScribeCalibrationSummary(evidenceFilters(args)),
  );

  // ── Tier 2 Opt-In Token-Spending Judge & Shadow Tools (#4758 PR B) ────────

  dispatcherTool('scribe_run_synthesis', [OBSERVE_APP_GRANT, CREATE_HELPER_GRANT],
    {
      description:
        'Run an opt-in, budget-capped, blinded read-only Tier 2 synthesis judge across Scribes to produce playbooks, retrospectives, and proposal-only recommendations. ' +
        'Off by default (requires synthesisEnabled: true in scribe-settings.json); never auto-applies proposals or mutates memory.',
      inputSchema: objectSchema({
        ...evidenceFilterProperties('blinded local helper-eval rollup metrics in the synthesis evidence packet'),
        preferredProvider: stringField('Optional enabled read-only-sandboxed judge provider override.'),
        budget: JUDGE_BUDGET_SCHEMA,
      }),
    },
    (agentId, args) => getScribeJudgeEngine().runSynthesis(judgeRequest(agentId, args)),
  );

  dispatcherTool('scribe_run_shadow', [OBSERVE_APP_GRANT, CREATE_HELPER_GRANT],
    {
      description:
        'Run an opt-in, budget-capped, blinded read-only Tier 2 shadow comparison between two candidate model configurations. ' +
        'Off by default (requires shadowRunsEnabled: true in scribe-settings.json); blinds hypothesis and evidence on the host and never auto-applies proposals.',
      inputSchema: objectSchema({
        hypothesis: stringField('Comparison hypothesis to test (blinded on host before reaching the judge).'),
        candidateA: SHADOW_CANDIDATE_SCHEMA,
        candidateB: SHADOW_CANDIDATE_SCHEMA,
        ...evidenceFilterProperties('blinded local helper-eval rollup metrics in the shadow comparison evidence packet'),
        preferredProvider: stringField('Optional enabled read-only-sandboxed judge provider override.'),
        budget: JUDGE_BUDGET_SCHEMA,
      }, ['hypothesis', 'candidateA', 'candidateB']),
    },
    (agentId, args) => getScribeJudgeEngine().runShadowComparison({
      hypothesis: requireString(args, 'hypothesis'),
      candidateA: parseShadowCandidateArg(args.candidateA, 'candidateA'),
      candidateB: parseShadowCandidateArg(args.candidateB, 'candidateB'),
      ...judgeRequest(agentId, args),
    }),
  );
}
