import { isDeepStrictEqual } from 'node:util';
import type { Options, Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { claudeMcpToolPrefix, type ProviderSessionReport } from '../../../shared/chat/provider-inventory';
import type { InstallationReceipt } from '../../../shared/mcp-installation';
import type { ChatDriverProbe } from '../../../shared/chat/runtime';
import { CLUBHOUSE_MCP_PART_ID } from '../../../shared/managed-agents-types';
import { providerDescriptor } from '../../../shared/providers/descriptors';
import { captureLaunchAdmission } from '../launch-gate';

const layers = ['native', 'project', 'agent', 'global', 'plugin', 'file', 'sdk', 'wrapper'] as const;
type Layer = typeof layers[number];
type Candidate = { readonly alias: string; readonly access: 'independent' | 'direct' | 'unknown' };

export interface AppliedInstallation {
  readonly kind: 'applied';
  readonly receipt: InstallationReceipt;
  readonly alias: string;
  readonly tools: readonly string[];
  /** Unmerged sources, excluding the selected part and the host's own bridge. */
  readonly inventory: Readonly<Record<Layer, readonly Candidate[]>>;
}

type Runtime = { mode: string; driver?: string };
export interface LaunchRoute extends Runtime {
  provider?: string;
  projectPath: string;
  kind: string;
  managed: boolean;
  resume?: boolean;
  fork?: boolean;
  headless?: boolean;
  switching?: boolean;
  fallback?: boolean;
}

type QueryFactory = Pick<typeof import('@anthropic-ai/claude-agent-sdk'), 'query'>;
type Prompt = AsyncIterable<SDKUserMessage>;

export interface ProbeEvidence {
  readonly receipt: InstallationReceipt;
  readonly binaryPath: string;
  readonly identity: string;
  /** Deadline on this process's monotonic clock. */
  readonly expiresAt: number;
  readonly result: Pick<ChatDriverProbe, 'handshakeOk' | 'needsLogin' | 'cliVersion' | 'versionTransient'>;
}

/** Synchronous main-process evidence. Unknown ownership or continuity must
 * return blocked. Only the query adapter may install a server or attest its
 * exact live receipt. The application has no enabled route by default.
 */
export interface DeliveryHost {
  read(agentId: string): AppliedInstallation | { kind: 'never' | 'blocked' };
  owns(agentId: string, projectPath: string): boolean;
  enabled?(receipt: InstallationReceipt): boolean;
  /** Read existing verification only. Neither callback may start a process. */
  evidence?(receipt: InstallationReceipt): ProbeEvidence | undefined;
  binaryIdentity?(binaryPath: string): string | undefined;
  /** Compare actual definitions against independent servers and the host bridge. */
  acceptsServers?(receipt: InstallationReceipt, servers: Options['mcpServers']): boolean;
  admitted(receipt: InstallationReceipt): boolean;
  open(receipt: InstallationReceipt, sdk: QueryFactory, prompt: Prompt, options: Options): Query;
  /** Synchronously retire the channel. The transport owns closing its Query. */
  retire(receipt: InstallationReceipt): void;
  restartAllowed?(receipt: InstallationReceipt, phase: 'stop' | 'start'): boolean;
}

function refuse(): never {
  throw new Error('MCP installation unavailable for this launch');
}

function validName(name: string): boolean {
  return typeof name === 'string' && /^[a-z][a-z0-9_]{0,31}$/.test(name)
    && !name.includes('__') && !name.endsWith('_') && name !== 'constructor';
}

function overlaps(alias: string, other: string): boolean {
  if (typeof other !== 'string' || !other || other !== other.trim()) return true;
  const a = claudeMcpToolPrefix(alias).toLowerCase();
  const b = claudeMcpToolPrefix(other).toLowerCase();
  return a.startsWith(b) || b.startsWith(a);
}

/** Copy only the versioned fields. No service configuration enters a receipt. */
function snapshot(input: AppliedInstallation) {
  const { receipt, alias } = input;
  const { plan, launch, session } = receipt;
  const { version, provider, driver, mode, adapterBuild, launchPolicyRevision } = plan;
  if (version !== 1 || !providerDescriptor(provider)?.supportsMcpInstallations || driver !== 'claude_agent_sdk'
    || mode !== 'chat' || plan.entries.length !== 1 || !validName(alias) || alias === 'clubhouse') refuse();
  const { hostInstance, projectRegistration, agentIncarnation, partId, partRevision, installationId,
    revision, generation, enabled, appliedRevision, brokerPolicyVersion, profileRevision } = plan.entries[0];
  const { boot, policy, authorization } = plan.epoch;
  if (partId === CLUBHOUSE_MCP_PART_ID || enabled !== true || ![launch, session, boot, adapterBuild, hostInstance, projectRegistration,
    agentIncarnation, partId, installationId].every(id => typeof id === 'string' && id.trim())
    || ![partRevision, revision, generation, appliedRevision, brokerPolicyVersion, profileRevision,
      launchPolicyRevision, policy, authorization].every(n => Number.isSafeInteger(n) && n > 0)) refuse();
  const entry = Object.freeze({ hostInstance, projectRegistration, agentIncarnation, partId, partRevision,
    installationId, revision, generation, enabled, appliedRevision, brokerPolicyVersion, profileRevision });
  const pinned: InstallationReceipt = Object.freeze({
    launch, session, plan: Object.freeze({ version, provider, driver, mode, adapterBuild, launchPolicyRevision,
      epoch: Object.freeze({ boot, policy, authorization }), entries: Object.freeze([entry]) }),
  });
  if (!Array.isArray(input.tools)) refuse();
  const tools = Array.from(input.tools);
  if (!tools.length || tools.length > 64 || !tools.every(validName) || new Set(tools).size !== tools.length) refuse();
  const inventory = layers.map(layer => {
    const entries = input.inventory[layer];
    if (!Array.isArray(entries)) refuse();
    return Object.freeze(Array.from(entries, candidate => {
      if (candidate.access !== 'independent' || overlaps(alias, candidate.alias)
        || overlaps('clubhouse', candidate.alias)) refuse();
      return candidate.alias;
    }));
  });
  return Object.freeze({ receipt: pinned, alias, tools: Object.freeze(tools.sort()), inventory: Object.freeze(inventory) });
}

type Snapshot = ReturnType<typeof snapshot>;
type Part = { id: string; revision: number; content: { serverKey: string } };

export interface InstallationLaunch {
  readonly agentId: string;
  readonly receipt: InstallationReceipt;
  refuse(): never;
  check(): void;
  ownsOutput(): boolean;
  route(provider: string, runtime: Runtime, incompatible: boolean): void;
  probe(binaryPath: string): Omit<ChatDriverProbe, 'capabilities'>;
  ordinary<T extends Part>(parts: readonly T[]): T[];
  open(sdk: QueryFactory, prompt: Prompt, options: Options): Query;
  inventory(session: string, tools: string[] | null): string[] | null;
  close(): void;
}

function verifyRoute(provider: string, runtime: Runtime, incompatible: boolean) {
  if (incompatible || !providerDescriptor(provider)?.supportsMcpInstallations || runtime.mode !== 'chat'
    || (runtime.driver !== undefined && runtime.driver !== 'claude_agent_sdk')) refuse();
}

/** A symbol follows the private driver options without becoming JSON or SDK input. */
const planKey = Symbol();
export function carryInstallation(plan?: InstallationLaunch) {
  return plan ? { [planKey]: plan } : {};
}
export function installationOf(options: object): InstallationLaunch | undefined {
  return (options as { [planKey]?: InstallationLaunch })[planKey];
}

export class InstallationDelivery {
  readonly #issued = new WeakSet<InstallationLaunch>();
  readonly #started = new Set<string>();
  readonly #sessions = new Set<string>();
  readonly #live = new Map<string, { pinned: Snapshot; check: () => void }>();
  #host?: DeliveryHost;

  /** Called once at boot before enabling installation adoption. */
  connect(host: DeliveryHost): void {
    if (this.#host) refuse();
    this.#host = host;
  }

  #read(agentId: string): Snapshot | undefined {
    // The legacy application has no installation store before host wiring.
    if (!this.#host) return undefined;
    try {
      const state = this.#host.read(agentId);
      if (state.kind === 'never' && !this.#live.has(agentId)) return undefined;
      if (state.kind !== 'applied') refuse();
      const pinned = snapshot(state);
      if (this.#host.enabled?.(pinned.receipt) !== true) refuse();
      return pinned;
    } catch {
      // telemetry-exempt: keep local policy diagnostics inside the host.
      refuse();
    }
  }

  require(agentId: string, launch?: InstallationLaunch): void {
    if (!launch) {
      if (this.#read(agentId)) refuse();
      return;
    }
    if (!this.#issued.has(launch) || launch.agentId !== agentId) refuse();
    launch.check();
  }

  plan(agentId: string, route: () => LaunchRoute): InstallationLaunch | undefined {
    const pinned = this.#read(agentId);
    if (!pinned) return undefined;
    const host = this.#host;
    const { alias, receipt, tools } = pinned;
    const entry = receipt.plan.entries[0];
    const independent = new Set(pinned.inventory.flat());
    const open = captureLaunchAdmission();
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      if (this.#live.get(agentId)?.pinned !== pinned) return;
      try {
        host.retire(receipt);
        this.#live.delete(agentId);
      } catch {
        // telemetry-exempt: uncertain retirement keeps the agent reserved.
      }
    };
    const reject = (): never => {
      close();
      refuse();
    };
    const check = () => {
      if (closed || !open()) reject();
      try {
        const current = route();
        verifyRoute(current.provider, current, current.kind !== 'durable' || current.managed !== true
          || !!(current.resume || current.fork || current.headless || current.switching || current.fallback));
        if (host.owns(agentId, current.projectPath) !== true || !isDeepStrictEqual(pinned, this.#read(agentId))
          || closed || !open()) refuse();
      } catch {
        // telemetry-exempt: a failed comparison permanently invalidates this attempt.
        reject();
      }
    };
    check();
    let verified: { binaryPath: string; identity: string; cliVersion: string } | undefined;
    const probe = (binaryPath: string) => {
      check();
      try {
        const proof = host.evidence?.(receipt);
        if (!proof || !binaryPath || proof.binaryPath !== binaryPath || !isDeepStrictEqual(proof.receipt, receipt)
          || !proof.identity || host.binaryIdentity?.(binaryPath) !== proof.identity) refuse();
        const { handshakeOk, needsLogin, versionTransient, cliVersion } = proof.result;
        if (handshakeOk !== true || needsLogin || versionTransient || !cliVersion?.trim()) refuse();
        const next = { binaryPath, identity: proof.identity, cliVersion };
        if (verified && !isDeepStrictEqual(verified, next)) refuse();
        check();
        if (!Number.isFinite(proof.expiresAt) || performance.now() >= proof.expiresAt) refuse();
        verified = next;
        return { handshakeOk, cliVersion };
      } catch {
        // telemetry-exempt: an unavailable handshake never starts a second query.
        return reject();
      }
    };
    const launch: InstallationLaunch = Object.freeze({
      agentId, receipt, check, probe, refuse: reject, close,
      ownsOutput: () => {
        try {
          check();
          if (this.#live.get(agentId)?.pinned !== pinned || host.admitted(receipt) !== true) return false;
          check();
          return true;
        } catch {
          // telemetry-exempt: unavailable channel evidence suppresses output.
          return false;
        }
      },
      route(provider: string, runtime: Runtime, incompatible: boolean) {
        check();
        try { verifyRoute(provider, runtime, incompatible); } catch {
          // telemetry-exempt: an incompatible runtime ends this attempt.
          reject();
        }
      },
      ordinary<T extends Part>(parts: readonly T[]): T[] {
        const selected = parts.filter(p => p.id === entry.partId);
        if (selected.length !== 1 || selected[0].revision !== entry.partRevision
          || selected[0].content.serverKey !== alias) reject();
        const rest = parts.filter(p => p.id !== entry.partId);
        for (const part of rest) {
          const key = part.content.serverKey;
          if (part.id === CLUBHOUSE_MCP_PART_ID && key === 'clubhouse') continue;
          if (part.id === CLUBHOUSE_MCP_PART_ID || !independent.has(key)) reject();
        }
        check();
        return rest;
      },
      open: (sdk: QueryFactory, prompt: Prompt, options: Options) => {
        if (options.resume !== undefined || options.forkSession || options.continue || options.resumeSessionAt !== undefined
          || options.sessionId !== undefined || Object.keys(options.mcpServers ?? {}).some(key =>
            key !== 'clubhouse' && !independent.has(key))) reject();
        const isolated: Options = { ...options, strictMcpConfig: true, settingSources: [], persistSession: false, sessionId: receipt.session };
        check();
        if (Object.keys(isolated.mcpServers ?? {}).length) {
          try {
            if (host.acceptsServers?.(receipt, isolated.mcpServers) !== true) refuse();
          } catch {
            // telemetry-exempt: server inspection errors can contain configuration.
            return reject();
          }
        }
        if (!verified) reject();
        probe(isolated.pathToClaudeCodeExecutable);
        if (this.#live.has(agentId) || this.#started.has(receipt.launch) || this.#sessions.has(receipt.session)) reject();
        this.#started.add(receipt.launch);
        this.#sessions.add(receipt.session);
        this.#live.set(agentId, { pinned, check });
        try {
          return host.open(receipt, sdk, prompt, isolated);
        } catch {
          // telemetry-exempt: provider errors can contain private configuration.
          return reject();
        }
      },
      inventory: (session: string, names: string[] | null) => {
        if (!names) return null;
        const prefix = claudeMcpToolPrefix(alias);
        const allowed = new Set(tools.map(name => prefix + name));
        check();
        let active = false;
        try {
          active = session === receipt.session && this.#live.get(agentId)?.pinned === pinned && host.admitted(receipt) === true;
        } catch {
          // telemetry-exempt: withhold installation tools on unavailable evidence.
        }
        check();
        return names.filter(name => !name.toLowerCase().startsWith(prefix) || (active && allowed.has(name)));
      },
    });
    this.#issued.add(launch);
    return launch;
  }

  current(agentId: string, report?: ProviderSessionReport): boolean {
    try {
      const pinned = this.#read(agentId);
      if (!pinned) return true;
      const live = this.#live.get(agentId);
      if (!live || !isDeepStrictEqual(live.pinned, pinned)) return false;
      const { receipt } = pinned;
      const prefix = claudeMcpToolPrefix(pinned.alias);
      const allowed = new Set(pinned.tools.map(tool => prefix + tool));
      const matches = report?.driver === 'claude_agent_sdk'
        && report.nativeSessionId === receipt.session && report.inventory?.nativeSessionId === receipt.session
        && report.inventory.driver === 'claude_agent_sdk' && Boolean(providerDescriptor(report.inventory.provider)?.supportsMcpInstallations)
        && report.inventory.source === 'system/init'
        && !report.inventory.mcpTools?.some(name => name.toLowerCase().startsWith(prefix) && !allowed.has(name))
        && this.#host.admitted(receipt) === true;
      live.check();
      return matches;
    } catch {
      // telemetry-exempt: unavailable evidence cannot confirm activation.
      return false;
    }
  }

  restart(agentId: string, fresh: boolean) {
    const before = this.#read(agentId);
    return (phase: 'stop' | 'start') => {
      if (!isDeepStrictEqual(before, this.#read(agentId))) refuse();
      if (before && (!fresh || this.#host.restartAllowed?.(before.receipt, phase) !== true)) refuse();
    };
  }
}

export const installationDelivery = new InstallationDelivery();
