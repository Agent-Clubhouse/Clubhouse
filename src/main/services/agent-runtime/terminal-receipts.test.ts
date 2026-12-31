import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const pty = vi.hoisted(() => ({ processIdentity: vi.fn((): string | undefined => 'process-1') }));
vi.mock('../pty-manager', () => pty);
const providers = vi.hoisted(() => new Map<string, unknown>());
vi.mock('../../orchestrators', () => ({
  getProvider: (id: string) => providers.get(id),
  isHookCapable: () => true,
  isSessionCapable: () => true,
}));

import { ClaudeCodeProvider } from '../../orchestrators/claude-code-provider';
import { CodexCliProvider } from '../../orchestrators/codex-cli-provider';
import { agentRegistry } from '../agent-registry';
import { publishFromHookEvent, resetAppEventBus } from '../app-event-bus';
import { forgetTakenPrompts, notePromptTaken } from '../hook-prompts';
import { clearHookSessionIds, noteHookSessionId } from '../hook-session-ids';
import { followTerminalMessage, TERMINAL_DOUBT_MS } from './terminal-receipts';

const AGENT = 'agent-1';
const TEXT = 'Clubhouse artifact comment\nPlease fix the title\n\n{"id":"one"}';
let dir: string;
let file: string;
let report: ReturnType<typeof vi.fn<(receipt: string) => void>>;
const receipts = () => report.mock.calls.map(([receipt]) => receipt);
const iso = (at = Date.now()) => new Date(at).toISOString();
const write = (record: unknown, to = file) => fs.appendFileSync(to, JSON.stringify(record) + '\n');
/** Timers are fake and file reads are real, so each step waits for the reads it started. */
const pass = async (ms: number) => {
  for (let left = ms; left > 0; left -= 1_000) {
    await vi.advanceTimersByTimeAsync(Math.min(1_000, left));
    for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve));
  }
};
const claudeUser = (content: unknown, extra: object = {}) => ({ type: 'user', timestamp: iso(), message: { role: 'user', content }, ...extra });
const claudeQueue = (operation: string, content: string) => ({ type: 'queue-operation', operation, content, timestamp: iso() });
const claudeAttached = (prompt: string) => ({ type: 'attachment', timestamp: iso(), attachment: { type: 'queued_command', prompt, commandMode: 'prompt' } });
const codexUser = (text: string, at = Date.now()) => ({ type: 'event_msg', timestamp: iso(at), payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text }] } } });
const register = (orchestrator: string, cwd = '/work/one', id = AGENT) =>
  agentRegistry.register(id, { projectPath: '/work', cwd, orchestrator, runtime: 'pty', nonce: 'run-1' });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'terminal-receipts-'));
  file = path.join(dir, 'session.jsonl');
  fs.writeFileSync(file, '');
  report = vi.fn();
  pty.processIdentity.mockReturnValue('process-1');
  resetAppEventBus();
  clearHookSessionIds();
  forgetTakenPrompts(AGENT);
  const claude = new ClaudeCodeProvider();
  vi.spyOn(claude, 'transcriptPath').mockImplementation(async (id) => id === 'session-1' ? file : null);
  providers.set('claude-code', claude);
  const codex = new CodexCliProvider();
  vi.spyOn(codex, 'sessionFilesSince').mockImplementation(async () => [file]);
  providers.set('codex-cli', codex);
  providers.set('copilot-cli', { id: 'copilot-cli', promptHookNamesTaken: true });
  providers.set('antigravity', { id: 'antigravity' });
});
afterEach(async () => {
  // Ends whatever a test still follows.
  pty.processIdentity.mockReturnValue(undefined);
  await pass(31_000);
  for (const id of [...agentRegistry.getAllRegistrations().keys()]) agentRegistry.untrack(id);
  vi.useRealTimers();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('Copilot: its prompt hook', () => {
  beforeEach(() => register('copilot-cli'));

  it('confirms only the prompt with exactly this text', async () => {
    followTerminalMessage(AGENT, TEXT, report);
    notePromptTaken(AGENT, 'something you typed at the same moment');
    notePromptTaken('agent-2', TEXT);
    notePromptTaken(AGENT, `${TEXT}\nand more`);
    await pass(1_000);
    expect(receipts()).toEqual([]);
    notePromptTaken(AGENT, TEXT.replace(/\n/g, '\r\n') + '  ');
    await pass(1_000);
    expect(receipts()).toEqual(['confirmed']);
  });

  it('is not confirmed by the same words from an earlier send', async () => {
    notePromptTaken(AGENT, TEXT, Date.now() - 1);
    followTerminalMessage(AGENT, TEXT, report);
    await pass(5_000);
    expect(receipts()).toEqual([]);
  });

  it('doubts after a while, and a late confirmation still counts', async () => {
    followTerminalMessage(AGENT, TEXT, report);
    await pass(TERMINAL_DOUBT_MS - 2_000);
    expect(receipts()).toEqual([]);
    await pass(10_000);
    expect(receipts()).toEqual(['unconfirmed']);
    notePromptTaken(AGENT, TEXT);
    await pass(1_000);
    expect(receipts()).toEqual(['unconfirmed', 'confirmed']);
  });

  it('keeps waiting while a turn runs that can still take it', async () => {
    publishFromHookEvent(AGENT, { kind: 'notification', rawName: 'userPromptSubmitted' });
    followTerminalMessage(AGENT, TEXT, report);
    await pass(TERMINAL_DOUBT_MS + 30_000);
    expect(receipts()).toEqual([]);
    publishFromHookEvent(AGENT, { kind: 'stop', rawName: 'agentStop' });
    await pass(10_000);
    expect(receipts()).toEqual(['unconfirmed']);
  });

  it('gives up when the process ends or is replaced', async () => {
    followTerminalMessage(AGENT, TEXT, report);
    pty.processIdentity.mockReturnValue('process-2');
    await pass(2_000);
    expect(receipts()).toEqual(['unconfirmed']);
    notePromptTaken(AGENT, TEXT);
    await pass(2_000);
    expect(receipts()).toEqual(['unconfirmed']);
  });

  it('counts what the agent took just before its process ended', async () => {
    followTerminalMessage(AGENT, TEXT, report);
    await pass(500);
    pty.processIdentity.mockReturnValue(undefined);
    notePromptTaken(AGENT, TEXT);
    await pass(1_000);
    expect(receipts()).toEqual(['confirmed']);
  });

  it('reports nothing for a message that was never typed, and doubt at once when a send failed', async () => {
    followTerminalMessage(AGENT, TEXT, report).cancel();
    notePromptTaken(AGENT, TEXT);
    await pass(1_000);
    expect(receipts()).toEqual([]);
    followTerminalMessage(AGENT, 'another', report).doubt();
    expect(receipts()).toEqual(['unconfirmed']);
  });

  it('finds the message inside the prompt a run was started with', async () => {
    const since = Date.now();
    notePromptTaken(AGENT, `Delivering 1 preserved message\n\n---\n\n${TEXT}`);
    followTerminalMessage(AGENT, TEXT, report, { since, within: true });
    await pass(1_000);
    expect(receipts()).toEqual(['confirmed']);
  });
});

describe('Claude: the session its hooks name', () => {
  beforeEach(() => { register('claude-code'); noteHookSessionId(AGENT, 'claude-code', 'session-1', undefined, { id: 'run-1' }); });

  it('is not confirmed while the message is only queued, or taken back', async () => {
    followTerminalMessage(AGENT, TEXT, report);
    write(claudeQueue('enqueue', TEXT));
    write(claudeQueue('popAll', TEXT));
    await pass(5_000);
    expect(receipts()).toEqual([]);
  });

  it.each([
    ['a new turn takes it', () => claudeUser(TEXT)],
    ['a new turn takes it with a picture', () => claudeUser([{ type: 'text', text: TEXT }, { type: 'image', source: {} }])],
    ['the running turn takes it', () => claudeAttached(TEXT)],
  ])('is confirmed once %s', async (_name, record) => {
    followTerminalMessage(AGENT, TEXT, report);
    write(record());
    await pass(3_000);
    expect(receipts()).toEqual(['confirmed']);
  });

  it.each([
    ['a tool result', () => claudeUser([{ type: 'tool_result', content: TEXT }])],
    ['a subagent prompt', () => claudeUser(TEXT, { isSidechain: true })],
    ['a summary', () => claudeUser(TEXT, { isCompactSummary: true })],
    ['text Claude added', () => claudeUser(TEXT, { isMeta: true })],
    ['an earlier send', () => ({ ...claudeUser(TEXT), timestamp: iso(Date.now() - 60_000) })],
    ['a reply quoting it', () => ({ type: 'assistant', timestamp: iso(), message: { role: 'assistant', content: TEXT } })],
  ])('is not confirmed by %s', async (_name, record) => {
    followTerminalMessage(AGENT, TEXT, report);
    write(record());
    await pass(5_000);
    expect(receipts()).toEqual([]);
  });

  it('waits for the hooks to name the session', async () => {
    clearHookSessionIds();
    followTerminalMessage(AGENT, TEXT, report);
    write(claudeUser(TEXT));
    await pass(3_000);
    expect(receipts()).toEqual([]);
    noteHookSessionId(AGENT, 'claude-code', 'session-1', undefined, { id: 'run-1' });
    await pass(3_000);
    expect(receipts()).toEqual(['confirmed']);
  });

  it('reads only the end of a long record, from a whole line on', async () => {
    fs.writeFileSync(file, `${JSON.stringify(claudeUser('x'.repeat(3 * 1024 * 1024)))}\n`);
    followTerminalMessage(AGENT, TEXT, report);
    write(claudeUser(TEXT));
    await pass(3_000);
    expect(receipts()).toEqual(['confirmed']);
  });
});

describe('Codex: the one session in its folder', () => {
  it('is confirmed by a completed user message item with this text', async () => {
    register('codex-cli');
    followTerminalMessage(AGENT, TEXT, report);
    write(codexUser('something else'));
    write({ type: 'response_item', timestamp: iso(), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: TEXT }] } });
    await pass(3_000);
    expect(receipts()).toEqual([]);
    write(codexUser(TEXT));
    await pass(3_000);
    expect(receipts()).toEqual(['confirmed']);
  });

  it('never guesses which session is whose when another Codex agent shares the folder', async () => {
    register('codex-cli');
    register('codex-cli', '/work/one/', 'agent-2');
    followTerminalMessage(AGENT, TEXT, report);
    write(codexUser(TEXT));
    await pass(3_000);
    expect(receipts()).toEqual(['unconfirmed']);
  });

  it('ignores agents of another provider or folder', async () => {
    register('codex-cli');
    register('claude-code', '/work/one', 'agent-2');
    register('codex-cli', '/work/two', 'agent-3');
    followTerminalMessage(AGENT, TEXT, report);
    write(codexUser(TEXT));
    await pass(3_000);
    expect(receipts()).toEqual(['confirmed']);
  });
});

it('leaves a terminal with no such evidence unconfirmed at once', () => {
  register('antigravity');
  followTerminalMessage(AGENT, TEXT, report);
  expect(receipts()).toEqual(['unconfirmed']);
});
