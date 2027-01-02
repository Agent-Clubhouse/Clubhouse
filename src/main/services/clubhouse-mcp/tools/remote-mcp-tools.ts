/**
 * An agent's remote MCP servers, for agents: see them, set them up, end a
 * sign-in and open the sign-in page. Everything goes through the service the
 * settings window uses, so its rules are the same here.
 *
 * Reading needs `agent.read` on the agent. The rest needs `remote_mcp.manage`,
 * Ask first by default: the person sees the agent, the address and what the
 * agent may do there. Only a person finishes a sign-in, in their browser. No
 * token, code or client secret is ever in an answer: the service's views have none.
 *
 * The Dispatcher's servers are kept under its controller's id. Its chat reads
 * those, and hands changes to the controller.
 */
import { isPlainRecord } from '../../../../shared/records';
import { defaultRemoteMcpInput, REMOTE_MCP_LIMITS, RemoteMcpInputError, type RemoteMcpServerInput, type RemoteMcpServerView, type RemoteMcpWake } from '../../../../shared/remote-mcp';
import { resolveAgentConfigTarget, type AgentConfigTarget } from '../../agent-config-reader';
import { AgentConfigTargetNotFoundError } from '../../agent-config-target-error';
import { getDispatcherAgentId, isDispatcherAgentId, isDispatcherChatAgentId } from '../../dispatcher/dispatcher-service';
import { appLog } from '../../log-service';
import { remoteMcpProblem } from '../../remote-mcp/errors';
import { resolveArgTargets } from '../arg-targets';
import { checkToolGrant } from '../grant-check';
import { booleanField, enumField, numberField, objectSchema, stringField, stringListField } from '../input-schema';
import type { ToolGrantDeclaration } from '../tool-grants';
import { callGrantIsApproved, grantApprovalContext, registerGlobalTool, type AskReview } from '../tool-registry';
import { compactResult, errorResult } from '../tool-result';
import type { McpToolResult } from '../types';

type Args = Record<string, unknown>;

// The same chunk the settings window loads the service from.
export const loadRemoteMcp = () => import(/* webpackChunkName: "remote-mcp" */ '../../remote-mcp');
const load = loadRemoteMcp;

const AGENT = { target: 'agent_arg', strictTargets: true, from: { args: ['agent'], project: 'project', missing: 'caller', names: 'registered' } } as const;
export const REMOTE_MCP_READ_GRANT: ToolGrantDeclaration = { actions: ['agent.read'], ...AGENT };
const READ_GRANT = REMOTE_MCP_READ_GRANT;
const MANAGE_GRANT: ToolGrantDeclaration = { actions: ['remote_mcp.manage'], ...AGENT };

/** A reason the agent may read as it is. Anything else that fails is answered in general terms. */
class Refused extends Error {
  readonly telemetryName = 'RemoteMcpToolRefused';
}

export function remoteMcpToolProblem(err: unknown): string {
  if (err instanceof Refused || err instanceof RemoteMcpInputError) return err.message;
  if (err instanceof AgentConfigTargetNotFoundError) return 'No agent on this computer matches that reference.';
  return remoteMcpProblem(err);
}
const problemOf = remoteMcpToolProblem;

export interface RemoteMcpOwner {
  /** Who the servers are kept under. */
  id: string;
  /** For the person: never only an id. */
  label: string;
  /** True when the owner is the Dispatcher controller (or chat resolved to controller). */
  isDispatcher?: boolean;
  /** Resolved local agent snapshot when not resolved solely via Dispatcher role id. */
  target?: AgentConfigTarget;
}
type Owner = RemoteMcpOwner;

/** Nothing invisible or reordering gets into what the person reads. */
const plain = (text: string): string => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '');

const textArg = (args: Args, key: string): string | undefined => {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !value.trim() || value.length > 400) throw new Refused(`${key} must be text, up to 400 characters.`);
  return value.trim();
};

/** The agent a call is about: the one it names, or the caller. */
async function ownerOf(callerId: string, args: Args): Promise<Owner> {
  const named = textArg(args, 'agent');
  const project = textArg(args, 'project');
  if (!named && project) throw new Refused('project only places an agent named with agent.');
  const ref = named ?? callerId;
  if (isDispatcherAgentId(ref) || isDispatcherChatAgentId(ref)) {
    if (project) throw new Refused('The Dispatcher isn’t in a project. Leave project out.');
    const id = getDispatcherAgentId();
    if (!id) throw new Refused('The Dispatcher isn’t set up on this computer.');
    return { id, label: 'Dispatcher', isDispatcher: true };
  }
  const found = await resolveAgentConfigTarget(ref, project).catch((err: unknown) => {
    if (err instanceof AgentConfigTargetNotFoundError) throw err;
    throw new Refused('That isn’t one agent on this computer. Use its id, or name its project.');
  });
  const { isRemoteMcpAgent } = await load();
  if (isDispatcherAgentId(found.agent.id)) return { id: found.agent.id, label: 'Dispatcher', isDispatcher: true, target: found };
  if (!isRemoteMcpAgent(found.agent.id)) throw new Refused('Only saved agents on this computer can have remote MCP servers.');
  return { id: found.agent.id, label: `${plain(found.agent.name)} in ${plain(found.project.displayName || found.project.name)}`, target: found };
}

async function serverOf(owner: Owner, args: Args): Promise<RemoteMcpServerView> {
  const id = textArg(args, 'server_id');
  const server = (await (await load()).remoteMcpService().list(owner.id)).find((one) => one.id === id);
  if (!server) throw new Refused('That agent has no remote MCP server with that id. list_remote_mcp_servers lists them.');
  return server;
}

/** What an agent gets to see. Field by field, so nothing added to the view later is shown by accident. */
export function remoteMcpViewForAgent(server: RemoteMcpServerView): Record<string, unknown> {
  return {
    id: server.id, name: server.name, url: server.url,
    status: server.status,
    signedIn: server.status === 'connected',
    needsReconnect: server.status === 'reconnect_needed',
    signingIn: server.signingIn,
    ...(server.problem && { problem: server.problem }),
    readOnly: server.toolAccess === 'read',
    toolCount: server.toolCount, allowedToolCount: server.allowedToolCount,
    scopes: server.scopes.split(' ').filter(Boolean),
    wake: server.wake,
    ...(server.lastCheckedAt !== undefined && { lastCheckedAt: new Date(server.lastCheckedAt).toISOString() }),
  };
}
const forAgent = remoteMcpViewForAgent;

// ── The settings a call asks for ─────────────────────────────────────

/** A misspelled setting is an error, not a default nobody asked for. */
function onlyKeys(value: Args, allowed: readonly string[], where: string): void {
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknown !== undefined) throw new Refused(`${where} has no setting called ${JSON.stringify(unknown.slice(0, 60))}. It takes ${allowed.join(', ')}.`);
}

const CHECK_KEYS = { tool: ['mode', 'tool', 'args', 'field'], endpoint: ['mode', 'url', 'method', 'field'] } as const;

function wakeOf(value: unknown, current: RemoteMcpWake): unknown {
  if (value === undefined || value === null) return current;
  if (!isPlainRecord(value)) throw new Refused('wake must be an object.');
  onlyKeys(value, ['enabled', 'idleMinutes', 'burstSeconds', 'check'], 'wake');
  const { check } = value;
  if (isPlainRecord(check) && (check.mode === 'tool' || check.mode === 'endpoint')) onlyKeys(check, CHECK_KEYS[check.mode], `A wake check in ${check.mode} mode`);
  return { ...current, ...value };
}

/** The whole settings after the call: what it leaves out stays as it is, or takes the default for a new server. */
function settingsOf(args: Args, current: RemoteMcpServerView | undefined): unknown {
  onlyKeys(args, ['agent', 'project', 'server_id', 'name', 'url', 'read_only', 'scopes', 'wake', 'reason'], 'This tool');
  if (!current && (args.name === undefined || args.url === undefined)) throw new Refused('A new server needs a name and a url.');
  const { scopes } = args;
  if (scopes !== undefined && (!Array.isArray(scopes) || scopes.some((scope) => typeof scope !== 'string' || /\s/.test(scope)))) throw new Refused('scopes must be a list of single words.');
  const base: RemoteMcpServerInput = current ?? { ...defaultRemoteMcpInput(), toolAccess: 'read' };
  return {
    name: args.name ?? base.name,
    url: args.url ?? base.url,
    scopes: scopes ? (scopes as string[]).join(' ') : base.scopes,
    toolAccess: typeof args.read_only === 'boolean' ? (args.read_only ? 'read' : 'all') : base.toolAccess,
    wake: wakeOf(args.wake, base.wake),
  };
}

interface Plan { owner: Owner; before?: RemoteMcpServerView; input: RemoteMcpServerInput }

async function planOf(owner: Owner, args: Args): Promise<Plan> {
  const before = args.server_id === undefined ? undefined : await serverOf(owner, args);
  const input = await (await load()).remoteMcpService().check(owner.id, before?.id ?? null, settingsOf(args, before));
  return { owner, before, input };
}

const endsSignIn = (before: RemoteMcpServerView, input: RemoteMcpServerInput): boolean => before.url !== input.url || before.scopes !== input.scopes;

// ── What the person is asked ─────────────────────────────────────────

const accessText = (access: RemoteMcpServerInput['toolAccess']): string => (access === 'read' ? 'Read-only tools only' : 'All tools (agent can send or modify without prompting)');

function wakeText({ enabled, idleMinutes, burstSeconds, check }: RemoteMcpWake): string {
  if (!enabled) return 'Off';
  const field = check.field ? `, watching ${plain(check.field)}` : '';
  const what = check.mode === 'endpoint' ? `${check.method} ${check.url}`
    : check.tool ? `the tool or event "${plain(check.tool)}" with arguments ${plain(JSON.stringify(check.args))}. A tool here runs on every check, even one that isn’t read-only`
      : 'the first event the service offers';
  return `On, every ${idleMinutes} min when quiet and ${burstSeconds} s after activity, by checking ${what}${field}`;
}

const changed = (now: string, before: string | undefined): string => (before === undefined || before === now ? now : `${now} (was: ${before})`);

const scopesText = (scopes: string): string => scopes || 'none set, so the service’s own suggestion is used';

/** What the agent could do there, and when Clubhouse goes there by itself. */
const settingsLines = (now: RemoteMcpServerInput, before?: RemoteMcpServerInput): string[] => [
  `Tools: ${changed(accessText(now.toolAccess), before && accessText(before.toolAccess))}`,
  `Scopes: ${changed(scopesText(now.scopes), before && scopesText(before.scopes))}`,
  `Wake for new activity: ${changed(wakeText(now.wake), before && wakeText(before.wake))}`,
];

function configureDetail({ owner, before, input }: Plan): string {
  return [
    before ? 'Update remote MCP server' : 'Add remote MCP server',
    `Agent: ${owner.label}`,
    `Server: ${changed(plain(input.name), before && plain(before.name))}`,
    `Address: ${changed(input.url, before?.url)}`,
    ...settingsLines(input, before),
    ...(before && endsSignIn(before, input) ? [`The ${before.url !== input.url ? 'address' : 'scopes'} changed, so any sign-in to this server ends and you will need to sign in again.`] : []),
  ].join('\n');
}

const serverLines = (owner: Owner, server: RemoteMcpServerView): string[] => [`Agent: ${owner.label}`, `Server: ${plain(server.name)}`, `Address: ${server.url}`];

const disconnectDetail = (owner: Owner, server: RemoteMcpServerView, remove: boolean): string => [
  remove ? 'Remove remote MCP server' : 'Disconnect remote MCP server',
  ...serverLines(owner, server),
  remove ? 'Deletes this server and its settings from the agent, and ends its sign-in.' : 'Ends the sign-in and deletes its tokens from this computer. The server and its settings stay.',
].join('\n');

const signInDetail = (owner: Owner, server: RemoteMcpServerView): string => [
  'Sign in to remote MCP server',
  ...serverLines(owner, server),
  ...settingsLines(server),
  ...(server.wake.enabled ? ['The checks for new activity start as soon as you finish signing in.'] : []),
  'Opens your browser so you can sign in. The agent gets the server’s tools once you finish. No tokens are given to the agent.',
].join('\n');

/** What an approval is for: this agent, and this server as it is set up now. */
const basisOf = (owner: Owner, server?: RemoteMcpServerView): string =>
  JSON.stringify([owner.id, server && [server.id, server.name, server.url, server.scopes, server.toolAccess, server.wake]]);

/** What the person is shown, what that rests on, and the same state for `run` to act on. */
interface Reviewed<T> { detail: string; basis: string; subject: T }
type Review<T> = (owner: Owner, args: Args) => Promise<Reviewed<T>>;

const reviewConfigure: Review<Plan> = async (owner, args) => {
  const plan = await planOf(owner, args);
  return { subject: plan, detail: configureDetail(plan), basis: basisOf(owner, plan.before) };
};
const reviewDisconnect: Review<RemoteMcpServerView> = async (owner, args) => {
  const server = await serverOf(owner, args);
  return { subject: server, detail: disconnectDetail(owner, server, args.remove === true), basis: basisOf(owner, server) };
};
const reviewSignIn: Review<RemoteMcpServerView> = async (owner, args) => {
  const server = await serverOf(owner, args);
  if (server.signingIn) throw new Refused('Sign-in is already open in the user’s browser. Wait for them to finish it.');
  return { subject: server, detail: signInDetail(owner, server), basis: basisOf(owner, server) };
};

const NOT_ALLOWED = 'You don’t have a Clubhouse permission for this. Ask the user if you need it.';

export interface AuthorizedRemoteMcpCall {
  owner: Owner;
  /** Whether the call may act now: its permission, or the person's approval of exactly this `basis`, still holds. */
  assertApproved(basis?: string): void;
}
type Authorized = AuthorizedRemoteMcpCall;

/**
 * The agent a call is about, once the caller may make this call on it, or ask
 * to. Comes before anything is looked up about its servers: a caller without
 * the permission gets one answer, whatever that agent has.
 */
export async function authorizeRemoteMcpCall(callerId: string, tool: string, args: Args, grant: ToolGrantDeclaration): Promise<Authorized> {
  const targets = await resolveArgTargets(callerId, grant, args);
  const check = () => checkToolGrant(callerId, grant, args, undefined, targets);
  const reached = targets.get(grant) ?? [];
  const first = check();
  // Nothing resolved is nothing checked, never a yes.
  if (reached.length === 0 || (first.ok === false && first.reason !== 'ask_first')) throw new Refused(NOT_ALLOWED);
  const owner = await ownerOf(callerId, args);
  // The chat stands for the controller. Named by another agent it resolves to nobody, so only a grant on any agent got it here.
  const named = textArg(args, 'agent') ?? '';
  const reachedId = reached[0].agentId ?? (isDispatcherChatAgentId(named) ? named : undefined);
  const same = reached.length === 1 && !!reachedId && (reachedId === owner.id || (isDispatcherAgentId(owner.id) && isDispatcherChatAgentId(reachedId)));
  if (!same) throw new Refused(NOT_ALLOWED);
  return {
    owner,
    assertApproved(basis = '') {
      if (!callGrantIsApproved(callerId, tool, args, check(), grantApprovalContext(callerId, tool, args, grant, targets) + basis)) {
        throw new Refused('The agent, its server or your permissions changed, so nothing was done. Look again with list_remote_mcp_servers, then repeat the call.');
      }
    },
  };
}

const authorize = authorizeRemoteMcpCall;

// ── The tools ────────────────────────────────────────────────────────

export const REMOTE_MCP_AGENT_FIELDS = {
  agent: stringField('Agent id or unique name on this computer. Leave out for yourself.', { maxLength: 400 }),
  project: stringField('Project id, name or path, when the agent’s name isn’t unique.', { maxLength: 400 }),
};
const AGENT_FIELDS = REMOTE_MCP_AGENT_FIELDS;
const SERVER_ID = stringField('The server’s id from list_remote_mcp_servers.', { maxLength: 400 });

const WAKE_FIELD = {
  ...objectSchema({
    enabled: booleanField('Check for new activity and wake the agent when there is some.'),
    idleMinutes: numberField(`Minutes between checks when quiet, ${REMOTE_MCP_LIMITS.idleMinutes.min} to ${REMOTE_MCP_LIMITS.idleMinutes.max}.`),
    burstSeconds: numberField(`Seconds between checks right after activity, ${REMOTE_MCP_LIMITS.burstSeconds.min} to ${REMOTE_MCP_LIMITS.burstSeconds.max}.`),
    check: {
      ...objectSchema({
        mode: enumField(['tool', 'endpoint'], 'tool: call one of the server’s tools or follow one of its events. endpoint: request an address on the server’s own site.'),
        tool: stringField('tool mode: the tool or event name. It runs on every check, so pick one that only reads. Empty follows the first event.'),
        args: { type: 'object', additionalProperties: true, description: 'tool mode: the arguments to call it with.' },
        url: stringField('endpoint mode: an https address with the same scheme, host and port as the server.'),
        method: enumField(['GET', 'POST', 'HEAD'], 'endpoint mode: how to request it.'),
        field: stringField('The field to compare, such as unreadCount or data.latestId. Empty compares the whole answer.'),
      }, ['mode']),
      description: 'How to check. Replaces the whole check.',
    },
  }),
  description: 'Waking the agent for new activity. Parts left out stay as they are; off for a new server.',
};

/** A tool that changes something: permission first, then the same review before the person is asked and before it acts. */
function registerManageTool<T>(name: string, definition: Parameters<typeof registerGlobalTool>[1], review: Review<T>, run: (owner: Owner, subject: T, args: Args) => Promise<McpToolResult>): void {
  registerGlobalTool(name, definition, async (callerId, args) => {
    try {
      const { owner, assertApproved } = await authorize(callerId, name, args, MANAGE_GRANT);
      const { subject, basis } = await review(owner, args);
      assertApproved(basis);
      const result = await run(owner, subject, args);
      appLog('core:mcp', 'info', 'An agent managed a remote MCP server', { meta: { agentId: callerId, ownerId: owner.id, tool: name } });
      return result;
    } catch (err) {
      // telemetry-exempt: the agent gets the reason, and the bridge records the failed call
      return errorResult(problemOf(err));
    }
  }, {
    group: 'agentConfiguration',
    grant: MANAGE_GRANT,
    askReview: async (args, callerId): Promise<AskReview> => {
      try {
        const { owner } = await authorize(callerId, name, args, MANAGE_GRANT);
        const { detail, basis } = await review(owner, args);
        return { detail, basis };
      } catch (err) {
        // telemetry-exempt: the agent gets the reason, and nobody is asked about a call that can't work
        return { refusal: problemOf(err) };
      }
    },
  });
}

export function registerRemoteMcpTools(): void {
  registerGlobalTool('list_remote_mcp_servers', {
    description: 'List the remote MCP servers an agent on this computer is set up with: id, name, address, sign-in status, whether only read-only tools are allowed, how many tools it has, scopes and wake settings. Use list_agent_mcp_servers to see both local and remote MCP servers together. Never returns tokens or secrets. Needs agent.read on the agent.',
    inputSchema: objectSchema(AGENT_FIELDS),
  }, async (callerId, args) => {
    try {
      const { owner, assertApproved } = await authorize(callerId, 'list_remote_mcp_servers', args, READ_GRANT);
      const servers = await (await load()).remoteMcpService().list(owner.id);
      assertApproved();
      return compactResult({ agent: { id: owner.id, name: owner.label }, servers: servers.map(forAgent) });
    } catch (err) {
      // telemetry-exempt: the agent gets the reason, and the bridge records the failed call
      return errorResult(problemOf(err));
    }
  }, { grant: READ_GRANT });

  registerManageTool('configure_remote_mcp_server', {
    description: 'Add a remote MCP server to an agent, or change one with server_id. Settings left out stay as they are; a new server allows read-only tools only unless read_only is false. Changing the address or scopes ends the sign-in. Asks the user first by default. Afterwards, start_remote_mcp_sign_in lets the user sign in.',
    inputSchema: objectSchema({
      ...AGENT_FIELDS,
      server_id: stringField('The server to change, from list_remote_mcp_servers. Leave out to add one.', { maxLength: 400 }),
      name: stringField(`A short name, up to ${REMOTE_MCP_LIMITS.name} characters. Needed for a new server.`),
      url: stringField('The server’s https address. Needed for a new server.'),
      read_only: booleanField('true: only tools the service marks as read only. false: every tool, including ones that send, change or delete without asking.'),
      scopes: stringListField('Sign-in scopes. Leave out unless the service says which to use.'),
      wake: WAKE_FIELD,
    }),
  }, reviewConfigure, async (owner, { before, input }) => {
    const server = await (await load()).remoteMcpService().save(owner.id, before?.id ?? null, input);
    return compactResult({
      saved: true, agent: { id: owner.id, name: owner.label }, server: forAgent(server),
      ...(server.status !== 'connected' && { next: 'The user has to sign in before its tools work. start_remote_mcp_sign_in opens their browser.' }),
    });
  });

  registerManageTool('disconnect_remote_mcp_server', {
    description: 'End an agent’s sign-in to a remote MCP server and delete its tokens, keeping the server’s settings. With remove: true, delete the server as well. Asks the user first by default.',
    inputSchema: objectSchema({ ...AGENT_FIELDS, server_id: SERVER_ID, remove: booleanField('true also deletes the server and its settings. Default false.') }, ['server_id']),
  }, reviewDisconnect, async (owner, server, args) => {
    const service = (await load()).remoteMcpService();
    const agent = { id: owner.id, name: owner.label };
    if (args.remove === true) {
      await service.remove(owner.id, server.id);
      return compactResult({ removed: true, agent, server: { id: server.id, name: server.name } });
    }
    await service.disconnect(owner.id, server.id);
    return compactResult({ disconnected: true, agent, server: forAgent(await serverOf(owner, args)) });
  });

  registerManageTool('start_remote_mcp_sign_in', {
    description: 'Open the user’s browser to sign an agent in to one of its remote MCP servers. Returns once the page is open, without waiting for the user, who has five minutes. If the service is slow it returns after 30 seconds, and the page opens when the service answers. Check list_remote_mcp_servers afterwards. You never get a token or code. Asks the user first by default.',
    inputSchema: objectSchema({ ...AGENT_FIELDS, server_id: SERVER_ID }, ['server_id']),
  }, reviewSignIn, async (owner, { id }) => {
    const { opened, server } = await (await load()).remoteMcpService().startSignIn(owner.id, id);
    const agent = { id: owner.id, name: owner.label };
    if (server.signingIn) return compactResult({
      started: true, agent, server: forAgent(server),
      message: opened ? 'Opened browser sign-in for the user. Check list_remote_mcp_servers once they complete sign-in.'
        : 'Sign-in has started, but the service is slow. The user’s browser opens when it answers. Check list_remote_mcp_servers later.',
    });
    if (server.status === 'connected' && !server.problem) return compactResult({ started: true, agent, server: forAgent(server), message: 'The user is signed in.' });
    return compactResult({ started: false, agent, server: forAgent(server), message: server.problem ?? 'Sign-in didn’t start. Try again.' }, true);
  });
}
