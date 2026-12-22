import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ChatEvent } from '../../../shared/chat';

// The same Claude mission through both paths (#5455): the headless command the
// app builds today, run by the real headless-manager, and a one-shot run on the
// real chat runtime and Claude driver. Both spawn the same fake CLI. This proves
// the two paths treat the same CLI behaviour alike, not what a real CLI does.
//
// Deliberate differences are in HEADLESS_TO_CHAT_PROVIDER_GAPS.

vi.mock('./chat-transcript', () => ({
  appendChatEvent: vi.fn(async () => undefined),
  readChatTranscript: vi.fn(async (): Promise<ChatEvent[]> => []),
}));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../pty-manager', () => ({ validateSpawnCwd: vi.fn(async () => undefined) }));

import { removeTestTempDir } from '../../../../test/temp-dir';
import { summarizeHeadlessTranscript } from '../../../shared/headless-transcript';
import { ClaudeChatDriver, ClaudeStreamTransport, type ClaudeTransportOptions } from '../../chat/claude';
import { ClaudeCodeProvider } from '../../orchestrators/claude-code-provider';
import * as permissionQueue from '../annex-permission-queue';
import { onAppEvent, resetAppEventBus } from '../app-event-bus';
import { isHeadless, kill, readTranscript, spawnHeadless } from '../headless-manager';
import { HeadlessUsageAccumulator } from '../headless-usage';
import { onChatEvent, removeAllChatEventListeners } from './chat-event-bus';
import { startChatOneShot, type ChatOneShotHandle, type ChatOneShotOptions, type ChatOneShotResult, type ChatOneShotStatus, type ChatOneShotUsage } from './chat-one-shot';

const FAKE_CLAUDE = path.join(__dirname, '__fixtures__', 'fake-one-shot-claude.mjs');
/** The chat driver's own fake, which can ask a question. */
const ASKING_CLAUDE = path.join(__dirname, '..', '..', 'chat', 'claude', '__fixtures__', 'fake-claude.mjs');
const HEADLESS_AGENT = 'conformance-headless';
const CHAT_AGENT = 'conformance-chat';

interface Mission {
  mission: 'write' | 'guarded' | 'crash' | 'wait';
  level: 'auto' | 'full_access';
  allowedTools?: string[];
  disallowedTools?: string[];
}

/** What a caller can observe of a run, in one shape for both paths. */
interface Observed {
  status: ChatOneShotStatus;
  exitCode: number;
  summary: string | null;
  tools: string[];
  usage: ChatOneShotUsage;
  files: Record<string, string>;
}

let tmp: string;
let binary: string;
let chatRun: ChatOneShotHandle | undefined;

/** The fake CLI as an installed command: a batch shim on Windows, a shell script elsewhere. */
async function writeShim(dir: string, script = FAKE_CLAUDE): Promise<string> {
  if (process.platform === 'win32') {
    const shim = path.join(dir, 'claude.cmd');
    await fs.promises.writeFile(shim, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
    return shim;
  }
  const shim = path.join(dir, 'claude');
  const quoted = [process.execPath, script].map((a) => `'${a.replace(/'/g, `'\\''`)}'`).join(' ');
  await fs.promises.writeFile(shim, `#!/bin/sh\nexec ${quoted} "$@"\n`, { mode: 0o755 });
  return shim;
}

beforeEach(async () => {
  resetAppEventBus();
  removeAllChatEventListeners();
  permissionQueue.reset();
  tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'chat-one-shot-'));
  binary = await writeShim(tmp);
  vi.stubEnv('CLUBHOUSE_TEST_CLI_BINARIES', JSON.stringify({ 'claude-code': binary }));
});

afterEach(async () => {
  // A test that failed midway may have left its run going. No effect on a finished one.
  chatRun?.cancel();
  await chatRun?.result;
  chatRun = undefined;
  kill(HEADLESS_AGENT);
  await vi.waitFor(() => expect(isHeadless(HEADLESS_AGENT)).toBe(false), { timeout: 10_000 });
  vi.unstubAllEnvs();
  resetAppEventBus();
  removeAllChatEventListeners();
  permissionQueue.reset();
  await removeTestTempDir(tmp);
});

async function projectDir(name: string): Promise<string> {
  const dir = path.join(tmp, name);
  await fs.promises.mkdir(dir);
  return dir;
}

async function filesIn(dir: string): Promise<Record<string, string>> {
  const names = (await fs.promises.readdir(dir)).sort();
  return Object.fromEntries(await Promise.all(
    names.map(async (name) => [name, await fs.promises.readFile(path.join(dir, name), 'utf8')] as const),
  ));
}

const started = (cwd: string) => vi.waitFor(() => expect(fs.existsSync(path.join(cwd, 'started.txt'))).toBe(true), { timeout: 10_000 });

const SHARED = { model: 'claude-fake-2', systemPrompt: 'Answer briefly.' };
const STATUS = { completed: 'completed', failed: 'failed', interrupted: 'cancelled' } as const;

async function runHeadless({ level, ...mission }: Mission): Promise<Observed> {
  const cwd = await projectDir('headless');
  const command = await new ClaudeCodeProvider().buildHeadlessCommand({
    ...mission, ...SHARED, cwd, agentId: HEADLESS_AGENT, permissionMode: level === 'full_access' ? 'skip-all' : 'auto',
  });
  if (!command) throw new Error('Claude has no headless command');
  expect(command.binary).toBe(binary);

  const outcomes: ChatOneShotStatus[] = [];
  onAppEvent((event) => {
    if (event.type === 'turn.ended' && event.agentId === HEADLESS_AGENT) outcomes.push(STATUS[event.outcome]);
  });
  const exitCodes: number[] = [];
  await spawnHeadless(HEADLESS_AGENT, cwd, command.binary, command.args, command.env, command.outputKind, (_id, code) => exitCodes.push(code));
  if (mission.mission === 'wait') {
    await started(cwd);
    kill(HEADLESS_AGENT);
  }
  await vi.waitFor(() => {
    expect(exitCodes).toHaveLength(1);
    expect(outcomes).toHaveLength(1);
  }, { timeout: 10_000 });

  const events: unknown[] = ((await readTranscript(HEADLESS_AGENT)) ?? '').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const transcript = summarizeHeadlessTranscript(events);
  const usage = new HeadlessUsageAccumulator();
  for (const event of events) usage.note(event);
  const tokens = usage.result()?.tokens;
  return {
    status: outcomes[0],
    exitCode: exitCodes[0],
    summary: transcript.summary,
    tools: transcript.toolsUsed,
    usage: {
      ...(tokens?.input !== undefined && { inputTokens: tokens.input }),
      ...(tokens?.output !== undefined && { outputTokens: tokens.output }),
      ...(tokens?.cachedInput !== undefined && { cacheReadTokens: tokens.cachedInput }),
      ...(tokens?.cacheWrite !== undefined && { cacheCreationTokens: tokens.cacheWrite }),
      ...(transcript.costUsd !== undefined && { costUsd: transcript.costUsd }),
    },
    files: await filesIn(cwd),
  };
}

async function runChat(mission: Mission, extra: Partial<ChatOneShotOptions> = {}): Promise<{ observed: Observed; result: ChatOneShotResult }> {
  const cwd = await projectDir('chat');
  let spoke = false;
  onChatEvent((event) => { spoke ||= event.agentId === CHAT_AGENT && event.type === 'agent_message'; });
  const run = startChatOneShot({
    ...mission, ...SHARED, cwd, agentId: CHAT_AGENT, provider: 'claude-code', binaryPath: binary,
    driver: new ClaudeChatDriver('claude_stream_json'),
    ...extra,
  });
  chatRun = run;
  if (mission.mission === 'wait') {
    await started(cwd);
    // The file can appear before the runtime has read the text.
    await vi.waitFor(() => expect(spoke).toBe(true), { timeout: 10_000 });
    run.cancel();
  }
  const result = await run.result;
  const tools = result.events.flatMap((e) => (e.type === 'tool_call' && e.data.toolName ? [e.data.toolName] : []));
  return {
    result,
    observed: {
      status: result.status, exitCode: result.exitCode, summary: result.summary, tools: [...new Set(tools)],
      usage: result.usage, files: await filesIn(cwd),
    },
  };
}

const USAGE = { inputTokens: 325, outputTokens: 27, cacheReadTokens: 260, cacheCreationTokens: 50, costUsd: 0.0123 };
const CONTENT = 'model=claude-fake-2 system=Answer briefly.';
const REFUSED = { status: 'completed', exitCode: 0, summary: 'That was not allowed, so nothing was changed', usage: USAGE, files: {} };

describe('one-shot chat runs match headless runs (Claude)', () => {
  it.each(['auto', 'full_access'] as const)('a mission that writes a file at %s', async (level) => {
    const headless = await runHeadless({ mission: 'write', level });
    const chat = await runChat({ mission: 'write', level });

    expect(headless).toEqual({
      status: 'completed', exitCode: 0, summary: 'Wrote notes.txt', tools: ['Write'], usage: USAGE, files: { 'notes.txt': CONTENT },
    });
    expect(chat.observed).toEqual(headless);
    expect(chat.result.appliedPermissions).toEqual([]);
  });

  // The fake refuses by itself when it has nobody to ask; in chat it asks, and the run refuses.
  it.each(['auto', 'full_access'] as const)('a call that needs approval at %s is refused, and the run goes on', async (level) => {
    const headless = await runHeadless({ mission: 'guarded', level });
    const chat = await runChat({ mission: 'guarded', level });

    expect(headless).toEqual({ ...REFUSED, tools: ['Bash'] });
    expect(chat.observed).toEqual(headless);
    expect(chat.result.appliedPermissions).toEqual([expect.objectContaining({ toolName: 'Bash', decision: 'deny' })]);
  });

  it('an allowed tool runs without asking', async () => {
    const mission: Mission = { mission: 'guarded', level: 'auto', allowedTools: ['Read', 'Bash'] };
    const headless = await runHeadless(mission);
    const chat = await runChat(mission);

    expect(headless).toMatchObject({ status: 'completed', files: { 'guarded.txt': CONTENT } });
    expect(chat.observed).toEqual(headless);
    expect(chat.result.appliedPermissions).toEqual([]);
  });

  it('a disallowed tool never runs, even at full access', async () => {
    const mission: Mission = { mission: 'write', level: 'full_access', disallowedTools: ['Read', 'Write'] };
    const headless = await runHeadless(mission);
    const chat = await runChat(mission);

    expect(headless).toEqual({ ...REFUSED, tools: ['Write'] });
    expect(chat.observed).toEqual(headless);
    // The rule reached the CLI: it refused without asking.
    expect(chat.result.appliedPermissions).toEqual([]);
  });

  it('a CLI that dies mid-run, except for usage', async () => {
    const { usage: headlessUsage, ...headless } = await runHeadless({ mission: 'crash', level: 'auto' });
    const { usage: chatUsage, ...chat } = (await runChat({ mission: 'crash', level: 'auto' })).observed;

    expect(headless).toEqual({ status: 'failed', exitCode: 3, summary: 'Halfway there', tools: [], files: {} });
    expect(chat).toEqual(headless);
    // A listed gap: the driver has token figures only from a result.
    expect(headlessUsage).toMatchObject({ inputTokens: 160, outputTokens: 20 });
    expect(chatUsage).toEqual({});
  });

  it('a run stopped midway, except for usage', async () => {
    const { usage: _headlessUsage, ...headless } = await runHeadless({ mission: 'wait', level: 'auto' });
    const { usage: _chatUsage, ...chat } = (await runChat({ mission: 'wait', level: 'auto' })).observed;

    expect(headless).toEqual({ status: 'cancelled', exitCode: 143, summary: 'Working on it', tools: [], files: { 'started.txt': 'started' } });
    expect(chat).toEqual(headless);
  });
});

/** The real Claude driver over its real stream-json transport, noting what each transport is given. */
function recordingDriver(seen: ClaudeTransportOptions[]): ClaudeChatDriver {
  return new ClaudeChatDriver('claude_stream_json', {
    createTransport: (_id, options) => {
      seen.push(options);
      return new ClaudeStreamTransport(options);
    },
  });
}

describe('one-shot session options reach the Claude transport (#5456)', () => {
  it('persistSession: false, and the run completes', async () => {
    const seen: ClaudeTransportOptions[] = [];
    const { result } = await runChat({ mission: 'write', level: 'auto' }, { driver: recordingDriver(seen), persistSession: false });

    expect(result).toMatchObject({ status: 'completed', exitCode: 0, summary: 'Wrote notes.txt' });
    expect(seen).toHaveLength(1);
    expect(seen[0].persistSession).toBe(false);
    expect(seen[0]).not.toHaveProperty('continueLatest');
  });

  it('continueLatest: true, marked resumed, with no cost of its own for the first turn', async () => {
    const seen: ClaudeTransportOptions[] = [];
    const { result } = await runChat({ mission: 'write', level: 'auto' }, { driver: recordingDriver(seen), continueLatest: true });

    expect(result).toMatchObject({ status: 'completed', exitCode: 0, summary: 'Wrote notes.txt' });
    expect(seen).toHaveLength(1);
    expect(seen[0].continueLatest).toBe(true);
    expect(seen[0].resume).toBeUndefined();
    expect(result.events.flatMap((e) => (e.type === 'session_started' ? [e.data.resumed] : []))).toEqual([true]);
    // The CLI's total includes the earlier conversation, so none of it is the turn's.
    expect(result.events.flatMap((e) => (e.type === 'turn_ended' ? [e.data.costUsd] : []))).toEqual([undefined]);
    // The run still reports the session's total, as headless does.
    expect(result.usage).toEqual(USAGE);
  });
});

describe('a one-shot Claude run that is asked a question (#5456)', () => {
  it('declines it through the real driver, and the CLI goes on', async () => {
    const cwd = await projectDir('asking');
    const run = startChatOneShot({
      mission: 'ask', level: 'auto', cwd, agentId: CHAT_AGENT, provider: 'claude-code',
      binaryPath: await writeShim(cwd, ASKING_CLAUDE), driver: new ClaudeChatDriver('claude_stream_json'),
    });
    chatRun = run;
    const result = await run.result;

    expect(result).toMatchObject({ status: 'completed', summary: 'declined:One-shot run has no interactive user to answer questions.' });
    expect(result.events.flatMap((e) => (e.type === 'question_resolved' ? [e.data] : [])))
      .toEqual([expect.objectContaining({ answers: {}, cancelled: true })]);
  });
});
