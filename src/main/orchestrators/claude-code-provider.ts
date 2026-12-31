import { protectedMandatoryHandlers } from './managed-hook-contract';
import { tel } from '../telemetry/facade';
import { assertRemoteManagementAuthority } from '../services/remote-management-authority';
import { PassiveSessionLookup } from './passive-session-lookup';
import type { ListModelsOptions } from './types';
import type { SDKAssistantMessageError } from '@anthropic-ai/claude-agent-sdk';
import type { PlanQuotaReading } from '../../shared/helper-routing';
import { claudeContextWindowOptions, type ContextWindowOptions } from '../../shared/context-window';
import * as fs from 'fs';
import { levelFromClaudeMode } from '../chat/claude/permission-mode';
import * as fsp from 'fs/promises';
import * as path from 'path';
import {
  OrchestratorConventions,
  ProviderCapabilities,
  ModelList,
  SpawnOpts,
  SpawnCommandResult,
  HeadlessOpts,
  HeadlessCommandResult,
  NormalizedHookEvent,
  TakenPrompt,
  HookCapable,
  HeadlessCapable,
  SessionCapable,
  PERMISSION_HOOK_TIMEOUT_SEC,
  TranscriptReadOptions,
} from './types';
import { BaseProvider, knownHookEvent, nodeManagerPaths, packageManagerPaths } from './base-provider';
import type { ModelProbeContext } from './model-probes';
import { cliStateDir, homePath, promptText, validateHookUrl, buildHookCurlCommand, writeTerminalHooksConfig, resolveEncodedPathDir } from './shared';
import { assertWorkspaceConfigPath } from '../services/workspace-config-path';
import { isClubhouseHookEntry, preserveUnchangedSnapshot } from '../services/config-pipeline';
import { logFailure } from '../services/log-failure';
import { stripTerminalEscapes } from '../../shared/terminal-text';
import { isClaudeModelAlias } from './claude-model-aliases';
import { modelArgs, resumeArgs, toolArgs } from './cli-args';

const TOOL_VERBS: Record<string, string> = {
  Bash: 'Running command',
  Edit: 'Editing file',
  Write: 'Writing file',
  Read: 'Reading file',
  Glob: 'Searching files',
  Grep: 'Searching code',
  Task: 'Running task',
  WebSearch: 'Searching web',
  WebFetch: 'Fetching page',
  EnterPlanMode: 'Planning',
  ExitPlanMode: 'Finishing plan',
  NotebookEdit: 'Editing notebook',
};

// Claude Code's well-known aliases: the fallback when the `initialize` handshake can't list models.
const MODEL_OPTIONS = [
  { id: 'default', label: 'Default' },
  { id: 'opus', label: 'Opus' },
  { id: 'sonnet', label: 'Sonnet' },
  { id: 'haiku', label: 'Haiku' },
];

const DEFAULT_DURABLE_PERMISSIONS = ['Bash(git:*)', 'Bash(npm:*)', 'Bash(npx:*)'];
const DEFAULT_QUICK_PERMISSIONS = ['Bash(git:*)', 'Bash(npm:*)', 'Bash(npx:*)', 'Read', 'Write', 'Edit', 'Glob', 'Grep'];

const SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const PRINTED_SESSION_ID = /(?:session|resume)[:\s]+([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})/gi;
/** Fewer than the input box and its footer take, so the conversation above them is never read. */
const SESSION_ID_LINES = 3;
const SESSION_ID_REACH = 16_384;
/** A redraw moves the cursor to another line instead of printing a newline. */
// eslint-disable-next-line no-control-regex -- matches literal terminal escapes
const CURSOR_MOVE = /\x1b\[[\d;]*[ABEFHdf]/g;

const EVENT_NAME_MAP: Record<string, NormalizedHookEvent['kind']> = {
  PreToolUse: 'pre_tool',
  PostToolUse: 'post_tool',
  PostToolUseFailure: 'tool_error',
  UserPromptSubmit: 'notification',
  Stop: 'stop',
  StopFailure: 'stop',
  PostCompact: 'notification',
  Notification: 'notification',
  PermissionRequest: 'permission_request',
};

// Free-form error_details can contain request content, local paths or credentials.
const STOP_FAILURE_MESSAGES: Record<SDKAssistantMessageError, string> = {
  authentication_failed: 'Claude turn failed: authentication_failed',
  oauth_org_not_allowed: 'Claude turn failed: oauth_org_not_allowed',
  account_on_hold: 'Claude turn failed: account_on_hold',
  verification_required: 'Claude turn failed: verification_required',
  billing_error: 'Claude turn failed: billing_error',
  rate_limit: 'Claude turn failed: rate_limit',
  overloaded: 'Claude turn failed: overloaded',
  invalid_request: 'Claude turn failed: invalid_request',
  model_not_found: 'Claude turn failed: model_not_found',
  server_error: 'Claude turn failed: server_error',
  unknown: 'Claude turn failed: unknown',
  max_output_tokens: 'Claude turn failed: max_output_tokens',
  cloud_credential_error: 'Claude turn failed: cloud_credential_error',
};

export class ClaudeCodeProvider extends BaseProvider implements HookCapable, HeadlessCapable, SessionCapable {
  readonly id = 'claude-code' as const;
  readonly displayName = 'Claude Code';
  readonly shortName = 'CC';

  readonly conventions: OrchestratorConventions = {
    configDir: '.claude',
    localInstructionsFile: 'CLAUDE.md',
    legacyInstructionsFile: 'CLAUDE.md',
    mcpConfigFile: '.mcp.json',
    skillsDir: 'skills',
    agentTemplatesDir: 'agents',
    localSettingsFile: 'settings.local.json',
  };

  // ── BaseProvider configuration ──────────────────────────────────────────

  protected readonly binaryNames = ['claude'];

  protected getExtraBinaryPaths(): string[] {
    return [
      homePath('.local', 'bin', 'claude'),
      homePath('.claude', 'local', 'claude'),
      homePath('.npm-global', 'bin', 'claude'),
      ...packageManagerPaths('claude'),
      ...(process.platform === 'win32' ? [homePath('.claude', 'local', 'claude.exe')] : nodeManagerPaths('claude')),
    ];
  }

  protected getInstructionsPath(worktreePath: string): string {
    return path.join(worktreePath, 'CLAUDE.md');
  }

  protected readonly toolVerbs = TOOL_VERBS;
  protected readonly durablePermissions = DEFAULT_DURABLE_PERMISSIONS;
  protected readonly quickPermissions = DEFAULT_QUICK_PERMISSIONS;
  protected readonly fallbackModelOptions = MODEL_OPTIONS;

  /** The stream-json `initialize` reply lists the models this login can use, with their aliases. */
  /** `get_usage`: no prompt, and only the limit fields are kept. */
  readPlanQuota(opts: ListModelsOptions = {}): Promise<PlanQuotaReading> {
    return this.runQuotaProbe(opts, async (ctx) => (await import('./quota-probes')).probeClaudeQuota(ctx));
  }

  protected async probeLiveModels(ctx: ModelProbeContext) {
    return (await import('./model-probes')).probeClaudeModels(ctx);
  }

  /** Built without a process: Claude's handshake lists no sizes, and it caps a size itself. */
  async getContextWindowOptions(model: string | undefined): Promise<ContextWindowOptions> {
    return claudeContextWindowOptions(model);
  }

  /**
   * Claude also takes a listed model's resolved id, a family alias (`opus`,
   * `opusplan`…) and a `[1m]` long-context suffix on either (`opus[1m]`).
   */
  override acceptsModel(model: string, list: ModelList): boolean {
    const base = model.replace(/\[1m\]$/i, '').toLowerCase();
    if (base === '') return false;
    if (isClaudeModelAlias(model)) return true;
    return list.models.some((m) => m.id.toLowerCase() === base || m.resolvedId?.toLowerCase() === base);
  }

  // ── Core interface ──────────────────────────────────────────────────────

  getCapabilities(): ProviderCapabilities {
    return {
      headless: true,
      structuredOutput: true,
      hooks: true,
      sessionResume: true,
      supportsPositionalMission: true,
      supportsAutoResumeAfterUpdate: true,
      permissions: true,
    };
  }

  async buildSpawnCommand(opts: SpawnOpts): Promise<SpawnCommandResult> {
    const binary = this.findBinary();
    const args: string[] = [];

    args.push(...resumeArgs(opts));

    if (opts.freeAgentMode) {
      if (opts.permissionMode === 'skip-all') {
        args.push('--dangerously-skip-permissions');
      } else {
        args.push('--permission-mode', 'auto');
      }
    } else if (opts.access === 'plan' || opts.access === 'auto_edit') {
      // Access (#2761): the two levels below Free Agent Mode with a start flag.
      args.push('--permission-mode', opts.access === 'plan' ? 'plan' : 'acceptEdits');
    }

    args.push(...modelArgs(opts.model));
    // A flag rather than /autocompact, which saves to the user's own settings (#2660).
    if (opts.contextWindow) args.push('--autocompact', opts.contextWindow);
    if (opts.effort) args.push('--effort', opts.effort);

    args.push(...toolArgs('--allowedTools', opts.allowedTools));

    if (opts.systemPrompt) {
      args.push('--append-system-prompt', opts.systemPrompt);
    }

    if (opts.mission) {
      args.push(opts.mission);
    }

    return { binary, args };
  }

  // ── HookCapable ─────────────────────────────────────────────────────────

  async writeHooksConfig(cwd: string, hookUrl: string): Promise<void> {
    const safeUrl = validateHookUrl(hookUrl);
    const curl = buildHookCurlCommand(safeUrl);
    const handler = { type: 'command', command: curl, async: true, timeout: 5 };
    const asyncEvents = ['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'UserPromptSubmit', 'Stop', 'StopFailure', 'PostCompact'];

    const hooks: Record<string, unknown[]> = {
      ...Object.fromEntries(asyncEvents.map((event) => [event, [{ hooks: [handler] }]])),
      Notification: [{ matcher: '', hooks: [handler] }],
      // PermissionRequest uses a longer timeout so that the hook server can
      // hold the response while waiting for a remote approval decision from
      // the Annex iOS client.
      PermissionRequest: protectedMandatoryHandlers(this.id, 'PermissionRequest', [{ hooks: [{ type: 'command', command: curl, timeout: PERMISSION_HOOK_TIMEOUT_SEC }] }]),
    };

    const claudeDir = path.join(cwd, '.claude');
    const settingsPath = path.join(claudeDir, 'settings.local.json');
    const checkPath = () => assertWorkspaceConfigPath(cwd, settingsPath);
    checkPath();

    try {
      assertRemoteManagementAuthority();
      await fsp.mkdir(claudeDir, { recursive: true });
      checkPath();
      await writeTerminalHooksConfig(settingsPath, hooks, isClubhouseHookEntry, checkPath);
    } catch (err) {
      await preserveUnchangedSnapshot(settingsPath);
      throw err;
    }
  }

  parseHookEvent(raw: unknown): NormalizedHookEvent | null {
    const event = knownHookEvent(raw, EVENT_NAME_MAP);
    if (!event) return null;
    const { fields: obj, eventName, kind } = event;

    return {
      kind,
      ...(typeof obj.prompt_id === 'string' && obj.prompt_id ? { turnId: obj.prompt_id } : {}),
      ...(eventName === 'StopFailure' ? { outcome: 'failed' as const } : {}),
      // Not from a subagent (agent_id).
      ...(typeof obj.session_id === 'string' && SESSION_ID.test(obj.session_id) && !obj.agent_id
        ? { sessionId: obj.session_id, keepsFirstSessionId: true as const } : {}),
      toolName: obj.tool_name as string | undefined,
      toolInput: obj.tool_input as Record<string, unknown> | undefined,
      message: eventName === 'StopFailure'
        ? (typeof obj.error === 'string' && Object.prototype.hasOwnProperty.call(STOP_FAILURE_MESSAGES, obj.error)
          ? STOP_FAILURE_MESSAGES[obj.error as SDKAssistantMessageError]
          : STOP_FAILURE_MESSAGES.unknown)
        : obj.message as string | undefined,
      ...(typeof obj.permission_mode === 'string' && obj.permission_mode
        ? { permissionLevel: levelFromClaudeMode(obj.permission_mode) }
        : {}),
    };
  }

  // ── HeadlessCapable ─────────────────────────────────────────────────────

  async buildHeadlessCommand(opts: HeadlessOpts): Promise<HeadlessCommandResult | null> {
    if (!opts.mission) return null;

    const binary = this.findBinary();
    const args: string[] = ['-p', opts.mission];

    // Continue an existing conversation: --resume <id> for a specific session,
    // --continue for the most recent one in this directory.  Previously the
    // caller appended a bare --continue for every provider; owning it here lets
    // each CLI express resume in its own vocabulary.
    args.push(...resumeArgs(opts));

    args.push('--output-format', opts.outputFormat || 'stream-json');
    args.push('--verbose');

    // Headless agents need autonomous permission handling
    if (opts.permissionMode === 'skip-all') {
      args.push('--dangerously-skip-permissions');
    } else {
      args.push('--permission-mode', 'auto');
    }

    args.push(...modelArgs(opts.model));

    args.push(...toolArgs('--allowedTools', opts.allowedTools));
    args.push(...toolArgs('--disallowedTools', opts.disallowedTools));

    if (opts.systemPrompt) {
      args.push('--append-system-prompt', opts.systemPrompt);
    }

    if (opts.noSessionPersistence) {
      args.push('--no-session-persistence');
    }

    return { binary, args, outputKind: 'stream-json' };
  }

  // ── SessionCapable ──────────────────────────────────────────────────────

  /**
   * Resolve the Claude Code project directory for a given working directory.
   *
   * Claude Code stores sessions under <config dir>/projects/<encoded-path>/,
   * where the config dir is CLAUDE_CONFIG_DIR from the launch environment,
   * else ~/.claude. The encoded path replaces path separators with dashes.
   */
  private resolveProjectDir(cwd: string): string | null {
    const configDir = cliStateDir('CLAUDE_CONFIG_DIR', '.claude');
    return resolveEncodedPathDir(path.join(configDir, 'projects'), cwd);
  }

  /**
   * List available CLI sessions by scanning Claude Code's project session storage.
   */
  async listSessions(cwd: string): Promise<Array<{ sessionId: string; startedAt: string; lastActiveAt: string }>> {
    const projectDir = this.resolveProjectDir(cwd);

    if (!projectDir) return [];

    // Look for session files. Claude Code may store them in various
    // subdirectory structures; check common locations.
    const sessionLocations = [
      path.join(projectDir, 'sessions'),
      projectDir,
    ];

    const sessions: Array<{ sessionId: string; startedAt: string; lastActiveAt: string }> = [];
    const seenIds = new Set<string>();

    for (const dir of sessionLocations) {
      if (!fs.existsSync(dir)) continue;

      try {
        const entries = await fsp.readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isFile() || (!entry.name.endsWith('.json') && !entry.name.endsWith('.jsonl'))) continue;

          // Session ID is the filename without extension
          const ext = path.extname(entry.name);
          const sessionId = path.basename(entry.name, ext);
          // Skip non-UUID-like filenames (avoid config files)
          if (!/^[0-9a-f-]{8,}$/i.test(sessionId)) continue;
          if (seenIds.has(sessionId)) continue;
          seenIds.add(sessionId);

          try {
            const stat = await fsp.stat(path.join(dir, entry.name));
            sessions.push({
              sessionId,
              startedAt: stat.birthtime.toISOString(),
              lastActiveAt: stat.mtime.toISOString(),
            });
          } catch (err) {
            tel.exception(Object.assign(new Error('claude_session_stat_failed'), { stack: undefined }), { origin: 'main', handled: true });
            logFailure('core:orchestrator', 'Failed to stat session file', err, { file: entry.name });
          }
        }
      } catch (err) {
        tel.exception(Object.assign(new Error('claude_session_directory_read_failed'), { stack: undefined }), { origin: 'main', handled: true });
        logFailure('core:orchestrator', 'Failed to read session directory', err, { dir });
      }
    }

    // Sort by most recently active first
    sessions.sort((a, b) => new Date(b.lastActiveAt).getTime() - new Date(a.lastActiveAt).getTime());
    return sessions;
  }

  /**
   * Whether a session file for `sessionId` is under another CLAUDE_CONFIG_DIR's
   * `projects/<encoded cwd>/` (#2749). Read-only, names only. undefined when
   * the store exists but can't be read.
   */
  async hasSessionInStore(sessionId: string, configDir: string): Promise<boolean | undefined> {
    if (!/^[0-9a-f-]{8,}$/i.test(sessionId)) return false;
    const projectsDir = path.join(configDir, 'projects');
    let projects: fs.Dirent[];
    try {
      projects = await fsp.readdir(projectsDir, { withFileTypes: true });
    } catch (err) {
      // telemetry-exempt: Missing stores return false; unreadable stores return unknown to the caller.
      // No store at all means no sessions; anything else means we can't tell.
      return (err as NodeJS.ErrnoException).code === 'ENOENT' ? false : undefined;
    }
    const names = [`${sessionId}.jsonl`, `${sessionId}.json`];
    for (const project of projects) {
      if (!project.isDirectory()) continue;
      for (const dir of [path.join(projectsDir, project.name), path.join(projectsDir, project.name, 'sessions')]) {
        try {
          const entries = await fsp.readdir(dir);
          if (entries.some((name) => names.includes(name))) return true;
        } catch {
          // telemetry-exempt: a project folder without that layout; the others are still checked
        }
      }
    }
    return false;
  }

  /**
   * A prompt is written as a user message once a turn takes it, or as a `queued_command` attachment once the running
   * turn does. Its UserPromptSubmit hook and the `queue-operation` records also come for one that is only queued.
   * A prompt that is nothing but one long paste comes back wrapped in a tag with a random id (seen on 2.1.358).
   */
  takenPrompt(record: unknown): TakenPrompt | undefined {
    const entry = record as { type?: unknown; timestamp?: unknown; isSidechain?: unknown; isMeta?: unknown; isCompactSummary?: unknown;
      message?: { content?: unknown }; attachment?: { type?: unknown; commandMode?: unknown; prompt?: unknown } } | null;
    if (!entry || entry.isSidechain || entry.isMeta || entry.isCompactSummary) return undefined;
    const queued = entry.type === 'attachment' && entry.attachment?.type === 'queued_command' && entry.attachment.commandMode === 'prompt';
    if (!queued && entry.type !== 'user') return undefined;
    const text = promptText(queued ? entry.attachment!.prompt : entry.message?.content);
    const at = Date.parse(String(entry.timestamp));
    if (text === undefined || Number.isNaN(at)) return undefined;
    return { text: /^\s*<pasted_content id="([^"]+)">\n([\s\S]*)\n<\/pasted_content id="\1">\s*$/.exec(text)?.[2] ?? text, at };
  }

  /**
   * The transcript file for `sessionId` in Claude Code's JSONL storage for
   * `cwd`, or null when there is none.
   */
  async transcriptPath(sessionId: string, cwd: string, opts?: TranscriptReadOptions): Promise<string | null> {
    const lookup = opts?.passiveLookup ? new PassiveSessionLookup(opts.stats) : null;
    if (lookup && !lookup.reserveProbes(12)) return null;
    const projectDir = this.resolveProjectDir(cwd);

    if (!projectDir) return null;

    // Search for JSONL/JSON file in common locations
    // listSessions discovers both .json and .jsonl, so we must search both here too
    const searchPaths = [
      path.join(projectDir, 'sessions', `${sessionId}.jsonl`),
      path.join(projectDir, `${sessionId}.jsonl`),
      path.join(projectDir, 'sessions', `${sessionId}.json`),
      path.join(projectDir, `${sessionId}.json`),
    ];

    const found = searchPaths.find((p) => fs.existsSync(p));
    if (found) return found;

    // Also check for directory-style sessions
    const dirPath = path.join(projectDir, sessionId);
    if (lookup) return lookup.find(dirPath, (name) => name.endsWith('.jsonl'));
    if (!fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) return null;
    try {
      const jsonlFile = (await fsp.readdir(dirPath)).find((e) => e.endsWith('.jsonl'));
      return jsonlFile ? path.join(dirPath, jsonlFile) : null;
    } catch (err) {
      tel.exception(Object.assign(new Error('claude_session_entries_read_failed'), { stack: undefined }), { origin: 'main', handled: true });
      logFailure('core:orchestrator', 'Failed to read session directory entries', err, { dirPath });
      return null;
    }
  }

  /**
   * Read a historical session transcript from Claude Code's JSONL storage.
   * Returns raw StreamJsonEvent[] or null if session not found.
   */
  async readSessionTranscript(
    sessionId: string,
    cwd: string,
    opts?: TranscriptReadOptions,
  ): Promise<import('../services/jsonl-parser').StreamJsonEvent[] | null> {
    return this.readTranscriptFile(await this.transcriptPath(sessionId, cwd, opts), opts);
  }

  /**
   * The session id Claude printed as it ended: the last one in the last lines of
   * the output. Further up is the conversation, which can name other sessions.
   */
  extractSessionId(ptyBuffer: string): string | null {
    const end = stripTerminalEscapes(ptyBuffer.slice(-SESSION_ID_REACH).replace(CURSOR_MOVE, '\n'))
      .split('\n').filter((line) => line.trim()).slice(-SESSION_ID_LINES).join('\n');
    return [...end.matchAll(PRINTED_SESSION_ID)].pop()?.[1] ?? null;
  }
}
