/**
 * Clubhouse MCP delivery for Antigravity (#3793, #3794).
 *
 * Terminal: a `clubhouse` stdio entry is merged into
 * `<worktree>/.agents/mcp_config.json` (https://antigravity.google/docs/mcp/).
 * Managed delivery (#3792) merges its servers into the same file through
 * mergeAntigravityMcpServers; this module is the only writer of that file.
 *
 * Edits, ownership receipts, path safety and the concurrency boundary are
 * workspace-json.ts's: entries are owned members of the `mcpServers` object.
 *
 * The entry holds neither the nonce nor the agent id (#2222): the bridge reads
 * CLUBHOUSE_HOOK_NONCE, CLUBHOUSE_AGENT_ID and CLUBHOUSE_MCP_PORT from the
 * environment agy passes it. Whether agy passes its environment to stdio
 * children is undocumented (#3802 V3); if it doesn't, the bridge can't
 * authenticate and the identity fence below refuses the start.
 *
 * Chat: the bridge goes to `agy acp` as an ACP stdio server with explicit
 * `env`, over the ACP pipe only (https://antigravity.google/docs/ide/extensions/acp/).
 * A server answering under the name `clubhouse` is never trusted on its name:
 * only a nonce-verified handshake for this launch counts (awaitAuthenticatedBridge).
 */
import * as path from 'path';
import { getBridgeScriptPath, CLUBHOUSE_NONCE_ENV } from '../../services/clubhouse-mcp/injection';
import { ANTIGRAVITY_BRIDGE_SERVER_NAME, ANTIGRAVITY_PATHS } from '../../../shared/providers/antigravity';
import type { McpServerDef } from '../../../shared/types';
import { readGlobalMcpServerNames } from './profile-reads';
import {
  AntigravityWorkspaceError, containersAfter, fail, finalText, insertLines, insertOwnedMember, keysOf, memberLine,
  removeOwnedMember, sha256, slotOf, stripOwned, transact,
  type AntigravityWorkspaceErrorCode, type CommittedOwnership, type FileOptions as WorkspaceFileOptions, type RemoveResult,
} from './workspace-json';

export { fileReceiptStore, memoryReceiptStore, setAntigravityReceiptStore, type ReceiptStore } from './workspace-json';

export const CLUBHOUSE_MCP_SERVER_NAME = ANTIGRAVITY_BRIDGE_SERVER_NAME;

export function isAntigravityWorkspaceMcpPath(file: string): boolean {
  const resolved = path.resolve(file);
  return path.basename(resolved) === 'mcp_config.json' && path.basename(path.dirname(resolved)) === ANTIGRAVITY_PATHS.configDir;
}

/** Why a merge refused; every code means "do not launch with this config". */
export type AntigravityMcpConfigErrorCode = AntigravityWorkspaceErrorCode;
/** The workspace-json error: refusals from the MCP file and hooks file share one class. */
export const AntigravityMcpConfigError = AntigravityWorkspaceError;
export type AntigravityMcpConfigError = AntigravityWorkspaceError;

const MCP = ANTIGRAVITY_PATHS.mcpConfig;
const SERVERS = 'mcpServers';
const BRIDGE = { container: SERVERS, key: ANTIGRAVITY_BRIDGE_SERVER_NAME };
const BRIDGE_SLOT = slotOf(BRIDGE.container, BRIDGE.key);
const isManagedSlot = (slot: string): boolean => slot !== BRIDGE_SLOT && (JSON.parse(slot) as [string | null, string])[0] === SERVERS;

// ── Entry lines ────────────────────────────────────────────────────────────

/** The bridge's definition. No env: no nonce, no identity (see top). */
const bridgeValueText = (bridgeScriptPath: string = getBridgeScriptPath()): string =>
  `{"command": "node", "args": [${JSON.stringify(bridgeScriptPath)}]}`;

export function bridgeMemberText(bridgeScriptPath?: string): string {
  return memberLine(CLUBHOUSE_MCP_SERVER_NAME, bridgeValueText(bridgeScriptPath));
}

/** A managed server line, in the one form Clubhouse writes. */
export function managedMemberText(name: string, def: McpServerDef): string {
  return memberLine(name, JSON.stringify(def));
}

/** The file Clubhouse writes when there is none, before its lines go in. */
export const CREATED_SKELETON = '{\n  "mcpServers": {}\n}\n';

// ── Collision check ────────────────────────────────────────────────────────

/** The reason a configured `clubhouse` server blocks the start, or undefined. Pure. */
export function findClubhouseCollision(projectServers: Record<string, unknown> | readonly string[] | undefined): string | undefined {
  if (!projectServers) return undefined;
  const names = Array.isArray(projectServers) ? projectServers : Object.keys(projectServers);
  return names.includes(CLUBHOUSE_MCP_SERVER_NAME)
    ? 'The project configures an MCP server named "clubhouse", which Antigravity would run instead of the Clubhouse bridge. Rename it, then wake the agent again.'
    : undefined;
}

export type CheckResult = { ok: true } | { ok: false; code: AntigravityMcpConfigErrorCode; reason: string };

/**
 * Refuse when any readable config outside the workspace file defines
 * `clubhouse`: the global `~/.gemini/config/mcp_config.json` (names only, read
 * only) or the project's own server list. An unparsable global file refuses
 * too, since the check can't pass. Plugin servers can't all be listed from
 * documented files; the identity fence is the backstop for those.
 */
export async function checkClubhouseCollisions(input: { home?: string; projectServers?: Record<string, unknown> | readonly string[] }): Promise<CheckResult> {
  const project = findClubhouseCollision(input.projectServers);
  if (project) return { ok: false, code: 'collision', reason: project };
  const global = await readGlobalMcpServerNames(input.home);
  if (global.status === 'unreadable') {
    return { ok: false, code: 'unparsable', reason: `Your Antigravity MCP config (~/.gemini/config/mcp_config.json) could not be checked for a "clubhouse" server: ${global.reason}. Fix the file, then wake the agent again.` };
  }
  if (global.status === 'ok' && global.names.includes(CLUBHOUSE_MCP_SERVER_NAME)) {
    return { ok: false, code: 'collision', reason: 'Your Antigravity MCP config (~/.gemini/config/mcp_config.json) defines a server named "clubhouse", which Antigravity would run instead of the Clubhouse bridge. Rename it, then wake the agent again.' };
  }
  return { ok: true };
}

// ── File operations ────────────────────────────────────────────────────────

export interface FileOptions extends WorkspaceFileOptions {
  bridgeScriptPath?: string;
}

export interface MergeOutcome { file: string; created: boolean }

/** The file and refusal wording for the bridge entry. */
const BRIDGE_ENTRY = {
  skeleton: CREATED_SKELETON,
  noun: 'server',
  collisionHint: '. If an interrupted Clubhouse start left it, remove that entry',
};

/**
 * Merge the bridge line into `<worktree>/.agents/mcp_config.json`, replacing
 * a bridge line a committed receipt shows Clubhouse wrote earlier. Call
 * `configPipeline.snapshotFile` on the same path first, so stop and app quit
 * clean it up. `created` tells the caller to add the path to
 * `.git/info/exclude`. Throws AntigravityMcpConfigError, leaving the file as
 * it was, on any refusal: the agent must not start.
 */
export async function mergeAntigravityWorkspaceMcp(worktree: string, options: FileOptions = {}): Promise<MergeOutcome> {
  return insertOwnedMember(worktree, MCP, { ...BRIDGE, valueJsonText: bridgeValueText(options.bridgeScriptPath) }, { ...options, ...BRIDGE_ENTRY });
}

/**
 * The managed servers' lines, and the file's text without the delivered ones a
 * receipt shows and then with the new ones. Refuses a name an entry Clubhouse
 * didn't write already uses, and text it can't edit. Pure.
 */
export function planManagedServers(current: string, owned: CommittedOwnership, servers: Record<string, McpServerDef>) {
  const lines = Object.keys(servers).sort().map((name) => [name, managedMemberText(name, servers[name])] as const);
  const stripped = stripOwned(current, owned, isManagedSlot);
  if (stripped.ok === false) return fail(MCP, stripped.code, stripped.reason);
  const names = keysOf(stripped.text, SERVERS);
  const taken = lines.map(([n]) => n).filter((n) => names.includes(n));
  if (taken.length) fail(MCP, 'ambiguous_ownership', `MCP server ${taken.map((n) => JSON.stringify(n)).join(', ')} is already configured and Clubhouse has no record of writing it`);
  const next = insertLines(stripped.text, SERVERS, lines.map(([, l]) => l));
  if (next.ok === false) return fail(MCP, next.code, next.reason);
  return { lines, stripped, next };
}

/**
 * Managed delivery's servers (#3792) in the same file. Lines a committed
 * receipt shows Clubhouse delivered come out first, so servers dropped from
 * the setup go away, across app restarts too; an entry the person wrote or
 * edited is never touched, and a wanted name it already uses is refused.
 * Throws AntigravityMcpConfigError on any refusal, leaving the file as it was.
 */
export async function mergeAntigravityMcpServers(
  worktree: string,
  servers: Record<string, McpServerDef>,
  options: FileOptions = {},
): Promise<MergeOutcome> {
  if (CLUBHOUSE_MCP_SERVER_NAME in servers) fail(MCP, 'collision', 'a managed server may not be named "clubhouse"');
  const { file, created } = await transact(worktree, MCP, options, (current, owned) => {
    if (current === null && Object.keys(servers).length === 0) return 'unchanged';
    const { lines, stripped, next } = planManagedServers(current ?? CREATED_SKELETON, owned, servers);
    const members = Object.fromEntries(Object.entries(owned.members).filter(([slot]) => !isManagedSlot(slot)));
    for (const [n, l] of lines) members[slotOf(SERVERS, n)] = [sha256(l)];
    const nextOwned: CommittedOwnership = {
      ...owned,
      created: owned.created || current === null,
      members,
      containers: containersAfter(owned, stripped.removedContainers, next.addedContainer ? SERVERS : null),
    };
    const text = finalText(next.text, nextOwned, CREATED_SKELETON);
    return text === current ? 'unchanged' : { next: text, owned: nextOwned };
  });
  return { file, created };
}

/**
 * Take the bridge line out of the workspace file, from its current bytes and
 * the committed receipt. Edits the person made while the agent ran are kept;
 * a file Clubhouse created and nobody touched is deleted. A `clubhouse` entry
 * without a committed receipt, a link, or bytes that don't parse are left as
 * they are and reported for repair. Managed servers are delivery's and stay.
 */
export async function restoreAntigravityWorkspaceMcp(file: string, options: FileOptions = {}): Promise<RemoveResult> {
  const worktree = path.dirname(path.dirname(path.resolve(file)));
  return removeOwnedMember(worktree, MCP, BRIDGE, { ...options, ...BRIDGE_ENTRY });
}

// ── ACP mcpServers (chat) ──────────────────────────────────────────────────

/** ACP v1 `McpServerStdio` (https://agentclientprotocol.com/protocol/session-setup). */
export interface AcpStdioMcpServer {
  name: string;
  command: string;
  args: string[];
  env: Array<{ name: string; value: string }>;
}

export interface AcpHttpMcpServer {
  type: 'http';
  name: string;
  url: string;
  headers: Array<{ name: string; value: string }>;
}

export type AcpMcpServer = AcpStdioMcpServer | AcpHttpMcpServer;

/**
 * The bridge as an ACP stdio server. ACP makes `env` explicit, so the
 * launch's identity and nonce go here; this value travels only over the ACP
 * stdio pipe. Never put it in argv, a file or a log line.
 */
export function buildAntigravityAcpBridgeServer(input: { agentId: string; nonce: string; mcpPort: number; bridgeScriptPath?: string }): AcpStdioMcpServer {
  if (!input.agentId) throw new Error('Antigravity ACP bridge: agentId is required');
  if (!input.nonce) throw new Error('Antigravity ACP bridge: nonce is required');
  if (!Number.isInteger(input.mcpPort) || input.mcpPort <= 0 || input.mcpPort > 65535) throw new Error('Antigravity ACP bridge: invalid MCP port');
  return {
    name: CLUBHOUSE_MCP_SERVER_NAME,
    command: 'node',
    args: [input.bridgeScriptPath ?? getBridgeScriptPath()],
    env: [
      { name: 'CLUBHOUSE_AGENT_ID', value: input.agentId },
      { name: CLUBHOUSE_NONCE_ENV, value: input.nonce },
      { name: 'CLUBHOUSE_MCP_PORT', value: String(input.mcpPort) },
    ],
  };
}

const nameValues = (v: unknown): Array<{ name: string; value: string }> =>
  v && typeof v === 'object' && !Array.isArray(v)
    ? Object.entries(v as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === 'string').map(([name, value]) => ({ name, value }))
    : [];

export type AcpPlan = { ok: true; servers: AcpMcpServer[]; notices: string[] } | { ok: false; reason: string };

/**
 * Servers for ACP `session/new`, `load` and `resume`: the bridge first, then
 * the project's stdio servers with only their declared env, then its HTTP
 * servers only when `initialize` advertised `mcpCapabilities.http`.
 * Others are left to the workspace file with a notice. A project server named
 * `clubhouse` refuses the start.
 */
export function planAntigravityAcpMcpServers(input: { bridge: AcpStdioMcpServer; projectServers?: Record<string, unknown>; mcpCapabilities?: { http?: boolean; sse?: boolean } }): AcpPlan {
  const collision = findClubhouseCollision(input.projectServers);
  if (collision) return { ok: false, reason: collision };
  const servers: AcpMcpServer[] = [input.bridge];
  const notices: string[] = [];
  for (const [name, raw] of Object.entries(input.projectServers ?? {})) {
    const def = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
    if (def && typeof def.command === 'string' && def.command) {
      const args = Array.isArray(def.args) && def.args.every((a) => typeof a === 'string') ? def.args as string[] : [];
      servers.push({ name, command: def.command, args, env: nameValues(def.env) });
      continue;
    }
    const url = def && (typeof def.url === 'string' ? def.url : typeof def.serverUrl === 'string' ? def.serverUrl : undefined);
    if (def && url && (def.type === undefined || def.type === 'http')) {
      if (input.mcpCapabilities?.http) servers.push({ type: 'http', name, url, headers: nameValues(def.headers) });
      else notices.push(`MCP server "${name}" uses HTTP, which this Antigravity version doesn't accept from Clubhouse; it is available only from the workspace config.`);
      continue;
    }
    notices.push(`MCP server "${name}" has a type Clubhouse can't pass to Antigravity; it is available only from the workspace config.`);
  }
  return { ok: true, servers, notices };
}

// ── Identity fence ─────────────────────────────────────────────────────────

/**
 * How long a launch has for its bridge to authenticate. Unmeasured: whether
 * agy starts stdio MCP servers at launch or on first use, and whether it
 * passes its environment to them, is undocumented (#3802 V3). Until V3 runs,
 * a real binary may fail this fence on every start; that is the fail-closed outcome.
 */
export const ANTIGRAVITY_BRIDGE_AUTH_DEADLINE_MS = 60_000;

/** What the fence reads; the caller passes the bridge server's and registry's functions. */
export interface BridgeIdentityDeps {
  /** The registry's current nonce for the agent (agent-registry getAgentNonce). */
  getAgentNonce(agentId: string): string | undefined;
  /** The handshake whose admitted nonce still matches (bridge-server getCurrentAgentConnection). */
  getCurrentAgentConnection(agentId: string): { connectedAt: number } | null;
  /** connection-events onAgentMcpConnected. */
  onAgentMcpConnected(listener: (agentId: string) => void): () => void;
  /** agentRegistry.onAuthChange. */
  onAuthChange(listener: (agentId: string) => void): () => void;
}

export type FenceResult = { ok: true; connectedAt: number } | { ok: false; reason: 'timeout' | 'nonce_changed' | 'aborted' };

export const FENCE_REASONS: Record<Exclude<FenceResult, { ok: true }>['reason'], string> = {
  timeout: 'The Clubhouse MCP bridge did not authenticate for this launch in time, so the agent was not given Clubhouse tools.',
  nonce_changed: 'The agent was restarted or stopped before its Clubhouse MCP bridge authenticated.',
  aborted: 'The start was cancelled before the Clubhouse MCP bridge authenticated.',
};

/**
 * Resolve ok only once the bridge server has recorded a nonce-verified
 * handshake for this agent, admitted under `expectedNonce` (this launch's)
 * and made at or after `launchedAt`. A server answering as `clubhouse` that
 * never presents the nonce never resolves ok. Holds no nonce after it settles.
 */
export function awaitAuthenticatedBridge(
  input: { agentId: string; expectedNonce: string; launchedAt: number; deadlineMs: number; signal?: AbortSignal },
  deps: BridgeIdentityDeps,
): Promise<FenceResult> {
  return new Promise<FenceResult>((resolve, reject) => {
    let settled = false;
    const cleanups: Array<() => void> = [];
    const finish = (result: FenceResult): void => {
      if (settled) return;
      settled = true;
      for (const c of cleanups) c();
      resolve(result);
    };
    // A dependency that throws, now or from a later bridge event, rejects the
    // fence, so the caller fails closed instead of the error going unhandled.
    const fail = (err: unknown): void => {
      if (settled) return;
      settled = true;
      for (const c of cleanups) c();
      reject(err);
    };
    const check = (): void => {
      if (deps.getAgentNonce(input.agentId) !== input.expectedNonce) return finish({ ok: false, reason: 'nonce_changed' });
      const conn = deps.getCurrentAgentConnection(input.agentId);
      if (conn && conn.connectedAt >= input.launchedAt) finish({ ok: true, connectedAt: conn.connectedAt });
    };
    const guarded = (): void => {
      try { check(); } catch (err) {
        // telemetry-exempt: fail rejects the waiting promise with the error.
        fail(err);
      }
    };
    if (!input.expectedNonce) return finish({ ok: false, reason: 'nonce_changed' });
    if (input.signal?.aborted) return finish({ ok: false, reason: 'aborted' });
    // A registration that throws releases the ones made before it.
    try {
      const onAbort = () => finish({ ok: false, reason: 'aborted' });
      input.signal?.addEventListener('abort', onAbort, { once: true });
      cleanups.push(() => input.signal?.removeEventListener('abort', onAbort));
      cleanups.push(deps.onAgentMcpConnected((id) => { if (id === input.agentId) guarded(); }));
      cleanups.push(deps.onAuthChange((id) => { if (id === input.agentId) guarded(); }));
      const timer = setTimeout(() => finish({ ok: false, reason: 'timeout' }), Math.max(0, input.deadlineMs));
      cleanups.push(() => clearTimeout(timer));
    } catch (err) {
      // telemetry-exempt: fail rejects the waiting promise with the registration error.
      return fail(err);
    }
    guarded();
  });
}
