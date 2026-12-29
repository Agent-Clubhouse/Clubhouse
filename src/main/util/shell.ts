import { execSync, execFile } from 'child_process';

let cachedShellEnv: Record<string, string> | null = null;
/**
 * The login-shell read in flight, shared by everyone who waits for one (#5511): the pre-warm,
 * an availability check's refresh, a spawn waiting for either. `done` settles when it answers;
 * `replace` makes its answer replace a cache that was filled meanwhile. Null when none is running.
 */
let pendingRead: { done: Promise<void>; replace: boolean } | null = null;

/** How long a spawn waits for the pre-warm. Longer than that read's own 5 s
 *  timeout, which a shell that ignores the signal can outlast. */
export const SHELL_ENV_WAIT_MS = 6000;

/** Parse raw `env` output into a key-value record */
function parseEnvOutput(raw: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of raw.split('\n')) {
    const idx = line.indexOf('=');
    if (idx > 0) {
      env[line.slice(0, idx)] = line.slice(idx + 1);
    }
  }
  return env;
}

/** Source the user's login shell to get the full environment.
 *  Packaged macOS apps launched from Finder/Dock only get a minimal PATH.
 *  On Windows this isn't needed — the full environment is already available. */
function getShellEnv(): Record<string, string> {
  if (cachedShellEnv) return cachedShellEnv;

  if (process.platform === 'win32') {
    cachedShellEnv = cleanInheritedEnv({ ...process.env } as Record<string, string>);
    return cachedShellEnv;
  }

  try {
    const shell = process.env.SHELL || '/bin/zsh';
    const raw = execSync(`${shell} -ilc 'env'`, {
      encoding: 'utf-8',
      timeout: 5000,
    });
    cachedShellEnv = cleanInheritedEnv({ ...process.env, ...parseEnvOutput(raw) } as Record<string, string>);
  } catch {
    // telemetry-exempt: fall back to the inherited environment when the login shell read fails.
    cachedShellEnv = cleanInheritedEnv({ ...process.env } as Record<string, string>);
  }
  return cachedShellEnv;
}

/**
 * Returns the user's full shell environment, minus inherited Claude Code
 * host-session variables: use for spawning processes. Callers that merge in
 * overrides should still pass the result through cleanSpawnEnv.
 */
export function getShellEnvironment(): Record<string, string> {
  return getShellEnv();
}

/** Passive readiness only. Never initializes the environment or starts a shell.
 * Windows' existing getter only copies process.env; POSIX needs a committed cache.
 */
export function isShellEnvironmentCached(): boolean {
  return process.platform === 'win32' || cachedShellEnv !== null;
}

/** The environment when the login shell can't be read: Clubhouse's own. */
function fallbackEnv(): Record<string, string> {
  return cleanInheritedEnv({ ...process.env } as Record<string, string>);
}

/**
 * Starts reading the login shell with execFile, which doesn't block the main process, or joins
 * the read already running. Until it answers, any cache stays as it was, so nothing reads a
 * partial environment. POSIX only.
 */
function readShellAsync(replace: boolean): Promise<void> {
  if (pendingRead) {
    pendingRead.replace ||= replace;
    return pendingRead.done;
  }
  const shell = process.env.SHELL || '/bin/zsh';
  let settle: () => void = () => {};
  const read = { done: new Promise<void>((resolve) => { settle = resolve; }), replace };
  let answered = false;
  const answer = (err: Error | null, stdout: string) => {
    answered = true;
    if (pendingRead === read) pendingRead = null;
    // A sync read that filled the cache meanwhile is as fresh, unless a refresh asked for this one.
    // A failed read keeps a cache it finds: complete, if older.
    if (!cachedShellEnv || read.replace) {
      if (!err) cachedShellEnv = cleanInheritedEnv({ ...process.env, ...parseEnvOutput(stdout) } as Record<string, string>);
      else if (!cachedShellEnv) cachedShellEnv = fallbackEnv();
    }
    // Waiters resume after this returns, so they see the cache.
    settle();
  };
  try {
    execFile(shell, ['-ilc', 'env'], { encoding: 'utf-8', timeout: 5000 }, (err, stdout) => answer(err, stdout));
  } catch (err) {
    // telemetry-exempt: a shell that can't be started reads as a failed read; Clubhouse's own environment applies.
    answer(err instanceof Error ? err : new Error(String(err)), '');
  }
  if (!answered) pendingRead = read;
  return read.done;
}

/** Pre-warm the shell environment cache asynchronously.
 *  Call this early in app startup so the cache is populated before the first
 *  agent wake. Uses execFile (non-blocking) instead of execSync so it doesn't
 *  block the main process during startup. */
export function preWarmShellEnvironment(): void {
  if (cachedShellEnv) return;
  if (process.platform === 'win32') {
    cachedShellEnv = fallbackEnv();
    return;
  }
  void readShellAsync(false);
}

/**
 * The shell environment, read without blocking the main process: the cache, or else the read
 * already running (the pre-warm's), or a new one. For async paths that would otherwise make
 * getShellEnvironment() run the login shell synchronously, such as an availability check at
 * start-up (#5511).
 */
export async function loadShellEnvironment(): Promise<Record<string, string>> {
  if (cachedShellEnv) return cachedShellEnv;
  if (process.platform === 'win32') return getShellEnv();
  await readShellAsync(false);
  return getShellEnv();
}

/**
 * Read the login shell again without blocking the main process, and make the answer the cache
 * everything uses: an availability check's way to pick up a variable added after launch (#5511).
 * Checks running together share one read. Until it answers, the old environment stays in use; a
 * spawn that waits through waitForShellEnvironment() gets the new one.
 */
export async function refreshShellEnvironment(): Promise<Record<string, string>> {
  // Windows has no login shell: rebuild from Clubhouse's own environment, as invalidating did.
  if (process.platform === 'win32') return (cachedShellEnv = fallbackEnv());
  await readShellAsync(true);
  return getShellEnv();
}

/**
 * For spawn paths that can run before the pre-warm has finished: wait for it
 * rather than let getShellEnvironment() block on its own read (#1638).
 *
 * Null when there is nothing to wait for, so those paths keep their timing.
 * Otherwise resolves to null once the read has answered (call
 * getShellEnvironment()), or, if it hasn't within SHELL_ENV_WAIT_MS, to a copy
 * of Clubhouse's own environment for this one spawn. That copy isn't cached.
 */
export function waitForShellEnvironment(): Promise<Record<string, string> | null> | null {
  // A refresh in flight is waited for too, so a start gets the environment it reads (#5511).
  // A pre-warm that a sync read beat to the cache can't change it, so that one isn't.
  const read = pendingRead && (!cachedShellEnv || pendingRead.replace) ? pendingRead.done : null;
  if (!read) return null;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      resolve(cachedShellEnv ? null : cleanInheritedEnv({ ...process.env } as Record<string, string>));
    }, SHELL_ENV_WAIT_MS);
    void read.then(() => {
      clearTimeout(timer);
      resolve(null);
    });
  });
}

/**
 * Read the login shell's environment again, for one caller, without touching
 * the cache everything else uses: other consumers keep the environment
 * Clubhouse started with. Null when the shell can't be read. On Windows there
 * is no login shell to read: a variable set after launch reaches Clubhouse
 * only on restart, so this returns null there.
 *
 * Like getShellEnvironment, the shell's output is laid over process.env, so a
 * variable Clubhouse inherited at launch (say, exported in the terminal that
 * started it) still reads as set after it is removed from the shell profile,
 * until Clubhouse restarts.
 */
export function readLoginShellEnvironmentUncached(): Promise<Record<string, string> | null> {
  if (process.platform === 'win32') return Promise.resolve(null);
  const shell = process.env.SHELL || '/bin/zsh';
  return new Promise((resolve) => {
    execFile(shell, ['-ilc', 'env'], { encoding: 'utf-8', timeout: 5000 }, (err, stdout) => {
      resolve(err ? null : cleanInheritedEnv({ ...process.env, ...parseEnvOutput(stdout) } as Record<string, string>));
    });
  });
}

/** Clear the cached shell environment so the next getShellEnvironment() call
 *  re-sources the user's login shell.  Useful when env vars may have changed
 *  since the app launched (e.g. user added an API key to their shell config). */
export function invalidateShellEnvironmentCache(): void {
  cachedShellEnv = null;
  // The next read starts afresh; one still running answers its own waiters.
  pendingRead = null;
}

/**
 * Launch-only variables from Clubhouse or its host session. When
 * Clubhouse is launched from inside a Claude Code session (`npm start` in a
 * Claude Code terminal, or the app opened from a Claude desktop session), it
 * inherits them, and every agent it spawns would inherit them too. They
 * describe the host session, not the user's setup, so they are stripped from
 * every env Clubhouse builds for a child process.
 *
 * Exact names only, plus the prefixes below. User configuration the CLI reads
 * (CLAUDE_CONFIG_DIR, ANTHROPIC_*, CLAUDE_CODE_USE_BEDROCK / _VERTEX and their
 * region and model vars, CLAUDE_CODE_MAX_OUTPUT_TOKENS, proxies) must survive,
 * so this is deliberately not a CLAUDE_CODE_* wildcard.
 */
export const HOST_SESSION_ENV_VARS: readonly string[] = [
  // The test launcher's update and DevTools switches apply only to Clubhouse itself.
  'CLUBHOUSE_DISABLE_AUTO_UPDATE',
  'CLUBHOUSE_NO_STARTUP_DEVTOOLS',

  // Nested-agent markers: the CLI refuses to start, or starts as a child of
  // the host, when it sees these.
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',

  // Session markers: they tie the agent to the host's session. An inherited
  // CLAUDE_CODE_CHILD_SESSION turns transcript saving off, which breaks
  // terminal-to-chat resume.
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_HOST_SESSION_ID',
  'CLAUDE_PID',

  // Host identity: the host app's binary, version, account and auth wiring.
  // The agent must use its own login (or CLAUDE_CONFIG_DIR profile).
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_DESKTOP_APP_VERSION',
  'CLAUDE_CODE_OAUTH_SCOPES',
  'CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH',
  'CLAUDE_CODE_ORGANIZATION_UUID',
  'CLAUDE_CODE_ACCOUNT_UUID',
  'CLAUDE_CODE_USER_EMAIL',

  // Host tool config: switches the host chose for its own session. They
  // change which tools and output the agent gets. The Agent SDK sets its own
  // CLAUDE_AGENT_SDK_VERSION / CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING when
  // Clubhouse's chat driver needs them.
  'CLAUDE_CODE_TERMINAL_MCP_TOOLS',
  'CLAUDE_CODE_REPORT_FINDINGS',
  'CLAUDE_CODE_STARTUP_FAILURE_RESULTS',
  'CLAUDE_CODE_EMIT_TOOL_USE_SUMMARIES',
  'CLAUDE_CODE_ENABLE_ASK_USER_QUESTION_TOOL',
  'CLAUDE_CODE_DISABLE_TERMINAL_TITLE',
  'CLAUDE_CODE_SIMPLE',
  'CLAUDE_CODE_DISABLE_CRON',
  'CLAUDE_CODE_EAGER_FLUSH',
  'CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING',
  'CLAUDE_AGENT_SDK_MCP_NO_PREFIX',
  'CLAUDE_AGENT_SDK_VERSION',
  'CLAUDE_PREVIEW_CLASSIFIER_FLOOR',
  'CLAUDE_EFFORT',
];

/**
 * Prefixes of host-session variables. CLAUDE_CODE_MESSAGING_* is the host's
 * IPC socket and token: an agent must never be able to reach the host's
 * messaging channel.
 */
export const HOST_SESSION_ENV_PREFIXES: readonly string[] = ['CLAUDE_CODE_MESSAGING_'];

const HOST_SESSION_ENV_SET = new Set(HOST_SESSION_ENV_VARS);

/** Whether `key` names a host-session variable (case-insensitive, for Windows). */
export function isHostSessionEnvVar(key: string): boolean {
  const upper = key.toUpperCase();
  return HOST_SESSION_ENV_SET.has(upper) || HOST_SESSION_ENV_PREFIXES.some((p) => upper.startsWith(p));
}

/**
 * Remove inherited host-session variables (see
 * HOST_SESSION_ENV_VARS). Mutates and returns the given env object.
 */
export function cleanSpawnEnv<T extends Record<string, string | undefined>>(env: T): T {
  for (const key of Object.keys(env)) {
    if (isHostSessionEnvVar(key)) delete env[key];
  }
  return env;
}

/**
 * Per-agent variables Clubhouse sets on the CLI it spawns for one agent: its
 * identity, its MCP/hook nonce and the local ports it reports to. The nonce
 * authenticates MCP and hook calls as that agent, so it lives only in that
 * agent's process environment, never in a file (#2222).
 *
 * When Clubhouse itself runs under an agent (dogfooding: `npm start` in an
 * agent's terminal) it inherits that agent's values. They must not reach any
 * child Clubhouse spawns, so they are stripped from the inherited base env
 * (see cleanInheritedEnv). They are deliberately not in HOST_SESSION_ENV_VARS:
 * cleanSpawnEnv runs on envs that already carry the spawned agent's own
 * values, and those must survive.
 */
export const INHERITED_AGENT_ENV_VARS: readonly string[] = [
  'CLUBHOUSE_AGENT_ID',
  'CLUBHOUSE_SCRATCH_DIR',
  'CLUBHOUSE_HOOK_NONCE',
  'CLUBHOUSE_MCP_PORT',
  'CLUBHOUSE_HOOK_PORT',
];

const INHERITED_AGENT_ENV_SET = new Set(INHERITED_AGENT_ENV_VARS);

/**
 * Clean an env inherited from Clubhouse's own process (or login shell) before
 * any per-child overrides are merged in: removes host-session variables and
 * another agent's identity and nonce (INHERITED_AGENT_ENV_VARS). Mutates and
 * returns the given env object.
 */
export function cleanInheritedEnv<T extends Record<string, string | undefined>>(env: T): T {
  cleanSpawnEnv(env);
  for (const key of Object.keys(env)) {
    if (INHERITED_AGENT_ENV_SET.has(key.toUpperCase())) delete env[key];
  }
  return env;
}

/**
 * Env for a piped CLI child (chat drivers): the login shell's env plus
 * overrides, minus nested-agent markers. Overrides alone are not enough: a CLI
 * spawned without HOME, PATH or USER can't find its own login (Copilot answers
 * `session/new` with "Authentication required").
 */
export function buildCliSpawnEnv(extra?: Record<string, string>): Record<string, string> {
  return cleanSpawnEnv({ ...getShellEnvironment(), ...extra });
}

/** Vars a CLI needs to find its own install and login. */
const CLI_LOGIN_ENV_KEYS = ['HOME', 'PATH', 'USER', 'SHELL'] as const;

/**
 * Log-safe description of a child env: counts and key names, never values.
 * `missing` lists login-critical vars that are absent; non-empty there is the
 * usual cause of a CLI that works in the terminal but not in chat.
 */
export function summarizeSpawnEnv(env: Record<string, string | undefined>): { keyCount: number; missing: string[] } {
  const keys = Object.keys(env).filter((k) => env[k] !== undefined);
  const present = new Set(process.platform === 'win32' ? keys.map((k) => k.toUpperCase()) : keys);
  const critical = process.platform === 'win32' ? ['PATH', 'USERPROFILE'] : CLI_LOGIN_ENV_KEYS;
  return { keyCount: keys.length, missing: critical.filter((k) => !present.has(k)) };
}

/** Returns the platform-appropriate default shell. */
export function getDefaultShell(): string {
  if (process.platform === 'win32') {
    return process.env.COMSPEC || 'cmd.exe';
  }
  return process.env.SHELL || '/bin/zsh';
}
