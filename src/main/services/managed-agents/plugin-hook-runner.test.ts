import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PluginHookStaging } from './plugin-hook-staging';
import { PluginHookRunner, hookEnvironment, hookScript, hookTimeout, HOOK_RESOURCE_LIMITS, type ConfinedHookBackend } from './plugin-hook-runner';
import { PluginHookGovernance } from './plugin-hook-governance';
import { PluginHookExecution } from './plugin-hook-execution';
import { HOOK_RUNNER_GENERATION } from '../../orchestrators/managed-hook-contract';
import { hookInput, TEST_HOOK_EVIDENCE } from './__fixtures__/plugin-hooks';
import type { HookInvocationOutcome } from '../../../shared/managed-hook-types';

it.runIf(process.platform === 'win32')('refuses production Windows staging before filesystem access', () => {
  expect(() => new PluginHookStaging('not-a-host-anchor')).toThrow('unsupported on this platform');
});

describe.runIf(process.platform !== 'win32')('POSIX private immutable staging', () => {
  let root: string;
  let staging: PluginHookStaging;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'managed-hook-test-')); fs.chmodSync(root, 0o700);
    staging = new PluginHookStaging(root);
  });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });
  it('shares the same digest object and stages all supporting data with read-only handles', () => {
    const input = hookInput(), receipt = staging.stage(input.digest, input.inventory, input.current);
    expect(receipt.executionPlanDigest).toBe(input.digest);
    staging.withVerifiedSnapshot(receipt, snapshot => {
      expect(snapshot.files.map(file => file.relative)).toEqual(['guard.js', 'support/config.json']);
      expect(() => fs.writeSync(snapshot.files[0].fd, Buffer.from('changed'), 0, 7, 0)).toThrow();
    });
    expect(staging.retire(receipt)).toEqual({ cleanup: 'retained', reason: 'atomic_owned_unlink_unavailable' });
    expect(() => staging.verify(receipt)).toThrow('retired');
  });
  it.each(['../escape', '/absolute', 'C:/drive', '\\server\\share', 'a/../b', 'a//b', 'a/./b', 'a:stream', 'CON', '~/.secret'])('refuses unsafe path %s', member => {
    const input = hookInput();
    expect(() => staging.stage(input.digest, [{ path: member, content: 'data', encoding: 'utf8' }], input.current)).toThrow();
  });
  it('refuses symlinks, hard links, altered supporting bytes and unowned extra files', () => {
    const input = hookInput();
    for (const attack of ['link', 'hardlink', 'support', 'extra']) {
      const receipt = staging.stage(input.digest, input.inventory, input.current);
      const staged = path.join(root, receipt.id), guard = path.join(staged, 'guard.js');
      if (attack === 'link') { fs.unlinkSync(guard); fs.symlinkSync(path.join(root, 'human.js'), guard); }
      if (attack === 'hardlink') fs.linkSync(guard, path.join(staged, 'extra.js'));
      if (attack === 'support') { const config = path.join(staged, 'support/config.json'); fs.chmodSync(config, 0o600); fs.writeFileSync(config, '{"deny":true}'); }
      if (attack === 'extra') fs.writeFileSync(path.join(staged, 'human.txt'), 'human');
      expect(() => staging.verify(receipt)).toThrow();
      staging.retire(receipt);
      if (attack === 'extra') expect(fs.readFileSync(path.join(staged, 'human.txt'), 'utf8')).toBe('human');
    }
  });
  it('refuses replaced anchors and checks witnesses around immutable staging', () => {
    const input = hookInput(); let calls = 0;
    expect(() => staging.stage(input.digest, input.inventory, () => { if (++calls > 2) throw new Error('changed-witness'); })).toThrow('staged safely');
    fs.chmodSync(root, 0o755);
    expect(() => staging.stage(input.digest, input.inventory, input.current)).toThrow('anchor changed');
  });
  it('keeps staged script/support bytes immutable across source pull/checkout edits', () => {
    const input = hookInput(), receipt = staging.stage(input.digest, input.inventory, input.current);
    input.inventory = input.inventory.map(file => ({ ...file, content: 'new repository checkout bytes' }));
    staging.verify(receipt);
    staging.withVerifiedSnapshot(receipt, snapshot => {
      const support = snapshot.files.find(file => file.relative === 'support/config.json')!;
      const bytes = Buffer.alloc(14); fs.readSync(support.fd, bytes, 0, bytes.length, 0);
      expect(bytes.toString('utf8')).toContain('"deny":false');
    });
    staging.retire(receipt);
  });
  it('preserves mandatory checks across registration, disable, resume and in-flight revocation', async () => {
    const backend: ConfinedHookBackend = { generation: HOOK_RUNNER_GENERATION, interpreter: 'node', executableBinding: hookInput().binding.runner,
      assertCurrent: () => {}, async execute(_input, _signal, output) { output('stdout', Buffer.from('{"decision":"allow"}')); return { exitCode: 0, terminated: true }; } };
    const input = hookInput(), ledger = new PluginHookGovernance(TEST_HOOK_EVIDENCE), proposal = ledger.propose(input, 'human');
    ledger.review(input, 'human', proposal.reviewId!, input.digest.sha256); ledger.approve(input, 'human', proposal.reviewId!, input.digest.sha256);
    const execution = new PluginHookExecution(ledger, staging, new PluginHookRunner(staging, backend));
    execution.register(input);
    let checks = 0, accounted = 0;
    const mandatory = async () => { checks++; return 'allow' as const; }, account = async () => { accounted++; };
    expect(await execution.dispatch(input, { event: input.hook.event }, {}, mandatory, account)).toBe('allow');
    execution.retire(input);
    expect(await execution.dispatch(input, { event: input.hook.event }, {}, mandatory, account)).toBe('deny');
    expect(checks).toBe(2); expect(accounted).toBe(2);
    expect(() => execution.register(input)).toThrow('no current admission');
    expect(new PluginHookGovernance(TEST_HOOK_EVIDENCE).status(input).state).toBe('unapproved');
  });
});

describe('platform-independent confined runner contracts', () => {
  let backend: ConfinedHookBackend;
  let seen: Parameters<ConfinedHookBackend['execute']>[0] | undefined;
  let stdout: string;
  let stderr: string;
  beforeEach(() => {
    seen = undefined; stdout = '{"decision":"allow"}'; stderr = '';
    backend = { generation: HOOK_RUNNER_GENERATION, interpreter: 'node', executableBinding: hookInput().binding.runner, assertCurrent: () => {},
      async execute(input, _signal, output) { seen = input; output('stdout', Buffer.from(stdout)); output('stderr', Buffer.from(stderr)); return { exitCode: 0, terminated: true }; } };
  });
  afterEach(() => { vi.useRealTimers(); });
  async function run(overrides: Partial<Parameters<PluginHookRunner['dispatch']>[0]> = {}) {
    const input = hookInput(), stage = { id: 'verified-fixture', executionPlanDigest: input.digest }, outcomes: HookInvocationOutcome[] = [];
    // The injected native snapshot contract has no filesystem or platform effects.
    const snapshots: Pick<PluginHookStaging, 'verify' | 'withVerifiedSnapshot'> = {
      verify(candidate) { if (candidate !== stage) throw new Error('Unexpected snapshot receipt.'); },
      withVerifiedSnapshot(candidate, use) { this.verify(candidate); return use({ root: 'verified-fixture', files: [] }); },
    };
    const result = await new PluginHookRunner(snapshots, backend).dispatch({ digest: input.digest, stage, hook: input.hook,
      runnerBinding: input.binding.runner, matcher: { language: 'all' }, env: {}, event: { event: input.hook.event, toolName: 'Bash' },
      signal: new AbortController().signal, current: input.current, outcome: value => outcomes.push(value), ...overrides });
    return { result, outcomes };
  }
  it('runs only the exact pinned backend with closed stdin, scrubbed env and native caps', async () => {
    expect((await run()).result).toBe('observe');
    expect(seen).toMatchObject({ executableBinding: hookInput().binding.runner, env: {}, network: 'denied', filesystem: 'snapshot-read-only', processTree: 'bounded',
      timeoutSeconds: 30, limits: HOOK_RESOURCE_LIMITS });
    const stdin = seen!.stdin.toString('utf8');
    expect(JSON.parse(stdin)).toEqual({ version: 1, event: 'permission.request', toolName: 'Bash' });
    expect(stdin).not.toMatch(/token|callback|CLUBHOUSE|ANNEX/);
    await expect(run({ runnerBinding: 'different-version' })).rejects.toThrow('changed');
  });
  it('filters exact tool identity without widening or claiming an invocation', async () => {
    stdout = '{"decision":"deny"}';
    const skipped = await run({ matcher: { language: 'exact', dialect: 'clubhouse', pattern: 'Read' } });
    expect(skipped.result).toBe('observe'); expect(skipped.outcomes).toEqual(['not_matched']); expect(seen).toBeUndefined();
    expect((await run({ matcher: { language: 'exact', dialect: 'clubhouse', pattern: 'Bash' } })).result).toBe('deny');
  });
  it.each(['deny', 'rewrite', 'continue', 'malformed', 'exception'])('keeps untrusted %s output restrictive', async value => {
    stdout = value === 'malformed' ? 'not json' : value === 'exception' ? '{"decision":"allow","private":"secret"}' : JSON.stringify({ decision: value });
    const result = await run();
    expect(['deny', 'malformed']).toContain(result.result);
    expect(JSON.stringify(result)).not.toContain('secret');
  });
  it('refuses duplicate decision keys and short-circuit attempts as malformed', async () => {
    stdout = '{"decision":"deny","decision":"allow"}';
    expect((await run()).result).toBe('malformed');
    stdout = '{"decision":"allow","continue":true}';
    expect((await run()).result).toBe('malformed');
  });
  it('bounds output/stderr and never returns raw content or native exceptions', async () => {
    stderr = 'private-output'.repeat(10000);
    const result = await run(); expect(result.result).toBe('failed'); expect(JSON.stringify(result)).not.toContain('private-output');
    backend.execute = async () => { throw new Error('/Users/private/auth-token'); };
    expect((await run()).result).toBe('failed');
  });
  it('defaults to 30 seconds, enforces a 60-second hard cap and cancels descendants through the verified backend', async () => {
    vi.useFakeTimers();
    expect(hookTimeout(hookInput().hook)).toBe(30);
    expect(hookTimeout({ ...hookInput().hook, timeoutSeconds: 60 })).toBe(60);
    expect(() => hookTimeout({ ...hookInput().hook, timeoutSeconds: 61 })).toThrow('reviewed limit');
    backend.execute = async (_input, signal) => new Promise(resolve => signal.addEventListener('abort', () => resolve({ exitCode: -1, terminated: true }), { once: true }));
    const pending = run(); await vi.advanceTimersByTimeAsync(30001);
    expect((await pending).result).toBe('timed_out');
  });
  it('cancels in-flight work when native/policy/catalog evidence changes between callbacks', async () => {
    vi.useFakeTimers(); let live = true;
    backend.execute = async (_input, signal) => new Promise(resolve => signal.addEventListener('abort', () => resolve({ exitCode: -1, terminated: true }), { once: true }));
    const pending = run({ current: () => { if (!live) throw new Error('checkout introduced ambient hook input'); } });
    live = false; await vi.advanceTimersByTimeAsync(HOOK_RESOURCE_LIMITS.witnessIntervalMs + 1);
    expect((await pending).result).toBe('cancelled');
  });
  it('refuses home/external/shell scripts, worktree cwd and environment injection', () => {
    const hook = hookInput().hook;
    for (const command of ['/bin/sh', '~/node', 'node guard.js', '$(curl)', 'node;evil']) expect(() => hookScript({ ...hook, command })).toThrow();
    expect(() => hookScript({ ...hook, args: ['../external.js'] })).toThrow();
    expect(() => hookScript({ ...hook, args: ['--eval'], files: [{ path: '--eval', content: 'untrusted' }] })).toThrow('interpreter option');
    expect(() => hookScript({ ...hook, cwdPolicy: 'worktree' })).toThrow();
    for (const name of ['CLUBHOUSE_API_TOKEN', 'ANNEX_AUTH', 'PATH', 'NODE_OPTIONS', 'LD_PRELOAD', 'HOME']) expect(() => hookEnvironment([name], { [name]: 'value' })).toThrow();
    expect(hookEnvironment(['LANGUAGE'], { LANGUAGE: 'en', CLUBHOUSE_CALLBACK_TOKEN: 'private' })).toEqual({ LANGUAGE: 'en' });
  });

});
