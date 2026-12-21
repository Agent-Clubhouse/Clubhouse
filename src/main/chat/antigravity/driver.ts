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
import type { ModelProbeContext } from '../../orchestrators/model-probes';
import { probeAgyQuota } from '../../orchestrators/quota-probes';
import type { AcpLog } from '../acp/connection';
import { createAcpChatDriver, type AcpDriverDeps } from '../acp/driver';
import { antigravityAcpLaunchSpec, type AntigravityLaunchOptions } from './launch';
import type { AntigravityAcpMcp, AcpMcpServer } from './mcp';

export interface AntigravityAcpDriverDeps extends AcpDriverDeps, AntigravityLaunchOptions {
  /** The bridge builder and server planner (H2's mcp-config module). */
  mcp: AntigravityAcpMcp;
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

export function createAntigravityAcpDriver(deps: AntigravityAcpDriverDeps): ChatDriver {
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
    ...(inner.optIn && { optIn: true }),
    probe: (binaryPath: string, env?: Record<string, string>, opts?: { commandPrefix?: string }): Promise<ChatDriverProbe> => inner.probe(binaryPath, env, opts),
    start: async (opts: ChatDriverStartOptions): Promise<ChatDriverSession> => {
      // No HTTP endpoints: the bridge goes as its stdio entry. Before agy 1.5.26,
      // `agy acp` took HTTP MCP servers only with `--process-per-session`, which
      // this launch doesn't use, and the version floor is older than that.
      const { mcpHttpEndpoints: _http, ...rest } = opts;
      return inner.start({ ...rest, mcpServers: antigravityMcpServers(opts, deps.mcp, deps.log) });
    },
  };
}

/**
 * The start's MCP servers with the bridge rebuilt for ACP. Refuses the start
 * when the bridge isn't there (the Clubhouse MCP always runs) or a project
 * server claims the bridge's name: Antigravity documents that on a name
 * collision "the server that is already running keeps it", so a server under
 * that name is never trusted to be the bridge.
 */
export function antigravityMcpServers(opts: Pick<ChatDriverStartOptions, 'agentId' | 'env' | 'mcpServers'>, mcp: AntigravityAcpMcp, log?: AcpLog): Record<string, unknown> {
  const { [ANTIGRAVITY_BRIDGE_SERVER_NAME]: bridgeDef, ...projectServers } = opts.mcpServers ?? {};
  const nonce = opts.env?.CLUBHOUSE_HOOK_NONCE;
  const port = Number(opts.env?.CLUBHOUSE_MCP_PORT);
  if (!bridgeDef || !nonce || !Number.isInteger(port) || port <= 0) {
    throw new AntigravityChatStartError('The Clubhouse MCP bridge is not ready, so Antigravity chat did not start. Retry chat, or open the agent in the terminal.');
  }
  const bridge = mcp.buildAntigravityAcpBridgeServer({ agentId: opts.agentId, nonce, mcpPort: port });
  // HTTP is declared off whatever `initialize` advertises (agy 1.5.26 and newer
  // advertise it without `--process-per-session`), so the planner leaves HTTP
  // project servers out with a notice.
  const plan = mcp.planAntigravityAcpMcpServers({ bridge, projectServers, mcpCapabilities: { http: false, sse: false } });
  if (plan.ok === false) throw new AntigravityChatStartError(plan.reason);
  for (const notice of plan.notices) log?.('warn', notice);
  return Object.fromEntries(plan.servers.map((s) => [s.name, toServerEntry(s)]));
}

/** Back to the MCP entry shape the neutral driver maps (`env`/`headers` as records). */
function toServerEntry(server: AcpMcpServer): Record<string, unknown> {
  const record = (pairs: Array<{ name: string; value: string }>) => Object.fromEntries(pairs.map((p) => [p.name, p.value]));
  if ('type' in server) return { type: server.type, url: server.url, headers: record(server.headers) };
  return { command: server.command, args: server.args, env: record(server.env) };
}
