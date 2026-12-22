/**
 * Annex opt-in shared local quota forecasting host & lazy peer cache (#5935 Phase 2).
 *
 * Mirrors `handoff-capacity-host.ts` strictly:
 * - Feature-gated by `'quota-forecasts'` in `CONTROL_FEATURES` (never uses `/network`).
 * - Bounded, read-only `POST /api/v1/network/quota-forecast` (32 KiB max, 30 req/min per peer).
 * - Strict allowlisted parsing with zero account/email/path leakage.
 * - Zero paid probes, zero CLI launches, zero idle polling, and zero `setTimeout` timers.
 */

import {
  AUTO_CANDIDATE_PROVIDERS,
  antigravityBucketWindowName,
  antigravityGroupForModel,
  isLastResortProvider,
  type QuotaView,
} from '../../shared/helper-routing';
import { providerDescriptor } from '../../shared/providers/descriptors';
import {
  PEER_FORECAST_FAILURE_BACKOFF_MS,
  PEER_FORECAST_MAX_AGE_MS,
  PEER_FORECAST_MAX_POOLS,
  PEER_FORECAST_MAX_RESPONSE_BYTES,
  PEER_FORECAST_RATE_LIMIT,
  PEER_FORECAST_REFRESH_MS,
  parseAnnexQuotaForecastSnapshot,
  type AnnexQuotaForecastSnapshot,
  type PeerFiveHourSnapshot,
  type PeerPoolForecast,
} from '../../shared/helper-quota-pacing';
import { peerAgreedFeature } from './annex-control';
import { getOrCreateIdentity } from './annex-identity';
import { getSharedQuotaPools, sharedQuotaPeersForProvider } from './annex-settings';
import { listDevices } from './annex-devices';
import { canReachMachine, postToMachine } from './annex-client';
import { agentRegistry } from './agent-registry';
import { isHeadless } from './headless-manager';
import { getAgentRuntime } from './agent-runtime';
import { peekCachedDurableConfig } from './agent-config';
import { knownAgent } from './app-event-sources';
import { peekProviderQuota, peekQuotaCalibrationPlan } from './provider-quota';
import { quotaHistoryV2 } from './quota-history';
import { appLog } from './log-service';
import {
  computeBurnDecomposition,
  setQuotaForecastHostBridge,
  type ConfiguredPeerForecast,
} from './quota-burn-forecast';

const MAX_RATE_PEERS = 200;
const MAX_CACHED_PEERS = 200;

interface LocalActivityCounts {
  fixedActive: number;
  helperActive: number;
}

function toBp(percent: number | null | undefined): number | undefined {
  return typeof percent === 'number' && Number.isFinite(percent) && percent >= 0 && percent <= 100
    ? Math.round(percent * 100)
    : undefined;
}

function toMs(iso: string | null | undefined): number | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
}

function liveSessionModel(agentId: string, savedModel?: string): string | undefined {
  const runtime = getAgentRuntime(agentId);
  let liveModel: string | null | undefined;
  for (const event of runtime?.getSessionControlEvents?.() ?? []) {
    if ((event.type === 'session_started' || event.type === 'session_info') && event.data.model !== undefined) {
      liveModel = event.data.model;
    } else if (event.type === 'model_changed') {
      liveModel = event.data.modelId;
    }
  }
  const chosen = liveModel !== undefined ? liveModel : savedModel;
  return chosen && chosen !== 'default' ? chosen : undefined;
}

/**
 * Synchronous, in-memory active fixed vs. helper counts for a provider (and optional
 * Antigravity pool). Never spawns a CLI or touches disk.
 */
export function localActivePoolCounts(provider: string, pool = 'default', quota?: QuotaView): LocalActivityCounts {
  const counts: LocalActivityCounts = { fixedActive: 0, helperActive: 0 };
  const buckets = quota?.buckets ?? [];
  for (const [id, reg] of agentRegistry.getAllRegistrations()) {
    if ((reg.orchestrator as string) !== provider) continue;
    const runtime = getAgentRuntime(id);
    const active = reg.runtime === 'headless'
      ? isHeadless(id)
      : !!runtime?.isRunning();
    if (!active) continue;
    const known = knownAgent(id);
    const config = peekCachedDurableConfig(reg.projectPath, id);
    if (providerDescriptor(provider)?.helperRouting.quotaPools && pool !== 'default' && buckets.length > 0) {
      const model = liveSessionModel(id, config?.model);
      const group = model ? antigravityGroupForModel(model, buckets) : undefined;
      if (!group || group !== pool) continue;
    }
    const isHelper = !!(known?.parentAgentId || known?.controllerHelper || config?.parentAgentId);
    if (isHelper) counts.helperActive++;
    else counts.fixedActive++;
  }
  return counts;
}

function buildPoolsForProvider(provider: string, now: number): PeerPoolForecast[] {
  if (isLastResortProvider(provider)) return [];
  const quota = peekProviderQuota(provider, { now });
  if (quota.state === 'unknown') return [];
  const asOfMs = toMs(quota.asOf);
  if (asOfMs === undefined) return [];

  const calibrationPlan = peekQuotaCalibrationPlan(provider, now)?.plan ?? null;
  const history = quotaHistoryV2(provider);
  const out: PeerPoolForecast[] = [];

  if (providerDescriptor(provider)?.helperRouting.quotaPools && quota.buckets?.length) {
    const groups = [...new Set(quota.buckets.map((b) => b.group))];
    for (const group of groups) {
      const inGroup = quota.buckets.filter((b) => b.group === group);
      const weeklyBucket = inGroup.find((b) => antigravityBucketWindowName(b.window) === 'week');
      if (!weeklyBucket) continue;
      const usedBp = toBp(weeklyBucket.usedPercent);
      if (usedBp === undefined) continue;
      const resetsAtMs = toMs(weeklyBucket.resetsAt) ?? null;
      const windowKey = `bucket:${group}|${weeklyBucket.window}|${weeklyBucket.bucket}`;
      const counts = localActivePoolCounts(provider, group, quota);
      const decomposition = computeBurnDecomposition({
        provider,
        pool: group,
        windowKey,
        now,
        usedBp,
        ceilingBp: 10_000,
        resetsAtMs,
        samples: history[windowKey] ?? [],
        activeFixedCount: counts.fixedActive,
        activeHelperCount: counts.helperActive,
      });

      const fiveBucket = inGroup.find((b) => antigravityBucketWindowName(b.window) === '5h');
      const fiveUsedBp = toBp(fiveBucket?.usedPercent);
      const fiveHour: PeerFiveHourSnapshot | undefined = fiveUsedBp !== undefined
        ? {
          usedBp: fiveUsedBp,
          resetsAtMs: toMs(fiveBucket?.resetsAt) ?? null,
          ...(fiveBucket?.limitReached && { limitReached: true }),
        }
        : undefined;

      out.push({
        provider,
        pool: group,
        calibrationPlan,
        windowKey,
        asOfMs,
        usedBp,
        resetsAtMs,
        ...(weeklyBucket.limitReached && { limitReached: true }),
        activeFixedCount: counts.fixedActive,
        activeHelperCount: counts.helperActive,
        fixedRateBpPerHr: decomposition.fixedRateBpPerHr,
        helperRateBpPerHr: decomposition.helperRateBpPerHr,
        residualRateBpPerHr: decomposition.residualRateBpPerHr,
        totalRateBpPerHr: decomposition.totalRateBpPerHr,
        confidence: decomposition.confidence,
        ...(fiveHour && { fiveHour }),
      });
    }
    return out;
  }

  const weekly = quota.weekly;
  const usedBp = toBp(weekly?.usedPercent);
  if (usedBp === undefined) return [];
  const resetsAtMs = toMs(weekly?.resetsAt) ?? null;
  const windowKey = 'weekly';
  const counts = localActivePoolCounts(provider, 'default', quota);
  const decomposition = computeBurnDecomposition({
    provider,
    pool: 'default',
    windowKey,
    now,
    usedBp,
    ceilingBp: 10_000,
    resetsAtMs,
    samples: history[windowKey] ?? [],
    activeFixedCount: counts.fixedActive,
    activeHelperCount: counts.helperActive,
  });

  const fiveUsedBp = toBp(quota.fiveHour?.usedPercent);
  const fiveHour: PeerFiveHourSnapshot | undefined = fiveUsedBp !== undefined
    ? {
      usedBp: fiveUsedBp,
      resetsAtMs: toMs(quota.fiveHour?.resetsAt) ?? null,
      ...(quota.fiveHour?.limitReached && { limitReached: true }),
    }
    : undefined;

  out.push({
    provider,
    pool: 'default',
    calibrationPlan,
    windowKey,
    asOfMs,
    usedBp,
    resetsAtMs,
    ...(weekly?.limitReached && { limitReached: true }),
    activeFixedCount: counts.fixedActive,
    activeHelperCount: counts.helperActive,
    fixedRateBpPerHr: decomposition.fixedRateBpPerHr,
    helperRateBpPerHr: decomposition.helperRateBpPerHr,
    residualRateBpPerHr: decomposition.residualRateBpPerHr,
    totalRateBpPerHr: decomposition.totalRateBpPerHr,
    confidence: decomposition.confidence,
    ...(fiveHour && { fiveHour }),
  });
  return out;
}

/**
 * Sample this machine's local quota burn forecast strictly from in-memory cached
 * quota readings and local numeric history. Zero CLI probes, zero account IDs.
 */
export function sampleLocalQuotaForecast(now = Date.now()): AnnexQuotaForecastSnapshot {
  const machine = getOrCreateIdentity().fingerprint.toLowerCase();
  const pools: PeerPoolForecast[] = [];
  for (const provider of AUTO_CANDIDATE_PROVIDERS) {
    pools.push(...buildPoolsForProvider(provider, now));
  }
  const bounded = pools.slice(0, PEER_FORECAST_MAX_POOLS);
  let snapshot = parseAnnexQuotaForecastSnapshot({
    version: 1,
    machine,
    generatedAtMs: Math.max(0, Math.floor(now)),
    pools: bounded,
  });
  // Enforce the 32 KiB wire ceiling deterministically.
  while (snapshot.pools.length > 0 && Buffer.byteLength(JSON.stringify(snapshot), 'utf8') > PEER_FORECAST_MAX_RESPONSE_BYTES) {
    snapshot = parseAnnexQuotaForecastSnapshot({
      ...snapshot,
      pools: snapshot.pools.slice(0, snapshot.pools.length - 1),
    });
  }
  return snapshot;
}

/** Per authenticated member, before sampling. Bounded even with a hostile peer. */
const inboundRates = new Map<string, number[]>();

/**
 * Inbound `POST /api/v1/network/quota-forecast` handler, mirroring `receiveCapacityProbe`.
 * Validates empty request body, enforces 30 req/min per-peer rate limit, checks
 * current `'quota-forecasts'` feature negotiation, and returns a bounded allowlisted snapshot.
 */
export async function receiveQuotaForecastProbe(
  machine: string,
  raw: unknown,
  now = Date.now(),
  agreed: (machine: string) => boolean = (m) => peerAgreedFeature(m, 'quota-forecasts'),
): Promise<AnnexQuotaForecastSnapshot> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length > 0) {
    throw new Error('Invalid quota forecast request.');
  }
  const times = (inboundRates.get(machine) ?? []).filter((at) => now >= at && now - at < PEER_FORECAST_RATE_LIMIT.windowMs);
  if (times.length >= PEER_FORECAST_RATE_LIMIT.calls) {
    throw new Error('Quota forecast rate limit reached.');
  }
  for (const [key, values] of inboundRates) {
    if (values.every((at) => now - at >= PEER_FORECAST_RATE_LIMIT.windowMs)) inboundRates.delete(key);
  }
  if (!inboundRates.has(machine) && inboundRates.size >= MAX_RATE_PEERS) {
    throw new Error('Quota forecast rate limit reached.');
  }
  inboundRates.set(machine, [...times, now]);
  if (!agreed(machine)) {
    throw new Error('Quota forecasts feature not negotiated.');
  }
  const snapshot = sampleLocalQuotaForecast(now);
  if (!agreed(machine)) {
    throw new Error('Quota forecasts feature not negotiated.');
  }
  return snapshot;
}

// ── Outbound lazy peer cache (in-memory only, activity/Auto-gated) ───────

interface CachedPeerSnapshot {
  fetchedAtMs: number;
  snapshot: AnnexQuotaForecastSnapshot;
}

const peerCache = new Map<string, CachedPeerSnapshot>();
const peerInflight = new Map<string, Promise<void>>();
/** Timestamp of last failed/invalid probe per peer for bounded failure backoff (zero timers). */
const peerFailureBackoff = new Map<string, number>();

function evictStaleCache(now: number): void {
  for (const [machine, entry] of peerCache) {
    if (now < entry.fetchedAtMs || now - entry.snapshot.generatedAtMs > PEER_FORECAST_MAX_AGE_MS) {
      peerCache.delete(machine);
    }
  }
  for (const [machine, failedAtMs] of peerFailureBackoff) {
    if (now < failedAtMs || now - failedAtMs >= PEER_FORECAST_FAILURE_BACKOFF_MS) {
      peerFailureBackoff.delete(machine);
    }
  }
}

function recordPeerFailure(machine: string, now: number): void {
  if (peerFailureBackoff.size >= MAX_CACHED_PEERS && !peerFailureBackoff.has(machine)) {
    const oldest = peerFailureBackoff.keys().next().value;
    if (oldest !== undefined) peerFailureBackoff.delete(oldest);
  }
  peerFailureBackoff.set(machine, now);
}

function desktopMemberSet(): Set<string> {
  const members = new Set<string>();
  for (const device of listDevices()) {
    if (device.role === 'member' && device.kind !== 'phone') {
      members.add(device.fingerprint.toLowerCase());
    }
  }
  return members;
}

/**
 * Lazily refresh in-memory peer quota forecast snapshots for explicitly opted-in
 * `sharedQuotaPools` peers on a gentle 5-minute cadence with single-flight
 * coalescing and timestamp-based 60s failure backoff (zero timers). Callers on
 * the Auto start critical path trigger this asynchronously without awaiting so a
 * slow or hanging peer never stalls local starts.
 */
export async function refreshSharedPeerForecasts(
  nowOrClock: number | (() => number) = Date.now,
): Promise<void> {
  const clock = typeof nowOrClock === 'function' ? nowOrClock : () => nowOrClock;
  const now = clock();
  const sharedPools = getSharedQuotaPools();
  const configuredMachines = Object.keys(sharedPools);
  if (configuredMachines.length === 0) return;

  evictStaleCache(now);
  const members = desktopMemberSet();
  const tasks: Promise<void>[] = [];

  for (const machine of configuredMachines) {
    if (!members.has(machine)) continue;
    if (!canReachMachine(machine)) continue;
    if (!peerAgreedFeature(machine, 'quota-forecasts')) continue;

    const failedAtMs = peerFailureBackoff.get(machine);
    if (failedAtMs !== undefined && now >= failedAtMs && now - failedAtMs < PEER_FORECAST_FAILURE_BACKOFF_MS) {
      continue;
    }

    const cached = peerCache.get(machine);
    if (cached && now >= cached.fetchedAtMs && now - cached.fetchedAtMs < PEER_FORECAST_REFRESH_MS
      && now - cached.snapshot.generatedAtMs <= PEER_FORECAST_MAX_AGE_MS) {
      continue;
    }

    const existing = peerInflight.get(machine);
    if (existing) {
      tasks.push(existing);
      continue;
    }

    const job = (async () => {
      try {
        const response = await postToMachine(
          machine,
          '/api/v1/network/quota-forecast',
          {},
          { maxResponseBytes: PEER_FORECAST_MAX_RESPONSE_BYTES },
        );
        const completedAtMs = clock();
        if (response.status !== 200) {
          recordPeerFailure(machine, completedAtMs);
          return;
        }
        const parsed = parseAnnexQuotaForecastSnapshot(response.body);
        if (parsed.machine !== machine) {
          recordPeerFailure(machine, completedAtMs);
          return;
        }
        if (peerCache.size >= MAX_CACHED_PEERS && !peerCache.has(machine)) {
          const oldest = peerCache.keys().next().value;
          if (oldest !== undefined) peerCache.delete(oldest);
        }
        peerFailureBackoff.delete(machine);
        peerCache.set(machine, { fetchedAtMs: completedAtMs, snapshot: parsed });
      } catch (err) {
        // telemetry-exempt: logged; offline/unresponsive peer degrades cleanly to partial coverage with backoff.
        recordPeerFailure(machine, clock());
        appLog('core:usage', 'warn', 'Could not read peer quota forecast', {
          meta: { error: err instanceof Error ? err.name : 'unknown' },
        });
      }
    })().finally(() => {
      if (peerInflight.get(machine) === job) peerInflight.delete(machine);
    });

    peerInflight.set(machine, job);
    tasks.push(job);
  }

  if (tasks.length > 0) await Promise.all(tasks);
}

/**
 * Synchronous, fail-closed read of configured shared-pool peers for `provider`.
 * Returns `[]` immediately when `sharedQuotaPools` has no peers opted in for `provider`.
 */
export function readCachedPeerForecastsForProvider(
  provider: string,
  now = Date.now(),
): ConfiguredPeerForecast[] {
  const configured = sharedQuotaPeersForProvider(provider);
  if (configured.length === 0) return [];

  evictStaleCache(now);
  const members = desktopMemberSet();
  const out: ConfiguredPeerForecast[] = [];

  for (const machine of configured) {
    if (!members.has(machine) || !canReachMachine(machine)) {
      out.push({ machine, status: 'offline' });
      continue;
    }
    if (!peerAgreedFeature(machine, 'quota-forecasts')) {
      out.push({ machine, status: 'unsupported' });
      continue;
    }
    const cached = peerCache.get(machine);
    if (!cached || now - cached.snapshot.generatedAtMs > PEER_FORECAST_MAX_AGE_MS) {
      out.push({ machine, status: 'stale' });
      continue;
    }
    out.push({ machine, status: 'fresh', snapshot: cached.snapshot });
  }
  return out;
}

/** Test-only helper to seed or clear peer forecast state cleanly. */
export function _resetQuotaForecastHostForTesting(): void {
  inboundRates.clear();
  peerCache.clear();
  peerInflight.clear();
  peerFailureBackoff.clear();
}

setQuotaForecastHostBridge({
  readCachedPeerForecastsForProvider,
  localActivePoolCounts,
  triggerSharedPeerForecastRefresh: () => {
    if (Object.keys(getSharedQuotaPools()).length === 0) return;
    void refreshSharedPeerForecasts().catch((err: unknown) => {
      // telemetry-exempt: logged; unreachable peer degrades cleanly to partial/local-only forecasting.
      appLog('core:usage', 'warn', 'Auto: could not refresh shared peer quota forecasts', {
        meta: { error: err instanceof Error ? err.name : 'unknown' },
      });
    });
  },
});
