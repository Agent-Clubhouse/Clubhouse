/**
 * Clubhouse writes its own config into an agent's worktree when it starts the
 * agent: the MCP bridge entry (`.mcp.json` and the like) and, with the hook
 * server on, its hook entries (`.claude/settings.local.json` and the like).
 * For an unmanaged agent nothing git-excludes these files, so `git status`
 * shows them and a helper that did nothing read as having uncommitted work.
 *
 * Why the dispose checks filter instead of adding info/exclude entries:
 * `info/exclude` lives in the repository's common git dir, so a pattern added
 * for one worktree hides the same path in the user's main checkout and in every
 * other worktree. A project's own untracked `.mcp.json` would vanish from
 * `git status` everywhere. Excluding also does nothing for a project that
 * commits its own `.mcp.json`, where Clubhouse's entry shows as a modification.
 *
 * There are two kinds of file.
 *
 * Delivered: Clubhouse wrote it whole into this worktree (instructions, a
 * managed agent's MCP servers) and kept a receipt (clubhouse-delivered-files.ts).
 * Each is inspected whether or not git lists it, since a managed agent's
 * untracked ones are in info/exclude. It is clean only while the working copy
 * still holds what was written (instructions byte for byte; an MCP config once
 * Clubhouse's live entries are taken out), or what git tracks for it. The
 * receipt is final: nothing below applies to a delivered file.
 *
 * No receipt: a changed path counts as Clubhouse's only when all of these hold:
 *   - it is one of the config files Clubhouse writes (CLUBHOUSE_WRITTEN_FILES);
 *   - git reports it as untracked, added or modified, never deleted, renamed
 *     or conflicted;
 *   - with Clubhouse's own entries taken out, both the staged file and the one
 *     on disk equal the committed file (HEAD), or are empty when HEAD has none.
 *
 * Either way a symlink, a mode change or a different staged file is work, and
 * so is anything else in a config (a server the user added, a permission, a
 * changed key, text that does not parse).
 *
 * "Clubhouse's own entries" is matched strictly here, apart from the looser
 * matchers the config pipeline uses to clean up: a hook counts only when its
 * command is exactly the curl command buildHookCurlCommand writes, and it is
 * removed hook by hook, so a user's hook sharing a group with Clubhouse's
 * stays. The MCP entry counts only under the `clubhouse` key, running this
 * build's bridge with the settings bridgeServerDef and buildClubhouseMcpDef
 * write. A wrong "ours" here would let a dispose delete work.
 */
import { execFile } from 'child_process';
import { randomUUID } from 'crypto';
import { projectGitEnv } from './project-git-env';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { appLog } from './log-service';
import {
  DELIVERED_FILES, assertSameWorktree, readDeliveredFiles, saveDeliveredFiles, sha256, witnessWorktree,
  type DeliveredFile, type DeliveryUpdate, type WholeFileDelivery,
} from './clubhouse-delivered-files';
import { sameExactFileIdentity } from '../util/exact-file-identity';
import { orIfMissing } from '../util/missing-file';
import { assertRemoteManagementAuthority } from './remote-management-authority';
import { mcpServerToToml } from './toml-utils';
import { readOnlyWorktreeFile, type WorktreeFile } from './read-only-worktree-file';
import {
  CLUBHOUSE_BRIDGE_ENV_VARS,
  CLUBHOUSE_FALLBACK_AGENT_ID_ENV,
  CLUBHOUSE_FALLBACK_PORT_ENV,
  getBridgeScriptPath,
} from './clubhouse-mcp/injection';
import { canonical } from '../../shared/canonical';
import { isRecord, onlyKeys } from '../../shared/records';
import { findHiddenGitEdits, type HiddenByGit } from './git-hidden-edits';

/**
 * Worktree-relative paths (git's `/` separators) of every config file a
 * provider has Clubhouse write: each provider's `conventions.mcpConfigFile`
 * and its hooks file (`configDir` + `hooksFile ?? localSettingsFile`).
 * clubhouse-owned-files.git.test.ts checks this against the providers.
 */
export const CLUBHOUSE_WRITTEN_FILES: readonly string[] = [
  '.mcp.json',                    // Claude Code MCP
  '.claude/settings.local.json',  // Claude Code hooks
  '.codex/config.toml',           // Codex MCP
  '.codex/hooks.json',            // Codex hooks
  '.github/mcp.json',             // Copilot MCP
  '.github/hooks/hooks.json',     // Copilot hooks
];

/** A changed path as git status reports it; `status` is the trimmed XY code. */
export interface ChangedPath {
  path: string;
  status: string;
  staged?: boolean;
  hiddenByGit?: HiddenByGit;
}

/** An uncommitted worktree entry, including edits Git hides via index flags. */
export interface UncommittedChange {
  path: string;
  status: string;
  staged: boolean;
  hiddenByGit?: HiddenByGit;
  line?: string;
}

/** Larger than any config or instructions file Clubhouse writes; a bigger one stays counted. */
export const MAX_OWNED_FILE_BYTES = 1024 * 1024;

/** Room for a long file list from `git status`; execFile's default is 1 MB. */
const STATUS_MAX_BUFFER = 64 * 1024 * 1024;

function git(args: string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, env: projectGitEnv(), encoding: 'utf-8', maxBuffer: STATUS_MAX_BUFFER }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

// ── Strict matchers ──────────────────────────────────────────────────────

const ENV_PORT = String.raw`(?:\$\{CLUBHOUSE_HOOK_PORT\}|%CLUBHOUSE_HOOK_PORT%|\d{1,5})`;
const EVENT_SUFFIX = String.raw`(?:/[A-Za-z]+)?`;
/**
 * The command buildHookCurlCommand writes, POSIX and Windows forms, for the
 * hook server on 127.0.0.1. The agent id and nonce are always environment
 * references; only the port may be a literal (Clubhouse baked it before).
 */
const CLUBHOUSE_HOOK_COMMANDS = [
  new RegExp(
    String.raw`^cat \| curl -s -X POST http://127\.0\.0\.1:${ENV_PORT}/hook/\$\{CLUBHOUSE_AGENT_ID\}${EVENT_SUFFIX}` +
    String.raw` -H 'Content-Type: application/json' -H "X-Clubhouse-Nonce: \$\{CLUBHOUSE_HOOK_NONCE\}" --data-binary @- \|\| true$`,
  ),
  new RegExp(
    String.raw`^curl -s -X POST http://127\.0\.0\.1:${ENV_PORT}/hook/%CLUBHOUSE_AGENT_ID%${EVENT_SUFFIX}` +
    String.raw` -H "Content-Type: application/json" -H "X-Clubhouse-Nonce: %CLUBHOUSE_HOOK_NONCE%" -d @- \|\| \(exit /b 0\)$`,
  ),
];

export function isClubhouseHookCommand(command: unknown): boolean {
  return typeof command === 'string' && CLUBHOUSE_HOOK_COMMANDS.some((re) => re.test(command));
}

/**
 * One hook exactly as a provider's writeHooksConfig writes it: Claude Code and
 * Codex `{ type, command, async?, timeout }`, Copilot `{ type, bash, timeoutSec }`.
 */
export function isStrictClubhouseHook(hook: unknown): boolean {
  if (!isRecord(hook) || hook.type !== 'command') return false;
  if ('bash' in hook) {
    return onlyKeys(hook, ['type', 'bash', 'timeoutSec']) && isClubhouseHookCommand(hook.bash);
  }
  return onlyKeys(hook, ['type', 'command', 'async', 'timeout']) && isClubhouseHookCommand(hook.command);
}

/**
 * `settings` without Clubhouse's hooks, hook by hook: a group keeps any hook
 * that isn't Clubhouse's, and is dropped only when nothing but Clubhouse's
 * hooks (and an empty matcher) is left in it.
 */
export function stripClubhouseHooksStrict(settings: Record<string, unknown>): Record<string, unknown> {
  if (!isRecord(settings.hooks)) return settings;
  const cleaned: Record<string, unknown> = {};
  for (const [event, entries] of Object.entries(settings.hooks)) {
    if (!Array.isArray(entries)) {
      cleaned[event] = entries;
      continue;
    }
    const kept: unknown[] = [];
    for (const entry of entries) {
      if (isRecord(entry) && Array.isArray(entry.hooks)) {
        const userHooks = entry.hooks.filter((h) => !isStrictClubhouseHook(h));
        const onlyOurs = userHooks.length === 0
          && onlyKeys(entry, ['hooks', 'matcher'])
          && (entry.matcher === undefined || entry.matcher === '');
        if (onlyOurs) continue;
        kept.push(userHooks.length === entry.hooks.length ? entry : { ...entry, hooks: userHooks });
      } else if (!isStrictClubhouseHook(entry)) {
        kept.push(entry);
      }
    }
    if (kept.length > 0) cleaned[event] = kept;
  }
  const result = { ...settings };
  if (Object.keys(cleaned).length > 0) result.hooks = cleaned;
  else delete result.hooks;
  return result;
}

const PORT = /^\d{1,5}$/;
const AGENT_ID = /^[A-Za-z0-9_.-]+$/;

function isBridgeEnvVars(value: unknown): boolean {
  return Array.isArray(value) && canonical(value) === canonical(CLUBHOUSE_BRIDGE_ENV_VARS);
}

/** The bridge entry exactly as bridgeServerDef writes it, with buildClubhouseMcpDef's `type` or without. */
export function isStrictClubhouseMcpEntry(entry: unknown): boolean {
  if (!isRecord(entry) || entry.command !== 'node') return false;
  if (!onlyKeys(entry, ['type', 'command', 'args', 'env', 'env_vars'])) return false;
  if (entry.type !== undefined && entry.type !== 'stdio') return false;
  const args = entry.args;
  if (!Array.isArray(args) || args.length !== 1 || args[0] !== getBridgeScriptPath()) return false;
  const env = entry.env;
  if (!isRecord(env) || !onlyKeys(env, [CLUBHOUSE_FALLBACK_PORT_ENV, CLUBHOUSE_FALLBACK_AGENT_ID_ENV])) return false;
  const port = env[CLUBHOUSE_FALLBACK_PORT_ENV];
  const agentId = env[CLUBHOUSE_FALLBACK_AGENT_ID_ENV];
  if (typeof port !== 'string' || !PORT.test(port) || typeof agentId !== 'string' || !AGENT_ID.test(agentId)) return false;
  return isBridgeEnvVars(entry.env_vars);
}

/** `config` without the Clubhouse bridge entry, which Clubhouse writes only under `clubhouse`. */
function stripClubhouseMcpStrict(config: Record<string, unknown>): Record<string, unknown> {
  if (!isRecord(config.mcpServers) || !isStrictClubhouseMcpEntry(config.mcpServers.clubhouse)) return config;
  const { clubhouse: _ours, ...servers } = config.mcpServers;
  return { ...config, mcpServers: servers };
}

/** A JSON config without Clubhouse's MCP and hook entries, or null when it doesn't parse as an object. */
function userJson(text: string, committed: boolean): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // telemetry-exempt: not JSON, so it is not a file Clubhouse wrote; it stays counted
    return null;
  }
  if (!isRecord(parsed)) return null;
  const rest = stripClubhouseHooksStrict(stripClubhouseMcpStrict(parsed));
  const servers = rest.mcpServers;
  if (isRecord(servers) && Object.keys(servers).length === 0) delete rest.mcpServers;
  // Clubhouse starts a new Copilot hooks file with `version: 1`.
  if (!committed && rest.version === 1) delete rest.version;
  return canonical(rest);
}

/** A TOML config without Clubhouse's MCP section, blank lines and trailing spaces ignored. */
// ── Strict TOML matching (Codex) ─────────────────────────────────────────

const TOML_HEADER = /^\s*\[\[?[^\]]+\]\]?\s*$/;
const BRIDGE_ENV_HEADER = '[mcp_servers.clubhouse.env]';

/** The multiline string open after `line`, given the one open before it; 'unknown' when a plain string never closes. */
function tomlStringAfter(line: string, open: string | null): string | null {
  let at = 0;
  while (at < line.length) {
    if (open) {
      if (open === '"""' && line[at] === '\\') at += 2;
      else if (line.startsWith(open, at)) {
        // Up to two more quotes belong to the string's text.
        while (line[at] === open[0]) at++;
        open = null;
      } else at++;
    } else if (line[at] === '#') break;
    else if (line.startsWith('"""', at) || line.startsWith("'''", at)) {
      open = line.slice(at, at + 3);
      at += 3;
    } else if (line[at] === '"' || line[at] === "'") {
      const quote = line[at++];
      while (at < line.length && line[at] !== quote) at += quote === '"' && line[at] === '\\' ? 2 : 1;
      if (at >= line.length) return 'unknown';
      at++;
    } else at++;
  }
  return open;
}

/**
 * The lines that decide whether a TOML config changed, each marked when it is
 * inside a multiline string. Those keep every space and blank; the rest drop
 * them. Null when the strings can't be followed.
 */
function tomlLines(text: string): Array<{ line: string; inString: boolean }> | null {
  const lines: Array<{ line: string; inString: boolean }> = [];
  let open: string | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const inString = open !== null;
    open = tomlStringAfter(raw, open);
    if (open === 'unknown') return null;
    const line = inString || open ? raw : raw.trimEnd();
    if (inString || line.length > 0) lines.push({ line, inString });
  }
  return open ? null : lines;
}

/** Whether `lines` hold, from `at`, the whole block Clubhouse appends for its bridge; its length, else 0. */
function bridgeBlockAt(lines: string[], at: number): number {
  const main = mcpServerToToml('clubhouse', { command: 'node', args: [getBridgeScriptPath()], env_vars: [...CLUBHOUSE_BRIDGE_ENV_VARS] }).split('\n');
  if (!main.every((line, i) => lines[at + i] === line)) return 0;
  const env = at + main.length;
  const port = new RegExp(String.raw`^${CLUBHOUSE_FALLBACK_PORT_ENV} = "\d{1,5}"$`);
  const agentId = new RegExp(String.raw`^${CLUBHOUSE_FALLBACK_AGENT_ID_ENV} = "[A-Za-z0-9_.-]+"$`);
  if (lines[env] !== BRIDGE_ENV_HEADER || !port.test(lines[env + 1] ?? '') || !agentId.test(lines[env + 2] ?? '')) return 0;
  // Anything but a new table next would be a key of Clubhouse's env table, or move to another once the block is out.
  const next = lines[env + 3];
  return next === undefined || TOML_HEADER.test(next) ? main.length + 3 : 0;
}

/**
 * A Codex TOML config without Clubhouse's bridge block, blank lines and
 * trailing spaces outside multiline strings ignored. Only the complete block as
 * emitted, as tables of the file rather than text in a string, comes out: a
 * partial or edited one stays whole, so it counts as work, and so does all of a
 * file whose strings can't be followed. (The config pipeline's
 * stripMcpServerSection drops whole sections; too loose for deciding what a
 * dispose may delete.)
 */
export function stripClubhouseMcpTomlStrict(text: string): string[] {
  const parsed = tomlLines(text);
  if (!parsed) return text.split('\n');
  const lines = parsed.map((entry) => entry.line);
  for (let at = 0; at < lines.length; at++) {
    const length = parsed[at].inString ? 0 : bridgeBlockAt(lines, at);
    if (length) return [...lines.slice(0, at), ...lines.slice(at + length)];
  }
  return lines;
}

function userToml(text: string): string {
  return stripClubhouseMcpTomlStrict(text).join('\n');
}

/** `bytes` as text, or null when they aren't UTF-8: a lossy decode could make two files read alike. */
function utf8(bytes: Buffer): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    // telemetry-exempt: not text Clubhouse wrote, so it stays counted
    return null;
  }
}

/** What a config file holds that isn't Clubhouse's live entries, hashed; null when it doesn't parse. */
function configDigest(text: string): string | null {
  const user = userJson(text, true);
  return user === null ? null : sha256(user);
}

/** Whether `bytes` are still what Clubhouse wrote. */
function matchesDelivered(delivered: DeliveredFile, bytes: Buffer): boolean {
  if (delivered.sha256 === null) return false;
  if (delivered.kind === 'exact') return sha256(bytes) === delivered.sha256;
  const text = utf8(bytes);
  return text !== null && configDigest(text) === delivered.sha256;
}

/** An ordinary file's exact contents and permissions, or verified absence. */
async function readPlainConfig(root: string, rel: string): Promise<WholeFileDelivery | 'missing' | undefined> {
  const file = path.join(root, rel);
  const stat = () => orIfMissing(fsp.lstat(file, { bigint: true }), null);
  try {
    const before = await stat();
    if (before && (!before.isFile() || before.nlink !== 1n || (before.mode & 0o7111n) !== 0n)) return;
    const read = await readOnlyWorktreeFile(root, rel, MAX_OWNED_FILE_BYTES, { strictMissing: true });
    if (!before && read.state === 'missing') return 'missing';
    if (!before || read.state !== 'ok' || read.mode !== '100644') return;
    const after = await stat();
    if (!after || !sameExactFileIdentity(before, after) || after.birthtimeNs !== before.birthtimeNs
      || after.ctimeNs !== before.ctimeNs || after.mtimeNs !== before.mtimeNs || after.mode !== before.mode
      || after.nlink !== before.nlink || after.size !== before.size || after.size !== BigInt(read.bytes.length)) return;
    return { sha256: sha256(read.bytes), mode: Number(after.mode & 0o7777n) };
  } catch {
    // telemetry-exempt: unavailable evidence leaves the config unverified for plain-folder removal
    return;
  }
}

function samePlainConfig(a: WholeFileDelivery | 'missing' | undefined, b: WholeFileDelivery | 'missing' | undefined): boolean {
  if (a === 'missing' || b === 'missing') return a === b;
  return !!a && !!b && a.sha256 === b.sha256 && a.mode === b.mode;
}

/** A delivery under way into one worktree. */
export interface ClubhouseDelivery {
  /** Call just before writing: throws when the folder has been replaced since the delivery began. */
  verify(): Promise<void>;
  /** Record `content`, just written in full by Clubhouse over `rel`. */
  record(rel: string, content: string): Promise<void>;
}

/**
 * Call before changing anything in `worktree`. Marks `rels` unverified and
 * throws when that can't be recorded, so nothing is written without evidence of
 * it; with none to mark, still throws over a receipt that can't be trusted. Name
 * only files written whole: one merged into what was already there
 * holds someone else's text too.
 */
export async function beginClubhouseDelivery(worktree: string, rels: string[]): Promise<ClubhouseDelivery> {
  const delivered = rels.filter((rel) => DELIVERED_FILES.has(rel));
  let witness = await witnessWorktree(worktree);
  if (!witness?.identity) {
    // The writes to come would make the folder; it has to exist to be told apart.
    assertRemoteManagementAuthority();
    await fsp.mkdir(worktree, { recursive: true });
    witness = await witnessWorktree(worktree);
  }
  if (!witness) throw new Error('The agent folder could not be found.');
  const bound = witness;
  const plainConfigs = bound.identity?.endsWith(':none') ? delivered.filter(rel => DELIVERED_FILES.get(rel) === 'config') : [];
  const attempt = plainConfigs.length ? randomUUID() : undefined;
  const ownedBefore = new Map<string, WholeFileDelivery | 'missing'>();
  if (delivered.length) {
    const previous = await saveDeliveredFiles(bound, delivered.map((rel): DeliveryUpdate => [rel, null,
      attempt && plainConfigs.includes(rel) ? { begin: attempt } : undefined,
    ]));
    for (const rel of plainConfigs) {
      // An existing config needs its own exact proof even if this write would replace it whole.
      const observed = await readPlainConfig(bound.real, rel);
      if (observed && (observed === 'missing' || samePlainConfig(observed, previous.get(rel)?.wholeFile))) ownedBefore.set(rel, observed);
    }
  } else await readDeliveredFiles(worktree);
  return {
    async verify(): Promise<void> {
      await assertSameWorktree(bound, worktree);
      if (ownedBefore.size === 0) return;
      for (const [rel, before] of ownedBefore) {
        if (!samePlainConfig(await readPlainConfig(bound.real, rel), before)) ownedBefore.delete(rel);
      }
      await assertSameWorktree(bound, worktree);
    },
    async record(rel: string, content: string): Promise<void> {
      const kind = DELIVERED_FILES.get(rel);
      if (!kind || !delivered.includes(rel)) return;
      try {
        const hash = kind === 'config' ? configDigest(content) : sha256(content);
        if (attempt && plainConfigs.includes(rel)) {
          let wholeFile: WholeFileDelivery | undefined;
          const before = ownedBefore.get(rel);
          ownedBefore.delete(rel);
          if (hash !== null && before) {
            await assertSameWorktree(bound, worktree);
            const after = await readPlainConfig(bound.real, rel);
            if (after && after !== 'missing' && after.sha256 === sha256(content)
              && (before === 'missing' || after.mode === before.mode)) wholeFile = after;
          }
          await saveDeliveredFiles(bound, [[rel, hash, { finish: attempt, wholeFile }]]);
        } else {
          await saveDeliveredFiles(bound, [[rel, hash]]);
        }
      } catch (err) {
        // telemetry-exempt: logged; the entry stays unverified, so the file counts as work
        appLog('core:managed', 'warn', 'Could not record a delivered file; it will count as uncommitted work', {
          meta: { code: (err as NodeJS.ErrnoException).code ?? 'unknown' },
        });
      }
    },
  };
}

/** A path as HEAD or the index has it. `bytes` is null for one too large to compare. */
export interface GitEntry {
  mode: string;
  oid: string;
  bytes: Buffer | null;
}

/** Everything a verdict rests on; the dispose checks and passive readers each gather it their own way. */
export interface PathEvidence {
  /** The working copy, never read through a link. */
  file: WorktreeFile;
  head: GitEntry | null;
  index: GitEntry | null;
  conflicted: boolean;
  /** assume-unchanged or skip-worktree: git saying nothing about the path proves nothing. */
  flagged: boolean;
  /** core.fileMode: off, the mode on disk means nothing. */
  fileMode: boolean;
}

/**
 * How a delivered file differs from what may be lost with the worktree: null
 * when nothing does, else a status code. Staged and mode differences are final.
 */
export function deliveredChange(delivered: DeliveredFile, ev: PathEvidence): 'M' | 'D' | '??' | null {
  const { file, head, index } = ev;
  const baseMode = head?.mode ?? '100644';
  if (ev.conflicted) return 'M';
  if (head && !index) return 'D';
  if (index && index.mode !== baseMode) return 'M';
  if (index && index.oid !== head?.oid && !(index.bytes && matchesDelivered(delivered, index.bytes))) return 'M';
  // A write that never happened leaves nothing to lose.
  if (file.state === 'missing') return delivered.sha256 === null && !index ? null : 'D';
  const changed = index ? 'M' : '??';
  if (file.state !== 'ok' || (ev.fileMode && file.mode !== baseMode)) return changed;
  if (matchesDelivered(delivered, file.bytes)) return null;
  // Raw bytes only: whether git would convert a line ending depends on the path's attributes.
  return index?.bytes && !ev.flagged && file.bytes.equals(index.bytes) ? null : changed;
}

/** Whether a changed config file with no receipt differs from HEAD only by Clubhouse's own entries, staged and on disk. */
export function isOwnedWithoutReceipt(rel: string, ev: PathEvidence): boolean {
  const { file, head, index } = ev;
  const baseMode = head?.mode ?? '100644';
  if (!CLUBHOUSE_WRITTEN_FILES.includes(rel) || ev.conflicted || file.state !== 'ok') return false;
  if ((head && !index) || (index && index.mode !== baseMode) || (ev.fileMode && file.mode !== baseMode)) return false;
  const base = head ? head.bytes && utf8(head.bytes) : null;
  if (head && base === null) return false;
  const ours = (bytes: Buffer | null) => {
    const text = bytes && utf8(bytes);
    return text !== null && onlyClubhouseChangesFromTexts(rel, text, base);
  };
  if (index && index.oid !== head?.oid && !ours(index.bytes)) return false;
  return ours(file.bytes);
}

/** Pure comparison shared with passive readers; callers establish bounded, safe file evidence. */
export function onlyClubhouseChangesFromTexts(rel: string, current: string, base: string | null): boolean {
  if (rel.endsWith('.toml')) return userToml(current) === userToml(base ?? '');
  const now = userJson(current, base !== null);
  if (now === null) return false;
  const before = base === null ? canonical({}) : userJson(base, true);
  return before !== null && now === before;
}

/** Untracked, added or modified: never deleted, renamed or conflicted. */
export function isWrittenStatus(status: string): boolean {
  return status === '??' || /^[MA]{1,2}$/.test(status);
}

/** The blob's bytes, or null when it is too large to compare. */
function blob(cwd: string, oid: string): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    execFile('git', ['cat-file', 'blob', oid], { cwd, env: projectGitEnv(), encoding: 'buffer', maxBuffer: MAX_OWNED_FILE_BYTES }, (error, stdout) => {
      if (!error) resolve(stdout);
      else if ((error as { code?: unknown }).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') resolve(null);
      else reject(error);
    });
  });
}

/** A git query whose exit code 1 means "no", as `config --get` and `rev-parse --verify --quiet` do. */
async function optionalGit(args: string[], cwd: string): Promise<string | null> {
  try {
    return (await git(args, cwd)).trim();
  } catch (err) {
    // telemetry-exempt: exit 1 is the answer "no"; any other failure rethrows and blocks the dispose
    if ((err as { code?: unknown }).code === 1) return null;
    throw err;
  }
}

async function repoSettings(cwd: string): Promise<{ hasHead: boolean; fileMode: boolean }> {
  const [head, fileMode] = await Promise.all([
    optionalGit(['rev-parse', '--verify', '--quiet', 'HEAD'], cwd),
    optionalGit(['config', '--bool', '--get', 'core.filemode'], cwd),
  ]);
  return { hasHead: head !== null, fileMode: fileMode !== 'false' };
}

async function gatherEvidence(cwd: string, rel: string, repo: Awaited<ReturnType<typeof repoSettings>>): Promise<PathEvidence> {
  const file = await readOnlyWorktreeFile(cwd, rel, MAX_OWNED_FILE_BYTES);
  const staged = (await git(['ls-files', '--stage', '-v', '-z', '--', rel], cwd)).split('\0').filter(Boolean)
    .map((line) => /^(\S) (\d+) ([a-f0-9]+) ([0-3])\t/.exec(line));
  const [entry] = staged;
  const conflicted = staged.some((e) => !e || e[4] !== '0');
  const committed = repo.hasHead ? await git(['ls-tree', '-z', 'HEAD', '--', rel], cwd) : '';
  const tree = /^(\d+) \S+ ([a-f0-9]+)\t/.exec(committed);
  const head = tree ? { mode: tree[1], oid: tree[2], bytes: await blob(cwd, tree[2]) } : null;
  const index = entry && !conflicted
    ? { mode: entry[2], oid: entry[3], bytes: entry[3] === head?.oid ? head.bytes : await blob(cwd, entry[3]) }
    : null;
  return {
    file, head, index, conflicted,
    flagged: !!entry && (entry[1] === 'S' || entry[1] !== entry[1].toUpperCase()),
    fileMode: repo.fileMode,
  };
}

/**
 * `changes` without the paths whose only change is Clubhouse's own config, and
 * with any delivered file that was changed where git lists nothing (see the
 * top of this file). `cwd` is the worktree the paths are relative to.
 */
export async function withoutClubhouseOwnedChanges<T extends ChangedPath>(cwd: string, changes: T[]): Promise<T[]> {
  const delivered = await readDeliveredFiles(cwd);
  const unrecorded = changes.filter((c) => isWrittenStatus(c.status) && CLUBHOUSE_WRITTEN_FILES.includes(c.path) && !delivered.has(c.path));
  if (delivered.size === 0 && unrecorded.length === 0) return changes;
  const repo = await repoSettings(cwd);
  const owned = new Set<T>();
  for (const change of unrecorded) {
    if (isOwnedWithoutReceipt(change.path, await gatherEvidence(cwd, change.path, repo))) owned.add(change);
  }
  let result = changes.filter((c) => !owned.has(c));
  for (const [rel, file] of delivered) {
    const rows = result.filter((c) => c.path === rel || c.path.startsWith(`${rel} -> `));
    // Deleted, renamed or conflicted: git's row stands.
    if (rows.some((c) => !isWrittenStatus(c.status))) continue;
    const status = deliveredChange(file, await gatherEvidence(cwd, rel, repo));
    if (!status) result = result.filter((c) => c.path !== rel);
    else if (rows.length === 0) result.push({ path: rel, status, staged: false } as ChangedPath as T);
  }
  return result;
}

function porcelainLines(status: string): string[] {
  return status.split('\n').filter((line) => line.trim());
}

/** Whether an untracked folder git reports as a whole (`?? .claude/`) may hold a file Clubhouse writes. */
function holdsClubhouseFile(line: string): boolean {
  if (!line.startsWith('?? ') || !line.endsWith('/')) return false;
  const dir = line.slice(3);
  return CLUBHOUSE_WRITTEN_FILES.some((file) => file.startsWith(dir));
}

/** Decode a Git C-quoted porcelain path (e.g. `"a \"b\" \346\227\245.txt"`) for deduplication. */
function unquotePorcelainPath(raw: string): string {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const bytes: number[] = [];
  for (let i = 1; i < raw.length - 1; i++) {
    const ch = raw[i];
    if (ch !== '\\') {
      bytes.push(...Buffer.from(ch, 'utf-8'));
      continue;
    }
    const next = raw[++i];
    if (next === undefined) break;
    if (next >= '0' && next <= '7') {
      const oct = raw.slice(i, i + 3);
      if (/^[0-7]{3}$/.test(oct)) {
        bytes.push(Number.parseInt(oct, 8));
        i += 2;
        continue;
      }
    }
    const escapes: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };
    if (next in escapes) bytes.push(escapes[next]);
    else bytes.push(...Buffer.from(next, 'utf-8'));
  }
  return Buffer.from(bytes).toString('utf-8');
}

function matchesPorcelainPath(porcelainPath: string, target: string): boolean {
  if (porcelainPath === target) return true;
  if (unquotePorcelainPath(porcelainPath) === target) return true;
  const arrow = porcelainPath.indexOf(' -> ');
  if (arrow >= 0) {
    const dest = porcelainPath.slice(arrow + 4);
    if (dest === target || unquotePorcelainPath(dest) === target) return true;
  }
  return false;
}

/**
 * Uncommitted changes in the worktree at `cwd`, without the ones that are only
 * Clubhouse's config, and including tracked files whose edits Git hides via
 * `--skip-worktree` or `--assume-unchanged`. Throws when git fails: callers
 * must not read that as a clean worktree.
 */
export async function uncommittedChanges(cwd: string): Promise<UncommittedChange[]> {
  // Explicit, so a `status.showUntrackedFiles=no` setting can't hide files and read as clean.
  // Run sequentially so `git status` refreshing `.git/index` cannot race `git ls-files` on Windows.
  const statusOut = await git(['status', '--porcelain', '--untracked-files=normal'], cwd);
  const hiddenEdits = await findHiddenGitEdits(cwd);
  const lines = porcelainLines(statusOut);
  const expanded: string[] = [];
  for (const line of lines) {
    if (holdsClubhouseFile(line)) {
      const dir = line.slice(3);
      expanded.push(...porcelainLines(await git(['status', '--porcelain', '--untracked-files=all', '--', dir], cwd)));
    } else {
      expanded.push(line);
    }
  }
  const changes: UncommittedChange[] = expanded.map((line) => {
    const xy = line.slice(0, 2);
    return { line, path: line.slice(3), status: xy.trim(), staged: xy[0] !== ' ' && xy[0] !== '?' };
  });
  for (const edit of hiddenEdits) {
    const existing = changes.find((c) => matchesPorcelainPath(c.path, edit.path));
    if (existing) {
      existing.hiddenByGit = edit.hiddenByGit;
    } else {
      changes.push({ path: edit.path, status: edit.status, staged: false, hiddenByGit: edit.hiddenByGit });
    }
  }
  return withoutClubhouseOwnedChanges(cwd, changes);
}

/**
 * `git status --porcelain` lines for the worktree at `cwd`, without the ones
 * that are only Clubhouse's config, and including hidden edits on files marked
 * `--skip-worktree` or `--assume-unchanged`. Untracked folders are listed as
 * git normally does (one line each); only a folder that may hold one of
 * Clubhouse's files (.claude/, .codex/, .github/) is listed file by file, so
 * Clubhouse's file can be told apart from the user's next to it. Throws when
 * git fails: callers must not read that as a clean worktree.
 */
export async function uncommittedPorcelain(cwd: string): Promise<string[]> {
  return (await uncommittedChanges(cwd))
    // A row added for a delivered or hidden-edit file git status doesn't list.
    .map((c) => c.line ?? `${c.status.padStart(2)} ${c.path}`);
}
