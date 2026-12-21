import { execFile } from 'child_process';
import { resolveProcessLaunch } from '../util/process-launch';
import { QUOTA_CALIBRATION_PLANS } from '../../shared/helper-burn-pressure';
/**
 * Plan limits from each CLI's own protocol (#2671). Every probe spawns the
 * user's CLI, completes the handshake, asks one read-only question and kills the
 * process. None sends a prompt, so none costs tokens.
 *
 * - Claude Code: the stream-json control request `get_usage`, with
 *   `skip_behaviors`. The SDK labels it experimental, so anything unexpected in a
 *   reply reads as "couldn't read" and never as a number.
 * - Codex: app-server's `account/rateLimits/read`.
 *
 * Only the limit fields are read, by name. Everything else in a reply (account
 * ids and spend) is dropped here. Only a closed plan-class enum is retained locally for calibration partitioning.
 */

import type { ChildProcess } from 'child_process';
import { ClaudeStreamTransport } from '../chat/claude/stream-transport';
import { spawnClaude } from '../chat/claude/spawn';
import { killStructuredChild, resolveStructuredSpawn } from './adapters/structured-spawn';
import { CodexAppServerClient } from './adapters/codex-app-server-client';
import type { RateLimitSnapshot } from './adapters/codex-protocol';
import type { PlanQuotaReading, QuotaWindow } from '../../shared/helper-routing';
import { buildCliSpawnEnv } from '../util/shell';
import type { ModelProbeContext } from './model-probes';

/** A reply that isn't the shape we know. The service treats it as a failed read. */
export class QuotaShapeError extends Error {}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const percent = (v: number): number => Math.round(Math.min(100, Math.max(0, v)));

// ── Claude Code ──────────────────────────────────────────────────────────

const CLAUDE_WINDOWS: Record<string, string> = {
  five_hour: '5h',
  seven_day: 'week',
  seven_day_opus: 'week_opus',
  seven_day_sonnet: 'week_sonnet',
};

function epochMs(v: unknown): number | undefined {
  if (typeof v !== 'string') return undefined;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : undefined;
}

function claudeWindow(name: string, raw: Record<string, unknown>, asOf: number): QuotaWindow {
  const resetsAt = epochMs(raw.resets_at);
  return {
    name,
    ...(finite(raw.utilization) && { usedPercent: percent(raw.utilization) }),
    ...(resetsAt !== undefined && { resetsAt }),
    asOf,
  };
}

/** Limits from a `get_usage` reply. Throws QuotaShapeError on anything it doesn't recognize. */
export function parseClaudeUsage(reply: unknown, asOf: number): PlanQuotaReading {
  if (!isObj(reply) || typeof reply.rate_limits_available !== 'boolean') throw new QuotaShapeError('get_usage had no rate_limits_available');
  if (!reply.rate_limits_available) return { kind: 'not_applicable' };
  if (!isObj(reply.rate_limits)) throw new QuotaShapeError('get_usage had no rate_limits');
  const windows: QuotaWindow[] = [];
  for (const [key, name] of Object.entries(CLAUDE_WINDOWS)) {
    const raw = reply.rate_limits[key];
    if (raw === null || raw === undefined) continue;
    if (!isObj(raw)) throw new QuotaShapeError(`get_usage ${key} wasn't an object`);
    windows.push(claudeWindow(name, raw, asOf));
  }
  const scoped = reply.rate_limits.model_scoped;
  if (Array.isArray(scoped)) {
    for (const raw of scoped) {
      if (isObj(raw) && typeof raw.display_name === 'string' && raw.display_name) windows.push(claudeWindow(`week:${raw.display_name}`, raw, asOf));
    }
  }
  const calibrationPlan = QUOTA_CALIBRATION_PLANS.find((plan) => plan === reply.subscription_type);
  return { kind: 'windows', windows, ...(calibrationPlan && { calibrationPlan }) };
}

export async function probeClaudeQuota(ctx: ModelProbeContext): Promise<PlanQuotaReading> {
  let child: ChildProcess | undefined;
  const transport = new ClaudeStreamTransport(
    { binary: ctx.binary, cwd: ctx.cwd, permissionMode: 'default', includePartialMessages: false, env: ctx.env, signal: ctx.signal, log: ctx.log },
    (opts) => (child = spawnClaude(opts)),
  );
  try {
    // Completes `initialize`, as the model probe does. No user message is written.
    await transport.start();
    return parseClaudeUsage(await transport.planUsage(), Date.now());
  } finally {
    if (child) await killStructuredChild(child);
  }
}

// ── Codex ────────────────────────────────────────────────────────────────

const WEEK_MINUTES = 10_080;
const FIVE_HOUR_MINUTES = 300;

function codexWindowName(minutes: number | null | undefined): string {
  if (minutes === WEEK_MINUTES) return 'week';
  if (minutes === FIVE_HOUR_MINUTES) return '5h';
  return finite(minutes) ? `${minutes}m` : 'window';
}

/**
 * Limits from `account/rateLimits/read`. `primary` isn't always the shorter
 * window (on one login it was the week), so a window is named by its duration.
 */
export function parseCodexRateLimits(snapshot: unknown, asOf: number): PlanQuotaReading {
  if (!isObj(snapshot)) throw new QuotaShapeError('account/rateLimits/read had no rateLimits');
  const { primary, secondary, rateLimitReachedType } = snapshot as unknown as RateLimitSnapshot;
  const raws = [primary, secondary].filter((w) => w !== null && w !== undefined);
  const windows: QuotaWindow[] = raws.map((raw): QuotaWindow => {
    if (!isObj(raw)) throw new QuotaShapeError('account/rateLimits/read window wasn\'t an object');
    return {
      name: codexWindowName(raw.windowDurationMins),
      ...(finite(raw.usedPercent) && { usedPercent: percent(raw.usedPercent) }),
      // Codex reports Unix seconds.
      ...(finite(raw.resetsAt) && { resetsAt: raw.resetsAt * 1000 }),
      asOf,
    };
  });
  if (rateLimitReachedType) {
    // It doesn't say which window is reached, so it goes on the fullest.
    const fullest = [...windows].sort((a, b) => (b.usedPercent ?? 0) - (a.usedPercent ?? 0))[0];
    if (fullest) fullest.limitReached = true;
    else windows.push({ name: 'window', limitReached: true, asOf });
  }
  const calibrationPlan = QUOTA_CALIBRATION_PLANS.find((plan) => plan === snapshot.planType);
  return { kind: 'windows', windows, ...(calibrationPlan && { calibrationPlan }) };
}

/** A login with no ChatGPT plan, such as an API key, has no limits to read. Codex 0.163 says so in this error. */
export function isCodexNoPlanError(err: unknown): boolean {
  return err instanceof Error && /authentication required to read rate limits/i.test(err.message);
}

export async function probeCodexQuota(ctx: ModelProbeContext): Promise<PlanQuotaReading> {
  ctx.signal.throwIfAborted();
  const client = new CodexAppServerClient({
    ...resolveStructuredSpawn(ctx.binary, ['app-server']),
    cwd: ctx.cwd,
    env: buildCliSpawnEnv(ctx.env),
    rpcTimeoutMs: ctx.timeoutMs,
    onLog: ctx.log,
  });
  const onAbort = () => client.kill();
  ctx.signal.addEventListener('abort', onAbort, { once: true });
  try {
    await client.start();
    return parseCodexRateLimits(await client.readRateLimits(), Date.now());
  } catch (err) {
    if (isCodexNoPlanError(err)) return { kind: 'not_applicable' };
    throw err;
  } finally {
    ctx.signal.removeEventListener('abort', onAbort);
    client.kill();
  }
}

// Antigravity exposes a free, non-interactive usage command. Never fall back.
export function parseAgyUsage(reply: unknown, asOf: number): PlanQuotaReading {
  const fail = () => new QuotaShapeError('agy usage shape unavailable');
  if (!isObj(reply) || !isObj(reply.command) || !isObj(reply.command.data) || !Array.isArray(reply.command.data.groups)) throw fail();
  const windows: QuotaWindow[] = [];
  for (const group of reply.command.data.groups) {
    if (!isObj(group) || typeof group.name !== 'string' || !Array.isArray(group.buckets)) throw fail();
    const description = typeof group.description === 'string' ? /^Models within this group:\s*(.+)$/i.exec(group.description) : null;
    const seenModels = new Set<string>();
    const models = description ? description[1].split(',').map((entry) => entry.trim()).filter((entry) => {
      const key = entry.toLowerCase();
      if ((entry.length > 48 || !(/^(?:Gemini|Orchestrator|Claude|GPT|OpenAI|Codex|Antigravity|o\d)(?:[\s-](?:[A-Z][a-zA-Z0-9]{0,15}|\d+(?:\.\d+)*|\([A-Z][a-zA-Z0-9.]{0,15}\))){1,3}$/.test(entry)
        || /^(?:gemini|orchestrator|claude|gpt|openai|codex|antigravity|o\d)(?:-[a-z0-9.]{1,16}){1,4}$/.test(entry))) || seenModels.has(key)) return false;
      seenModels.add(key);
      return true;
    }).slice(0, 32) : [];
    for (const bucket of group.buckets) {
      if (!isObj(bucket) || typeof bucket.name !== 'string' || typeof bucket.window !== 'string'
        || !finite(bucket.remaining_fraction) || bucket.remaining_fraction < 0 || bucket.remaining_fraction > 1
        || (bucket.reset_time != null && epochMs(bucket.reset_time) === undefined)) throw fail();
      windows.push({
        name: 'agy_bucket',
        group: group.name,
        ...(models.length > 0 && { models }),
        bucket: bucket.name,
        window: bucket.window,
        usedPercent: percent(100 * (1 - bucket.remaining_fraction)),
        // Some model groups report usage without a reset time. Keep that
        // evidence without inventing a reset or discarding the other groups.
        ...(bucket.reset_time != null && { resetsAt: epochMs(bucket.reset_time) }),
        ...(bucket.remaining_fraction <= 0 && { limitReached: true }),
        asOf,
      });
    }
  }
  if (!windows.length) throw fail();
  return { kind: 'windows', windows };
}

export function probeAgyQuota(ctx: ModelProbeContext): Promise<PlanQuotaReading> {
  return new Promise((resolve, reject) => {
    let env: ReturnType<typeof buildCliSpawnEnv>;
    let launch: ReturnType<typeof resolveProcessLaunch>;
    try {
      env = buildCliSpawnEnv(ctx.env);
      launch = resolveProcessLaunch(ctx.binary, ['usage', '--json'], env);
    } catch {
      // telemetry-exempt: A missing CLI produces an unknown quota reading rather than resolver details.
      // Missing executables (notably Windows resolution) are unreadable usage.
      // Empty evidence classifies as unknown; never propagate resolver details.
      resolve({ kind: 'windows', windows: [] });
      return;
    }
    execFile(launch.binary, launch.args, { cwd: ctx.cwd, env, shell: false, windowsHide: true,
      windowsVerbatimArguments: launch.windowsVerbatimArguments, signal: ctx.signal,
      timeout: Math.min(ctx.timeoutMs, 5000), maxBuffer: 256 * 1024 }, (err, stdout) => {
      // Never retain process errors: they can embed stdout/stderr with account data.
      if (err) { reject(new Error('agy usage unavailable')); return; }
      try { resolve(parseAgyUsage(JSON.parse(String(stdout)), Date.now())); }
      catch {
        // telemetry-exempt: Malformed quota output is surfaced by rejecting with a sanitized QuotaShapeError.
        reject(new QuotaShapeError('agy usage unavailable'));
      }
    });
  });
}
