/** No unrestricted spawn fallback. The host must supply a verified confinement backend. */
import type { HookAssetPayload } from '../../../shared/asset-catalog-types';
import type { ExecutionPlanDigest } from '../../../shared/managed-agents-types';
import type { HookInvocationOutcome } from '../../../shared/managed-hook-types';
import type { PluginHookDecision } from '../../orchestrators/managed-hook-contract';
import { HOOK_RUNNER_GENERATION } from '../../orchestrators/managed-hook-contract';
import { confinedMember } from './execution-plan';
import { PluginHookStaging, type HookStageReceipt } from './plugin-hook-staging';

export const HOOK_RESOURCE_LIMITS = Object.freeze({ stdinBytes: 64 * 1024, stdoutBytes: 64 * 1024, stderrBytes: 64 * 1024,
  defaultTimeoutSeconds: 30, maxTimeoutSeconds: 60, witnessIntervalMs: 250, processes: 1, memoryBytes: 128 * 1024 * 1024 });
export interface ConfinedHookBackend {
  readonly generation: typeof HOOK_RUNNER_GENERATION;
  /** Exact host executable bytes/version; included in the plan's non-secret runner binding. */
  readonly executableBinding: string;
  readonly interpreter: string;
  assertCurrent(): void;
  execute(input: {
    snapshot: { root: string; files: ReadonlyArray<{ relative: string; fd: number }> };
    executableBinding: string; interpreterArgs: readonly string[]; script: string; args: readonly string[]; env: Readonly<Record<string, string>>;
    stdin: Buffer; asynchronous: boolean; limits: typeof HOOK_RESOURCE_LIMITS; timeoutSeconds: number;
    filesystem: 'snapshot-read-only'; network: 'denied'; processTree: 'bounded';
  }, signal: AbortSignal, output: (stream: 'stdout' | 'stderr', bytes: Buffer) => void): Promise<{ exitCode: number; terminated: boolean }>;
}
export function hookTimeout(hook: HookAssetPayload): number {
  const value = hook.timeoutSeconds ?? HOOK_RESOURCE_LIMITS.defaultTimeoutSeconds;
  if (!Number.isInteger(value) || value < 1 || value > HOOK_RESOURCE_LIMITS.maxTimeoutSeconds) throw new Error('Hook timeout is outside the reviewed limit.');
  return value;
}
export function hookEnvironment(names: readonly string[], values: Readonly<Record<string, string>>): Readonly<Record<string, string>> {
  const result: Record<string, string> = {};
  if (names.length > 32 || new Set(names).size !== names.length) throw new Error('Hook environment is invalid.');
  for (const name of names) {
    if (!/^[A-Z_][A-Z0-9_]{0,63}$/.test(name) || /CLUBHOUSE|ANNEX|TOKEN|SECRET|PASSWORD|AUTH|COOKIE|KEY|HOME|PATH|NODE|PYTHON|RUBY|BASH|SHELL|LD_|DYLD_/i.test(name)) {
      throw new Error('Hook environment contains an internal or execution-controlling name.');
    }
    if (!Object.prototype.hasOwnProperty.call(values, name) || values[name].length > 4096) throw new Error('Hook environment binding is unavailable.');
    result[name] = values[name];
  }
  return Object.freeze(result);
}
export function hookScript(hook: HookAssetPayload): { script: string; args: string[] } {
  if (!hook.command || !/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(hook.command) || !hook.args?.length
    || hook.cwdPolicy === 'worktree' || hook.outputContract === 'source-specific'
    || Object.keys(hook.unsupportedFields ?? {}).length > 0) throw new Error('Hook command requires an unsupported execution contract.');
  const script = confinedMember(hook.args[0]);
  if (script.startsWith('-')) throw new Error('Hook script cannot be an interpreter option.');
  if (!hook.files.some(file => file.path === script)) throw new Error('Hook script is outside the immutable inventory.');
  const args = hook.args.slice(1);
  if (args.length > 64 || args.some(arg => arg.length > 4096 || /[~\\$`\r\n]/.test(arg) || arg.startsWith('/') || /^[A-Za-z]:/.test(arg))) {
    throw new Error('Hook arguments require unsupported expansion or external inputs.');
  }
  return { script, args };
}
export class PluginHookRunner {
  constructor(private readonly staging: Pick<PluginHookStaging, 'verify' | 'withVerifiedSnapshot'>, private readonly backend: ConfinedHookBackend | null) {}
  async dispatch(input: {
    digest: ExecutionPlanDigest; stage: HookStageReceipt; hook: HookAssetPayload; env: Readonly<Record<string, string>>;
    runnerBinding: string; matcher: NonNullable<HookAssetPayload['matcher']>;
    event: { event: string; toolName?: string }; signal: AbortSignal;
    current(): void; outcome(value: HookInvocationOutcome): void;
  }): Promise<PluginHookDecision> {
    const backend = this.backend;
    if (!backend || backend.generation !== HOOK_RUNNER_GENERATION || backend.executableBinding !== input.runnerBinding || backend.interpreter !== input.hook.command) throw new Error('Hook confinement backend is unsupported or changed.');
    const timeoutSeconds = hookTimeout(input.hook), command = hookScript(input.hook);
    const env = hookEnvironment(input.hook.envVars ?? [], input.env);
    // Projected input is a closed contract. Callback URLs/tokens, native payloads and arbitrary env never pass through.
    if (input.event.event !== input.hook.event || input.event.toolName && !/^[A-Za-z0-9_.:-]{1,128}$/.test(input.event.toolName)) throw new Error('Hook input is invalid.');
    const stdin = Buffer.from(JSON.stringify({ version: 1, event: input.event.event, ...(input.event.toolName && { toolName: input.event.toolName }) }), 'utf8');
    if (stdin.length > HOOK_RESOURCE_LIMITS.stdinBytes || input.stage.executionPlanDigest.sha256 !== input.digest.sha256) throw new Error('Hook execution plan changed.');
    input.current(); backend.assertCurrent(); this.staging.verify(input.stage);
    const matcher = input.matcher;
    const matches = matcher.language === 'all' || !!input.event.toolName && (matcher.language === 'exact'
      ? input.event.toolName === matcher.pattern : !!matcher.pattern && new RegExp(matcher.pattern).test(input.event.toolName));
    if (!matches) { input.outcome('not_matched'); return 'observe'; }
    if (input.signal.aborted) { input.outcome('cancelled'); return 'cancelled'; }
    const controller = new AbortController();
    let timedOut = false, exceeded = false, witnessFailed = false, stdoutSize = 0, stderrSize = 0;
    const stdout: Buffer[] = [];
    const cancel = () => { controller.abort(); input.outcome('cancellation_pending'); };
    input.signal.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(() => { timedOut = true; cancel(); }, timeoutSeconds * 1000);
    const witnessTimer = setInterval(() => {
      try { input.current(); backend.assertCurrent(); this.staging.verify(input.stage); }
      catch { // telemetry-exempt: changed native/policy/catalog/staging witnesses cancel without exposing diagnostics
        witnessFailed = true; cancel();
      }
    }, HOOK_RESOURCE_LIMITS.witnessIntervalMs);
    input.outcome('running');
    try {
      // The backend must enforce the same caps natively, including descendants. JS caps protect review/log channels too.
      const result = await this.staging.withVerifiedSnapshot(input.stage, snapshot => {
        input.current(); backend.assertCurrent();
        return backend.execute({ snapshot, executableBinding: backend.executableBinding, ...command, env, stdin,
          interpreterArgs: ['--', command.script, ...command.args], asynchronous: input.hook.async === true, limits: HOOK_RESOURCE_LIMITS, timeoutSeconds, filesystem: 'snapshot-read-only', network: 'denied', processTree: 'bounded' },
        controller.signal, (stream, bytes) => {
          if (stream === 'stdout') stdoutSize += bytes.length; else stderrSize += bytes.length;
          if (stdoutSize > HOOK_RESOURCE_LIMITS.stdoutBytes || stderrSize > HOOK_RESOURCE_LIMITS.stderrBytes) { exceeded = true; cancel(); return; }
          if (stream === 'stdout') stdout.push(Buffer.from(bytes));
          // stderr and raw stdout are never logged, returned in a DTO, or sent to Annex.
        });
      });
      if (!result.terminated) { cancel(); input.outcome('cancellation_pending'); return 'failed'; }
      if (timedOut) { input.outcome('timed_out'); return 'timed_out'; }
      if (input.signal.aborted || witnessFailed) { input.outcome('cancelled'); return 'cancelled'; }
      input.current(); backend.assertCurrent(); this.staging.verify(input.stage);
      if (exceeded || result.exitCode !== 0) { input.outcome('failed'); return 'failed'; }
      // Closed grammar rejects duplicate keys, rewrite/continuation actions and hidden extra fields.
      const parsed = /^\s*\{\s*(?:"decision"\s*:\s*"(allow|deny)"\s*)?\}\s*$/.exec(Buffer.concat(stdout).toString('utf8'));
      if (!parsed) { input.outcome('malformed'); return 'malformed'; }
      if (parsed[1] === 'deny') { input.outcome('denied'); return 'deny'; }
      input.outcome('observed'); return 'observe';
    } catch { // telemetry-exempt: private backend errors are reduced to bounded execution evidence
      input.outcome(controller.signal.aborted ? 'cancellation_pending' : 'failed'); return 'failed';
    } finally { clearTimeout(timer); clearInterval(witnessTimer); input.signal.removeEventListener('abort', cancel); }
  }
}
