/**
 * Remote MCP servers, one agent at a time. Everything is kept under
 * (agent, entry): settings, the sign-in, the connection, the checks. No call
 * takes one agent's id and reaches another's, except that the Dispatcher's chat
 * uses the tools of the Dispatcher's own servers (`toolOwner`).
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
import { createRedactor, type Redactor } from './redact';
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
  /** Whose servers' tools this agent lists and calls: its own, unless this says otherwise. Nothing else asks it. */
  toolOwner?(agentId: string): string;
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
/** Well under the time a CLI gives a tool call. */
const START_WAIT_MS = 30_000;

/**
 * One client, for one address and one sign-in. It is closed for good when either
 * changes: whatever it still has open is stopped, and it is never given a token
 * again, so a late answer from an old server can't draw out a new one's sign-in.
 */
interface Connection {
  /** Never reused: a later connection to the same address is another one. */
  generation: number;
  url: string;
  client: McpClient;
  /** For requests outside the client. Stops with the connection, like the client's own. */
  http: RemoteHttp;
  closed: AbortController;
  /** Knows every token this connection was given, the ones renewed since too. */
  redact: Redactor;
}

/** What stays in memory for one entry in this run. */
interface Live {
  connection?: Connection;
  /** From a sign-in or a check. */
  problem?: string;
  /** From listing the tools: kept apart, so neither hides the other's news. */
  toolsProblem?: string;
  lastCheckedAt?: number;
  signIn?: AbortController;
  /** The name to check is an event here, not a tool: the last check found it among the service's events. */
  followsEvent?: boolean;
}

export function createRemoteMcpService(deps: RemoteMcpServiceDeps) {
  const { http, store, secrets } = deps;
  const now = deps.now ?? Date.now;
  const rules = { allowLoopbackHttp: deps.allowLoopbackHttp === true };
  const keyOf = (agentId: string, id: string): string => JSON.stringify([agentId, id]);
  const live = new Map<string, Live>();
  let generations = 0;
  /** After stop() nothing is planned or opened, whatever was still under way. Counted, so a start() it overtook ends too. */
  let stopped = false;
  let runs = 0;
  /** Counts up as an agent's servers begin and finish being forgotten, for a save that was on its way to disk. */
  const forgotten = new Map<string, number>();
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

  /** The entry's connection now, to the address the entry has now. */
  function isCurrent(agentId: string, id: string, connection: Connection): boolean {
    return !connection.closed.signal.aborted
      && live.get(keyOf(agentId, id))?.connection?.generation === connection.generation
      && store.get(agentId, id)?.url === connection.url;
  }

  function closeConnection(key: string): void {
    const state = live.get(key);
    state?.connection?.closed.abort();
    if (state) state.connection = undefined;
  }

  /** Only the entry's own connection can end its sign-in: an old one's refusal says nothing about a newer sign-in. */
  async function needReconnect(agentId: string, id: string, connection: Connection): Promise<void> {
    let marked = false;
    // Asked as the change is made: a new sign-in may have been saved while it waited its turn.
    await store.put(agentId, id, (current) => {
      marked = connected(current) && isCurrent(agentId, id, connection);
      return marked && current ? { ...current, needsReconnect: true } : current;
    });
    if (!marked) return;
    Object.assign(liveOf(keyOf(agentId, id)), { problem: undefined, toolsProblem: undefined });
    plan(agentId, id);
    deps.changed(agentId);
  }

  /** A token for this connection's own server, renewed when it is due or was refused. Every request asks, a retry too. */
  const tokenFor = (agentId: string, id: string, connection: Connection, rejected?: string): Promise<{ token: string; secret: RemoteMcpSecret }> => tokens(keyOf(agentId, id), async () => {
    const stillCurrent = () => { if (!isCurrent(agentId, id, connection)) throw new RemoteMcpError('cancelled'); };
    stillCurrent();
    const entry = entryOf(agentId, id);
    if (!connected(entry)) throw new RemoteMcpError('sign_in_needed');
    const secret = await secrets.read(agentId, id);
    stillCurrent();
    if (!secret) {
      await needReconnect(agentId, id, connection);
      throw new RemoteMcpError('sign_in_needed');
    }
    // The sign-in is for one address. A connection or an entry for another gets nothing.
    if (secret.serverUrl !== connection.url || secret.serverUrl !== entry.url || secret.origin !== new URL(entry.url).origin) throw new RemoteMcpError('wrong_origin');
    const { accessToken, refreshToken, expiresAt } = secret.tokens;
    connection.redact.add(secret.client.clientSecret, refreshToken, accessToken);
    const due = expiresAt !== undefined && expiresAt - REFRESH_EARLY_MS <= now();
    if (accessToken !== rejected && !due) return { token: accessToken, secret };
    // One about to expire still works; only a refused or expired one without a way to renew it ends the sign-in.
    if (!refreshToken) {
      if (accessToken !== rejected && expiresAt !== undefined && expiresAt > now()) return { token: accessToken, secret };
      await needReconnect(agentId, id, connection);
      throw new RemoteMcpError('sign_in_needed');
    }
    try {
      const renewed = await refreshTokens(http, secret, secret.client, refreshToken, now());
      connection.redact.add(renewed.refreshToken, renewed.accessToken);
      const next: RemoteMcpSecret = { ...secret, tokens: { refreshToken, ...renewed } };
      // Saved before it is used: the old refresh token may already be spent.
      // And saved even if the connection closed meanwhile, so Disconnect ends the right one.
      await secrets.write(agentId, id, next);
      stillCurrent();
      return { token: renewed.accessToken, secret: next };
    } catch (err) {
      if (remoteMcpErrorCode(err) === 'sign_in_needed') await needReconnect(agentId, id, connection);
      throw err;
    }
  });

  /** Requests that also stop with `signal`. */
  const stoppedBy = (signal: AbortSignal): RemoteHttp => (request) => http({ ...request, signal: request.signal ? AbortSignal.any([request.signal, signal]) : signal });

  function connectionOf(entry: RemoteMcpEntry): Connection {
    const { agentId, id, url } = entry;
    const key = keyOf(agentId, id);
    const state = liveOf(key);
    if (state.connection?.url === url) return state.connection;
    closeConnection(key);
    const closed = new AbortController();
    const ownHttp = stoppedBy(closed.signal);
    const connection: Connection = {
      generation: ++generations, url, closed, http: ownHttp, redact: createRedactor(),
      client: createMcpClient({
        http: ownHttp, url,
        authorize: async (rejected) => (await tokenFor(agentId, id, connection, rejected)).token,
        onRefused: () => needReconnect(agentId, id, connection),
      }),
    };
    return state.connection = connection;
  }

  async function refreshTools(agentId: string, id: string): Promise<void> {
    const entry = store.get(agentId, id);
    if (stopped || !connected(entry)) return;
    const connection = connectionOf(entry);
    try {
      const tools = await connection.client.listTools(connection.redact);
      // Another server's tools by now, or nobody's.
      if (digestOf(tools) !== digestOf(entry.tools)) await store.put(agentId, id, (current) => current && (isCurrent(agentId, id, connection) ? { ...current, tools } : current));
      if (!isCurrent(agentId, id, connection)) return;
      liveOf(keyOf(agentId, id)).toolsProblem = undefined;
    } catch (err) {
      // telemetry-exempt: logged by code and shown on the entry
      if (!isCurrent(agentId, id, connection)) return;
      deps.log('Could not list a remote server’s tools', { agentId, code: remoteMcpErrorCode(err) ?? 'unexpected' });
      if (connected(store.get(agentId, id))) liveOf(keyOf(agentId, id)).toolsProblem = remoteMcpProblem(err);
    }
    deps.changed(agentId);
  }

  // ── Checking for activity ────────────────────────────────────────

  async function observe(entry: RemoteMcpEntry, connection: Connection, signal: AbortSignal): Promise<Observation & { waitMs?: number }> {
    const { check } = entry.wake;
    const checkId = digestOf([entry.url, check]);
    const { client } = connection;
    if (check.mode === 'endpoint') {
      const target = new URL(check.url);
      // Compared with the address the sign-in was made for, before anything is sent.
      const { secret } = await tokenFor(entry.agentId, entry.id, connection);
      if (target.origin !== secret.origin) throw new RemoteMcpError('wrong_origin');
      const response = await client.authorized((token) =>
        connection.http({ url: target.href, method: check.method, headers: { Accept: 'application/json', Authorization: `Bearer ${token}` }, maxBytes: POLL_MAX_BYTES, signal }));
      if (response.status < 200 || response.status >= 300) throw statusError(response);
      if (check.method !== 'HEAD') return observeAnswer(entry.watch, checkId, parsed(response.body), check.field);
      const marks = { etag: response.headers.etag, lastModified: response.headers['last-modified'] };
      if (!marks.etag && !marks.lastModified) throw new RemoteMcpError('protocol', 'HEAD gave nothing to compare. Use GET instead.');
      return observeAnswer(entry.watch, checkId, marks, '');
    }

    const events = await client.pollableEvents();
    const event = check.tool ? events.find(({ name }) => name === check.tool)
      : events.find(({ inputSchema }) => !Array.isArray(inputSchema.required) || !inputSchema.required.length);
    const state = live.get(keyOf(entry.agentId, entry.id));
    if (state) state.followsEvent = !!event;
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
    const connection = connectionOf(entry);
    try {
      const seen = await observe(entry, connection, signal);
      if (!allowed()) return { activity: false };
      if (seen.activity) {
        const outcome = await deps.wake({ agentId, message: activityEnvelope(entry.name, connection.redact.data(seen.data ?? null)), allowed });
        deps.log('New activity in a remote service', { agentId, outcome });
        if (outcome === 'failed') throw new RemoteMcpError('cancelled', 'There is new activity, but the agent couldn’t be woken.');
        // Not remembered as seen, so the next check finds it again.
        if (outcome === 'held') return { activity: true };
      }
      // The agent has it, or there was nothing to tell. Settings changed meanwhile start from their own first check.
      if (digestOf(seen.watch) !== digestOf(entry.watch ?? null)) await store.put(agentId, id, (current) => current && (current.wake === entry.wake ? { ...current, watch: seen.watch } : current));
      // Turned off, signed out or removed while that was written.
      if (!allowed()) return { activity: false };
      const state = liveOf(key);
      state.lastCheckedAt = now();
      state.problem = state.toolsProblem = undefined;
      deps.changed(agentId);
      return { activity: seen.activity, waitMs: seen.waitMs };
    } catch (err) {
      // telemetry-exempt: logged by code and shown on the entry; the scheduler backs off
      if (signal.aborted || connection.closed.signal.aborted) return { activity: false };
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
    if (!stopped && connected(entry) && entry.wake.enabled) scheduler.start(key, { idleMs: entry.wake.idleMinutes * 60_000, burstMs: entry.wake.burstSeconds * 1000 });
    else scheduler.stop(key);
  }

  /** The agent just used the service, so a reply may be close. Calling the tool the checks call says nothing new. */
  function expectReply(agentId: string, id: string, tool: string): void {
    const entry = store.get(agentId, id);
    if (!connected(entry) || !entry.wake.enabled) return;
    const { check } = entry.wake;
    const key = keyOf(agentId, id);
    // An event may have a tool's name: then the checks don't call that tool.
    if (check.mode === 'tool' && check.tool === tool && !live.get(key)?.followsEvent) return;
    scheduler.bump(key);
  }

  // ── What a person does ───────────────────────────────────────────

  function cancelSignIn(agentId: string, id: string): void {
    live.get(keyOf(agentId, id))?.signIn?.abort();
  }

  /**
   * Ends the sign-in and changes the entry in one turn, so no sign-in can be
   * saved in between: one still under way then finds the entry changed or gone.
   * Returns the sign-in that ended, for the service to end too.
   */
  async function endSignIn(agentId: string, id: string, change: (current: RemoteMcpEntry | undefined) => RemoteMcpEntry | undefined) {
    const key = keyOf(agentId, id);
    cancelSignIn(agentId, id);
    scheduler.stop(key);
    // At once: what is still open is stopped before anything is waited for.
    closeConnection(key);
    return tokens(key, async () => {
      const ended = await secrets.read(agentId, id);
      await secrets.remove(agentId, id);
      const entry = await store.put(agentId, id, change);
      // What came in while this waited its turn.
      scheduler.stop(key);
      closeConnection(key);
      const state = live.get(key);
      // A sign-in started meanwhile keeps its place.
      if (state) Object.assign(state, { problem: undefined, toolsProblem: undefined, lastCheckedAt: undefined });
      return { entry, ended };
    });
  }

  /** Best effort: the sign-in is already gone from this computer. Never throws. */
  async function endAtService(agentId: string, ended: Pick<RemoteMcpSecret, 'revocationEndpoint' | 'client' | 'tokens'> | undefined): Promise<void> {
    if (!ended?.revocationEndpoint) return;
    try { await revokeTokens(http, ended.revocationEndpoint, ended.client, ended.tokens); } catch (err) {
      // telemetry-exempt: best effort, and logged by code
      deps.log('A remote service did not confirm that the sign-in ended', { agentId, code: remoteMcpErrorCode(err) ?? 'unexpected' });
    }
  }

  const SIGNED_OUT: Pick<RemoteMcpEntry, 'signedIn' | 'needsReconnect' | 'tools' | 'watch'> = { signedIn: false, needsReconnect: false, tools: [], watch: undefined };

  /** Forgets the sign-in here first, then asks the service to end it too, if it can. */
  async function disconnect(agentId: string, id: string): Promise<void> {
    const { ended } = await endSignIn(agentId, id, (current) => current && { ...current, ...SIGNED_OUT });
    deps.changed(agentId);
    await endAtService(agentId, ended);
  }

  /** The settings as `save` keeps them, once the store is loaded. Throws whatever `save` refuses them for. */
  function checked(agentId: string, id: string | null, value: unknown): { input: RemoteMcpServerInput; before?: RemoteMcpEntry } {
    const input: RemoteMcpServerInput = remoteMcpInput(value, rules);
    const mine = store.all().filter((entry) => entry.agentId === agentId);
    if (mine.some((entry) => entry.id !== id && entry.name.toLowerCase() === input.name.toLowerCase())) throw new RemoteMcpInputError('This agent already has a server with that name.');
    if (id === null && mine.length >= REMOTE_MCP_LIMITS.perAgent) throw new RemoteMcpInputError(`An agent can have up to ${REMOTE_MCP_LIMITS.perAgent} servers.`);
    return { input, before: id === null ? undefined : entryOf(agentId, id) };
  }

  async function save(agentId: string, id: string | null, value: unknown): Promise<RemoteMcpServerView> {
    await store.load();
    // Nothing waits between this and the mark below: a delete meanwhile would be missed.
    const { input, before } = checked(agentId, id, value);
    const savedId = id ?? randomUUID();
    const key = keyOf(agentId, savedId);
    const forgottenBefore = forgotten.get(agentId);
    const change = (current: RemoteMcpEntry | undefined): RemoteMcpEntry | undefined => {
      if (id !== null && !current) return undefined;
      const sameCheck = current && digestOf(current.wake.check) === digestOf(input.wake.check);
      return {
        ...SIGNED_OUT, ...current, ...input, id: savedId, agentId,
        // Turning checks on starts from now, not from what was there when they were last on.
        watch: sameCheck && current.wake.enabled && input.wake.enabled ? current.watch : undefined,
      };
    };
    // A sign-in belongs to one address and one set of scopes.
    const endsSignIn = (current: RemoteMcpEntry): boolean => current.url !== input.url || current.scopes !== input.scopes;
    const otherTools = !!before && before.toolAccess !== input.toolAccess;
    let saved: RemoteMcpEntry | undefined;
    let ended: RemoteMcpSecret | undefined;
    let ends = !!before && endsSignIn(before);
    if (!ends) {
      // Fewer tools allowed: a call to one of the others doesn't run on.
      if (otherTools) closeConnection(key);
      saved = await store.put(agentId, savedId, (current) => {
        // Asked again as the change is made: another save may have moved it meanwhile.
        ends = !!current && endsSignIn(current);
        return ends ? current : change(current);
      });
      // A call that came in before the change was made.
      if (otherTools) closeConnection(key);
    }
    if (ends) ({ entry: saved, ended } = await endSignIn(agentId, savedId, (current) => change(current && { ...current, ...SIGNED_OUT })));
    if (id === null && forgotten.get(agentId) !== forgottenBefore) {
      // The agent was deleted while this was written.
      await store.put(agentId, savedId, () => undefined);
      saved = undefined;
    }
    if (!saved) throw new RemoteMcpError('not_found');
    liveOf(key).problem = undefined;
    plan(agentId, savedId);
    deps.changed(agentId);
    await endAtService(agentId, ended);
    return viewOf(store.get(agentId, savedId) ?? saved);
  }

  async function remove(agentId: string, id: string): Promise<void> {
    await store.load();
    if (!store.get(agentId, id)) return;
    const { ended } = await endSignIn(agentId, id, () => undefined);
    live.delete(keyOf(agentId, id));
    deps.changed(agentId);
    await endAtService(agentId, ended);
  }

  /** Sign in, or sign in again. Resolves once the service's tools are listed. `opened`: called once the browser has the page. */
  async function signIn(agentId: string, id: string, opened?: () => void): Promise<RemoteMcpServerView> {
    await store.load();
    if (stopped) throw new RemoteMcpError('cancelled');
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
    // Cancelling ends these at once. The code exchange is left to finish: its answer is needed to end what it granted.
    const ownHttp = stoppedBy(controller.signal);
    try {
      // Before the browser opens: a sign-in that can't be kept safely is not started.
      if (!await secrets.available()) throw new RemoteMcpError('storage');
      const target = await discoverSignIn(ownHttp, entry.url, entry.scopes);
      const page = new URL(target.authorizationEndpoint);
      if (page.protocol !== 'https:' && !(rules.allowLoopbackHttp && page.hostname === '127.0.0.1')) throw new RemoteMcpError('not_https');
      if (page.username || page.password) throw new RemoteMcpError('protocol');
      stillWanted();
      const challengeState = createState();
      const pkce = createPkce();
      const callback = await listenForCallback({ state: challengeState, issuer: target.issuer, issParameter: target.issParameter });
      const cancel = () => callback.close();
      controller.signal.addEventListener('abort', cancel, { once: true });
      try {
        // Cancelled while the listener opened, before it could be told.
        stillWanted();
        const client = await registerClient(ownHttp, target, callback.redirectUri);
        stillWanted();
        const opening = deps.openExternal(authorizeUrl(target, client, { redirectUri: callback.redirectUri, state: challengeState, challenge: pkce.challenge }));
        // Cancelling doesn't wait for a browser that is slow to open.
        const code = await Promise.race([callback.code, opening.then(() => { opened?.(); return callback.code; })]);
        const granted = await exchangeCode(http, target, client, { code, verifier: pkce.verifier, redirectUri: callback.redirectUri }, now());
        const secret: RemoteMcpSecret = {
          serverUrl: entry.url, origin: new URL(entry.url).origin, resource: target.resource, issuer: target.issuer, tokenEndpoint: target.tokenEndpoint,
          ...(target.revocationEndpoint && { revocationEndpoint: target.revocationEndpoint }), client, tokens: granted,
        };
        try {
          await tokens(key, async () => {
            stillWanted();
            const previous = await secrets.read(agentId, id);
            // A write that fails leaves the last one as it was, so there is nothing to undo.
            await secrets.write(agentId, id, secret);
            try {
              // Cancelled while it was written.
              stillWanted();
              // Reconnecting: the last sign-in's connection ends before this one is saved.
              closeConnection(key);
              await patch(agentId, id, { signedIn: true, needsReconnect: false });
            } catch (err) {
              // Removed first: if the last one can't be put back, none is left rather than the wrong one.
              await secrets.remove(agentId, id);
              if (previous) await secrets.write(agentId, id, previous);
              throw err;
            }
          });
        } catch (err) {
          // Granted but not kept: nobody here could end it later.
          void endAtService(agentId, secret);
          throw err;
        }
      } finally {
        controller.signal.removeEventListener('abort', cancel);
        callback.close();
      }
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

  /**
   * Starts the same sign-in for a caller that can't wait for the person. Resolves
   * once the browser has the page, or the sign-in ended before that; the rest goes
   * on by itself. `signingIn` but not `opened`: the service is slow, and the page comes later.
   */
  async function startSignIn(agentId: string, id: string): Promise<{ opened: boolean; server: RemoteMcpServerView }> {
    let timer: NodeJS.Timeout | undefined;
    const enough = new Promise<void>((resolve) => { timer = setTimeout(resolve, START_WAIT_MS); });
    let opened = false;
    let onOpened!: () => void;
    const open = new Promise<void>((resolve) => { onOpened = () => { opened = true; resolve(); }; });
    // What goes wrong after this settles is shown on the entry; the race has already taken the rejection.
    try { await Promise.race([signIn(agentId, id, onOpened), open, enough]); } finally { clearTimeout(timer); }
    return { opened, server: viewOf(entryOf(agentId, id)) };
  }

  // ── The agent's side ─────────────────────────────────────────────

  const toolsOf = (agentId: string) => namedTools(store.all().filter((entry) => entry.agentId === agentId && connected(entry)));

  async function call(agentId: string, name: string, args: Record<string, unknown>): Promise<McpToolResult> {
    const found = toolsOf(agentId).find((tool) => tool.name === name);
    if (!found) return errorResult('That tool isn’t available to you. The service may have been disconnected, or the user may allow only its read-only tools.');
    if (stopped) return errorResult('Clubhouse is closing, so the call wasn’t made.');
    const { id } = found.entry;
    const connection = connectionOf(found.entry);
    try {
      const outcome = await connection.client.callTool(found.tool, args, { timeoutMs: TOOL_CALL_TIMEOUT_MS });
      const scrub = connection.redact.text;
      // Changed or signed out just as the answer came: it is no longer this agent's to have.
      if (connection.closed.signal.aborted) throw new RemoteMcpError('cancelled');
      if ('result' in outcome) {
        // A call that failed there sent nothing, so there is no reply to look for.
        if (outcome.result.isError !== true) expectReply(agentId, id, found.tool.name);
        return toolResult(outcome.result, scrub);
      }
      return errorResult(`The service refused the call: ${scrub(outcome.error.message).slice(0, 1000)}`);
    } catch (err) {
      // telemetry-exempt: the agent gets the reason, and the bridge records the failed call
      if (connection.closed.signal.aborted) return errorResult('This service was changed or disconnected, so the call was stopped. It may still have gone through.');
      return errorResult(remoteMcpProblem(err));
    }
  }

  // Resolved once, here: the lookup, the connection and the token scrubbing below all use the owner's id.
  const ownerOf = (agentId: string): string => deps.toolOwner?.(agentId) ?? agentId;
  const toolSource: RemoteToolSource = {
    list: (agentId) => toolsOf(ownerOf(agentId)).map(toolDefinition),
    call: (agentId, name, args) => call(ownerOf(agentId), name, args),
  };

  return {
    async list(agentId: string): Promise<RemoteMcpServerView[]> {
      await store.load();
      return store.all().filter((entry) => entry.agentId === agentId).map(viewOf);
    },
    /** What `save` would keep, without saving it. */
    async check(agentId: string, id: string | null, value: unknown): Promise<RemoteMcpServerInput> {
      await store.load();
      return checked(agentId, id, value).input;
    },
    save, remove, signIn, startSignIn, cancelSignIn, disconnect, toolSource,
    async start(): Promise<void> {
      stopped = false;
      const run = ++runs;
      await store.load();
      if (run !== runs) return;
      for (const { agentId, id } of store.all()) plan(agentId, id);
      await Promise.all(store.all().filter((entry) => connected(entry) && deps.agentExists(entry.agentId)).map(({ agentId, id }) => refreshTools(agentId, id)));
    },
    /** A deleted agent takes its servers and sign-ins with it. */
    async forgetAgent(agentId: string): Promise<void> {
      const mark = (): void => { forgotten.set(agentId, (forgotten.get(agentId) ?? 0) + 1); };
      mark();
      try {
        await store.load();
        // Again until none is left: one may have been saved meanwhile.
        for (;;) {
          const mine = store.all().filter((entry) => entry.agentId === agentId);
          if (!mine.length) return;
          // All at once: a slow service, or one that can't be removed, doesn't keep the others signed in.
          const failed = (await Promise.allSettled(mine.map(({ id }) => remove(agentId, id)))).find((result) => result.status === 'rejected');
          if (failed) throw failed.reason;
        }
      } finally { mark(); }
    },
    suspend: () => scheduler.suspend(),
    resume: () => scheduler.resume(),
    stop(): void {
      stopped = true;
      runs++;
      scheduler.stopAll();
      for (const [key, state] of live) { state.signIn?.abort(); closeConnection(key); }
    },
  };
}

export type RemoteMcpService = ReturnType<typeof createRemoteMcpService>;
