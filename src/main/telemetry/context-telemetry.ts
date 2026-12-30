import { CONTEXT_SNAPSHOT_EVENT, type ContextTelemetryRecord } from '../../shared/context-telemetry';
import { ATTR, type TelAttr } from '../../shared/telemetry/attributes';
import { exactModel } from '../../shared/telemetry/model-values';
import { isTelemetryActive, tel } from './facade';
import { modelFamily } from './spawn-telemetry';

export interface ContextTelemetryIds {
  agentId: string;
  projectId?: string;
  sessionId?: string;
}

const counts = [
  ['sessionAgeMs', ATTR.contextSessionAgeMs],
  ['contextWindowTokens', ATTR.contextWindowTokens],
  ['usedTokens', ATTR.contextUsedTokens],
  ['inputTokens', ATTR.contextInputTokens],
  ['cachedInputTokens', ATTR.contextCachedInputTokens],
  ['outputTokens', ATTR.contextOutputTokens],
  ['cacheWriteTokens', ATTR.contextCacheWriteTokens],
  ['compactAtTokens', ATTR.contextCompactAtTokens],
  ['compactionBeforeTokens', ATTR.contextCompactionBeforeTokens],
  ['compactionAfterTokens', ATTR.contextCompactionAfterTokens],
] as const;

export function recordContextSnapshot(record: ContextTelemetryRecord, ids: ContextTelemetryIds): void {
  // Like other signals, production follows local recording. The facade gates egress.
  if (!isTelemetryActive()) return;
  const attrs: TelAttr[] = [
    ATTR.contextEventKind(record.eventKind),
    ATTR.contextAgentRole(record.role),
    ATTR.contextAgentState(record.state),
    // The telemetry pipeline HMACs opaque ids with the install salt.
    ATTR.agentIdHash(ids.agentId),
  ];
  if (ids.sessionId) attrs.push(ATTR.contextSessionIdHash(ids.sessionId));
  if (ids.projectId) attrs.push(ATTR.contextProjectIdHash(ids.projectId));
  if (record.provider !== null) attrs.push(ATTR.orchestrator(record.provider));
  if (record.model !== null) {
    const model = record.model.slice(record.model.indexOf('/') + 1);
    attrs.push(ATTR.modelExact(exactModel(model)), ATTR.modelFamily(modelFamily(model)));
  }
  if (record.compactionTrigger !== null) attrs.push(ATTR.contextCompactionTrigger(record.compactionTrigger));
  if (record.fillRatio !== null) attrs.push(ATTR.contextFillRatioBp(Math.round(record.fillRatio * 10_000)));
  for (const [field, attr] of counts) {
    const value = record[field];
    if (value !== null) attrs.push(attr(value));
  }
  tel.event(CONTEXT_SNAPSHOT_EVENT, attrs);
}

type ManualCompactionObserver = (agentId: string, sessionId: string) => (() => void) | undefined;
let observeManualCompaction: ManualCompactionObserver | undefined;

/** Installed by the log on startup so chat runtime does not load the collector. */
export function setManualCompactionObserver(observer?: ManualCompactionObserver): void {
  observeManualCompaction = observer;
}

export function recordManualCompactionTrigger(agentId: string, sessionId: string): (() => void) | undefined {
  return observeManualCompaction?.(agentId, sessionId);
}
