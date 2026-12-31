/** Which agents shared a folder, and when. Real folders: a link has to count as the folder it leads to. */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../orchestrators', () => ({ getProvider: () => undefined }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

import { agentRegistry, type AgentRegistration } from './agent-registry';

let root: string;
let now: number;
const run = (id: string, folder: string, extra: Partial<AgentRegistration> = {}): AgentRegistration => {
  const registration: AgentRegistration = { projectPath: root, cwd: path.join(root, folder), orchestrator: 'codex-cli', runtime: 'pty', ...extra };
  agentRegistry.register(id, registration);
  return registration;
};

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-folders-'));
  for (const name of ['one', 'two']) fs.mkdirSync(path.join(root, name));
  fs.symlinkSync(path.join(root, 'one'), path.join(root, 'link'), 'junction');
  now = 1_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
});
afterEach(() => {
  for (const id of agentRegistry.getAllRegistrations().keys()) agentRegistry.untrack(id);
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

it('knows a folder through a link, and tells other folders and providers apart', async () => {
  const one = run('a', 'one');
  run('b', 'two');
  run('c', 'one', { orchestrator: 'copilot-cli' });
  expect(await agentRegistry.sharedFolderSince(one, now)).toBe(false);
  const linked = run('d', 'link');
  expect(await agentRegistry.sharedFolderSince(one, now)).toBe(true);
  expect(await agentRegistry.sharedFolderSince(linked, now)).toBe(true);
});

it('takes a folder it can\'t read as shared, but only next to another agent', async () => {
  const gone = run('a', 'gone');
  expect(await agentRegistry.sharedFolderSince(gone, now)).toBe(false);
  run('b', 'two');
  expect(await agentRegistry.sharedFolderSince(gone, now)).toBe(true);
});

it('remembers one that has ended, for messages sent before its end', async () => {
  const one = run('a', 'one');
  run('b', 'one');
  now = 2_000;
  agentRegistry.untrack('b');
  fs.rmSync(path.join(root, 'link'));
  agentRegistry.untrack('a');
  expect(await agentRegistry.sharedFolderSince(one, 2_000)).toBe(true);
  expect(await agentRegistry.sharedFolderSince(one, 2_001)).toBe(false);
});

it('ends the earlier run of an agent that is registered again, and does not count it against itself', async () => {
  const one = run('a', 'one');
  run('b', 'one');
  now = 2_000;
  run('b', 'two');
  expect(await agentRegistry.sharedFolderSince(one, 2_000)).toBe(true);
  expect(await agentRegistry.sharedFolderSince(one, 2_001)).toBe(false);
  const again = run('a', 'one');
  expect(await agentRegistry.sharedFolderSince(again, 0)).toBe(false);
});

it('can\'t vouch for a registration it never saw', async () => {
  expect(await agentRegistry.sharedFolderSince({ projectPath: root, orchestrator: 'codex-cli', runtime: 'pty' }, now)).toBe(true);
});
