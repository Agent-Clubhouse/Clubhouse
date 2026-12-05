/**
 * #4697: an npm-installed `copilot` is a Node shim that runs the real server as
 * its own child. Ending a model probe must stop that grandchild too, on every
 * path: result, cancel and timeout. Real processes from inert fixtures; the SDK
 * is faked, so there is no real Copilot and no network.
 */
import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({ list: (): Promise<unknown[]> => Promise.resolve([]) }));
vi.mock('./sdk-loader', () => ({
  loadCopilotSdk: async () => ({
    RuntimeConnection: { forTcp: () => ({}) },
    CopilotClient: class {
      start = async () => {};
      listModels = () => fake.list();
      forceStop = async () => {};
    },
  }),
}));

import { listCopilotSdkModels } from './driver';

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

let dir: string;
let pidFile: string;
let binary: string;
const owned: number[] = [];
const siblings: ChildProcess[] = [];

/**
 * Like npm's loader: the shim starts the server with inherited stdio and has no
 * SIGTERM handler, so a signal to the shim alone ends only the shim.
 */
function writeShim(): void {
  const server = path.join(dir, 'server.js');
  fs.writeFileSync(server, [
    `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
    `process.stdout.write('listening on port 1234\\n');`,
    'setInterval(() => {}, 1000);',
  ].join('\n'));
  const shim = path.join(dir, 'shim.js');
  fs.writeFileSync(shim, [
    `const child = require('child_process').spawn(process.execPath, [${JSON.stringify(server)}], { stdio: 'inherit' });`,
    "child.on('exit', (code) => process.exit(code ?? 1));",
  ].join('\n'));
  binary = path.join(dir, 'copilot');
  fs.writeFileSync(binary, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(shim)} "$@"\n`, { mode: 0o755 });
}

async function serverPid(): Promise<number> {
  await expect.poll(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').length > 0, { timeout: 10_000 }).toBe(true);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  owned.push(pid);
  return pid;
}

async function expectGone(pid: number): Promise<void> {
  await expect.poll(() => alive(pid), { timeout: 10_000 }).toBe(false);
}

const env = () => ({ ...process.env }) as Record<string, string>;

describe.skipIf(process.platform === 'win32')('Copilot model probe stops the server a shim started (#4697)', { timeout: 30_000 }, () => {
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'copilot-shim-tree-'));
    pidFile = path.join(dir, 'server.pid');
    writeShim();
    fake.list = () => Promise.resolve([]);
  });

  afterEach(async () => {
    // Only the fixture processes this file started, by their own PIDs.
    for (const pid of owned.splice(0)) if (alive(pid)) process.kill(pid, 'SIGKILL');
    for (const child of siblings.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('after a normal result', async () => {
    await expect(listCopilotSdkModels(binary, env(), { cwd: dir, timeoutMs: 10_000 })).resolves.toEqual([]);
    await expectGone(await serverPid());
  });

  it('after cancel', async () => {
    fake.list = () => new Promise(() => {});
    const abort = new AbortController();
    const listing = listCopilotSdkModels(binary, env(), { cwd: dir, timeoutMs: 20_000, signal: abort.signal });
    const pid = await serverPid();
    abort.abort();
    await expect(listing).rejects.toThrow();
    await expectGone(pid);
  });

  it('after a timeout', async () => {
    fake.list = () => new Promise(() => {});
    const listing = listCopilotSdkModels(binary, env(), { cwd: dir, timeoutMs: 1_500 });
    const pid = await serverPid();
    await expect(listing).rejects.toThrow(/Listing models/);
    await expectGone(pid);
  });

  it('leaves an unrelated process group running', async () => {
    const sibling = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    siblings.push(sibling);
    const siblingPid = sibling.pid!;
    await expect(listCopilotSdkModels(binary, env(), { cwd: dir, timeoutMs: 10_000 })).resolves.toEqual([]);
    await expectGone(await serverPid());
    expect(alive(siblingPid)).toBe(true);
    expect(() => process.kill(-siblingPid, 0)).not.toThrow();
  });
});
