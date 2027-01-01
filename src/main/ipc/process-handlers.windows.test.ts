import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: vi.fn(() => ({ isDestroyed: () => false })) },
  ipcMain: { handle: vi.fn() },
  app: { getPath: () => os.tmpdir() },
}));
vi.mock('../util/shell', () => ({ getShellEnvironment: vi.fn() }));
vi.mock('../services/plugin-manifest-registry', () => ({ getAllowedCommands: vi.fn(), refreshManifest: vi.fn() }));

import { ipcMain } from 'electron';
import { getShellEnvironment } from '../util/shell';
import { getAllowedCommands } from '../services/plugin-manifest-registry';
import { registerProcessHandlers } from './process-handlers';
import { createMockHostEvent, installTestHostEntryUrl } from './__test-utils__/mock-host-event';
import { IPC } from '../../shared/ipc-channels';

describe.runIf(process.platform === 'win32')('plugin process argv on real Windows (#2239)', () => {
  let tmp: string;
  let handler: (...args: any[]) => any;
  beforeEach(async () => {
    installTestHostEntryUrl();
    tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'plugin argv '));
    vi.mocked(ipcMain.handle).mockImplementation((channel, callback) => {
      if (channel === IPC.PROCESS.EXEC) handler = callback;
    });
    registerProcessHandlers();
    vi.mocked(getShellEnvironment).mockReturnValue({ ...process.env, PATH: `${tmp};${path.dirname(process.execPath)}` });
  });
  afterEach(async () => {
    await fs.promises.rm(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it.each(['exe', 'npm'])('round-trips plugin args through an allowed %s', async (kind) => {
    const script = path.join(tmp, 'echo args.js');
    await fs.promises.writeFile(script, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));\n');
    const hostile = ['a&calc', '|', '^', '%PATH%', '!x!', '<in>out', 'say "hi"', '"&calc&"', 'C:\\data\\', 'with spaces', 'trailing '];
    const command = kind === 'exe' ? 'node' : 'tool.cmd';
    if (kind !== 'exe') {
      await fs.promises.writeFile(path.join(tmp, command), '@node "%~dp0\\echo args.js" %*\r\n');
    }
    vi.mocked(getAllowedCommands).mockReturnValue([command]);
    const result = await handler(createMockHostEvent(), {
      pluginId: 'argv-plugin', command, args: kind === 'exe' ? [script, ...hostile] : hostile,
      projectPath: tmp,
    });
    expect({ stderr: result.stderr, exitCode: result.exitCode }).toEqual({ stderr: '', exitCode: 0 });
    expect(JSON.parse(result.stdout)).toEqual(hostile);
  }, 20_000); // runs a real Node child on Windows, through cmd.exe and a .cmd shim in the npm case

  it.each(['cmd', 'bat'])('refuses a plugin %s even when allowed by its manifest', async (extension) => {
    const command = `tool.${extension}`;
    await fs.promises.writeFile(path.join(tmp, command), `@echo should never run\r\n`);
    vi.mocked(getAllowedCommands).mockReturnValue([command]);
    const result = await handler(createMockHostEvent(), {
      pluginId: 'argv-plugin', command, args: ['a&calc'], projectPath: tmp,
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('Plugins cannot run Windows batch files');
    expect(result.stdout).toBe('');
  });
});
