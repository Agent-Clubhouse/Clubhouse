/**
 * stopStructuredChild against real processes (#4412).
 */
import { spawn, type ChildProcess } from 'child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { stopStructuredChild } from './stop-structured-child';

const IGNORES_SIGTERM = "process.on('SIGTERM', () => {}); process.stdin.resume(); process.stdin.on('end', () => {}); process.stdout.write('ready'); setInterval(() => {}, 1000);";

let child: ChildProcess | undefined;

afterEach(() => {
  if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  child = undefined;
});

async function start(script: string): Promise<ChildProcess> {
  child = spawn(process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'pipe'] });
  await new Promise<void>((resolve) => child!.stdout!.once('data', () => resolve()));
  return child;
}

describe.skipIf(process.platform === 'win32')('stopStructuredChild', () => {
  it('forces a process that ignores SIGTERM and leaves no listener behind', async () => {
    const running = await start(IGNORES_SIGTERM);
    const before = [running.listenerCount('exit'), running.listenerCount('close')];

    await expect(stopStructuredChild(running)).resolves.toBe(true);

    expect(running.signalCode).toBe('SIGKILL');
    expect([running.listenerCount('exit'), running.listenerCount('close')]).toEqual(before);
  });

  it('leaves a process that exits on SIGTERM to do so', async () => {
    const running = await start("process.stdout.write('ready'); setInterval(() => {}, 1000);");

    await expect(stopStructuredChild(running, { endStdin: false })).resolves.toBe(true);

    expect(running.signalCode).toBe('SIGTERM');
  });
});
