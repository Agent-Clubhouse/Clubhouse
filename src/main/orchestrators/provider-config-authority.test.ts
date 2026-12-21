import { spyOnAtomicFileWrites } from '../../../test/atomic-fs-mock';
/** Controlled native files only: no CLI, process, socket or approval answer. */
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
vi.mock('fs', async original => ({ ...await original<typeof import('fs')>(), promises: await import('fs/promises') }));
vi.mock('fs/promises', async original => { const actual = await original<typeof import('fs/promises')>(); return { ...actual, open: vi.fn(actual.open), readFile: vi.fn(actual.readFile), writeFile: vi.fn(actual.writeFile), rename: vi.fn(actual.rename) }; });
import { withRemoteManagementAuthority } from '../services/remote-management-authority';
import { writeTerminalHooksConfig } from './shared';
import { CopilotCliProvider } from './copilot-cli-provider';
import { readCopilotHooksConfig } from './copilot-hooks-config';
import { snapshotFile, restoreForAgent, _resetForTesting, stripClubhouseHooks, stripClubhouseHooksFromFile } from '../services/config-pipeline';
const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises');
let root: string;
beforeEach(async () => { _resetForTesting(); root = await actual.mkdtemp(path.join(os.tmpdir(), 'provider-config-authority-')); });
afterEach(async () => { await actual.rm(root, { recursive: true, force: true }); });
it.each(['shared-hooks', 'copilot-hooks', 'copilot-legacy-move', 'stop-hook-cleanup'] as const)('refuses %s after configuration reads revoke the call', async kind => {
  const copilot = kind.startsWith('copilot');
  const file = path.join(root, ...(copilot ? ['.github', 'hooks', 'hooks.json'] : ['settings.json']));
  const original = kind === 'copilot-legacy-move' ? '{"permissions":{"allow":["x"]}}'
    : kind === 'copilot-hooks' ? '{"version":1,"hooks":{}}'
      : kind === 'stop-hook-cleanup' ? '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"curl -s -X POST http://127.0.0.1:9999/hook/${CLUBHOUSE_AGENT_ID}"}]}]}}'
        : '{"custom":"keep"}';
  if (kind === 'stop-hook-cleanup') expect(stripClubhouseHooks(JSON.parse(original))).not.toEqual(JSON.parse(original));
  await actual.mkdir(path.dirname(file), { recursive: true }); await actual.writeFile(file, original);
  let live = true;
  vi.mocked(fs.readFile).mockImplementation(async (...args) => { const result = await actual.readFile(...args); if (String(args[0]) === file) live = false; return result; });
  const operation = kind === 'shared-hooks' ? () => writeTerminalHooksConfig(file, { Stop: [] }, () => false)
    : kind === 'copilot-hooks' ? () => new CopilotCliProvider().writeHooksConfig(root, 'http://127.0.0.1:9999/hook')
      : kind === 'stop-hook-cleanup' ? () => stripClubhouseHooksFromFile(file)
        : () => readCopilotHooksConfig(root);
  // Legacy cleanup may report a refused edit as false; neither outcome may mutate bytes.
  await withRemoteManagementAuthority(() => { if (!live) throw new Error('remote revoked'); }, async () => { await operation(); }).catch(() => undefined);
  expect(live).toBe(false);
  expect(await actual.readFile(file, 'utf8')).toBe(original);
  expect(fs.writeFile).not.toHaveBeenCalled(); expect(fs.rename).not.toHaveBeenCalled();
});
it('refuses legacy Copilot repair at its final native rename', async () => {
  const file = path.join(root, '.github', 'hooks', 'hooks.json');
  await actual.mkdir(path.dirname(file), { recursive: true }); await actual.writeFile(file, '{"version":1}');
  let live = true, staged = false;
  spyOnAtomicFileWrites(fs).mockImplementation(async () => { staged = true; live = false; });
  await expect(withRemoteManagementAuthority(() => { if (!live) throw new Error('remote revoked'); }, () => readCopilotHooksConfig(root))).rejects.toThrow('remote revoked');
  expect(staged).toBe(true); expect(fs.open).toHaveBeenCalledTimes(1); expect(fs.rename).not.toHaveBeenCalled();
  expect(await actual.readFile(file, 'utf8')).toBe('{"version":1}');
  expect(await actual.readdir(path.dirname(file))).toEqual(['hooks.json']);
});

it('restores an accepted config receipt after revocation while preserving user settings', async () => {
  const file = path.join(root, '.mcp.json');
  await actual.writeFile(file, JSON.stringify({ custom: 'original', mcpServers: { user: { command: 'user' } } }));
  let live = true;
  await withRemoteManagementAuthority(() => { if (!live) throw new Error('remote revoked'); }, async () => {
    await snapshotFile('a', file);
    await actual.writeFile(file, JSON.stringify({ custom: 'concurrent user edit', mcpServers: { user: { command: 'user' }, clubhouse: { command: 'node', args: ['clubhouse-mcp-bridge.js'] } } }));
    live = false;
    await restoreForAgent('a');
  });
  expect(JSON.parse(await actual.readFile(file, 'utf8'))).toEqual({ custom: 'concurrent user edit', mcpServers: { user: { command: 'user' } } });
});
