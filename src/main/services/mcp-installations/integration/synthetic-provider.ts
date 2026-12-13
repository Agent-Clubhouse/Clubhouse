import { createCipheriv, createHmac, createSecretKey, randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { InstallationDenial, InstallationId, InstallationRef } from '../../../../shared/mcp-installation';
import { AsyncQueue } from '../../../orchestrators/adapters/async-queue';
import { createServiceTransport, type ServiceRoute } from '../service-transport';
import { Admissions, refuse, type HostApproval, type PinnedInstallation } from '../admission';
import { ServiceVerifier } from '../attestation';
import { InstallationBroker } from '../broker';
import { startInstallationQuery } from '../claude-query-adapter';
import { randomId, snapshotTarget, type Binding, type Target } from '../host-entry';
import { InstallationDelivery, installationDelivery } from '../launch-plan';
import { InstallationIdentity } from '../identity';
import { connect, refresh, sameLease, type AuthorityHost, type ConnectionHost, type FamilyKey, type RefreshNonceRetry, type Transport } from '../oauth';
import { revoke, type RevocationJob, type RevocationRecord } from '../revocation';
import { vaultVersion, type VaultHead, type VaultVersion, type VaultWriter } from '../rollback';
import type { Attempt } from '../rotation';
import { InstallationVault, type VaultHost } from '../vault';
import { latch, pause, pins, SyntheticService } from './synthetic-service';

const ref = <K extends string>() => randomId() as InstallationRef<K>;

export function initialHead(installationId: InstallationId): VaultHead {
  return {
    installationId, hostInstance: 'host', projectRegistration: 'project', agentIncarnation: randomId(), partId: 'part',
    partRevision: 1, revision: 1, generation: 1, sequence: 1, vaultVersion: 0, family: null, journal: 'clean',
    denial: null, digest: null, attempt: null, refreshTag: null, refreshRejected: false,
  };
}

export interface Storage extends Pick<VaultHost, 'acquire' | 'backend'> {
  savePending(sealed: string | null): void;
  hasPending(): boolean;
  snapshot(): string | null;
  restore(slots: string | null): void;
}

// The witness survives a slot restore and the simulated writer's lifetime.
export function memoryStore(head: VaultHead): Storage {
  const key = createSecretKey(randomBytes(32));
  const spent = new Set<string>();
  let slots: string | null = null;
  let staged: string | null = null;
  let held = false;
  let clean = true;
  return {
    backend: { state: () => 'strong', withKey: (id, use) => {
      if (id !== head.installationId) refuse();
      use(key);
    } },
    savePending: value => { staged = value; },
    hasPending: () => staged !== null,
    snapshot: () => slots,
    restore: value => { slots = value; },
    acquire(id): VaultWriter {
      if (held || id !== head.installationId) refuse();
      const cleanStart = clean;
      clean = false;
      held = true;
      let current = true;
      return {
        cleanStart, current: () => current, spent, readWitness: () => head, readSlots: () => slots,
        advance(before, after, additions) {
          if (!current || !isDeepStrictEqual(before, head) || after.sequence !== before.sequence + 1
            || additions.some(tag => spent.has(tag))) return false;
          additions.forEach(tag => spent.add(tag));
          head = after;
          return true;
        },
        replaceSlots(value) { slots = value; return true; },
        release(ok) { clean = ok; held = current = false; },
      };
    },
  };
}

interface Environment extends Pick<ConnectionHost, 'listener' | 'open' | 'now'> {
  transport: Transport;
  verifier: ServiceVerifier;
  keys: Set<string>;
  storage: Storage;
}

/** Host glue for the proof. Only synchronous broker callbacks touch decrypted slots. */
export class ProofInstallation {
  events: string[] = [];
  reconciledDenial: InstallationDenial | null = null;
  private readonly jobs = new Map<string, RevocationJob>();
  private vault: InstallationVault;
  private version: VaultVersion;
  private key?: FamilyKey;
  private binding?: Binding;
  private expiresAt = 0;
  private identity?: InstallationIdentity;
  private launch = randomId();
  private access?: (bytes: Uint8Array) => void;
  private submit?: (token: string) => void;
  private attempt?: Attempt;
  private retry?: RefreshNonceRetry;
  private staged?: { id: string; tag: string };
  retryChecks = 0;
  private job?: RevocationJob;
  private record?: RevocationRecord;
  private readonly env: Environment;
  invalidateQuery?: () => void;

  constructor(readonly target: Target, env: Environment) {
    this.env = env;
    this.boot();
  }

  get state() { return this.version; }
  get health() { return this.identity?.status() ?? { identity: 'unknown', transport: 'offline' } as const; }
  get status() {
    if (this.quarantined) return 'blocked';
    return this.ready ? 'ready' : 'needs_sign_in';
  }
  get nextAt() { return this.record?.nextAt; }
  get quarantined() { return this.vault.quarantined; }
  get ready() {
    return !!this.key && !!this.binding && !this.job && !this.attempt && !this.quarantined
      && this.env.now() < this.expiresAt && this.binding.generation === this.version.generation;
  }

  // Write-only staging. There is no route from this slot to a credential reader.
  // The witness still records the spent reservation if the writer disappears.
  private seal(id: string, access: string, token: string, save: boolean) {
    const value = Buffer.from(JSON.stringify([this.launch, this.attempt, id, access, token]));
    let tag: string | undefined;
    try {
      this.env.storage.backend.withKey(this.target.installationId, master => {
        tag = createHmac('sha256', master).update('pending-match').update(value).digest('base64url');
        if (!save) return;
        const key = createHmac('sha256', master).update('pending-seal').digest();
        try {
          const nonce = randomBytes(12);
          const cipher = createCipheriv('aes-256-gcm', key, nonce);
          const sealed = Buffer.concat([nonce, cipher.update(value), cipher.final(), cipher.getAuthTag()]);
          this.env.storage.savePending(sealed.toString('base64'));
        } finally { key.fill(0); }
      });
      return tag ?? refuse();
    } finally { value.fill(0); }
  }

  private discard() {
    this.staged = undefined;
    if (this.env.storage.hasPending()) this.env.storage.savePending(null);
  }

  private fence() {
    this.identity?.invalidate();
    this.launch = randomId();
    this.invalidateQuery?.();
  }

  private boot() {
    const { installationId } = this.target;
    const { storage } = this.env;
    this.events = [];
    this.reconciledDenial = null;
    this.job = undefined;
    let restored: InstallationDenial | null = null;
    let fences = false;
    const matches = (state: VaultVersion) => isDeepStrictEqual(vaultVersion(this.version), vaultVersion(state));
    this.vault = new InstallationVault(installationId, {
      backend: storage.backend, acquire: id => storage.acquire(id),
      reset: () => { this.fence(); this.key = undefined; return true; },
      verify: state => state.installationId === installationId && (!this.version || matches(state)),
      replay: denial => {
        if (fences || restored || denial.installationId !== installationId) return false;
        restored = Object.freeze({ ...denial });
        this.events.push('replay');
        return true;
      },
      restoreFences: () => { fences = true; this.events.push('fences'); return true; },
      reconcileRemoval: () => false,
      reconcile: state => {
        if (storage.hasPending() || !fences || !isDeepStrictEqual(restored, state.denial)
          || (restored && state.generation <= restored.generation)) return false;
        this.reconciledDenial = restored;
        this.events.push('reconcile');
        return true;
      },
      invalidateLeases: () => { this.fence(); return true; },
      invalidate: () => { this.fence(); return true; },
      acknowledge: () => true, remove: () => true,
      authorize: (v, op) => matches(v)
        && (op !== 'use' || (this.ready && !!this.access))
        && (op !== 'begin-refresh' || (this.ready && !!this.submit)),
      use: (_, bytes) => {
        if (!this.access) return false;
        this.access(bytes);
        return true;
      },
      consumeRefreshNonceChallenge: (_, attempt) => {
        this.retryChecks++;
        if (this.attempt !== attempt || !this.submit || !this.retry) return false;
        const retry = this.retry;
        this.retry = undefined;
        return retry.consume();
      },
      refresh: (_, attempt, bytes) => {
        if (!this.submit || (this.attempt && this.attempt !== attempt)) return false;
        this.attempt = attempt;
        this.submit(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).toString());
        return true;
      },
    });
    this.version = this.vault.open();
    if (this.reconciledDenial && !this.version.family) {
      this.job = this.jobs.get(this.reconciledDenial.transactionId);
    }
  }

  restartWithPendingFile() {
    if (!this.env.storage.hasPending()) refuse();
    this.fence();
    this.staged = undefined;
    this.key = undefined;
    this.vault.close();
    this.boot();
  }

  restart(restore?: string | null) {
    this.close();
    if (restore !== undefined) this.env.storage.restore(restore);
    this.boot();
  }

  close() {
    this.fence();
    this.key = undefined;
    this.discard();
    this.vault.close();
  }

  private host(generation: number, launch = this.launch): AuthorityHost {
    const boot = this.launch;
    const revision = this.version.revision + Math.max(0, generation - this.version.generation);
    const host: AuthorityHost = {
      now: this.env.now,
      lease: () => boot === this.launch ? { installationId: this.target.installationId, launch, generation, revision } : undefined,
      write: (lease, effect) => {
        if (!sameLease(host, lease) || this.quarantined) refuse();
        return effect(this.env.transport);
      },
    };
    return host;
  }

  async connect() {
    const prior = this.binding ?? null;
    const generation = this.version.generation + (prior ? 1 : 0);
    const target = snapshotTarget({ ...this.target, generation });
    this.fence();
    this.key = undefined;
    let approved = false;
    const host = this.host(generation);
    const result = await connect({
      ...host, verifier: this.env.verifier, listener: this.env.listener, open: this.env.open,
      current: (t, prev) => !this.quarantined && isDeepStrictEqual(t, target)
        && isDeepStrictEqual(prev, this.binding ?? null),
      approve: (_, __, jkt) => {
        if (approved || this.env.keys.has(jkt)) return false;
        approved = true;
        this.env.keys.add(jkt);
        return true;
      },
      commit: (binding, prev, key, access, token, expiry) => {
        if (!approved || !isDeepStrictEqual(prev, prior) || key.jkt !== binding.jkt) return false;
        this.version = this.vault.replace(this.version, {
          kind: this.version.family ? 'rotate' : 'connect', family: ref<'family'>(),
        }, { credential: Buffer.from(access), refresh: Buffer.from(token) });
        if (this.version.generation !== binding.generation) refuse();
        this.binding = binding;
        this.key = key;
        this.job = undefined;
        this.record = undefined;
        this.attempt = undefined;
        this.expiresAt = expiry;
        return true;
      },
    }, target, prior);
    if (result === 'connected') this.newIdentity();
    return result;
  }

  private newIdentity() {
    this.identity = new InstallationIdentity(this.binding, {
      ...this.host(this.version.generation),
      current: b => this.ready && isDeepStrictEqual(b, this.binding),
      useKey: (_, use) => use(this.key),
      withAccess: (_, use) => this.consume(bytes => use(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).toString())),
    }, this.env.verifier);
  }

  route({ binding, recipient, resource, registration, family, receipt }: HostApproval): ServiceRoute {
    const { generation, revision } = this.state;
    return {
      binding, recipient, resource, registration, family, target: this.binding, identity: this.identity,
      host: {
        ...this.host(generation, receipt.launch),
        current: b => this.ready && family === this.state.family && revision === this.state.revision
          && isDeepStrictEqual(b, this.binding),
        useKey: (_, use) => use(this.key),
      },
    };
  }

  async verify() { return this.identity ? this.identity.verify() : this.health; }

  consume(use: (bytes: Uint8Array) => void) {
    if (this.access || !this.ready) refuse();
    this.access = use;
    try { this.vault.use(this.version); } finally { this.access = undefined; }
  }

  async refresh(allowNonceRetry = true, checkReuse?: (retry: RefreshNonceRetry) => void) {
    if (!this.ready) refuse();
    const prior = this.version;
    let reservation: string | undefined;
    let dispatched = false;
    let pending: { version: VaultVersion; expiry: number } | undefined;
    const result = await refresh({
      ...this.host(prior.generation), verifier: this.env.verifier,
      current: (b, id) => !this.job && !!this.key && !this.quarantined && isDeepStrictEqual(b, this.binding)
        && (!reservation || reservation === id),
      reserve: (_, id) => {
        if (reservation) return false;
        reservation = id;
        return true;
      },
      withRefresh: (_, id, send, retry) => {
        // FamilyKey calls submit again only after validating a nonce challenge on this exchange.
        if (this.submit || reservation !== id) refuse();
        this.submit = send;
        try {
          if (!dispatched) {
            dispatched = true;
            this.vault.beginRefresh(prior);
          } else {
            if (!this.attempt || !retry) refuse();
            this.retry = allowNonceRetry ? retry : undefined;
            this.vault.retryRefreshNonce(prior, this.attempt);
            checkReuse?.(retry);
          }
        } finally {
          this.retry = undefined;
          this.submit = undefined;
        }
      },
      stage: (_, id, access, token, expiry) => {
        if (!this.attempt || this.staged || id !== reservation || expiry <= this.env.now()) return false;
        this.staged = { id, tag: this.seal(id, access, token, true) };
        return this.env.storage.hasPending();
      },
      persist: (_, id, access, token, expiry) => {
        if (!this.attempt || id !== reservation || this.staged?.id !== id
          || this.staged.tag !== this.seal(id, access, token, false)) return false;
        const version = this.vault.replace(prior, { kind: 'refresh', attempt: this.attempt },
          { credential: Buffer.from(access), refresh: Buffer.from(token) });
        this.discard();
        pending = { version, expiry };
        return true;
      },
      publish: (_, id) => {
        if (!pending || id !== reservation || !this.attempt) return false;
        this.version = pending.version;
        this.expiresAt = pending.expiry;
        this.attempt = undefined;
        return true;
      },
    }, this.binding, this.key);
    if (result === 'updated') this.newIdentity();
    else if (this.staged?.id === reservation) this.discard();
    return result;
  }

  deny(kind: 'disconnect' | 'retire' = 'disconnect') {
    this.fence();
    const job = { binding: this.binding, requestId: randomId(), deniedAt: this.env.now() };
    const transactionId = ref<'transaction'>();
    this.version = this.vault.deny({ ...this.version, kind, transactionId });
    this.discard();
    this.jobs.set(transactionId, job);
    this.job = job;
    return transactionId;
  }

  async revoke() {
    if (!this.job) refuse();
    const result = await revoke(this.job, {
      ...this.host(this.job.binding.generation),
      current: j => isDeepStrictEqual(j, this.job) && !this.version.family,
      useRetiredKey: async (_, use) => { if (this.key) await use(this.key); },
      journal: {
        read: id => this.record?.requestId === id ? this.record : null,
        commit: (version, record) => {
          if ((this.record?.version ?? null) !== version || record.requestId !== this.job.requestId) return false;
          this.record = record;
          return true;
        },
      },
    }, this.env.verifier);
    if (result.revocation === 'confirmed') this.key = undefined;
    return result;
  }
}

type Hook = (input: object) => Promise<{ decision?: string }>;
type ToolResult = { isError: boolean; content: { type: string; text: string }[] };
type Handler = (args: object, extra: object) => Promise<ToolResult>;

type DeliveryCase = 'signed' | 'eligible' | 'collision' | 'expired' | 'failed' | 'substituted';
type Receipt = HostApproval['receipt'];

function simulate(
  broker: InstallationBroker, approval: HostApproval, service: SyntheticService, scenario: DeliveryCase,
  observations: string[], deliver: (receipt: Receipt) => void,
) {
  const { session } = approval.receipt;
  const { sinks } = service;
  const opened = latch();
  const late = latch();
  const signed = scenario === 'signed';
  const wire = new AsyncQueue<object>();
  const outbound = new AsyncQueue<object>();
  let admitted = true;
  const published: unknown[] = [];
  const attempts: object[] = [];
  const results: ToolResult[] = [];
  const frame = { type: 'user', session_id: session, message: 'frame-' + session };
  const controller = new AbortController();
  let advertised: object;
  let handler: Handler;
  let hook: Hook;
  let peer: object;
  const sdk = {
    tool(name: string, description: string, schema: object, invoke: Handler) {
      advertised = schema;
      handler = invoke;
      sinks.record('tool', { name, description, schema });
      return { name, description, schema };
    },
    createSdkMcpServer(server: object) {
      sinks.record('server', server);
      return { type: 'sdk', instance: {} };
    },
    query(input: { options: { env: object; hooks: { PreToolUse: { hooks: Hook[] }[] } } }) {
      sinks.record('query', input);
      sinks.record('environment', input.options.env);
      hook = input.options.hooks.PreToolUse[0].hooks[0];
      return peer = {
        close() { late.release(); wire.finish(); },
        async *[Symbol.asyncIterator]() {
          yield { type: 'system', subtype: 'init', session_id: session,
            mcp_servers: [{ name: approval.alias, status: 'connected', source: 'sdk' }] };
          if (signed) {
            yield* wire;
            return;
          }
          attempts.push(frame);
          yield frame;
          await late.wait;
          attempts.push(frame);
          yield frame;
        },
      };
    },
  };
  const delivery = signed ? installationDelivery : new InstallationDelivery();
  const agent = approval.receipt.plan.entries[0].agentIncarnation;
  let run: ReturnType<typeof startInstallationQuery>;
  const provider = sdk as unknown as Parameters<typeof startInstallationQuery>[0];
  delivery.connect({
    read: () => ({
      kind: 'applied', receipt: approval.receipt, alias: approval.alias, tools: ['lookup'],
      inventory: { native: [], project: [], agent: [], global: [], plugin: [], file: [], wrapper: [],
        sdk: [{ alias: scenario === 'collision' ? approval.alias : 'unrelated', access: 'independent' }] },
    }),
    enabled: () => approval.routeApproved,
    owns: (id, project) => id === agent && project === 'project',
    binaryIdentity: () => 'fixture',
    evidence() {
      observations.push('probe');
      return { receipt: approval.receipt, binaryPath: 'fixture', identity: 'fixture',
        expiresAt: scenario === 'expired' ? 0 : performance.now() + 10000,
        result: { handshakeOk: scenario !== 'failed', cliVersion: 'fixture' } };
    },
    admitted: receipt => admitted && !!peer && !!published.length && !controller.signal.aborted && receipt.session === session,
    retire: () => controller.abort(),
    open(receipt, source, prompt, options) {
      observations.push('open');
      deliver(receipt);
      if (source !== provider || receipt.session !== options.sessionId || !options.strictMcpConfig
        || options.persistSession !== false || options.settingSources?.length !== 0) refuse();
      sinks.record('launch options', options);
      run = startInstallationQuery(provider, broker, {
        launch: receipt.launch, signal: controller.signal, binary: options.pathToClaudeCodeExecutable,
        cwd: '.', prompt, model: 'fixture', env: {}, bridge: { command: 'fixture', args: ['bridge'] },
        publish(message) {
          published.push(message);
          sinks.record('transcript', message);
          if (signed) outbound.push(message);
          if (message.type === (signed ? 'system' : 'user')) opened.release();
        },
      });
      void run.done.then(() => { outbound.finish(); plan.close(); });
      // Only the messages approved by the installation adapter reach the driver.
      if (signed) return {
        initializationResult: async () => { await opened.wait; return { commands: [], models: [] }; },
        getContextUsage: async () => ({}),
        close: run.close,
        [Symbol.asyncIterator]: () => outbound[Symbol.asyncIterator](),
      } as unknown as ReturnType<typeof provider.query>;
      return peer as ReturnType<typeof provider.query>;
    },
  });
  const plan = delivery.plan(agent, () => ({ provider: 'claude-code', driver: 'claude_agent_sdk', mode: 'chat',
    projectPath: 'project', managed: true, kind: 'durable' })) ?? refuse();
  plan.probe('fixture');
  if (!signed) {
    plan.open(provider, (async function* () { /* Simulated prompt. */ })(), { pathToClaudeCodeExecutable: 'fixture' });
  }
  return {
    plan, provider, inventory: plan.inventory, session, frame, attempts, results, published,
    get schema() { return advertised; },
    close: () => run.close(), get done() { return run.done; },
    withdraw: () => { admitted = false; },
    opened: signed ? opened.wait : Promise.race([opened.wait, run.done.then(refuse)]),
    async invoke(id: number, sessionId: string = session, args: object = {}, callbackArgs = args) {
      const input = { hook_event_name: 'PreToolUse', tool_name: 'mcp__example__lookup', tool_input: args,
        mcp_server: { source: 'sdk', name: approval.alias }, session_id: sessionId, tool_use_id: 'tool-' + id };
      sinks.record('hook', input);
      const decision = await hook(input);
      sinks.record('decision', decision);
      const result = await handler(callbackArgs, { requestId: id, tool_use_id: input.tool_use_id, signal: controller.signal });
      if (signed && !result.isError) {
        wire.push({ type: 'assistant', session_id: session, message: { role: 'assistant', id: 'message-' + id,
          content: [{ type: 'tool_use', name: input.tool_name, id: input.tool_use_id, input: args }] } });
        wire.push({ type: 'user', session_id: session, parent_tool_use_id: null, message: { role: 'user',
          content: [{ type: 'tool_result', tool_use_id: input.tool_use_id, content: result.content }] } });
      }
      results.push(result);
      sinks.record('result', result);
      return !result.isError;
    },
  };
}

export async function fixture(separateResources = false, createStore = memoryStore, service = new SyntheticService()) {
  const keys = new Set<string>();
  const verifier = new ServiceVerifier(jkt => keys.has(jkt));
  const stores = new Map<ProofInstallation, Storage>();
  const provision = async () => {
    const installationId = ref<'installation'>();
    const storage = createStore(initialHead(installationId));
    const resource = pins.resource + (separateResources ? '/' + randomId() : '');
    const instance = new ProofInstallation(snapshotTarget({
      installationId, agentRef: randomId(), serviceId: randomId(), generation: 1, lifecycleEpoch: 1,
      pins: { ...pins, resource },
    }), { transport: service, keys, verifier, now: service.now, storage, ...service.browser() });
    stores.set(instance, storage);
    if (await instance.connect() !== 'connected' || (await instance.verify()).identity !== 'match') refuse();
    return instance;
  };
  const a = await provision();
  const b = await provision();
  const boot = ref<'boot'>();
  const observations: string[] = [];
  const rows = new Map<string, { approval: HostApproval; instance: ProofInstallation; delivered?: Receipt; route?: ServiceRoute }>();
  const route = (pin: PinnedInstallation) => rows.get(pin.launch)?.route;
  const signed = createServiceTransport(route, (endpoint, init) => service.tool(endpoint, init));
  const reads: string[] = [];
  const book = new Admissions({
    read(launch) {
      const row = rows.get(launch);
      if (!row?.delivered) return;
      const { delivered, approval } = row;
      if (![delivered, delivered.plan, delivered.plan.epoch, delivered.plan.entries,
        delivered.plan.entries[0]].every(Object.isFrozen)) refuse();
      if (!isDeepStrictEqual(delivered, approval.receipt)) {
        observations.push('substitution');
        refuse();
      }
      observations.push('matched');
      return { ...approval, receipt: delivered };
    },
    watch: (launch, close) => {
      const { instance } = rows.get(launch);
      instance.invalidateQuery = close;
      return () => { instance.invalidateQuery = undefined; rows.delete(launch); };
    },
  }, boot);
  const lookup = (pin: PinnedInstallation) => rows.get(pin.launch)?.instance ?? refuse();
  const holds = new Map<ProofInstallation, { stage: string; gate: ReturnType<typeof pause> }>();
  const resumed: string[] = [];
  const released: string[] = [];
  const broker = new InstallationBroker(book, {
    authority: {
      active(pin) {
        if (route(pin)) return signed.active(pin);
        const instance = lookup(pin);
        return instance.ready && instance.health.identity === 'match'
          && pin.entry.installationId === instance.target.installationId && pin.entry.generation === instance.state.generation
          && pin.entry.revision === instance.state.revision;
      },
      async prepare(pin, signal) {
        if (route(pin)) return signed.prepare(pin, signal);
        const instance = lookup(pin);
        const { serviceId } = instance.target;
        const hold = holds.get(instance);
        return {
          registration: pin.registration, resource: pin.resource, recipient: pin.recipient,
          async *write(request, _initial, _signal, handoff) {
            // Simulate delayed preparation after the initial read. Only the guarded
            // second vault read can transfer a value to the service.
            if (hold?.stage === 'dispatch') {
              await hold.gate.hold();
              resumed.push(serviceId);
            }
            let frames: AsyncIterable<unknown> | undefined;
            handoff(fresh => { frames = service.write(serviceId, request, fresh); });
            if (!frames) refuse();
            yield* frames;
          },
          async close() {
            if (hold?.stage === 'publication') {
              await hold.gate.hold();
              resumed.push(serviceId);
            }
            released.push(serviceId);
          },
        };
      },
    },
    vault: {
      use(pin, consume) {
        // A refused downstream handoff is distinct from a failure to decrypt.
        let accepted = false;
        lookup(pin).consume(bytes => {
          try {
            if (route(pin)) reads.push('handoff');
            consume(bytes);
            accepted = true;
          } catch {
            // telemetry-exempt: suppress service diagnostics at the broker boundary.
          }
        });
        if (!accepted) refuse();
      },
      async withAccess(pin, _signal, consume) {
        const instance = lookup(pin);
        instance.consume(bytes => {
          if (route(pin)) reads.push('sign');
          consume(bytes);
        });
      },
    },
  });

  function start(instance: ProofInstallation, routeApproved = true, scenario: DeliveryCase = 'eligible') {
    const { installationId, hostInstance, projectRegistration, agentIncarnation, partId, partRevision, revision, generation }
      = instance.state;
    const launch = ref<'launch'>();
    const approval: HostApproval = {
      receipt: { launch, session: ref<'session'>(), plan: {
        version: 1, epoch: { boot, policy: 1, authorization: 1 },
        provider: 'claude-code' as InstallationRef<'provider'>, driver: 'claude_agent_sdk' as InstallationRef<'driver'>,
        mode: 'chat', adapterBuild: ref<'build'>(), launchPolicyRevision: 1,
        entries: [{ installationId, hostInstance, projectRegistration, agentIncarnation, partId, partRevision,
          revision, generation, enabled: true, appliedRevision: revision, brokerPolicyVersion: 1, profileRevision: 1 }],
      } },
      alias: 'example', platform: 'darwin', start: 'fresh', routeApproved,
      registration: ref<'registration'>(), resource: ref<'resource'>(), binding: ref<'binding'>(), recipient: ref<'recipient'>(),
      family: instance.state.family ?? refuse(),
      tools: [{
        name: 'lookup', grant: 'allow', actor: true, target: true, action: true, serviceScope: true,
        schema: { version: 1, type: 'object', additionalProperties: false, fields: scenario === 'signed' ? [
          { name: 'filter', value: { type: 'object', additionalProperties: false, fields: [
            { name: 'labels', value: { type: 'array', maxItems: 4, items: { type: 'string', maxLength: 32 } } },
            { name: 'limit', value: { type: 'integer', min: 1, max: 4 } },
            { name: 'archived', value: { type: 'boolean' } },
          ] } },
        ] : [] },
        projection: { version: 1, type: 'text', maxItems: 2, maxItemBytes: 256, maxBytes: 512 },
      }],
    };
    rows.set(launch, { approval, instance, route: scenario === 'signed' ? instance.route(approval) : undefined });
    return simulate(broker, approval, service, scenario, observations, delivered => {
      const row = rows.get(launch);
      row.delivered = delivered;
      if (scenario === 'substituted') {
        const { receipt } = approval;
        const { plan } = receipt;
        const entries = [{ ...plan.entries[0], profileRevision: 2 }];
        row.approval = { ...approval, receipt: { ...receipt, plan: { ...plan, entries } } };
      }
    });
  }

  return {
    a, b, stores, service, start, resumed, released, observations, reads,
    hold(instance: ProofInstallation, stage: 'dispatch' | 'publication') {
      const gate = pause();
      holds.set(instance, { stage, gate });
      return gate;
    },
    shutdown() { book.shutdown(); },
  };
}
