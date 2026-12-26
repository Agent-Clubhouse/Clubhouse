import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import * as launch from '../../util/process-launch';
import { getShellEnvironment } from '../../util/shell';
import { parseAgyModels, probeAgyModels } from './models';

type Completion = (error: Error | null, stdout: unknown) => void;
const execFile = vi.hoisted(() => vi.fn<(
  binary: string, args: string[], options: import('node:child_process').ExecFileOptions, done: Completion,
) => void>());
vi.mock('child_process', () => ({ execFile }));
vi.mock('../../util/shell', () => ({ getShellEnvironment: vi.fn() }));

const listing = (count: number) => Array.from({ length: count }, (_, i) => `m${i}  Model ${i}`).join('\n');

describe('parseAgyModels', () => {
  it('keeps first labels and CLI order across padded columns, tabs and mixed line endings', () => {
    const stdout = 'Available models:\r\n  Z-2  First (High)  \r\norg/a_b.1\tAlpha\tBeta\nZ-2   Renamed\n7  Seven\n';
    expect(parseAgyModels(stdout)).toStrictEqual([
      { id: 'Z-2', label: 'First (High)' },
      { id: 'org/a_b.1', label: 'Alpha  Beta' },
      { id: '7', label: 'Seven' },
    ]);
  });

  it('requires two spaces, a nonempty label and an alphanumeric slug start', () => {
    expect(parseAgyModels('')).toBeNull();
    expect(parseAgyModels([
      '...', 'Warning: update', 'one column', 'blank   ', '--flag  Bad', '.abc  Bad', '/abc  Bad',
      '_abc  Bad', 'a:b  Bad', 'a@b  Bad', 'a b  Bad', 'é  Bad',
    ].join('\n'))).toBeNull();
  });

  it('accepts exactly 200 slug characters and skips longer slugs', () => {
    const id = 'x'.repeat(200);
    expect(parseAgyModels(`${id}  At limit\n${id}y  Too long`)).toStrictEqual([{ id, label: 'At limit' }]);
  });

  it('counts distinct valid slugs, refusing the whole list at 501', () => {
    const full = parseAgyModels(`${listing(500)}\nm499  Duplicate\n-invalid  Not counted`);
    expect(full).toHaveLength(500);
    expect(full[499]).toStrictEqual({ id: 'm499', label: 'Model 499' });
    expect(() => parseAgyModels(listing(501))).toThrow('agy models listed more than 500 models');
  });
});

describe('probeAgyModels', () => {
  // Deliver output after the Promise executor returns, as a real child would.
  function probe() {
    vi.mocked(getShellEnvironment).mockReturnValue({ LOGIN: 'yes', PROFILE: 'default' });
    const ctx = {
      binary: process.execPath, cwd: path.resolve('probe folder'), timeoutMs: 4321,
      signal: new AbortController().signal, env: { PROFILE: 'selected', EXTRA: 'value' },
    };
    const result = probeAgyModels(ctx);
    const [binary, args, options, done] = execFile.mock.calls[0];
    return { ctx, result, binary, args, options, done };
  }

  it('launches only models with the merged environment, bounds and cancellation signal', async () => {
    const resolve = vi.spyOn(launch, 'resolveProcessLaunch');
    const { ctx, result, binary, args, options, done } = probe();
    const env = { LOGIN: 'yes', PROFILE: 'selected', EXTRA: 'value' };
    expect(resolve).toHaveBeenCalledExactlyOnceWith(ctx.binary, ['models'], env);
    const prepared = resolve.mock.results[0].value;
    expect(execFile).toHaveBeenCalledTimes(1);
    expect([binary, args]).toEqual([prepared.binary, prepared.args]);
    expect(options).toStrictEqual({
      cwd: ctx.cwd, env, shell: false, windowsVerbatimArguments: prepared.windowsVerbatimArguments,
      timeout: ctx.timeoutMs, maxBuffer: 256 * 1024, signal: ctx.signal, windowsHide: true,
    });
    expect(options.signal).toBe(ctx.signal);
    done(null, Buffer.from('m-1  Model One'));
    await expect(result).resolves.toStrictEqual([{ id: 'm-1', label: 'Model One' }]);
  });

  it('rejects with only the first line of an execution error even with usable stdout', async () => {
    const { done, result } = probe();
    done(new Error('refused\nprivate details'), 'a  A');
    await expect(result).rejects.toThrow(/^agy models failed: refused$/);
  });

  it('leaves fallback to the caller when the CLI lists no usable models', async () => {
    const { done, result } = probe();
    done(null, 'Available models:\n...');
    await expect(result).resolves.toBeNull();
  });

  it('rejects oversized output from the callback', async () => {
    const { done, result } = probe();
    done(null, listing(501));
    await expect(result).rejects.toThrow(/^agy models output refused: agy models listed more than 500 models$/);
  });

  it('reports an unreadable response when coercing stdout throws a non-Error', async () => {
    const { done, result } = probe();
    done(null, { toString() { throw 'unusable'; } });
    await expect(result).rejects.toThrow(/^agy models output refused: unreadable$/);
  });
});
