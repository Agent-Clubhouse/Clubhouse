/**
 * The real Copilot SDK driver and the real SDK against the fake CLI replaying
 * committed fixtures: real child processes, a real TCP connection, zero tokens.
 * record-fixtures.test.ts writes these fixtures.
 */
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatDriverSession, ChatDriverStartOptions } from '../../../shared/chat/runtime';
import { EventLog, chatFixturePath, createFakeCli, writeFakeCliShims, type FakeCli } from '../../orchestrators/adapters/testing/fake-cli';
import { buildChatScript, writeChatScript } from '../../orchestrators/adapters/testing/chat-script';
import { launchCopilotServer } from './launch';
import { CopilotSdkChatDriver } from './driver';
import { isFailedCopilotWrite } from './failed-writes';
import { fakeCopilotEnv } from './test-env';
import { COPILOT_OPTION_ALLOW, COPILOT_OPTION_DENY } from './normalizer';

const cleanups: Array<() => unknown> = [];
let originalEnv: NodeJS.ProcessEnv;
beforeEach(() => {
  originalEnv = process.env;
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'copilot-fake-home-'));
  process.env = fakeCopilotEnv(originalEnv, home);
  cleanups.push(() => fs.promises.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
});
afterEach(async () => {
  try {
    while (cleanups.length) await cleanups.pop()?.();
  } finally {
    process.env = originalEnv;
  }
});

/** A `copilot` on disk that replays a fixture, by name or by the path of a derived copy. */
async function fakeCopilot(name: string): Promise<{ fake: FakeCli; binary: string }> {
  const fixture = path.isAbsolute(name) ? name : chatFixturePath('copilot-sdk', name);
  const fake = await createFakeCli(fixture);
  cleanups.push(() => fake.dispose());
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'copilot-sdk-replay-'));
  cleanups.push(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const shims = await writeFakeCliShims(dir, { copilot: { fixture, report: fake.reportPath } });
  return { fake, binary: shims.copilot };
}

/** A copy of a committed fixture with one string replaced, in a temporary directory. */
function derivedFixture(name: string, from: string, to: string): string {
  const text = fs.readFileSync(chatFixturePath('copilot-sdk', name), 'utf8');
  expect(text.split(from)).toHaveLength(2);
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'copilot-sdk-derived-'));
  cleanups.push(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const file = path.join(dir, `${name}.jsonl`);
  fs.writeFileSync(file, text.replace(from, to));
  return file;
}

// The fixtures were recorded logged out, with a provider standing in for a login.
const LOGIN_STAND_IN = { COPILOT_PROVIDER_BASE_URL: 'http://127.0.0.1:0/v1', COPILOT_MODEL: 'fake-model' };
/** A launch env is the child's whole env: the test's synthetic one, plus the stand-in. */
const standInEnv = () => ({ ...process.env, ...LOGIN_STAND_IN }) as Record<string, string>;

async function start(name: string, overrides: Partial<ChatDriverStartOptions> = {}) {
  const { fake, binary } = await fakeCopilot(name);
  const session = await new CopilotSdkChatDriver().start({
    agentId: 'a1', provider: 'copilot-cli', cwd: os.tmpdir(), binaryPath: binary, level: 'ask', env: standInEnv(), ...overrides,
  });
  cleanups.push(() => session.close());
  const drafts = EventLog.fromAsyncIterable(session.events);
  // A wait that fails also says how far the replay got: counts only, no message content.
  const waitFor = drafts.waitFor.bind(drafts);
  drafts.waitFor = async (match, timeoutMs) => {
    try {
      return await waitFor(match, timeoutMs);
    } catch (err) {
      (err as Error).message += `; ${await replayProgress(fake)}; ${drafts.items.length} drafts`;
      throw err;
    }
  };
  return { fake, session, drafts };
}

// Keep the recorded multi-turn handshake. If no prompt reaches the CLI, it
// must be ready for the SDK's detach instead of waiting for session.send.
async function startWithoutTurns() {
  const script = buildChatScript('copilot', { description: 'Open a session without sending a prompt', turns: [] });
  const { fixture } = await writeChatScript(process.env.HOME!, 'no-turns', script);
  return start(fixture);
}

async function replayProgress(fake: FakeCli): Promise<string> {
  try {
    const r = await fake.readReport(0);
    return `fake CLI consumed ${r.consumed}/${r.total}, stdinClosed=${r.stdinClosed}, mismatchLine=${r.mismatch?.line ?? 'none'}, unexpected=${r.unexpected.length}, exitCode=${r.exitCode}`;
  } catch {
    return 'fake CLI report unreadable';
  }
}

/** Close, then check every fixture line was replayed with no mismatch. */
async function expectComplete(session: ChatDriverSession, fake: FakeCli): Promise<void> {
  await session.close();
  const report = await fake.waitForReport((r) => r.complete || r.mismatch !== null);
  expect(report.mismatch).toBeNull();
  expect(report.complete).toBe(true);
  expect(report.unexpected).toEqual([]);
}

/** Every handshake-only fixture must be complete, and its child must have exited. */
async function expectStopped(fake: FakeCli): Promise<void> {
  const report = await fake.waitForReport();
  expect(report.mismatch).toBeNull();
  expect(report.unexpected).toEqual([]);
  expect(report.credentialKeysPresent).toEqual([]);
  await expect.poll(() => { try { process.kill(report.pid, 0); return true; } catch { return false; } }, { timeout: 10_000 }).toBe(false);
}

const say = (session: ChatDriverSession, text: string) => session.send([{ type: 'text', text }], 'prompt');

/** Fail writes before the SDK hears of the break. Restore the socket before fixture teardown sends its own requests. */
async function withBrokenPipe(session: ChatDriverSession, run: () => Promise<void>): Promise<void> {
  const { client } = session as unknown as { client: { socket: net.Socket } };
  const write = vi.spyOn(client.socket, 'write').mockImplementation((...args: unknown[]) => {
    const callback = args.at(-1) as (err: Error) => void;
    callback(new Error('write EPIPE'));
    return false;
  });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    await run();
    expect(write).toHaveBeenCalled();
  } finally {
    process.off('unhandledRejection', onUnhandled);
    write.mockRestore();
  }
  expect(unhandled).toEqual([]);
}

describe('fake child environment', { timeout: 30_000 }, () => {
  it('strips inherited credential sentinels for probe and session start', async () => {
    const contaminated = { ...originalEnv, GH_TOKEN: 'sentinel', GITHUB_TOKEN: 'sentinel', COPILOT_GITHUB_TOKEN: 'sentinel', CLUBHOUSE_CREDENTIAL_SENTINEL: 'sentinel' };
    process.env = fakeCopilotEnv(contaminated, process.env.HOME!);
    const probe = await fakeCopilot('handshake');
    expect((await new CopilotSdkChatDriver().probe(probe.binary)).handshakeOk).toBe(true);
    expect((await probe.fake.waitForReport()).credentialKeysPresent).toEqual([]);

    const { fake, session } = await startWithoutTurns();
    const report = await fake.readReport();
    expect(report.credentialKeysPresent).toEqual([]);
    await expectComplete(session, fake);
  });
});

describe('CopilotSdkChatDriver probe against fake Copilot', { timeout: 30_000 }, () => {
  const probe = async (name: string, env: Record<string, string> = {}, probeTimeoutMs?: number) => {
    const { fake, binary } = await fakeCopilot(name);
    return { fake, result: await new CopilotSdkChatDriver({ probeTimeoutMs }).probe(binary, { ...process.env, ...env } as Record<string, string>) };
  };

  it('launches --headless --port 0, reads status and login, and opens no session', async () => {
    const { fake, result } = await probe('handshake');
    expect(result).toMatchObject({ handshakeOk: true, cliVersion: '1.0.113', needsLogin: true });
    const report = await fake.waitForReport();
    expect(report.mismatch).toBeNull();
    expect(report.argv).toEqual(['--headless', '--port', '0']);
  });

  it('a provider stands in for the login', async () => {
    const { result } = await probe('handshake', LOGIN_STAND_IN);
    expect(result.handshakeOk).toBe(true);
    expect(result.needsLogin).toBeUndefined();
  });

  it('does not treat provider settings without a base URL as a login', async () => {
    const { result } = await probe('handshake', { COPILOT_PROVIDER_API_KEY: 'fake-key', COPILOT_MODEL: 'fake-model' });
    expect(result).toMatchObject({ handshakeOk: true, needsLogin: true });
  });

  it('reproduces SDK 1.0.29 against protocol 4, with the reported error and cleanup', async () => {
    const { CopilotClient, RuntimeConnection } = await import('copilot-sdk-v3-fixture');
    const { fake, binary } = await fakeCopilot('protocol-v4');
    const server = await launchCopilotServer({ binary, timeoutMs: 3_000 });
    const client = new CopilotClient({ connection: RuntimeConnection.forUri(`http://${server.host}:${server.port}`, { connectionToken: server.connectionToken }) });
    try {
      await expect(client.start()).rejects.toThrow('SDK protocol version mismatch: SDK supports versions 3-3, but server reports version 4');
    } finally {
      await client.forceStop();
      await server.kill();
    }
    await expectStopped(fake);
  });

  it('rejects protocol 3 at probe, before any session or prompt, and cleans up', async () => {
    const { fake, result } = await probe('protocol-v3');
    expect(result).toMatchObject({ handshakeOk: false, errorCode: 'protocol_error' });
    expect(result.error).toContain('SDK supports versions 4-4, but server reports version 3');
    await expectStopped(fake);
  });

  it('cleans up when a successful v4 probe is followed by a protocol-3 start on the same executable', async () => {
    const { fake, binary } = await fakeCopilot('handshake');
    const driver = new CopilotSdkChatDriver();
    expect((await driver.probe(binary, standInEnv())).handshakeOk).toBe(true);
    await expectStopped(fake);
    const mismatch = await createFakeCli(chatFixturePath('copilot-sdk', 'protocol-v3'));
    cleanups.push(() => mismatch.dispose());
    await writeFakeCliShims(path.dirname(binary), { copilot: { fixture: chatFixturePath('copilot-sdk', 'protocol-v3'), report: mismatch.reportPath } });
    await expect(driver.start({ agentId: 'a1', provider: 'copilot-cli', cwd: os.tmpdir(), binaryPath: binary, level: 'ask', env: standInEnv() }))
      .rejects.toMatchObject({ code: 'protocol_error', message: expect.stringContaining('SDK supports versions 4-4, but server reports version 3') });
    await expectStopped(mismatch);
  });

  it('falls back on a protocol mismatch', async () => {
    const { result } = await probe('protocol-mismatch');
    expect(result).toMatchObject({ handshakeOk: false, errorCode: 'protocol_error' });
  });

  it('falls back when the CLI exits at launch, with its stderr', async () => {
    const { result } = await probe('exit-at-launch');
    expect(result).toMatchObject({ handshakeOk: false, errorCode: 'process_exited' });
    expect(result.error).toContain("unknown option '--headless'");
  });

  it('falls back when the CLI never opens its port', async () => {
    const { result } = await probe('hang-at-launch', {}, 1_000);
    expect(result).toMatchObject({ handshakeOk: false, errorCode: 'rpc_timeout' });
  });

  it('falls back when the CLI never answers connect', async () => {
    const { result } = await probe('no-answer', {}, 2_000);
    expect(result).toMatchObject({ handshakeOk: false, errorCode: 'rpc_timeout' });
  });
});

describe('CopilotSdkChatDriver sessions against fake Copilot', { timeout: 30_000 }, () => {
  it('refuses to start logged out', async () => {
    const { binary } = await fakeCopilot('handshake');
    await expect(new CopilotSdkChatDriver().start({ agentId: 'a1', provider: 'copilot-cli', cwd: os.tmpdir(), binaryPath: binary, level: 'ask', env: {} }))
      .rejects.toThrow(/not logged in/i);
  });

  it('multi-turn: two turns stream text and usage, on the session id the client chose', async () => {
    const { fake, session, drafts } = await start('multi-turn');
    await say(session, 'Reply with the word one.');
    const first = await drafts.waitFor({ type: 'turn_ended' });
    expect(first).toMatchObject({ turnId: 'turn-1', data: { stopReason: 'end_turn' } });
    await say(session, 'Now reply with the word two.');
    await drafts.waitFor({ type: 'turn_ended' });
    const texts = drafts.items.filter((d) => d.type === 'agent_message').map((d) => (d.data as { text: string }).text);
    expect(texts).toEqual(['one', 'two']);
    expect(drafts.items.some((d) => d.type === 'agent_message_chunk')).toBe(true);
    expect(drafts.items.some((d) => d.type === 'usage' && (d.data as { tokens?: { total?: number } }).tokens?.total)).toBe(true);
    const info = drafts.items.find((d) => d.type === 'session_info' && (d.data as { nativeSessionId?: string }).nativeSessionId);
    expect(info?.data).toMatchObject({ nativeSessionId: session.nativeSessionId, cliVersion: '1.0.113' });
    await expectComplete(session, fake);
  });

  it('interrupt: a running turn ends cancelled, and the session stays usable', async () => {
    const { fake, session, drafts } = await start('interrupt');
    await say(session, 'Take your time.');
    await drafts.waitFor({ type: 'agent_message_chunk' });
    await session.interrupt();
    expect(await drafts.waitFor({ type: 'turn_ended' })).toMatchObject({ data: { stopReason: 'cancelled' } });
    await say(session, 'Are you there?');
    expect(await drafts.waitFor({ type: 'turn_ended' })).toMatchObject({ data: { stopReason: 'end_turn' } });
    await expectComplete(session, fake);
  });

  it('permission-approve-edit: the answer reaches the CLI, and the tool completes', async () => {
    const { fake, session, drafts } = await start('permission-approve-edit');
    await say(session, 'Write the note.');
    const request = await drafts.waitFor({ type: 'permission_request' });
    await session.respondPermission((request.data as { requestId: string }).requestId, COPILOT_OPTION_ALLOW);
    expect(await drafts.waitFor({ type: 'turn_ended' })).toMatchObject({ data: { stopReason: 'end_turn' } });
    expect(drafts.items.filter((d) => d.type === 'tool_call_update').map((d) => (d.data as { status?: string }).status)).toContain('completed');
    await expectComplete(session, fake);
  });

  it('gives each run its own request ids', async () => {
    const ask = async () => {
      const { session, drafts } = await start('permission-approve-edit');
      await say(session, 'Write the note.');
      const request = await drafts.waitFor({ type: 'permission_request' });
      return { session, requestId: (request.data as { requestId: string }).requestId };
    };
    const first = await ask();
    const second = await ask();
    expect(second.requestId).not.toBe(first.requestId);
    await expect(second.session.respondPermission(first.requestId, COPILOT_OPTION_ALLOW)).rejects.toThrow(/No pending/);
  });

  it('permission-deny: the reason reaches the CLI, and the tool fails', async () => {
    const { fake, session, drafts } = await start('permission-deny');
    await say(session, 'Run it.');
    const request = await drafts.waitFor({ type: 'permission_request' });
    await session.respondPermission((request.data as { requestId: string }).requestId, COPILOT_OPTION_DENY, { message: 'not that one' });
    expect(await drafts.waitFor({ type: 'turn_ended' })).toMatchObject({ data: { stopReason: 'end_turn' } });
    expect(drafts.items.filter((d) => d.type === 'tool_call_update').map((d) => (d.data as { status?: string }).status)).toContain('failed');
    await expectComplete(session, fake);
  });

  it('a different permission answer than the fixture recorded is a mismatch', async () => {
    const { fake, session, drafts } = await start('permission-deny');
    await say(session, 'Run it.');
    const request = await drafts.waitFor({ type: 'permission_request' });
    await session.respondPermission((request.data as { requestId: string }).requestId, COPILOT_OPTION_ALLOW);
    const report = await fake.waitForReport((r) => r.mismatch !== null);
    expect(report.mismatch?.reason).toContain('handlePendingPermissionRequest');
  });

  it('turn-error: a failed model call ends the turn in error, and the next turn recovers', async () => {
    const { fake, session, drafts } = await start('turn-error');
    await say(session, 'This one fails.');
    await drafts.waitFor({ type: 'error' });
    expect(await drafts.waitFor({ type: 'turn_ended' })).toMatchObject({ data: { stopReason: 'error' } });
    await say(session, 'This one works.');
    expect(await drafts.waitFor({ type: 'turn_ended' })).toMatchObject({ data: { stopReason: 'end_turn' } });
    await expectComplete(session, fake);
  });

  it('session-info: a model and effort change reaches the UI', async () => {
    const { fake, session, drafts } = await start('session-info');
    await session.setModel('fake-model-2', 'high');
    expect(await drafts.waitFor({ type: 'model_changed' })).toMatchObject({ data: { modelId: 'fake-model-2', effort: 'high' } });
    await say(session, 'Which model?');
    await drafts.waitFor({ type: 'turn_ended' });
    expect(drafts.items.some((d) => d.type === 'session_info' && (d.data as { title?: string }).title === 'Which model?')).toBe(true);
    await expectComplete(session, fake);
  });

  it('session-info: the real SDK forwards a compaction decision with the same target and effort', async () => {
    // Insert a synthetic preflight ahead of the recorded successful switch.
    // The fake remaps JSON-RPC ids and checks the retry's actual wire params.
    const line = fs.readFileSync(chatFixturePath('copilot-sdk', 'session-info'), 'utf8')
      .split('\n').find(row => row.includes('"method":"session.model.switchTo"'))!;
    const request = JSON.parse(line);
    const params = { modelId: 'fake-model-2', reasoningEffort: 'high' };
    const result = { status: 'confirmation_required', modelId: 'fake-model',
      confirmation: { targetModelDisplayName: 'Small', currentTokens: 140000, targetLimit: 80000 } };
    const retry = { ...params, compactionDecision: 'compact' };
    const fixture = derivedFixture('session-info', line, [
      { ...request, msg: { ...request.msg, id: 100 }, match: { params } },
      { from: 'cli', t: request.t, msg: { jsonrpc: '2.0', id: 100, result } },
      { ...request, msg: { ...request.msg, params: retry }, match: { params: retry } },
    ].map(row => JSON.stringify(row)).join('\n'));
    const { fake, session, drafts } = await start(fixture);
    await session.setModel(params.modelId, 'high');
    const question = await drafts.waitFor({ type: 'question' });
    if (question.type !== 'question') throw new Error('Expected a compaction question');
    expect(question.data.questions[0].prompt).toContain('Small');
    expect(drafts.items.some(d => d.type === 'model_changed')).toBe(false);
    await session.answerQuestion(question.data.requestId, { decision: 'compact' });
    expect(await drafts.waitFor({ type: 'model_changed' })).toMatchObject({ data: { modelId: 'fake-model-2', effort: 'high' } });
    await say(session, 'Which model?');
    await drafts.waitFor({ type: 'turn_ended' });
    expect(drafts.items.filter(d => d.type === 'model_changed')).toHaveLength(1);
    await expectComplete(session, fake);
  });

  it('resume: a stored session continues on the id the client asked for', async () => {
    const resumeNativeSessionId = 'b6a3a5a4-37a5-4b6e-9e59-4f8e0c1d2a33';
    const { fake, session, drafts } = await start('resume', { resumeNativeSessionId });
    expect(session.nativeSessionId).toBe(resumeNativeSessionId);
    expect(session.resumeFallback).toBeUndefined();
    await say(session, 'Do you remember?');
    expect(await drafts.waitFor({ type: 'turn_ended' })).toMatchObject({ data: { stopReason: 'end_turn' } });
    await expectComplete(session, fake);
  });

  it('resume-not-found: starts a new session and says so', async () => {
    const resumeNativeSessionId = 'b6a3a5a4-37a5-4b6e-9e59-4f8e0c1d2a33';
    const { fake, session, drafts } = await start('resume-not-found', { resumeNativeSessionId });
    expect(session.resumeFallback).toBe('not_found');
    expect(session.nativeSessionId).not.toBe(resumeNativeSessionId);
    expect(drafts.items.some((d) => d.type === 'notice' && (d.data as { code?: string }).code === 'resume_unavailable')).toBe(true);
    await expectComplete(session, fake);
  });

  it('steer: goes into the running turn, which ends once', async () => {
    const { fake, session, drafts } = await start('steer');
    await say(session, 'ORIGINAL');
    expect(await session.send([{ type: 'text', text: 'STEER-TEXT' }], 'steer')).toBe('steer');
    expect(await drafts.waitFor({ type: 'turn_ended' })).toMatchObject({ data: { stopReason: 'end_turn' } });
    expect(drafts.items.filter((d) => d.type === 'turn_started')).toHaveLength(1);
    await expectComplete(session, fake);
  });

  it('queue: runs as its own turn after the first', async () => {
    const { fake, session, drafts } = await start('queue');
    await say(session, 'FIRST');
    expect(await session.send([{ type: 'text', text: 'QUEUED-TEXT' }], 'queued')).toBe('queued');
    await drafts.waitFor({ type: 'turn_ended' });
    await drafts.waitFor({ type: 'turn_ended' });
    expect(drafts.items.filter((d) => d.type === 'turn_started').map((d) => (d.data as { trigger: string }).trigger)).toEqual(['prompt', 'queued']);
    await expectComplete(session, fake);
  });

  it('question: the choices reach the UI, and the answer reaches the CLI', async () => {
    const { fake, session, drafts } = await start('question');
    await say(session, 'ask me');
    const asked = (await drafts.waitFor({ type: 'question' })).data as { requestId: string; questions: Array<{ id: string; prompt: string }> };
    expect(asked.questions[0].prompt).toBe('Colour?');
    await session.answerQuestion(asked.requestId, { [asked.questions[0].id]: 'red' });
    expect(await drafts.waitFor({ type: 'question_resolved' })).toMatchObject({ data: { answers: { answer: 'red' } } });
    expect(await drafts.waitFor({ type: 'turn_ended' })).toMatchObject({ data: { stopReason: 'end_turn' } });
    await expectComplete(session, fake);
  });

  it('slash-command: the list reaches the composer, a command runs through invoke, and a refusal is a notice', async () => {
    const { fake, session, drafts } = await start('slash-command');
    const listed = (await drafts.waitFor({ type: 'commands_available' })).data as { commands: Array<{ name: string }> };
    expect(listed.commands.map((c) => c.name)).toEqual(expect.arrayContaining(['session', 'compact']));
    await say(session, '/session');
    expect(await drafts.waitFor({ type: 'agent_message' })).toMatchObject({ data: { text: expect.stringContaining('Session Info') } });
    expect(await drafts.waitFor({ type: 'turn_ended' })).toMatchObject({ data: { stopReason: 'end_turn' } });
    await say(session, '/compact');
    const refusal = await drafts.waitFor((draft) => draft.type === 'notice' && draft.data.code === 'command_failed');
    expect(refusal).toMatchObject({ data: { message: '/compact: Nothing to compact.' } });
    await expectComplete(session, fake);
  });

  it('elicitation-accept: typed answers reach the CLI', async () => {
    const { fake, session, drafts } = await start('elicitation-accept', { level: 'full_access' });
    await say(session, 'hi');
    await drafts.waitFor({ type: 'turn_ended' });
    await say(session, 'ask');
    const gate = (await drafts.waitFor({ type: 'permission_request' })).data as { requestId: string; title: string; description: string };
    expect(gate.title).toBe('asker is asking');
    expect(gate.description).toBe('Who are you?');
    await session.respondPermission(gate.requestId, 'accept');
    const form = (await drafts.waitFor({ type: 'question' })).data as { requestId: string };
    await session.answerQuestion(form.requestId, { name: 'Ann', age: '30' });
    await drafts.waitFor({ type: 'turn_ended', turnId: 'turn-2' });
    await expectComplete(session, fake);
  });

  it('elicitation-decline: reaches the CLI as a decline, and asks nothing more', async () => {
    const { fake, session, drafts } = await start('elicitation-decline', { level: 'full_access' });
    await say(session, 'hi');
    await drafts.waitFor({ type: 'turn_ended' });
    await say(session, 'ask');
    const gate = (await drafts.waitFor({ type: 'permission_request' })).data as { requestId: string };
    await session.respondPermission(gate.requestId, 'decline');
    await drafts.waitFor({ type: 'turn_ended', turnId: 'turn-2' });
    await expectComplete(session, fake);
  });

  it('elicitation with an empty source: the card names a generic MCP server, not " is asking"', async () => {
    const fixture = derivedFixture('elicitation-decline', '"elicitationSource":"asker"', '"elicitationSource":""');
    const { fake, session, drafts } = await start(fixture, { level: 'full_access' });
    await say(session, 'hi');
    await drafts.waitFor({ type: 'turn_ended' });
    await say(session, 'ask');
    const gate = (await drafts.waitFor({ type: 'permission_request' })).data as { requestId: string; title: string };
    expect(gate.title).toBe('An MCP server is asking');
    await session.respondPermission(gate.requestId, 'decline');
    await drafts.waitFor({ type: 'turn_ended', turnId: 'turn-2' });
    await expectComplete(session, fake);
  });

  it('plan-approval: shows the plan, and approving returns to the earlier level', async () => {
    const { fake, session, drafts } = await start('plan-approval', { level: 'auto_edit' });
    await session.setLevel('plan');
    await say(session, 'plan it');
    const request = await drafts.waitFor({ type: 'permission_request' });
    expect(drafts.items.find((d) => d.type === 'plan_document')?.data).toMatchObject({ markdown: 'THE-PLAN', status: 'ready' });
    await session.respondPermission((request.data as { requestId: string }).requestId, 'approve');
    await drafts.waitFor({ type: 'turn_ended' });
    expect(drafts.items.filter((d) => d.type === 'mode_changed').at(-1)?.data).toMatchObject({ level: 'auto_edit', nativeMode: 'interactive' });
    await expectComplete(session, fake);
  });

  it('subagent: its work sits under it, and its idle does not end the turn', async () => {
    const { fake, session, drafts } = await start('subagent', { level: 'full_access' });
    await say(session, 'delegate');
    await drafts.waitFor({ type: 'turn_ended' });
    const statuses = drafts.items.filter((d) => d.type === 'subagent').map((d) => (d.data as { status: string }).status);
    expect(statuses[0]).toBe('running');
    expect(statuses.at(-1)).toBe('completed');
    expect(drafts.items.filter((d) => d.type === 'turn_ended')).toHaveLength(1);
    const task = drafts.items.find((d) => d.type === 'tool_call' && (d.data as { toolName?: string }).toolName === 'task')?.data as { toolCallId: string };
    expect(drafts.items.find((d) => d.type === 'tool_call' && (d.data as { toolName?: string }).toolName === 'grep')?.data).toMatchObject({ subagentId: task.toolCallId });
    await expectComplete(session, fake);
  });

  it('died-mid-turn: the driver ends the session itself', async () => {
    const { session, drafts } = await start('died-mid-turn');
    await say(session, 'Reply with the word one.');
    expect(await drafts.waitFor({ type: 'turn_ended' })).toMatchObject({ data: { stopReason: 'error' } });
    // The crash is reported before the turn ends, and the session ends with the code (#4357).
    expect(await drafts.waitFor({ type: 'session_ended' })).toMatchObject({ data: { reason: 'error', exitCode: 1 } });
    const types = drafts.items.map((d) => d.type);
    const error = drafts.items.find((d) => d.type === 'error');
    expect(error?.data).toMatchObject({ code: 'process_exited', fatal: true, message: 'Copilot CLI exited with code 1: fatal: out of memory' });
    expect(types.indexOf('error')).toBeLessThan(types.indexOf('turn_ended'));
  });

  it('closing just after the connection breaks raises no unhandled rejection', async () => {
    const { session, fake } = await startWithoutTurns();
    await withBrokenPipe(session, async () => {
      const { server } = session as unknown as { server: { kill(): Promise<void> } };
      const closing = session.close();
      void server.kill();
      await closing;
      await new Promise((resolve) => setImmediate(resolve));
    });
    expect(await fake.waitForReport()).toMatchObject({ complete: true, mismatch: null, unexpected: [] });
  });

  it('a send just after the connection breaks fails through its own promise and leaves no stray rejection (#2706)', async () => {
    const { session, fake } = await startWithoutTurns();
    await withBrokenPipe(session, async () => {
      const sent = await say(session, 'Reply with the word one.').then((): null => null, (err: unknown) => err);
      // The caller's own failure is a normal error, never filtered.
      expect(sent).toBeTruthy();
      expect(isFailedCopilotWrite(sent)).toBe(false);
      // vscode-jsonrpc 10 only rejects the request's promise. 8.2.1 also left a
      // second, unhandled copy (failed-writes.ts).
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
    });
    await expectComplete(session, fake);
  });

  it('schema-drift: unknown events, fields and requests are tolerated, and the unknown request is refused', async () => {
    const { fake, session, drafts } = await start('schema-drift');
    await say(session, 'Reply with the word one.');
    expect(await drafts.waitFor({ type: 'turn_ended' })).toMatchObject({ data: { stopReason: 'end_turn' } });
    await say(session, 'Now reply with the word two.');
    await drafts.waitFor({ type: 'turn_ended' });
    expect(drafts.items.some((d) => d.type === 'error')).toBe(false);
    await expectComplete(session, fake);
  });
});
