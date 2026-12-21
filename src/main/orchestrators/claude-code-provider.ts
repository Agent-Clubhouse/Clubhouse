import { protectedMandatoryHandlers } from './managed-hook-contract';
import { tel } from '../telemetry/facade';
import { assertRemoteManagementAuthority } from '../services/remote-management-authority';
import { PassiveSessionLookup } from './passive-session-lookup';
import type { ListModelsOptions } from './types';
import type { SDKAssistantMessageError } from '@anthropic-ai/claude-agent-sdk';
import type { PlanQuotaReading } from '../../shared/helper-routing';
import { probeClaudeQuota } from './quota-probes';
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
  HookCapable,
  HeadlessCapable,
  SessionCapable,
  PERMISSION_HOOK_TIMEOUT_SEC,
  TranscriptReadOptions,
} from './types';
import { BaseProvider } from './base-provider';
import { probeClaudeModels, type ModelProbeContext } from './model-probes';
import { cliStateDir, homePath, validateHookUrl, buildHookCurlCommand, writeTerminalHooksConfig, resolveEncodedPathDir, parseJsonlFile } from './shared';
import { isClubhouseHookEntry, preserveUnchangedSnapshot } from '../services/config-pipeline';
import { appLog } from '../services/log-service';
import { isClaudeModelAlias } from './claude-model-aliases';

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
    const paths = [
      homePath('.local', 'bin', 'claude'),
      homePath('.claude', 'local', 'claude'),
      homePath('.npm-global', 'bin', 'claude'),
    ];
    if (process.platform === 'win32') {
      // Windows apps inherit the full persistent user/system environment, so
      // unlike packaged macOS apps they do not need version-manager paths here.
      paths.push(
        homePath('AppData', 'Roaming', 'npm', 'claude.cmd'),
        homePath('AppData', 'Roaming', 'npm', 'claude'),
        homePath('.claude', 'local', 'claude.exe'),
      );
    } else {
      paths.push(
        '/usr/local/bin/claude',
        '/opt/homebrew/bin/claude',
        homePath('.volta', 'bin', 'claude'),
        homePath('.local', 'share', 'pnpm', 'claude'),
        homePath('.local', 'share', 'fnm', 'aliases', 'default', 'bin', 'claude'),
      );
    }
    return paths;
  }

  /**
   * The user's installed `claude`, for the chat transports. They always run
   * this binary, never the Agent SDK's bundled one.
   */
  resolveBinary(): string {
    return this.findBinary();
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
    return this.runQuotaProbe(opts, probeClaudeQuota);
  }

  protected probeLiveModels(ctx: ModelProbeContext) {
    return probeClaudeModels(ctx);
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

    // Session resume: --resume <id> for specific session, --continue for most recent
    if (opts.resume) {
      if (opts.sessionId) {
        args.push('--resume', opts.sessionId);
      } else {
        args.push('--continue');
      }
    }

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

    if (opts.model && opts.model !== 'default') {
      args.push('--model', opts.model);
    }
    // A flag rather than /autocompact, which saves to the user's own settings (#2660).
    if (opts.contextWindow) args.push('--autocompact', opts.contextWindow);
    if (opts.effort) args.push('--effort', opts.effort);

    if (opts.allowedTools && opts.allowedTools.length > 0) {
      for (const tool of opts.allowedTools) {
        args.push('--allowedTools', tool);
      }
    }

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

    const hooks: Record<string, unknown[]> = {
      PreToolUse: [{ hooks: [{ type: 'command', command: curl, async: true, timeout: 5 }] }],
      PostToolUse: [{ hooks: [{ type: 'command', command: curl, async: true, timeout: 5 }] }],
      PostToolUseFailure: [{ hooks: [{ type: 'command', command: curl, async: true, timeout: 5 }] }],
      UserPromptSubmit: [{ hooks: [{ type: 'command', command: curl, async: true, timeout: 5 }] }],
      Stop: [{ hooks: [{ type: 'command', command: curl, async: true, timeout: 5 }] }],
      StopFailure: [{ hooks: [{ type: 'command', command: curl, async: true, timeout: 5 }] }],
      PostCompact: [{ hooks: [{ type: 'command', command: curl, async: true, timeout: 5 }] }],
      Notification: [{ matcher: '', hooks: [{ type: 'command', command: curl, async: true, timeout: 5 }] }],
      // PermissionRequest uses a longer timeout so that the hook server can
      // hold the response while waiting for a remote approval decision from
      // the Annex iOS client.
      PermissionRequest: protectedMandatoryHandlers(this.id, 'PermissionRequest', [{ hooks: [{ type: 'command', command: curl, timeout: PERMISSION_HOOK_TIMEOUT_SEC }] }]),
    };

    const claudeDir = path.join(cwd, '.claude');
    const settingsPath = path.join(claudeDir, 'settings.local.json');

    try {
      assertRemoteManagementAuthority();
      await fsp.mkdir(claudeDir, { recursive: true });
      await writeTerminalHooksConfig(settingsPath, hooks, isClubhouseHookEntry);
    } catch (err) {
      await preserveUnchangedSnapshot(settingsPath);
      throw err;
    }
  }

  parseHookEvent(raw: unknown): NormalizedHookEvent | null {
    if (!raw || typeof raw !== 'object') return null;
    const obj = raw as Record<string, unknown>;
    const eventName = (obj.hook_event_name as string) || '';
    const kind = EVENT_NAME_MAP[eventName];
    if (!kind) return null;

    return {
      kind,
      ...(typeof obj.prompt_id === 'string' && obj.prompt_id ? { turnId: obj.prompt_id } : {}),
      ...(eventName === 'StopFailure' ? { outcome: 'failed' as const } : {}),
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
    if (opts.resume) {
      if (opts.sessionId) {
        args.push('--resume', opts.sessionId);
      } else {
        args.push('--continue');
      }
    }

    args.push('--output-format', opts.outputFormat || 'stream-json');
    args.push('--verbose');

    // Headless agents need autonomous permission handling
    if (opts.permissionMode === 'skip-all') {
      args.push('--dangerously-skip-permissions');
    } else {
      args.push('--permission-mode', 'auto');
    }

    if (opts.model && opts.model !== 'default') {
      args.push('--model', opts.model);
    }

    if (opts.allowedTools && opts.allowedTools.length > 0) {
      for (const tool of opts.allowedTools) {
        args.push('--allowedTools', tool);
      }
    }

    if (opts.disallowedTools && opts.disallowedTools.length > 0) {
      for (const tool of opts.disallowedTools) {
        args.push('--disallowedTools', tool);
      }
    }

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
            appLog('core:orchestrator', 'warn', 'Failed to stat session file', {
              meta: { file: entry.name, error: err instanceof Error ? err.message : String(err) },
            });
          }
        }
      } catch (err) {
        tel.exception(Object.assign(new Error('claude_session_directory_read_failed'), { stack: undefined }), { origin: 'main', handled: true });
        appLog('core:orchestrator', 'warn', 'Failed to read session directory', {
          meta: { dir, error: err instanceof Error ? err.message : String(err) },
        });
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

    let jsonlPath: string | null = null;
    for (const p of searchPaths) {
      if (fs.existsSync(p)) {
        jsonlPath = p;
        break;
      }
    }

    // Also check for directory-style sessions
    if (!jsonlPath) {
      const dirPath = path.join(projectDir, sessionId);
      if (lookup) return lookup.find(dirPath, (name) => name.endsWith('.jsonl'));
      if (fs.existsSync(dirPath) && fs.statSync(dirPath).isDirectory()) {
        try {
          const entries = await fsp.readdir(dirPath);
          const jsonlFile = entries.find((e) => e.endsWith('.jsonl'));
          if (jsonlFile) {
            jsonlPath = path.join(dirPath, jsonlFile);
          }
        } catch (err) {
          tel.exception(Object.assign(new Error('claude_session_entries_read_failed'), { stack: undefined }), { origin: 'main', handled: true });
          appLog('core:orchestrator', 'warn', 'Failed to read session directory entries', {
            meta: { dirPath, error: err instanceof Error ? err.message : String(err) },
          });
        }
      }
    }

    return jsonlPath;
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
    const jsonlPath = await (opts?.passiveLookup ? this.transcriptPath(sessionId, cwd, opts) : this.transcriptPath(sessionId, cwd));
    if (!jsonlPath) return null;

    const events = await parseJsonlFile(jsonlPath, opts);
    if (!events) {
      appLog('core:orchestrator', 'warn', 'Failed to read session transcript', {
        meta: { jsonlPath },
      });
    }
    return events;
  }

  /**
   * Extract session ID from PTY buffer output.
   * Looks for UUID patterns that Claude Code uses as session identifiers.
   */
  extractSessionId(ptyBuffer: string): string | null {
    // Claude Code session IDs are UUIDs. Match the first UUID in the output.
    // Look specifically for session-related context first.
    const sessionPatterns = [
      /session[:\s]+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i,
      /resume[:\s]+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i,
    ];

    for (const pattern of sessionPatterns) {
      const match = ptyBuffer.match(pattern);
      if (match) return match[1];
    }

    return null;
  }
}
