import { tel } from '../telemetry/facade';
import { assertRemoteManagementAuthority, captureRemoteManagementAuthority } from '../services/remote-management-authority';
import { constants } from 'fs';
import { replaceInstructionFileIfUnchanged } from './instruction-file-replace';
import { sameExactFileIdentity } from '../util/exact-file-identity';
import { createInstructionsExclusively, captureInstructionParents } from './instruction-file-create';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import type {
  OrchestratorProvider,
  InstructionReplacementPrecondition,
  InstructionCreationPrecondition,
  OrchestratorConventions,
  ProviderCapabilities,
  PasteSubmitTiming,
  SpawnOpts,
  SpawnCommandResult,
  ListModelsOptions,
  ModelInfo,
  ModelList,
  NormalizedHookEvent,
  TranscriptReadOptions,
} from './types';
import type { StreamJsonEvent } from '../services/jsonl-parser';
import { findBinaryInPath, findBinaryInPathAsync, homePath, parseJsonlFile, testBinaryOverride, testModelProbesDisabled } from './shared';
import { getShellEnvironment, loadShellEnvironment } from '../util/shell';
import { resolveProcessLaunch } from '../util/process-launch';
import { DEFAULT_PASTE_TIMING } from './paste-timing';
import type { ModelProbeContext } from './model-probes';
import type { PlanQuotaReading } from '../../shared/helper-routing';
import { unsupportedContextWindowOptions, type ContextWindowOptions } from '../../shared/context-window';
import { appLog } from '../services/log-service';
import { errorText } from '../../shared/error-text';
import { captureInstructionDisplayWitness } from '../services/instruction-display-witness';
import { fillBuffer } from '../util/fill-buffer';

const execFileAsync = promisify(execFile);

/** Run the CLI once and return what it printed to stdout. Rejects when it fails or takes too long. */
export async function runForStdout(
  binary: string,
  args: string[],
  env: Record<string, string>,
  limits: { timeout: number; maxBuffer?: number },
): Promise<string> {
  const launch = resolveProcessLaunch(binary, args, env);
  const { stdout } = await execFileAsync(launch.binary, launch.args, {
    ...limits,
    shell: false,
    windowsVerbatimArguments: launch.windowsVerbatimArguments,
    env,
  });
  return String(stdout ?? '');
}

/** Where npm and Homebrew install a CLI called `name`. */
export function packageManagerPaths(name: string): string[] {
  // Windows apps inherit the full persistent user/system environment, so
  // unlike packaged macOS apps they do not need version-manager paths here.
  return process.platform === 'win32'
    ? [homePath('AppData', 'Roaming', 'npm', `${name}.cmd`), homePath('AppData', 'Roaming', 'npm', name)]
    : [`/usr/local/bin/${name}`, `/opt/homebrew/bin/${name}`];
}

/** Where Node version managers put a CLI installed via npm. None on Windows, which needs none. */
export function nodeManagerPaths(name: string): string[] {
  if (process.platform === 'win32') return [];
  return [
    homePath('.volta', 'bin', name),
    homePath('.local', 'share', 'pnpm', name),
    homePath('.local', 'share', 'fnm', 'aliases', 'default', 'bin', name),
  ];
}

/** A hook's fields and event name, when `kinds` knows the event. */
export function knownHookEvent(raw: unknown, kinds: Record<string, NormalizedHookEvent['kind']>) {
  if (!raw || typeof raw !== 'object') return null;
  const fields = raw as Record<string, unknown>;
  const eventName = (fields.hook_event_name as string) || '';
  const kind = kinds[eventName];
  return kind ? { fields, eventName, kind } : null;
}

/**
 * Optional configuration for dynamic model option fetching.
 * When provided, `getModelOptions()` will attempt to run the CLI binary
 * with the given args and parse the output before falling back to the
 * static fallback list.
 */
export interface ModelFetchConfig {
  /** CLI arguments to invoke (e.g. ['--help'] or ['models']) */
  args: string[];
  /** Parse stdout into model options. Return null to fall back to static list. */
  parser: (stdout: string) => Array<{ id: string; label: string }> | null;
}

/** How long a live model list is reused before the CLI is asked again. */
export const MODEL_LIST_TTL_MS = 10 * 60_000;
/** A fallback list is retried sooner: the live source may have been briefly unavailable. */
export const FALLBACK_MODEL_LIST_TTL_MS = 60_000;
/** Deadline for a live model handshake, after which the probe is killed. */
export const MODEL_PROBE_TIMEOUT_MS = 10_000;

/**
 * Abstract base class for orchestrator providers.
 *
 * Handles common patterns shared across all providers:
 * - Binary discovery and availability checking
 * - Instructions file read/write
 * - Exit command, tool verbs, permissions, model options
 *
 * Concrete providers extend this class and supply their unique configuration
 * via abstract properties, then only override methods where their behavior
 * diverges from the common pattern.
 */
export abstract class BaseProvider implements OrchestratorProvider {
  abstract readonly id: string;
  abstract readonly displayName: string;
  abstract readonly shortName: string;
  readonly badge?: string;

  abstract readonly conventions: OrchestratorConventions;

  // ── Binary discovery (subclasses provide) ─────────────────────────────

  /** Binary names to search for on PATH (e.g. ['claude']) */
  protected abstract readonly binaryNames: string[];

  /** Well-known absolute paths where this binary may be installed */
  protected abstract getExtraBinaryPaths(): string[];

  // ── Instructions ──────────────────────────────────────────────────────

  /** Absolute path to the instructions file for a given worktree */
  protected abstract getInstructionsPath(worktreePath: string): string;

  /** The primary instructions file's path, for read-only inspection (#3912). */
  instructionsPathOf(worktreePath: string): string {
    return this.getInstructionsPath(worktreePath);
  }

  // ── Provider-specific data (subclasses provide) ───────────────────────

  /** Map of tool names to human-readable activity verbs */
  protected abstract readonly toolVerbs: Record<string, string>;

  /** Default permissions for long-running (durable) agent sessions */
  protected abstract readonly durablePermissions: readonly string[];

  /** Default permissions for quick one-shot agent sessions */
  protected abstract readonly quickPermissions: readonly string[];

  /** Static model option list used when dynamic fetching is unavailable */
  protected abstract readonly fallbackModelOptions: ReadonlyArray<{ id: string; label: string }>;

  /**
   * Optional config for dynamic model fetching.
   * When set, `getModelOptions()` will try running the binary to discover
   * models before falling back to the static list.
   */
  protected readonly modelFetchConfig?: ModelFetchConfig;

  /**
   * Optional live model source: the CLI's own handshake (model-probes.ts).
   * Must never send a prompt. Return null when the CLI listed nothing.
   */
  protected probeLiveModels?(ctx: ModelProbeContext): Promise<ModelInfo[] | null>;

  /** How long a live model list is reused before the CLI is asked again; subclasses with fast token-free probes may shorten this. */
  protected readonly modelListTtlMs: number = MODEL_LIST_TTL_MS;

  private readonly modelCache = new Map<string, { list: ModelList; expires: number }>();
  private readonly modelLoads = new Map<string, Promise<ModelList>>();
  private modelCacheGeneration = 0;
  private readonly contextCatalogCache = new Map<string, { value: unknown; expires: number }>();
  private readonly contextCatalogLoads = new Map<string, Promise<unknown>>();

  // ── Abstract: must be implemented by each provider ────────────────────

  abstract getCapabilities(): ProviderCapabilities;
  abstract buildSpawnCommand(opts: SpawnOpts): Promise<SpawnCommandResult>;

  // ── Common implementations ────────────────────────────────────────────

  /** Find the CLI binary using well-known paths and PATH scan (or the test override, in unpackaged builds). */
  protected findBinary(): string {
    return testBinaryOverride(this.id) ?? findBinaryInPath(this.binaryNames, this.getExtraBinaryPaths());
  }

  /** findBinary without blocking the main process: a CLI that isn't installed is looked up with execFile (#5511). */
  protected async findBinaryAsync(): Promise<string> {
    return testBinaryOverride(this.id) ?? findBinaryInPathAsync(this.binaryNames, this.getExtraBinaryPaths());
  }

  /** Absolute path of the user's installed CLI. Used by chat drivers, which never bundle a binary. */
  getBinaryPath(): string {
    return this.findBinary();
  }

  /** Check if the CLI binary is available */
  async checkAvailability(_envOverride?: Record<string, string>): Promise<{ available: boolean; error?: string }> {
    // The binary lookup reads the shell environment; load it without blocking main first, then
    // look up without a synchronous login shell (#5511).
    await loadShellEnvironment();
    const found = await this.lookUpBinary();
    return typeof found === 'string' ? { available: true } : found;
  }

  /** The CLI's path, or the availability answer that says why there is none. */
  protected async lookUpBinary(): Promise<string | { available: false; error: string }> {
    try {
      return await this.findBinaryAsync();
    } catch (err: unknown) {
      // telemetry-exempt: Binary availability is returned to the caller with the lookup error.
      return { available: false, error: err instanceof Error ? err.message : `Could not find ${this.displayName}` };
    }
  }

  /** Command to send to the PTY to exit the CLI */
  getExitCommand(): string {
    return '/exit\r';
  }

  /** Read project instructions from the conventional file location */
  async readInstructions(worktreePath: string): Promise<string> {
    const filePath = this.getInstructionsPath(worktreePath);
    try {
      return await fsp.readFile(filePath, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null | undefined)?.code !== 'ENOENT') {
        tel.exception(Object.assign(new Error('orchestrator_instructions_read_failed'), { stack: undefined }), { origin: 'main', handled: true });
      }
      return '';
    }
  }

  /** Inspect only the conventional primary file, never a symlink or special file. */
  async inspectInstructions(worktreePath: string): Promise<string> {
    const filePath = this.getInstructionsPath(worktreePath);
    let observed = false;
    let file: Awaited<ReturnType<typeof fsp.open>> | undefined;
    try {
      const root = await fsp.realpath(worktreePath);
      const parent = await fsp.realpath(path.dirname(filePath));
      const relative = path.relative(root, parent);
      if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('instructions_outside_worktree');
      const before = await fsp.lstat(filePath, { bigint: true });
      observed = true;
      if (!before.isFile() || before.isSymbolicLink() || before.size > BigInt(2 * 1024 * 1024)) throw new Error('instructions_unreadable');
      file = await fsp.open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const opened = await file.stat({ bigint: true });
      if (!opened.isFile() || !sameExactFileIdentity(opened, before) || opened.size > BigInt(2 * 1024 * 1024)) throw new Error('instructions_changed');
      const buffer = Buffer.alloc(2 * 1024 * 1024 + 1);
      const bytesRead = await fillBuffer(file, buffer);
      if (bytesRead > 2 * 1024 * 1024) throw new Error('instructions_too_large');
      const after = await file.stat({ bigint: true });
      if (!sameExactFileIdentity(after, opened) || after.size !== BigInt(bytesRead) || after.size !== opened.size || after.mtimeNs !== opened.mtimeNs || after.ctimeNs !== opened.ctimeNs) throw new Error('instructions_changed');
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, bytesRead));
    } catch (err) {
      if (!observed && (err as NodeJS.ErrnoException).code === 'ENOENT') return '';
      throw err;
    } finally { await file?.close(); }
  }

  /** Write project instructions to the conventional file location */
  async writeInstructions(worktreePath: string, content: string, precondition?: InstructionCreationPrecondition): Promise<void> {
    const filePath = this.getInstructionsPath(worktreePath);
    const remote = captureRemoteManagementAuthority();
    remote?.();
    if (precondition) {
      const original = precondition;
      const guarded = remote ? { prepare: async () => { await original.prepare(); remote(); }, check: (stage: 'directory' | 'create') => { original.check(stage); remote(); } } : original;
      return createInstructionsExclusively(worktreePath, filePath, content, guarded);
    }
    const dir = path.dirname(filePath);
    assertRemoteManagementAuthority();
    await fsp.mkdir(dir, { recursive: true });
    assertRemoteManagementAuthority();
    await fsp.writeFile(filePath, content, 'utf-8');
  }

  /**
   * Replace the primary instructions file only if it is still the regular file
   * whose text was `expected`: never through a symlink, and never over an edit
   * made since the read. The new text goes to a temporary file in the same
   * folder and is renamed over it, so a reader sees the old file or the new one.
   * Returns false, writing nothing, when the file is not as expected.
   */
  async replaceInstructionsIfUnchanged(worktreePath: string, expected: string, content: string, precondition?: InstructionReplacementPrecondition): Promise<boolean> {
    const filePath = this.getInstructionsPath(worktreePath);
    const parentsCurrent = precondition && captureInstructionParents(worktreePath, filePath);
    const witness = precondition && captureInstructionDisplayWitness(worktreePath, path.relative(worktreePath, filePath));
    return replaceInstructionFileIfUnchanged(filePath, expected, content, precondition, parentsCurrent, witness && (() => witness.current()));
  }

  /** Model options for the pickers: listModels without hidden models, as `{ id, label }`. */
  async getModelOptions(opts?: ListModelsOptions): Promise<Array<{ id: string; label: string }>> {
    const { models } = await this.listModels(opts);
    return models.filter((m) => !m.hidden).map(({ id, label }) => ({ id, label }));
  }

  /**
   * The models this CLI accepts: its live handshake, else the older command
   * probe, else the static list. Cached per `env`; concurrent
   * callers share one probe.
   */
  async listModels(opts: ListModelsOptions = {}): Promise<ModelList> {
    const key = JSON.stringify(Object.entries(opts.env ?? {}).sort());
    const cached = this.modelCache.get(key);
    if (cached && !opts.refresh && cached.expires > Date.now()) return copyModelList(cached.list);
    const generation = this.modelCacheGeneration;
    let load = this.modelLoads.get(key);
    if (!load) {
      const created = this.loadModels(opts).finally(() => {
        if (this.modelLoads.get(key) === created) this.modelLoads.delete(key);
      });
      load = created;
      this.modelLoads.set(key, created);
    }
    const list = await load;
    if (this.modelCacheGeneration === generation) {
      const ttl = list.source === 'live' ? this.modelListTtlMs : FALLBACK_MODEL_LIST_TTL_MS;
      this.modelCache.set(key, { list, expires: list.fetchedAt + ttl });
    }
    return copyModelList(list);
  }
  peekModels(opts: ListModelsOptions = {}): ModelList | null {
    const key = JSON.stringify(Object.entries(opts.env ?? {}).sort());
    const cached = this.modelCache.get(key);
    return cached ? copyModelList(cached.list) : null;
  }
  /** Clear cached model lists and fence off any in-flight probe from repopulating stale choices (#4706). */
  invalidateModelCache(): void {
    this.modelCacheGeneration++;
    this.modelCache.clear();
    this.modelLoads.clear();
  }

  /** No context setting unless the provider has one (#2660). */
  async getContextWindowOptions(_model: string | undefined, _opts?: ListModelsOptions): Promise<ContextWindowOptions> {
    return unsupportedContextWindowOptions(this.displayName);
  }

  /**
   * A catalog read that needs a process, cached per `env` with one read
   * shared by concurrent callers. A failed read is remembered too, for less
   * time, so a CLI that can't answer isn't spawned on every look.
   */
  protected cachedContextCatalog<T>(opts: ListModelsOptions | undefined, read: () => Promise<T | null>): Promise<T | null> {
    const key = JSON.stringify(Object.entries(opts?.env ?? {}).sort());
    const cached = this.contextCatalogCache.get(key);
    if (!opts?.refresh && cached && cached.expires > Date.now()) return Promise.resolve(cached.value as T | null);
    let load = this.contextCatalogLoads.get(key);
    if (!load) {
      load = read().catch((err: unknown): null => {
        appLog('core:orchestrator', 'info', 'Context catalog unavailable', { meta: { provider: this.id, error: errorText(err) } });
        return null;
      }).then((value) => {
        this.contextCatalogCache.set(key, { value, expires: Date.now() + (value ? MODEL_LIST_TTL_MS : FALLBACK_MODEL_LIST_TTL_MS) });
        return value;
      }).finally(() => this.contextCatalogLoads.delete(key));
      this.contextCatalogLoads.set(key, load);
    }
    return load as Promise<T | null>;
  }

  /** Whether the CLI accepts `model`: a listed id, or `default`. Providers add their own aliases. */
  acceptsModel(model: string, list: ModelList): boolean {
    return model === 'default' || list.models.some((m) => m.id === model);
  }

  private async loadModels(opts: ListModelsOptions): Promise<ModelList> {
    let liveError: string | undefined;
    if (this.probeLiveModels && !testModelProbesDisabled()) {
      try {
        const models = await this.runProbe('models', opts, (ctx) => this.probeLiveModels!(ctx));
        if (models?.length) return { models, source: 'live', via: 'handshake', fetchedAt: Date.now() };
        liveError = 'the CLI listed no models';
      } catch (err) {
        tel.exception(Object.assign(new Error('orchestrator_live_models_failed'), { stack: undefined }), { origin: 'main', handled: true });
        liveError = errorText(err);
      }
      appLog('core:orchestrator', 'warn', 'Live model list unavailable; using the fallback', {
        meta: { provider: this.id, error: liveError },
      });
    }
    const fallback = (via: ModelList['via'], models: ModelInfo[]): ModelList => ({
      models, source: 'fallback', via, fetchedAt: Date.now(), ...(liveError && { liveError }),
    });
    if (this.modelFetchConfig && !testModelProbesDisabled()) {
      try {
        const env = { ...getShellEnvironment(), ...opts.env };
        const stdout = await runForStdout(this.findBinary(), this.modelFetchConfig.args, env, { timeout: 5000 });
        const parsed = this.modelFetchConfig.parser(stdout);
        if (parsed) return fallback('command', parsed);
      } catch {
        tel.exception(Object.assign(new Error('orchestrator_model_command_failed'), { stack: undefined }), { origin: 'main', handled: true });
        // Fall back to static list
      }
    }
    return fallback('static', this.fallbackModelOptions.map((m) => ({ ...m })));
  }

  /**
   * Run the probe in a fresh empty temp dir, removed once the probe has
   * settled: a project or the home dir could carry a CLAUDE.md, .claude,
   * .codex or hooks that load as if it were a project. User-level settings
   * still apply.
   */
  private async runProbe<T>(what: string, opts: ListModelsOptions, run: (ctx: ModelProbeContext) => Promise<T>): Promise<T> {
    const binary = this.findBinary();
    const cwd = await fsp.mkdtemp(path.join(os.tmpdir(), 'clubhouse-models-'));
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`${what} handshake timed out after ${MODEL_PROBE_TIMEOUT_MS}ms`));
      }, MODEL_PROBE_TIMEOUT_MS);
    });
    const probe = run({
      binary,
      cwd,
      env: opts.env,
      signal: controller.signal,
      timeoutMs: MODEL_PROBE_TIMEOUT_MS,
      log: (level, message, meta) => appLog('core:orchestrator', level === 'info' ? 'debug' : level, `[${what}:${this.id}] ${message}`, meta && { meta }),
    });
    // After a timeout the killed probe may still be exiting; remove the dir once it has.
    void probe.then((): void => undefined, (): void => undefined).finally(() => fsp.rm(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch((err: unknown) => {
      // telemetry-exempt: an empty temp dir left behind; logged
      appLog('core:orchestrator', 'debug', 'Could not remove the probe dir', { meta: { provider: this.id, error: errorText(err) } });
    }));
    try {
      return await Promise.race([probe, deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Plan limits, for a provider with a quota probe. A subclass exposes it as `readPlanQuota`. */
  protected runQuotaProbe(opts: ListModelsOptions, run: (ctx: ModelProbeContext) => Promise<PlanQuotaReading>): Promise<PlanQuotaReading> {
    if (testModelProbesDisabled()) return Promise.reject(new Error('Model probes are off in this test run'));
    return this.runProbe('quota', opts, run);
  }

  /** The events in a session's transcript file. null when there is no file, or when it can't be read, which is logged. */
  protected async readTranscriptFile(filePath: string | null, opts?: TranscriptReadOptions): Promise<StreamJsonEvent[] | null> {
    if (!filePath) return null;
    const events = await parseJsonlFile(filePath, opts);
    if (!events) appLog('core:orchestrator', 'warn', 'Failed to read session transcript', { meta: { filePath } });
    return events;
  }

  /** Get default permission sets */
  getDefaultPermissions(kind: 'durable' | 'quick'): string[] {
    return kind === 'durable' ? [...this.durablePermissions] : [...this.quickPermissions];
  }

  /** Map tool name to a human-readable verb */
  toolVerb(toolName: string): string | undefined {
    return this.toolVerbs[toolName];
  }

  getPasteSubmitTiming(): PasteSubmitTiming {
    return DEFAULT_PASTE_TIMING;
  }
}

function copyModelList(list: ModelList): ModelList {
  return { ...list, models: list.models.map((m) => ({ ...m, ...(m.efforts && { efforts: [...m.efforts] }) })) };
}
