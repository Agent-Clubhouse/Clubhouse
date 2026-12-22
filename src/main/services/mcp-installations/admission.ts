import { isDeepStrictEqual } from 'node:util';
import type {
  InstallationPlanEntry, InstallationReceipt, InstallationRef,
} from '../../../shared/mcp-installation';
import { providerDescriptor } from '../../../shared/providers/descriptors';
import { permittedMethods, publicName, type ReviewedTool } from './method-policy';

type Launch = InstallationReceipt['launch'];

export interface HostApproval {
  readonly receipt: InstallationReceipt;
  readonly platform: string;
  readonly start: 'fresh' | 'resume' | 'fork' | 'continue' | 'restart';
  readonly routeApproved: boolean;
  readonly alias: string;
  readonly recipient: InstallationRef<'recipient'>;
  readonly resource: InstallationRef<'resource'>;
  readonly registration: InstallationRef<'registration'>;
  readonly binding: InstallationRef<'binding'>;
  readonly family: InstallationRef<'family'>;
  readonly tools: readonly ReviewedTool[];
}

/**
 * Main owns this synchronous sequencer. Supply an approval only for a reconciled
 * owner, verified build, current grants and allowed execution/network policy.
 * Every mutation must invalidate affected readers before changing the record.
 */
export interface AdmissionPolicy {
  read(launch: Launch): HostApproval | undefined;
  watch(launch: Launch, invalidate: () => void): () => void;
}

export function refuse(): never {
  throw new Error('Installation unavailable');
}

function positive(n: number): boolean {
  return Number.isSafeInteger(n) && n > 0;
}

function pin(input: HostApproval) {
  const { receipt, platform, start, routeApproved, alias, recipient, registration, binding, family, resource } = input;
  const { launch, session, plan } = receipt;
  const { provider, driver, mode, adapterBuild, launchPolicyRevision, epoch } = plan;
  if (platform !== 'darwin' || start !== 'fresh' || routeApproved !== true || mode !== 'chat'
    || !providerDescriptor(provider)?.supportsMcpInstallations || driver !== 'claude_agent_sdk' || plan.version !== 1
    || plan.entries.length !== 1 || !publicName(alias) || alias === 'clubhouse') refuse();
  const entry: InstallationPlanEntry = Object.freeze({ ...plan.entries[0] });
  if (entry.enabled !== true || ![entry.generation, entry.revision, entry.appliedRevision, entry.partRevision,
    entry.brokerPolicyVersion, entry.profileRevision, launchPolicyRevision, epoch.policy, epoch.authorization]
    .every(positive)) refuse();
  if (![recipient, resource, registration, binding, family, launch, session, adapterBuild, epoch.boot, entry.installationId,
    entry.agentIncarnation, entry.hostInstance, entry.projectRegistration, entry.partId]
    .every(id => typeof id === 'string' && id.trim().length > 0)) refuse();
  const methods = permittedMethods(input.tools);
  const tools = Object.freeze(methods.map(method => method.name));
  if (!tools.length) refuse();
  return Object.freeze({
    entry, launch, session, alias, recipient, registration, binding, family, resource, tools, methods,
    epoch: Object.freeze({ ...epoch }), launchPolicyRevision, adapterBuild,
  });
}

export type PinnedInstallation = ReturnType<typeof pin>;

export interface Admission {
  readonly pin: PinnedInstallation;
  readonly signal: AbortSignal;
  checkPending(): void;
  bind(peer: object, session: string): void;
  commit(peer: object, session: string, tool: string | null, effect: () => void): void;
  close(): void;
}

/** One instance per host writer boot. A new boot must retire the old writer first. */
export class Admissions {
  readonly #launches = new Set<string>();
  readonly #sessions = new Set<string>();
  readonly #peers = new WeakSet<object>();
  readonly #open = new Set<Admission>();
  #stopped = false;
  #opening = false;

  constructor(
    private readonly policy: AdmissionPolicy,
    private readonly boot: InstallationRef<'boot'>,
  ) {}

  owns(channel: Admission): boolean {
    return this.#open.has(channel) && !this.#stopped && !channel.signal.aborted;
  }

  shutdown(): void {
    this.#stopped = true;
    for (const channel of this.#open) channel.close();
  }

  reserve(launch: Launch, signal: AbortSignal): Admission {
    if (this.#opening || this.#stopped || signal.aborted || this.#launches.has(launch)) refuse();
    this.#opening = true;
    try {
      const read = () => pin(this.policy.read(launch) ?? refuse());
      const bound = read();
      if (bound.launch !== launch || bound.epoch.boot !== this.boot || this.#sessions.has(bound.session)) refuse();
      for (const { pin: other } of this.#open) {
        if (other.registration === bound.registration || other.family === bound.family
          || other.entry.installationId === bound.entry.installationId) refuse();
      }
      const life = new AbortController();
      const expires = performance.now() + 30_000;
      let peer: object | undefined;
      let unwatch: (() => void) | undefined;
      let checking = false;
      let retired = false;
      const close = () => {
        if (retired) return;
        retired = true;
        life.abort();
        clearTimeout(timer);
        signal.removeEventListener('abort', close);
        this.#open.delete(channel);
        try { unwatch?.(); } catch {
          // telemetry-exempt: already fenced, never forward host diagnostics.
        }
      };
      const check = () => {
        if (checking || retired) refuse();
        checking = true;
        try {
          if (!isDeepStrictEqual(bound, read()) || this.#stopped || signal.aborted
            || retired || (!peer && performance.now() >= expires)) refuse();
        } catch {
          // telemetry-exempt: suppress policy details.
          close();
          refuse();
        } finally {
          checking = false;
        }
      };
      const channel: Admission = Object.freeze({
        pin: bound, signal: life.signal, close,
        checkPending: () => {
          if (peer) refuse();
          check();
        },
        bind: (candidate: object, session: string) => {
          check();
          if (peer || !candidate || this.#peers.has(candidate) || session !== bound.session) refuse();
          this.#peers.add(candidate);
          peer = candidate;
          clearTimeout(timer);
        },
        commit: (candidate: object, session: string, tool: string | null, effect: () => void) => {
          if (!peer || peer !== candidate || session !== bound.session
            || (tool !== null && !bound.tools.includes(tool))) refuse();
          // The writer and retirement share this turn. The effect must perform
          // its handoff synchronously, including after any deferred preparation.
          check();
          effect();
        },
      });
      const timer = setTimeout(close, 30_000);
      timer.unref?.();
      this.#launches.add(launch);
      this.#sessions.add(bound.session);
      this.#open.add(channel);
      signal.addEventListener('abort', close, { once: true });
      try {
        const release = this.policy.watch(launch, close);
        if (life.signal.aborted) {
          release();
          refuse();
        }
        unwatch = release;
        check();
        return channel;
      } catch {
        // telemetry-exempt: suppress watcher failures.
        close();
        refuse();
      }
    } catch {
      // telemetry-exempt: expose a single failure to the caller.
      refuse();
    } finally {
      this.#opening = false;
    }
  }
}
