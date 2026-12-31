/**
 * Remote MCP servers, one agent at a time. Everything is kept under
 * (agent, entry): settings, the sign-in, the connection, the checks. No call
 * takes one agent's id and reaches another's.
 */
import { randomUUID } from 'crypto';
import {
  REMOTE_MCP_LIMITS, RemoteMcpInputError, remoteMcpInput,
  type RemoteMcpServerInput, type RemoteMcpServerView, type RemoteMcpStatus,
} from '../../../shared/remote-mcp';
import { errorResult } from '../clubhouse-mcp/tool-result';
import type { McpToolResult } from '../clubhouse-mcp/types';
import { keyedSerialQueue } from '../../util/serial-queue';
import { listenForCallback } from './callback';
import { digestOf, observeAnswer, observeEvents, parsed, toolAnswer, type Observation } from './changes';
import { activityEnvelope } from './envelope';
import { RemoteMcpError, remoteMcpErrorCode, remoteMcpProblem } from './errors';
import { POLL_MAX_BYTES, type RemoteHttp } from './http';
import { createMcpClient, statusError, type McpClient } from './mcp-client';
import { authorizeUrl, createPkce, createState, discoverSignIn, exchangeCode, refreshTokens, registerClient, revokeTokens } from './oauth';
import { createPollScheduler, type PollOutcome } from './poll-scheduler';
import type { RemoteMcpSecret, RemoteMcpSecretStore } from './secrets';
import type { RemoteMcpEntry, RemoteMcpStore } from './store';
import { namedTools, toolDefinition, toolResult } from './tools';
import type { RemoteToolSource } from './tool-source';

/** `held`: not now (it is waiting on a person, or starting); the check comes back to it. */
export type WakeOutcome = 'delivered' | 'held' | 'failed';
export interface WakeRequest {
  agentId: string;
  message: ReturnType<typeof activityEnvelope>;
  /** False once the entry was changed, signed out or removed. Asked again right before the message goes in. */
  allowed: () => boolean;
}

export interface RemoteMcpServiceDeps {
  http: RemoteHttp;
  store: RemoteMcpStore;
  secrets: RemoteMcpSecretStore;
  /** Opens the sign-in page in the person's browser. */
  openExternal(url: string): Promise<void>;
  /** The agent is known here now. False in a closed project: its servers wait. */
  agentExists(agentId: string): boolean;
  wake(request: WakeRequest): Promise<WakeOutcome>;
  /** This agent's servers changed: windows and its tool list follow. */
  changed(agentId: string): void;
  log(message: string, meta: Record<string, unknown>): void;
  now?: () => number;
  /** Tests only, as in http.ts. The app never sets it. */
  allowLoopbackHttp?: boolean;
}

const REFRESH_EARLY_MS = 60_000;
const TOOL_CALL_TIMEOUT_MS = 120_000;
const MAX_EVENT_PAGES = 5;

/** What stays in memory for one entry in this run. */
interface Live {
  client?: McpClient;
  /** From a sign-in or a check. */
  problem?: string;
  /** From listing the tools: kept apart, so neither hides the other's news. */
  toolsProblem?: string;
  lastCheckedAt?: number;
  signIn?: AbortController;
}

export function createRemoteMcpService(deps: RemoteMcpServiceDeps) {
  const { http, store, secrets } = deps;
  const now = deps.now ?? Date.now;
  const rules = { allowLoopbackHttp: deps.allowLoopbackHttp === true };
  const keyOf = (agentId: string, id: string): string => JSON.stringify([agentId, id]);
  const live = new Map<string, Live>();
  /** Reads and writes of one sign-in, so a single-use refresh token is used once and Disconnect is never undone. */
  const tokens = keyedSerialQueue();

  const liveOf = (key: string): Live => {
    let state = live.get(key);
    if (!state) live.set(key, state = {});
    return state;
  };

  function entryOf(agentId: string, id: string): RemoteMcpEntry {
    const entry = store.get(agentId, id);
    if (!entry) throw new RemoteMcpError('not_found');
    return entry;
  }

  const statusOf = (entry: RemoteMcpEntry): RemoteMcpStatus => (!entry.signedIn ? 'not_connected' : entry.needsReconnect ? 'reconnect_needed' : 'connected');
  const connected = (entry: RemoteMcpEntry | undefined): entry is RemoteMcpEntry => !!entry && statusOf(entry) === 'connected';

  function viewOf(entry: RemoteMcpEntry): RemoteMcpServerView {
    const state = live.get(keyOf(entry.agentId, entry.id));
    const { id, name, url, scopes, toolAccess, wake } = entry;
    return {
      id, name, url, scopes, toolAccess, wake,
      status: statusOf(entry),
      signingIn: !!state?.signIn,
      toolCount: entry.tools.length,
      allowedToolCount: namedTools([entry]).length,
      ...(state?.lastCheckedAt !== undefined && { lastCheckedAt: state.lastCheckedAt }),
      ...((state?.problem ?? state?.toolsProblem) && { problem: state?.problem ?? state?.toolsProblem }),
    };
  }

  const patch = (agentId: string, id: string, fields: Partial<RemoteMcpEntry>) =>
    store.put(agentId, id, (current) => current && { ...current, ...fields });

  function setProblem(entry: RemoteMcpEntry, problem: string | undefined): void {
    const state = liveOf(keyOf(entry.agentId, entry.id));
    if (state.problem === problem) return;
    state.problem = problem;
    deps.changed(entry.agentId);
  }

  // ── Tokens ───────────────────────────────────────────────────────

  async function needReconnect(agentId: string, id: string): Promise<void> {
    if (!connected(store.get(agentId, id))) return;
    await patch(agentId, id, { needsReconnect: true });
    Object.assign(liveOf(keyOf(agentId, id)), { problem: undefined, toolsProblem: undefined });
    plan(agentId, id);
    deps.changed(agentId);
  }

  /** A token for this entry's own server, renewed when it is due or was refused. */
  const tokenFor = (agentId: string, id: string, rejected?: string): Promise<{ token: string; secret: RemoteMcpSecret }> => tokens(keyOf(agentId, id), async () => {
    const entry = entryOf(agentId, id);
    if (!connected(entry)) throw new RemoteMcpError('sign_in_needed');
    const secret = await secrets.read(agentId, id);
    if (!secret) {
      await needReconnect(agentId, id);
      throw new RemoteMcpError('sign_in_needed');
    }
    // The sign-in is for one address. An entry that somehow names another gets nothing.
    if (secret.serverUrl !== entry.url || secret.origin !== new URL(entry.url).origin) throw new RemoteMcpError('wrong_origin');
    const { accessToken, refreshToken, expiresAt } = secret.tokens;
    const due = expiresAt !== undefined && expiresAt - REFRESH_EARLY_MS <= now();
    if (accessToken !== rejected && !due) return { token: accessToken, secret };
    // One about to expire still works; only a refused or expired one without a way to renew it ends the sign-in.
    if (!refreshToken) {
      if (accessToken !== rejected && expiresAt !== undefined && expiresAt > now()) return { token: accessToken, secret };
      await needReconnect(agentId, id);
      throw new RemoteMcpError('sign_in_needed');
    }
    try {
      const renewed = await refreshTokens(http, secret, secret.client, refreshToken, now());
      const next: RemoteMcpSecret = { ...secret, tokens: { refreshToken, ...renewed } };
      // Saved before it is used: the old refresh token may already be spent.
      await secrets.write(agentId, id, next);
      return { token: renewed.accessToken, secret: next };
    } catch (err) {
      if (remoteMcpErrorCode(err) === 'sign_in_needed') await needReconnect(agentId, id);
      throw err;
    }
  });

  function clientOf(entry: RemoteMcpEntry): McpClient {
    const { agentId, id } = entry;
    const state = liveOf(keyOf(agentId, id));
    return state.client ??= createMcpClient({
      http, url: entry.url,
      authorize: async (rejected) => (await tokenFor(agentId, id, rejected)).token,
      onRefused: () => needReconnect(agentId, id),
    });
  }

  /** Takes a token back out of anything the service echoes. */
  async function scrubberFor(agentId: string, id: string): Promise<(text: string) => string> {
    const secret = await secrets.read(agentId, id);
    const hidden = [secret?.tokens.accessToken, secret?.tokens.refreshToken, secret?.client.clientSecret].filter((value): value is string => !!value && value.length >= 8);
    return (text) => hidden.reduce((out, value) => out.split(value).join('[hidden]'), text);
  }

  async function refreshTools(agentId: string, id: string): Promise<void> {
    const entry = store.get(agentId, id);
    if (!connected(entry)) return;
    try {
      const tools = await clientOf(entry).listTools();
      if (!connected(store.get(agentId, id))) return;
      if (digestOf(tools) !== digestOf(entry.tools)) await patch(agentId, id, { tools });
      liveOf(keyOf(agentId, id)).toolsProblem = undefined;
    } catch (err) {
      // telemetry-exempt: logged by code and shown on the entry
      deps.log('Could not list a remote server’s tools', { agentId, code: remoteMcpErrorCode(err) ?? 'unexpected' });
      if (connected(store.get(agentId, id))) liveOf(keyOf(agentId, id)).toolsProblem = remoteMcpProblem(err);
    }
    deps.changed(agentId);
  }

  // ── Checking for activity ────────────────────────────────────────

  async function observe(entry: RemoteMcpEntry, signal: AbortSignal): Promise<Observation & { waitMs?: number }> {
    const { check } = entry.wake;
    const checkId = digestOf([entry.url, check]);
    const client = clientOf(entry);
    if (check.mode === 'endpoint') {
      const target = new URL(check.url);
      // Compared with the address the sign-in was made for, before anything is sent.
      const { secret } = await tokenFor(entry.agentId, entry.id);
      if (target.origin !== secret.origin) throw new RemoteMcpError('wrong_origin');
      const response = await client.authorized((token) =>
        http({ url: target.href, method: check.method, headers: { Accept: 'application/json', Authorization: `Bearer ${token}` }, maxBytes: POLL_MAX_BYTES, signal }));
      if (response.status < 200 || response.status >= 300) throw statusError(response);
      if (check.method !== 'HEAD') return observeAnswer(entry.watch, checkId, parsed(response.body), check.field);
      const marks = { etag: response.headers.etag, lastModified: response.headers['last-modified'] };
      if (!marks.etag && !marks.lastModified) throw new RemoteMcpError('protocol', 'HEAD gave nothing to compare. Use GET instead.');
      return observeAnswer(entry.watch, checkId, marks, '');
    }

    const events = await client.pollableEvents();
    const event = check.tool ? events.find(({ name }) => name === check.tool)
      : events.find(({ inputSchema }) => !Array.isArray(inputSchema.required) || !inputSchema.required.length);
    if (event) {
      const last = entry.watch?.check === checkId ? entry.watch : undefined;
      const all: unknown[] = [];
      let batch = await client.pollEvents(event, check.args, last?.cursor ?? null, { maxBytes: POLL_MAX_BYTES, signal });
      all.push(...batch.events);
      for (let page = 1; batch.hasMore && page < MAX_EVENT_PAGES; page++) {
        batch = await client.pollEvents(event, check.args, batch.cursor, { maxBytes: POLL_MAX_BYTES, signal });
        all.push(...batch.events);
      }
      return { ...observeEvents(entry.watch, checkId, { events: all, cursor: batch.cursor }), waitMs: batch.nextPollMs };
    }
    if (!check.tool) throw new RemoteMcpError('protocol', 'Choose a tool to check. This service has no events to follow.');
    const tool = entry.tools.find(({ name }) => name === check.tool);
    if (!tool) throw new RemoteMcpError('protocol', 'The service has no tool or event with that name.');
    const outcome = await client.callTool(tool, check.args, { maxBytes: POLL_MAX_BYTES, signal });
    if (!('result' in outcome) || outcome.result.isError === true) throw new RemoteMcpError('http', 'The tool to check answered with an error. Look at its arguments.');
    return observeAnswer(entry.watch, checkId, toolAnswer(outcome.result), check.field);
  }

  async function checkNow(key: string, signal: AbortSignal): Promise<PollOutcome> {
    const [agentId, id] = JSON.parse(key) as [string, string];
    const entry = store.get(agentId, id);
    if (!connected(entry) || !entry.wake.enabled || !deps.agentExists(agentId)) return { activity: false };
    // Settings are replaced, never edited in place: the same wake object means nothing was changed.
    const allowed = (): boolean => {
      const current = store.get(agentId, id);
      return !signal.aborted && connected(current) && current.wake === entry.wake && deps.agentExists(agentId);
    };
    try {
      const seen = await observe(entry, signal);
      if (!allowed()) return { activity: false };
      if (seen.activity) {
        const scrub = await scrubberFor(agentId, id);
        const data: unknown = JSON.parse(scrub(JSON.stringify(seen.data ?? null)));
        const outcome = await deps.wake({ agentId, message: activityEnvelope(entry.name, data), allowed });
        deps.log('New activity in a remote service', { agentId, outcome });
        if (outcome === 'failed') throw new RemoteMcpError('cancelled', 'There is new activity, but the agent couldn’t be woken.');
        // Not remembered as seen, so the next check finds it again.
        if (outcome === 'held') return { activity: true };
      }
      // The agent has it, or there was nothing to tell. Settings changed meanwhile start from their own first check.
      if (digestOf(seen.watch) !== digestOf(entry.watch ?? null)) await store.put(agentId, id, (current) => current && (current.wake === entry.wake ? { ...current, watch: seen.watch } : current));
      const state = liveOf(key);
      state.lastCheckedAt = now();
      state.problem = state.toolsProblem = undefined;
      deps.changed(agentId);
      return { activity: seen.activity, waitMs: seen.waitMs };
    } catch (err) {
      // telemetry-exempt: logged by code and shown on the entry; the scheduler backs off
      if (signal.aborted) return { activity: false };
      deps.log('Could not check a remote service', { agentId, code: remoteMcpErrorCode(err) ?? 'unexpected' });
      const current = store.get(agentId, id);
      if (connected(current)) setProblem(current, remoteMcpProblem(err));
      return { activity: false, waitMs: err instanceof RemoteMcpError ? err.detail.retryAfterMs : undefined };
    }
  }

  const scheduler = createPollScheduler(checkNow);

  /** Starts, restarts or stops the checks to match the entry. */
  function plan(agentId: string, id: string): void {
    const key = keyOf(agentId, id);
    const entry = store.get(agentId, id);
    if (connected(entry) && entry.wake.enabled) scheduler.start(key, { idleMs: entry.wake.idleMinutes * 60_000, burstMs: entry.wake.burstSeconds * 1000 });
    else scheduler.stop(key);
  }

  // ── What a person does ───────────────────────────────────────────

  function cancelSignIn(agentId: string, id: string): void {
    live.get(keyOf(agentId, id))?.signIn?.abort();
  }

  /** Forgets the sign-in here first, then asks the service to end it too, if it can. */
  async function disconnect(agentId: string, id: string): Promise<void> {
    const key = keyOf(agentId, id);
    cancelSignIn(agentId, id);
    scheduler.stop(key);
    const secret = await tokens(key, async () => {
      const saved = await secrets.read(agentId, id);
      await secrets.remove(agentId, id);
      await patch(agentId, id, { signedIn: false, needsReconnect: false, tools: [], watch: undefined });
      return saved;
    });
    live.delete(key);
    deps.changed(agentId);
    if (!secret?.revocationEndpoint) return;
    try { await revokeTokens(http, secret.revocationEndpoint, secret.client, secret.tokens); } catch (err) {
      // telemetry-exempt: best effort; the sign-in is already gone from this computer
      deps.log('A remote service did not confirm that the sign-in ended', { agentId, code: remoteMcpErrorCode(err) ?? 'unexpected' });
    }
  }

  async function save(agentId: string, id: string | null, value: unknown): Promise<RemoteMcpServerView> {
    await store.load();
    const input: RemoteMcpServerInput = remoteMcpInput(value, rules);
    const mine = store.all().filter((entry) => entry.agentId === agentId);
    if (mine.some((entry) => entry.id !== id && entry.name.toLowerCase() === input.name.toLowerCase())) throw new RemoteMcpInputError('This agent already has a server with that name.');
    if (id === null && mine.length >= REMOTE_MCP_LIMITS.perAgent) throw new RemoteMcpInputError(`An agent can have up to ${REMOTE_MCP_LIMITS.perAgent} servers.`);
    const before = id === null ? undefined : entryOf(agentId, id);
    // A sign-in belongs to one address and one set of scopes.
    if (before && (before.url !== input.url || before.scopes !== input.scopes)) await disconnect(agentId, before.id);
    const savedId = id ?? randomUUID();
    const saved = await store.put(agentId, savedId, (current) => {
      if (id !== null && !current) return undefined;
      const sameCheck = current && digestOf(current.wake.check) === digestOf(input.wake.check);
      return {
        signedIn: false, needsReconnect: false, tools: [], ...current, ...input, id: savedId, agentId,
        // Turning checks on starts from now, not from what was there when they were last on.
        watch: sameCheck && current.wake.enabled && input.wake.enabled ? current.watch : undefined,
      };
    });
    if (!saved) throw new RemoteMcpError('not_found');
    liveOf(keyOf(agentId, savedId)).problem = undefined;
    plan(agentId, savedId);
    deps.changed(agentId);
    return viewOf(saved);
  }

  async function remove(agentId: string, id: string): Promise<void> {
    await store.load();
    if (!store.get(agentId, id)) return;
    await disconnect(agentId, id);
    await store.put(agentId, id, () => undefined);
    live.delete(keyOf(agentId, id));
    deps.changed(agentId);
  }

  /** Sign in, or sign in again. Resolves once the service's tools are listed. */
  async function signIn(agentId: string, id: string): Promise<RemoteMcpServerView> {
    await store.load();
    const entry = entryOf(agentId, id);
    const key = keyOf(agentId, id);
    const state = liveOf(key);
    if (state.signIn) throw new RemoteMcpInputError('Sign-in is already open in your browser.');
    const controller = new AbortController();
    state.signIn = controller;
    state.problem = state.toolsProblem = undefined;
    deps.changed(agentId);
    const stillWanted = () => {
      const current = store.get(agentId, id);
      if (controller.signal.aborted || !current || current.url !== entry.url || current.scopes !== entry.scopes) throw new RemoteMcpError('cancelled');
    };
    try {
      // Before the browser opens: a sign-in that can't be kept safely is not started.
      if (!await secrets.available()) throw new RemoteMcpError('storage');
      const target = await discoverSignIn(http, entry.url, entry.scopes);
      const page = new URL(target.authorizationEndpoint);
      if (page.protocol !== 'https:' && !(rules.allowLoopbackHttp && page.hostname === '127.0.0.1')) throw new RemoteMcpError('not_https');
      stillWanted();
      const challengeState = createState();
      const pkce = createPkce();
      const callback = await listenForCallback({ state: challengeState, issuer: target.issuer, issParameter: target.issParameter });
      const cancel = () => callback.close();
      controller.signal.addEventListener('abort', cancel, { once: true });
      try {
        const client = await registerClient(http, target, callback.redirectUri);
        stillWanted();
        await deps.openExternal(authorizeUrl(target, client, { redirectUri: callback.redirectUri, state: challengeState, challenge: pkce.challenge }));
        const code = await callback.code;
        const granted = await exchangeCode(http, target, client, { code, verifier: pkce.verifier, redirectUri: callback.redirectUri }, now());
        await tokens(key, async () => {
          stillWanted();
          await secrets.write(agentId, id, {
            serverUrl: entry.url, origin: new URL(entry.url).origin, resource: target.resource, issuer: target.issuer, tokenEndpoint: target.tokenEndpoint,
            ...(target.revocationEndpoint && { revocationEndpoint: target.revocationEndpoint }), client, tokens: granted,
          });
          await patch(agentId, id, { signedIn: true, needsReconnect: false });
        });
      } finally {
        controller.signal.removeEventListener('abort', cancel);
        callback.close();
      }
      state.client = undefined;
      await refreshTools(agentId, id);
      plan(agentId, id);
    } catch (err) {
      // telemetry-exempt: logged by code and shown on the entry
      const code = remoteMcpErrorCode(err);
      deps.log('A sign-in to a remote service did not finish', { agentId, code: code ?? 'unexpected' });
      if (code !== 'cancelled') state.problem = code === 'sign_in_needed' ? 'Sign-in didn’t finish. Try again.' : remoteMcpProblem(err);
    } finally {
      if (state.signIn === controller) state.signIn = undefined;
      deps.changed(agentId);
    }
    return viewOf(entryOf(agentId, id));
  }

  // ── The agent's side ─────────────────────────────────────────────

  const toolsOf = (agentId: string) => namedTools(store.all().filter((entry) => entry.agentId === agentId && connected(entry)));

  async function call(agentId: string, name: string, args: Record<string, unknown>): Promise<McpToolResult> {
    const found = toolsOf(agentId).find((tool) => tool.name === name);
    if (!found) return errorResult('That tool isn’t available to you. The service may have been disconnected, or the user may allow only its read-only tools.');
    const { id } = found.entry;
    try {
      const outcome = await clientOf(found.entry).callTool(found.tool, args, { timeoutMs: TOOL_CALL_TIMEOUT_MS });
      const scrub = await scrubberFor(agentId, id);
      if ('result' in outcome) return toolResult(outcome.result, scrub);
      return errorResult(`The service refused the call: ${scrub(outcome.error.message).slice(0, 1000)}`);
    } catch (err) {
      // telemetry-exempt: the agent gets the reason, and the bridge records the failed call
      return errorResult(remoteMcpProblem(err));
    }
  }

  const toolSource: RemoteToolSource = { list: (agentId) => toolsOf(agentId).map(toolDefinition), call };

  return {
    async list(agentId: string): Promise<RemoteMcpServerView[]> {
      await store.load();
      return store.all().filter((entry) => entry.agentId === agentId).map(viewOf);
    },
    save, remove, signIn, cancelSignIn, disconnect, toolSource,
    async start(): Promise<void> {
      await store.load();
      for (const { agentId, id } of store.all()) plan(agentId, id);
      await Promise.all(store.all().filter((entry) => connected(entry) && deps.agentExists(entry.agentId)).map(({ agentId, id }) => refreshTools(agentId, id)));
    },
    /** A deleted agent takes its servers and sign-ins with it. */
    async forgetAgent(agentId: string): Promise<void> {
      await store.load();
      for (const { id } of store.all().filter((entry) => entry.agentId === agentId)) await remove(agentId, id);
    },
    suspend: () => scheduler.suspend(),
    resume: () => scheduler.resume(),
    stop(): void {
      scheduler.stopAll();
      for (const state of live.values()) state.signIn?.abort();
    },
  };
}

export type RemoteMcpService = ReturnType<typeof createRemoteMcpService>;
