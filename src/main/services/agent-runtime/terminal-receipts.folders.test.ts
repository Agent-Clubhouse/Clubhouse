/**
 * Whose session a record in a folder is, once the folder's path leads somewhere else. Real folders, links and
 * session files, read by the real providers and registry. Only the terminal process is made up.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const pty = vi.hoisted(() => ({ processIdentity: vi.fn() }));
const providers = vi.hoisted(() => new Map<string, unknown>());
const shell = vi.hoisted(() => ({ env: {} as Record<string, string> }));
vi.mock('../pty-manager', () => pty);
vi.mock('../../orchestrators', () => ({ getProvider: (id: string) => providers.get(id), isSessionCapable: () => true }));
vi.mock('../../util/shell', async (importActual) => ({ ...await importActual<typeof import('../../util/shell')>(), getShellEnvironment: () => shell.env }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));

import { CodexCliProvider } from '../../orchestrators/codex-cli-provider';
import { CopilotCliProvider } from '../../orchestrators/copilot-cli-provider';
import { agentRegistry, type AgentRegistration } from '../agent-registry';
import { followTerminalMessage, type TerminalReceipt } from './terminal-receipts';

const TEXT = 'Clubhouse artifact comment\nPlease fix the title';
let root: string;
let following: TerminalReceipt | undefined;
const report = vi.fn<(receipt: string) => void>();
const at = (name: string) => path.join(root, name);

/** Writes the session of an agent that took the comment in that folder. */
const took: Record<string, (cwd: string) => string> = {
  'codex-cli': (cwd) => {
    const dir = at('home/sessions/2026/12/31');
    fs.mkdirSync(dir, { recursive: true });
    const timestamp = new Date().toISOString();
    const file = path.join(dir, 'rollout-2026-12-31T10-00-00-01a2c9b1-c397-7e23-86d0-000000000001.jsonl');
    fs.writeFileSync(file, [
      { type: 'session_meta', payload: { cwd, timestamp } },
      { type: 'event_msg', timestamp, payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: TEXT }] } } },
    ].map(record => `${JSON.stringify(record)}\n`).join(''));
    return file;
  },
  'copilot-cli': (cwd) => {
    const dir = at('home/session-state/d54807b6-d53a-4f8f-9adf-000000000001');
    fs.mkdirSync(dir, { recursive: true });
    const timestamp = new Date().toISOString();
    fs.writeFileSync(path.join(dir, 'workspace.yaml'), `cwd: ${JSON.stringify(cwd)}\ncreated_at: ${timestamp}\n`);
    const file = path.join(dir, 'events.jsonl');
    fs.writeFileSync(file, `${JSON.stringify({ type: 'user.message', timestamp, data: { content: TEXT, turnId: '0' } })}\n`);
    return file;
  },
};
const linkTo = (folder: string) => {
  fs.rmSync(at('link'), { force: true, recursive: true });
  fs.symlinkSync(at(folder), at('link'), 'junction');
};

describe.each(['codex-cli', 'copilot-cli'])('%s', (orchestrator) => {
  let since: number;
  const run = (id: string, folder: string): AgentRegistration => {
    const registration: AgentRegistration = { projectPath: root, cwd: at(folder), orchestrator, runtime: 'pty' };
    agentRegistry.register(id, registration);
    return registration;
  };
  /** An agent in that folder, once the registry knows which folder that is. Another works elsewhere. */
  const start = async (folder: string) => {
    run('elsewhere', 'other');
    expect(await agentRegistry.sharedFolderSince(run('followed', folder), since)).toBe(false);
  };
  const follow = () => { following = followTerminalMessage('followed', TEXT, report, { since }); };

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'receipt-folders-')));
    for (const name of ['home', 'one', 'two', 'other']) fs.mkdirSync(at(name));
    linkTo('one');
    shell.env = { CODEX_HOME: at('home'), COPILOT_HOME: at('home') };
    providers.set('codex-cli', new CodexCliProvider());
    providers.set('copilot-cli', new CopilotCliProvider());
    pty.processIdentity.mockReturnValue('process-1');
    report.mockClear();
    since = Date.now();
  });
  afterEach(() => {
    following?.cancel();
    for (const id of agentRegistry.getAllRegistrations().keys()) agentRegistry.untrack(id);
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.each(['link', 'one'])('confirms the only agent of a linked folder when its record names "%s"', async (recorded) => {
    await start('link');
    took[orchestrator](at(recorded));
    follow();
    await vi.waitFor(() => expect(report.mock.calls).toEqual([['confirmed']]));
  });

  it('confirms when the session file mtime trails since by a coarse filesystem clock tick', async () => {
    await start('one');
    const file = took[orchestrator](at('one'));
    const laggedSec = (since - 50) / 1000;
    fs.utimesSync(file, laggedSec, laggedSec);
    follow();
    await vi.waitFor(() => expect(report.mock.calls).toEqual([['confirmed']]));
  });

  it('does not take the word of one in a new folder at the same path', async () => {
    await start('one');
    fs.renameSync(at('one'), at('moved'));
    fs.mkdirSync(at('one'));
    run('later', 'one');
    took[orchestrator](at('one'));
    follow();
    await vi.waitFor(() => expect(report.mock.calls).toEqual([['unconfirmed']]));
  });

  it('does not take the word of one opened through the same link once it leads elsewhere', async () => {
    await start('link');
    linkTo('two');
    run('later', 'link');
    took[orchestrator](at('link'));
    follow();
    await vi.waitFor(() => expect(report.mock.calls).toEqual([['unconfirmed']]));
  });

  it('does not look in the folder its link leads to later', async () => {
    const lookup = vi.spyOn(providers.get(orchestrator) as CodexCliProvider, 'sessionFilesSince');
    await start('link');
    linkTo('two');
    run('later', 'two');
    took[orchestrator](at('two'));
    follow();
    await vi.waitFor(() => expect(lookup).toHaveBeenCalled());
    expect(await lookup.mock.results[0].value).toEqual([]);
    expect(report).not.toHaveBeenCalled();
  });
});
