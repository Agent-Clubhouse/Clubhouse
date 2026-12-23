/**
 * The Antigravity ACP chat driver (#3797): the provider-neutral ACP driver
 * (../acp) with Antigravity's launch spec, plus the Clubhouse MCP bridge
 * passed with an explicit environment.
 *
 * Whether `agy` hands its own environment to the stdio MCP servers it starts
 * isn't documented (design V3), so the bridge entry carries its agent id,
 * nonce and port in the ACP `env` field, which the ACP spec makes explicit.
 * That entry travels only over the ACP stdio pipe: never argv, a file or a log.
 *
 * Not registered here: the integrator registers it once its gates close
 * (src/main/chat/acp/README.md, "Before registration").
 */

import * as os from 'os';
import type { UsageLimit } from '../../../shared/chat/events';
import type { ChatDriver, ChatDriverProbe, ChatDriverSession, ChatDriverStartOptions } from '../../../shared/chat/runtime';
import type { PlanQuotaReading } from '../../../shared/helper-routing';
import { ANTIGRAVITY_BRIDGE_SERVER_NAME } from '../../../shared/providers/antigravity';
import { isRecord } from '../../../shared/records';
import type { ModelProbeContext } from '../../orchestrators/model-probes';
import { probeAgyQuota } from '../../orchestrators/quota-probes';
import { CLUBHOUSE_NONCE_ENV, getBridgeScriptPath } from '../../services/clubhouse-mcp/injection';
import type { AcpLog } from '../acp/connection';
import { createAcpChatDriver, type AcpDriverDeps } from '../acp/driver';
import { antigravityAcpLaunchSpec, type AntigravityLaunchOptions } from './launch';

export interface AntigravityAcpDriverDeps extends AcpDriverDeps, AntigravityLaunchOptions {
  /** Optional override for the token-free plan quota probe (`probeAgyQuota`). */
  readPlanQuota?: (ctx: ModelProbeContext) => Promise<PlanQuotaReading>;
  /** Optional minimum interval between plan quota reads (tests). */
  planLimitsMinIntervalMs?: number;
}

const PLAN_QUOTA_TIMEOUT_MS = 5_000;

/**
 * Map a parsed Antigravity `PlanQuotaReading` (from `probeAgyQuota` / `parseAgyUsage`)
 * to chat `UsageLimit` entries without re-parsing `agy usage --json` (#4705).
 */
export function agyQuotaToUsageLimits(reading: PlanQuotaReading): UsageLimit[] | null {
  if (reading.kind !== 'windows' || reading.windows.length === 0) return null;
  const groups = new Set(reading.windows.map((w) => w.group).filter(Boolean));
  const multiGroup = groups.size > 1;
  const usedKeys = new Set<string>();
  const limits: UsageLimit[] = [];
  for (const w of reading.windows) {
    const rawWindow = w.window ?? w.name;
    const base = rawWindow === 'weekly' ? 'week' : rawWindow;
    let key = multiGroup && w.group
      ? (base === 'week' ? `week:${w.group}` : `${w.group} ${base}`)
      : base;
    if (usedKeys.has(key) && w.bucket) key = `${key} (${w.bucket})`;
    usedKeys.add(key);
    limits.push({
      window: key,
      ...(w.models?.length && { models: w.models }),
      ...(w.usedPercent !== undefined && { utilization: Math.min(1, Math.max(0, w.usedPercent / 100)) }),
      ...(w.limitReached && { status: 'exceeded' as const }),
      ...(w.resetsAt !== undefined && { resetsAt: w.resetsAt }),
    });
  }
  return limits.length ? limits : null;
}

/** A start refused before anything was launched; the message says why. */
export class AntigravityChatStartError extends Error { readonly telemetryName = 'AntigravityChatStartError'; }

export function createAntigravityAcpDriver(deps: AntigravityAcpDriverDeps = {}): ChatDriver {
  // Scripted in-memory transports (`deps.connect`) don't spawn a real host binary unless `readPlanQuota` is injected.
  const readPlanQuota = deps.readPlanQuota ?? (deps.connect ? undefined : probeAgyQuota);
  const spec = antigravityAcpLaunchSpec(deps);
  const inner = createAcpChatDriver({
    ...spec,
    ...(readPlanQuota && {
      readPlanLimits: async ({ binaryPath, signal, log }) => {
        const reading = await readPlanQuota({
          binary: binaryPath,
          cwd: os.tmpdir(),
          signal,
          timeoutMs: PLAN_QUOTA_TIMEOUT_MS,
          log,
        });
        return agyQuotaToUsageLimits(reading);
      },
    }),
    ...(deps.planLimitsMinIntervalMs !== undefined && { planLimitsMinIntervalMs: deps.planLimitsMinIntervalMs }),
  }, deps);
  return {
    id: inner.id,
    provider: inner.provider,
    probe: (binaryPath: string, env?: Record<string, string>, opts?: { commandPrefix?: string }): Promise<ChatDriverProbe> => inner.probe(binaryPath, env, opts),
    start: async (opts: ChatDriverStartOptions): Promise<ChatDriverSession> => {
      // No HTTP endpoints: the bridge goes as its stdio entry. Before agy 1.5.26,
      // `agy acp` took HTTP MCP servers only with `--process-per-session`, which
      // this launch doesn't use, and the version floor is older than that.
      const { mcpHttpEndpoints: _http, ...rest } = opts;
      return inner.start({ ...rest, mcpServers: antigravityMcpServers(opts, deps.log) });
    },
  };
}

/**
 * The start's MCP servers: the bridge first, with the launch's identity and
 * nonce in its `env`, then the project's stdio servers with only their declared
 * env. Others are left to the workspace file with a notice, HTTP ones whatever
 * `initialize` advertises (agy 1.5.26 and newer advertise it without
 * `--process-per-session`). Refuses the start when the bridge isn't there (the
 * Clubhouse MCP always runs).
 */
function antigravityMcpServers(opts: ChatDriverStartOptions, log?: AcpLog): Record<string, unknown> {
  const { [ANTIGRAVITY_BRIDGE_SERVER_NAME]: bridgeDef, ...projectServers } = opts.mcpServers ?? {};
  const nonce = opts.env?.[CLUBHOUSE_NONCE_ENV];
  const port = Number(opts.env?.CLUBHOUSE_MCP_PORT);
  if (!bridgeDef || !opts.agentId || !nonce || !Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new AntigravityChatStartError('The Clubhouse MCP bridge is not ready, so Antigravity chat did not start. Retry chat, or open the agent in the terminal.');
  }
  const servers: Array<[string, unknown]> = [[ANTIGRAVITY_BRIDGE_SERVER_NAME, {
    command: 'node',
    args: [getBridgeScriptPath()],
    env: { CLUBHOUSE_AGENT_ID: opts.agentId, [CLUBHOUSE_NONCE_ENV]: nonce, CLUBHOUSE_MCP_PORT: String(port) },
  }]];
  for (const [name, raw] of Object.entries(projectServers)) {
    const def: Record<string, unknown> = isRecord(raw) ? raw : {};
    if (typeof def.command === 'string' && def.command) {
      const args = Array.isArray(def.args) && def.args.every((a) => typeof a === 'string') ? def.args : [];
      servers.push([name, { command: def.command, args, env: isRecord(def.env) ? def.env : {} }]);
      continue;
    }
    const url = typeof def.url === 'string' ? def.url : def.serverUrl;
    log?.('warn', typeof url === 'string' && url && (def.type === undefined || def.type === 'http')
      ? `MCP server "${name}" uses HTTP, which this Antigravity version doesn't accept from Clubhouse; it is available only from the workspace config.`
      : `MCP server "${name}" has a type Clubhouse can't pass to Antigravity; it is available only from the workspace config.`);
  }
  return Object.fromEntries(servers);
}
