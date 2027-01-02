import type { MobileCommand } from '../../shared/mobile-control';
import { AgentStoppingError } from './agent-runtime/agent-stopping';
import { assertDesktopChatAnswer } from '../../shared/desktop-mobile-commands';
import { PendingChatRequestError } from '../../shared/chat';
import permissionFixture from '../../../test/fixtures/annex-mobile/commands/chat.permission.json';
import questionFixture from '../../../test/fixtures/annex-mobile/commands/chat.question.json';
import { CodexChatEventMapper } from '../orchestrators/adapters/codex-chat-events';
import { commandApprovalRequest } from '../orchestrators/adapters/codex-protocol/__fixtures__/app-server-session';
vi.mock('./clubhouse-mcp/injection', () => ({ isInjectedClubhouseBridge: () => false }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
import receiptFixture from '../../../test/fixtures/annex-mobile/command-receipts-v1.json';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentRuntime, ChatEvent } from '../../shared/chat';
import { _forgetSentPermissionsForTest } from './annex-chat-bounds';
import { appLog } from './log-service';
import { MobileCommandService, MobileControlError, parseMobileCommand, executeChatCommand, pendingInteractions, MOBILE_COMMAND_DEADLINE_MS, MOBILE_COMMAND_DEADLINES, MOBILE_COMMAND_TTL_MS, MOBILE_COMMAND_WAIT_MS, chatControls } from './mobile-control';
import { _resetVoiceBusyForTesting, setDesktopVoiceBusy, setDispatcherChatIdCheck, setOtherVoiceBusy, VOICE_CALL_ACTIVE_MESSAGE } from './voice/voice-busy';

const command = (service: MobileCommandService, extra = {}) => ({ version: 1, epoch: service.epoch, commandId: 'cmd-1', type: 'chat.send', agentId: 'agent-1', sessionId: 'session-1', text: 'hello', ...extra });
const event = (type: string, data: object, seq = 1) => ({ v: 1, type, data, seq, agentId: 'agent-1', sessionId: 'session-1', ts: 1 }) as ChatEvent;
describe('provider control v2 request intent and replay', () => {
  const base = { version: 1, commandId: 'apply', epoch: 'e', type: 'agent.providerChange', agentId: 'a', provider: 'codex-cli', expectedState: 'opaque', contractVersion: 2 };
  it('preserves omitted, explicit-null and tagged default intent without enabling v2 implicitly', () => {
    expect(parseMobileCommand(base)).not.toHaveProperty('model');
    expect(parseMobileCommand({ ...base, effort: null, model: { kind: 'provider_default' } })).toMatchObject({ effort: null, model: { kind: 'provider_default' } });
    expect(parseMobileCommand({ ...base, model: { kind: 'selected', id: 'fixture' } })).toMatchObject({ model: { id: 'fixture' } });
    for (const model of ['default', null, { kind: 'selected', id: 'default' }, { kind: 'provider_default', id: 'surprise' }]) {
      expect(() => parseMobileCommand({ ...base, model })).toThrow(MobileControlError);
    }
    expect(() => parseMobileCommand({ ...base, contractVersion: undefined, effort: null })).toThrow('unsupported_version');
    expect(parseMobileCommand({ ...base, contractVersion: undefined })).not.toHaveProperty('model');
  });
  it('requires complete consistent saved settings and a host-issued precondition for start v2', () => {
    const expectedNextWake = { provider: 'codex-cli', providerOverride: null, model: { value: null, source: 'provider_default' }, effort: { value: null, source: 'provider_default' } };
    const start = { version: 1, epoch: 'e', commandId: 'start', type: 'agent.start', agentId: 'a', contractVersion: 2, expectedProvider: 'codex-cli', expectedState: 'wake-token', expectedNextWake };
    expect(parseMobileCommand(start)).toMatchObject({ expectedNextWake });
    for (const extra of [{ expectedState: undefined }, { expectedProvider: 'claude-code' }, { expectedNextWake: { ...expectedNextWake, providerOverride: undefined } }, { expectedNextWake: { ...expectedNextWake, model: { value: null, source: 'agent' } } }]) {
      expect(() => parseMobileCommand({ ...start, ...extra })).toThrow(MobileControlError);
    }
  });
  it('replays one receipt after a lost response and rejects altered intent under the same commandId', async () => {
    const service = new MobileCommandService(); const run = vi.fn(async () => ({ status: 'changed' }));
    const input = { ...base, epoch: service.epoch, effort: null, model: { kind: 'provider_default' } };
    const first = await service.execute('phone', input, run);
    expect(await service.execute('phone', { ...input, model: { kind: 'provider_default' } }, run)).toEqual(first);
    expect((await service.execute('phone', { ...input, effort: 'high' }, run)).body).toMatchObject({ error: { code: 'command_conflict' } });
    expect(run).toHaveBeenCalledOnce();
    service.reset();
    expect((await service.execute('phone', input, run)).body).toMatchObject({ error: { code: 'epoch_mismatch' } });
    expect(run).toHaveBeenCalledOnce();
  });
});
function runtime(events: ChatEvent[] = []): AgentRuntime {
  return { kind: 'chat', agentId: 'agent-1', isRunning: () => true, getSessionId: () => 'session-1',
    getState: () => 'idle', sendMessage: vi.fn().mockResolvedValue({ delivery: 'queued', messageId: 'message-1' }),
    interrupt: vi.fn().mockResolvedValue(undefined), readTranscript: vi.fn().mockResolvedValue({ kind: 'chat', events }),
    getPendingPermissionOptions: (requestId: string) => pendingInteractions(events).pendingPermissions.find((e) => e.data.requestId === requestId)?.data.options,
    respondPermission: vi.fn().mockResolvedValue(undefined), answerQuestion: vi.fn().mockResolvedValue(undefined), hasPendingQuestion: () => true,
  } as unknown as AgentRuntime;
}

describe('helperRouting.update parsing (#2671)', () => {
  const base = { version: 1, commandId: 'c1', epoch: 'e', type: 'helperRouting.update', revision: 'r1.0', scope: 'app' };

  it('takes cells or a reset, and needs one of them', () => {
    expect(parseMobileCommand({ ...base, cells: [{ provider: 'codex-cli', difficulty: 'easy', model: 'x', effort: null }] })).toMatchObject({ type: 'helperRouting.update' });
    expect(parseMobileCommand({ ...base, reset: {} })).toMatchObject({ reset: {} });
    expect(() => parseMobileCommand(base)).toThrow(MobileControlError);
  });

  it('accepts a Copilot-only Auto toggle without cells or the global Auto switch', () => {
    expect(parseMobileCommand({ ...base, copilotAuto: false })).toMatchObject({ copilotAuto: false });
    expect(parseMobileCommand({ ...base, copilotAuto: true })).toMatchObject({ copilotAuto: true });
    for (const copilotAuto of ['off', null, 0]) {
      expect(() => parseMobileCommand({ ...base, copilotAuto })).toThrow(MobileControlError);
    }
  });

  it('accepts only the bounded, non-relaxing budget schema and preserves old partial commands', () => {
    const autoBudgetPolicy = { version: 1, enabled: true, reserves: { 'claude-code': 10, 'codex-cli': 10 } };
    expect(parseMobileCommand({ ...base, autoBudgetPolicy })).toMatchObject({ autoBudgetPolicy });
    expect(parseMobileCommand({ ...base, auto: false })).not.toHaveProperty('autoBudgetPolicy');
    for (const invalid of [null, { ...autoBudgetPolicy, version: 2 }, { ...autoBudgetPolicy, relaxation: 5 },
      { ...autoBudgetPolicy, reserves: { ...autoBudgetPolicy.reserves, 'copilot-cli': 0 } }]) {
      expect(() => parseMobileCommand({ ...base, autoBudgetPolicy: invalid })).toThrow(MobileControlError);
    }
  });

  it.each([
    [{ cells: [] }],
    [{ cells: 'x' }],
    [{ cells: ['x'] }],
    [{ cells: Array.from({ length: 33 }, () => ({})) }],
    [{ reset: 'all' }],
    [{ reset: { a: 1, b: 2, c: 3 } }],
    [{ reset: {}, revision: 3 }],
    [{ reset: {}, scope: undefined }],
    [{ reset: {}, extra: true }],
  ])('refuses %j', (fields) => {
    expect(() => parseMobileCommand({ ...base, ...fields })).toThrow(MobileControlError);
  });
});

describe('agent.artifactPresentation.dismiss parsing', () => {
  const base = {
    version: 1,
    commandId: 'c1',
    epoch: 'e',
    type: 'agent.artifactPresentation.dismiss',
    agentId: 'agent-1',
    presentationId: 'pres-1',
  };

  it('accepts valid bounded agentId and presentationId', () => {
    expect(parseMobileCommand(base)).toEqual(base);
    expect(parseMobileCommand({ ...base, agentId: 'a'.repeat(256), presentationId: 'p'.repeat(256) })).toMatchObject({
      type: 'agent.artifactPresentation.dismiss',
    });
  });

  it.each([
    [{ agentId: '' }],
    [{ agentId: 'a'.repeat(257) }],
    [{ agentId: undefined }],
    [{ agentId: 123 }],
    [{ presentationId: '' }],
    [{ presentationId: 'p'.repeat(257) }],
    [{ presentationId: undefined }],
    [{ presentationId: null }],
    [{ extra: true }],
  ])('refuses invalid fields %j', (fields) => {
    expect(() => parseMobileCommand({ ...base, ...fields })).toThrow(MobileControlError);
  });
});

describe('mobile command receipts', () => {
  it('fails closed without a paired certificate principal', async () => {
    const service = new MobileCommandService(); const run = vi.fn();
    expect((await service.execute(undefined, command(service), run)).statusCode).toBe(403);
    expect(run).not.toHaveBeenCalled();
  });
  it('deduplicates concurrent requests and key ordering under the same peer', async () => {
    const service = new MobileCommandService(); let finish!: (value: unknown) => void;
    const run = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
    const first = service.execute('peer', command(service), run);
    const second = service.execute('peer', { text: 'hello', ...command(service) }, run);
    await Promise.resolve(); expect(run).toHaveBeenCalledTimes(1);
    finish({ delivery: 'queued' });
    expect(await first).toEqual(await second);
  });
  it.each([true, false])('keeps an overdue command queryable until it settles (success %s)', async (success) => {
    vi.useFakeTimers();
    try {
      const service = new MobileCommandService(Date.now, 1);
      service.epoch = receiptFixture.request.epoch as typeof service.epoch;
      const cmd = receiptFixture.request;
      let finish!: () => void;
      const run = vi.fn(() => new Promise<string>((resolve, reject) => {
        finish = () => success ? resolve('private result') : reject(new Error('handler failure'));
      }));
      const first = service.execute('peer', cmd, run);
      expect(service.lookup('other', cmd.epoch, cmd.commandId).statusCode).toBe(404);
      await vi.advanceTimersByTimeAsync(MOBILE_COMMAND_WAIT_MS);
      expect(await first).toEqual(receiptFixture.pending);
      expect(await service.execute('peer', cmd, run)).toEqual(await first);
      expect(service.lookup('peer', cmd.epoch, cmd.commandId)).toEqual(await first);
      expect((await service.execute('peer', { ...cmd, text: 'different' }, run)).statusCode).toBe(409);
      expect((await service.execute('peer', { ...cmd, commandId: 'other' }, run)).statusCode).toBe(429);
      finish();
      await vi.advanceTimersByTimeAsync(0);
      const final = await service.execute('peer', cmd, run);
      expect(final.body.status).toBe(success ? 'completed' : 'failed');
      expect(service.lookup('peer', cmd.epoch, cmd.commandId)).toEqual(success ? receiptFixture.completedLookup : receiptFixture.failedLookup);
      await vi.advanceTimersByTimeAsync(MOBILE_COMMAND_TTL_MS + 1);
      expect(service.lookup('peer', cmd.epoch, cmd.commandId).statusCode).toBe(404);
      service.reset();
      expect(service.lookup('peer', cmd.epoch, cmd.commandId).statusCode).toBe(409);
      expect(run).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });
  it('withholds a receipt and refuses to rerun the intent after pairing replacement', async () => {
    const service = new MobileCommandService();
    const cmd = command(service);
    const run = vi.fn().mockResolvedValue({});
    await service.execute('peer', cmd, run, 'mobile', 'original-pairing');
    expect(service.lookup('peer', cmd.epoch, cmd.commandId, 'replacement-pairing').statusCode).toBe(404);
    expect((await service.execute('peer', cmd, run, 'mobile', 'replacement-pairing')).statusCode).toBe(409);
    expect(run).toHaveBeenCalledOnce();
  });
  it('rejects ID reuse with different content but scopes IDs to a peer', async () => {
    const service = new MobileCommandService(); const run = vi.fn().mockResolvedValue({});
    await service.execute('a', command(service), run);
    expect((await service.execute('a', command(service, { text: 'other' }), run)).body.error?.code).toBe('command_conflict');
    expect((await service.execute('b', command(service), run)).statusCode).toBe(200);
    expect(run).toHaveBeenCalledTimes(2);
  });
  it('retains failures to avoid duplicate partial effects and does not expose exceptions', async () => {
    const service = new MobileCommandService(); const run = vi.fn().mockRejectedValue(new Error('/secret/path token=value'));
    const first = await service.execute('a', command(service), run);
    expect(first.body.status).toBe('failed'); expect(first.body.error?.code).toBe('command_failed');
    expect(await service.execute('a', command(service), run)).toEqual(first); expect(run).toHaveBeenCalledTimes(1);
    run.mockResolvedValueOnce({ delivery: 'prompt' });
    const next = await service.execute('a', command(service, { commandId: 'cmd-2', text: 'next distinct message' }), run);
    expect(next.body.status).toBe('completed');
    expect(await service.execute('a', command(service), run)).toEqual(first);
    expect(run).toHaveBeenCalledTimes(2);
  });
  it('rejects stale epochs after host restart before dispatch', async () => {
    const service = new MobileCommandService(); const old = command(service); service.reset(); const run = vi.fn();
    expect((await service.execute('a', old, run)).body.error?.code).toBe('epoch_mismatch'); expect(run).not.toHaveBeenCalled();
  });
  it('settles an unsettled handler as failed/command_timeout at its deadline, logs once, preserves the receipt on late settlement, and prunes after 1 TTL', async () => {
    vi.useFakeTimers();
    try {
      const service = new MobileCommandService(Date.now);
      const secretText = 'top-secret-user-prompt-4502';
      const cmd = command(service, { commandId: 'cmd-hang', text: secretText });
      let lateResolve!: (value: unknown) => void;
      const run = vi.fn(() => new Promise((resolve) => { lateResolve = resolve; }));

      const first = service.execute('peer', cmd, run);
      await vi.advanceTimersByTimeAsync(MOBILE_COMMAND_WAIT_MS);
      expect(await first).toEqual({
        statusCode: 202,
        body: { version: 1, commandId: 'cmd-hang', epoch: service.epoch, status: 'pending' },
      });
      expect(service.lookup('peer', service.epoch, 'cmd-hang')).toEqual({
        statusCode: 202,
        body: { version: 1, commandId: 'cmd-hang', epoch: service.epoch, status: 'pending' },
      });
      expect(appLog).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(MOBILE_COMMAND_DEADLINE_MS - MOBILE_COMMAND_WAIT_MS);
      expect(vi.getTimerCount()).toBe(0);

      const expectedTimeout = {
        statusCode: 504,
        body: {
          version: 1,
          commandId: 'cmd-hang',
          epoch: service.epoch,
          status: 'failed',
          error: { code: 'command_timeout', message: 'command_timeout' },
        },
      };
      expect(service.lookup('peer', service.epoch, 'cmd-hang')).toEqual({
        statusCode: 200,
        body: { version: 1, commandId: 'cmd-hang', epoch: service.epoch, status: 'failed' },
      });
      expect(await service.execute('peer', cmd, run)).toEqual(expectedTimeout);
      expect(run).toHaveBeenCalledOnce();

      // Logged once via core:annex warn with type + elapsedMs and no payload/secrets.
      expect(appLog).toHaveBeenCalledTimes(1);
      expect(appLog).toHaveBeenCalledWith('core:annex', 'warn', expect.any(String), {
        meta: { type: 'chat.send', elapsedMs: MOBILE_COMMAND_DEADLINE_MS },
      });
      expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain(secretText);

      // A late resolution after timeout must not overwrite the timeout receipt or extend its TTL.
      lateResolve({ delivery: 'prompt', messageId: 'late-msg' });
      await vi.advanceTimersByTimeAsync(0);
      expect(await service.execute('peer', cmd, run)).toEqual(expectedTimeout);
      expect(service.lookup('peer', service.epoch, 'cmd-hang')).toEqual({
        statusCode: 200,
        body: { version: 1, commandId: 'cmd-hang', epoch: service.epoch, status: 'failed' },
      });
      expect(appLog).toHaveBeenCalledTimes(1);

      // After 1 TTL the entry expires and is pruned.
      await vi.advanceTimersByTimeAsync(MOBILE_COMMAND_TTL_MS + 1);
      expect(service.lookup('peer', service.epoch, 'cmd-hang').statusCode).toBe(404);
      const runFresh = vi.fn().mockResolvedValue({ delivery: 'prompt' });
      expect((await service.execute('peer', cmd, runFresh)).statusCode).toBe(200);
      expect(runFresh).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });
  it('uses per-type longer deadline for app.update.check and clears all timers on early settle or reset', async () => {
    vi.useFakeTimers();
    try {
      const service = new MobileCommandService(Date.now);
      const updateCmd = { version: 1, epoch: service.epoch, commandId: 'cmd-update', type: 'app.update.check' };
      const updateRun = vi.fn(() => new Promise(() => {}));
      const pending = service.execute('peer', updateCmd, updateRun);
      await vi.advanceTimersByTimeAsync(MOBILE_COMMAND_WAIT_MS);
      expect((await pending).body.status).toBe('pending');

      // Still pending after the default deadline (120s), times out at app.update.check's deadline (300s).
      await vi.advanceTimersByTimeAsync(MOBILE_COMMAND_DEADLINE_MS - MOBILE_COMMAND_WAIT_MS);
      expect(service.lookup('peer', service.epoch, 'cmd-update').statusCode).toBe(202);
      const updateDeadline = MOBILE_COMMAND_DEADLINES['app.update.check']!;
      await vi.advanceTimersByTimeAsync(updateDeadline - MOBILE_COMMAND_DEADLINE_MS);
      expect(service.lookup('peer', service.epoch, 'cmd-update')).toEqual({
        statusCode: 200,
        body: { version: 1, commandId: 'cmd-update', epoch: service.epoch, status: 'failed' },
      });
      expect(appLog).toHaveBeenCalledTimes(1);
      expect(appLog).toHaveBeenCalledWith('core:annex', 'warn', expect.any(String), {
        meta: { type: 'app.update.check', elapsedMs: updateDeadline },
      });
      expect(vi.getTimerCount()).toBe(0);

      // Early settlement leaves zero leaked timers.
      expect((await service.execute('peer', command(service, { commandId: 'cmd-fast' }), async () => ({ ok: true }))).statusCode).toBe(200);
      expect(vi.getTimerCount()).toBe(0);

      // reset() clears in-flight wait and deadline timers without logging timeout.
      let lateReject!: (err: Error) => void;
      const stuck = service.execute('peer', command(service, { commandId: 'cmd-reset' }), () => new Promise((_, reject) => { lateReject = reject; }));
      expect(vi.getTimerCount()).toBe(2);
      service.reset();
      expect(vi.getTimerCount()).toBe(0);
      expect((await stuck).body.status).toBe('pending');
      lateReject(new Error('late failure after reset'));
      await vi.advanceTimersByTimeAsync(0);
      expect(appLog).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });
  it('enforces per-device capacity so one device cannot exhaust the pool for others, while keeping the global cap as a backstop', async () => {
    const service = new MobileCommandService(Date.now, 3, { perPrincipalCapacity: 2 });
    const run = vi.fn().mockResolvedValue({ ok: true });

    expect((await service.execute('device-a', command(service, { commandId: 'a-1' }), run)).statusCode).toBe(200);
    expect((await service.execute('device-a', command(service, { commandId: 'a-2' }), run)).statusCode).toBe(200);
    const capped = await service.execute('device-a', command(service, { commandId: 'a-3' }), run);
    expect(capped).toMatchObject({ statusCode: 429, body: { status: 'rejected', error: { code: 'command_capacity' } } });

    // Device B is still accepted because only device A hit its per-device cap.
    expect((await service.execute('device-b', command(service, { commandId: 'b-1' }), run)).statusCode).toBe(200);

    // Global cap (3) still protects total capacity across devices.
    const globalCapped = await service.execute('device-c', command(service, { commandId: 'c-1' }), run);
    expect(globalCapped).toMatchObject({ statusCode: 429, body: { status: 'rejected', error: { code: 'command_capacity' } } });
    expect(run).toHaveBeenCalledTimes(3);
  });
  it('rejects at capacity instead of dropping valid receipts; expires settled and timed-out commands after TTL while never evicting in-flight entries inside their deadline', async () => {
    vi.useFakeTimers();
    try {
      const service = new MobileCommandService(Date.now, 1, { defaultDeadlineMs: 30_000 });
      const run = vi.fn().mockResolvedValue({});

      // Settled command fills capacity until TTL expires.
      await service.execute('a', command(service, { commandId: 'settled-1' }), run);
      expect((await service.execute('a', command(service, { commandId: 'cmd-2' }), run)).statusCode).toBe(429);
      await vi.advanceTimersByTimeAsync(MOBILE_COMMAND_TTL_MS + 1);
      expect((await service.execute('a', command(service, { commandId: 'cmd-2' }), run)).statusCode).toBe(200);

      // Expire cmd-2, then start an in-flight command that hangs past the 15s wait.
      await vi.advanceTimersByTimeAsync(MOBILE_COMMAND_TTL_MS + 1);
      const hanging = service.execute('a', command(service, { commandId: 'hang-1' }), () => new Promise(() => {}));
      await vi.advanceTimersByTimeAsync(MOBILE_COMMAND_WAIT_MS);
      expect((await hanging).statusCode).toBe(202);

      // Inside its deadline, the in-flight entry is never evicted.
      await vi.advanceTimersByTimeAsync(10_000);
      expect((await service.execute('a', command(service, { commandId: 'after-hang' }), run)).statusCode).toBe(429);

      // At its deadline (30s total), it settles as failed/command_timeout and still occupies capacity for 1 TTL.
      await vi.advanceTimersByTimeAsync(5_000);
      expect((await service.execute('a', command(service, { commandId: 'hang-1' }), run)).body).toMatchObject({
        status: 'failed',
        error: { code: 'command_timeout' },
      });
      expect((await service.execute('a', command(service, { commandId: 'after-hang' }), run)).statusCode).toBe(429);

      // After 1 TTL from timeout settlement, the timed-out entry is pruned and new commands are accepted.
      await vi.advanceTimersByTimeAsync(MOBILE_COMMAND_TTL_MS + 1);
      expect((await service.execute('a', command(service, { commandId: 'after-hang' }), run)).statusCode).toBe(200);
    } finally { vi.useRealTimers(); }
  });
  it('preserves unknown conflict diagnostics and failed replay disposition even when saved and proposed are equal', async () => {
    const service = new MobileCommandService();
    const request = { version: 1, epoch: service.epoch, commandId: 'future-conflict', type: 'agent.providerChange', agentId: 'a', provider: 'codex-cli', contractVersion: 2, expectedState: '1'.repeat(64) };
    const same = { provider: 'codex-cli', providerOverride: 'codex-cli', model: { value: null, source: 'provider_default' }, effort: { value: null, source: 'provider_default' } };
    const transition = { status: 'committed_state_conflict', persisted: true, requestedSelectionSaved: false, conflicts: ['future_unknown_dimension'], saved: same, proposed: same, nextWake: 'fresh_read_and_review_required' };
    const run = vi.fn(async () => { throw new MobileControlError('apply_committed_state_conflict', 409, 'failed', undefined, { transition }); });
    const response = await service.execute('peer', request, run);
    expect(response).toMatchObject({ statusCode: 409, body: { status: 'failed', error: { code: 'apply_committed_state_conflict' }, transition } });
    expect(response.body).not.toHaveProperty('result'); expect(response.body.transition).not.toHaveProperty('expectedState');
    expect(await service.execute('peer', request, run)).toEqual(response); expect(run).toHaveBeenCalledTimes(1);
  });
  it('returns structured expected failures', async () => {
    const service = new MobileCommandService();
    expect((await service.execute('a', command(service), async () => { throw new MobileControlError('session_mismatch'); })).body.status).toBe('rejected');
  });
});

describe('mobile validation and chat dispatch', () => {
  // The fixtures are stamped ts 1, so the record has to cover them, as if sent since start.
  beforeEach(() => _forgetSentPermissionsForTest(0));
  it.each([null, [], { commandId: null }, { version: 2 }, { type: 'shell.exec' }, { text: '' }, { delivery: 'force' }, { freeAgentMode: true }, { text: 'x'.repeat(65537) }])('rejects malformed or escalating input %j', (bad) => {
    const service = new MobileCommandService();
    expect(() => parseMobileCommand(bad === null || Array.isArray(bad) ? bad : { ...command(service), ...bad })).toThrow();
  });
  describe('chat.question answers limits (#2676)', () => {
    const question = (answers: unknown) => ({ version: 1, epoch: 'e', commandId: 'c', type: 'chat.question', agentId: 'agent-1', sessionId: 'session-1', requestId: 'q1', answers });
    const refused = (answers: unknown) => expect(() => parseMobileCommand(question(answers))).toThrow(MobileControlError);
    const keys = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`q${i}`, 'a']));

    it.each([
      ['ASCII', 'q'.repeat(65536)],
      ['two-byte', 'é'.repeat(65536)],
      ['three-byte', '€'.repeat(65536)],
      ['four-byte, two units each', '😀'.repeat(32768)],
    ])('accepts a %s question id of 65536 UTF-16 units', (_name, id) => {
      expect(id).toHaveLength(65536);
      const answers = { [id]: 'a' };
      expect(parseMobileCommand(question(answers))).toMatchObject({ answers });
    });
    it.each([
      ['ASCII', 'q'.repeat(65537)],
      ['two-byte', 'é'.repeat(65537)],
      ['three-byte', '€'.repeat(65537)],
      ['four-byte, past the limit by one unit', `${'😀'.repeat(32768)}q`],
    ])('refuses a %s question id of 65537 UTF-16 units', (_name, id) => {
      expect(id).toHaveLength(65537);
      refused({ [id]: 'a' });
    });
    it('refuses an empty question id', () => refused({ '': 'a' }));
    it('keeps the limits on answers, in size and in number', () => {
      expect(() => parseMobileCommand(question({ q: 'a'.repeat(65536) }))).not.toThrow();
      refused({ q: 'a'.repeat(65537) });
      expect(() => parseMobileCommand(question({ q: Array(100).fill('a') }))).not.toThrow();
      refused({ q: Array(101).fill('a') });
      expect(() => parseMobileCommand(question(keys(100)))).not.toThrow();
      refused(keys(101));
    });
    it('hands ids of 349 and 212 characters in one command to answerQuestion, in full and exactly as sent', async () => {
      const long = `  Keep\u00a0this exact ${'x'.repeat(349 - 21)}?  `;
      const shorter = `\tKeep é this too ${'y'.repeat(212 - 18)}\n`;
      expect([long.length, shorter.length]).toEqual([349, 212]);
      const answers = { [long]: ['one', 'two'], [shorter]: 'three' };
      const active = runtime([event('question', { requestId: 'q1', questions: [{ id: long, prompt: long }, { id: shorter, prompt: shorter }] })]);
      const service = new MobileCommandService();
      const response = await service.execute('peer', { ...question(answers), epoch: service.epoch }, (c) => executeChatCommand(c as Extract<typeof c, { sessionId: string }>, active, async () => true));
      expect(response.statusCode).toBe(200);
      expect(active.answerQuestion).toHaveBeenCalledWith('q1', answers);
      expect(Object.keys(vi.mocked(active.answerQuestion).mock.calls[0][1])).toEqual([long, shorter]);
    });
  });
  it('parses project.setPinned and project.setInactive, with a boolean and nothing else (#2458)', () => {
    const head = { version: 1, epoch: 'e', commandId: 'c' };
    expect(parseMobileCommand({ ...head, type: 'project.setPinned', projectId: 'p', pinned: true })).toMatchObject({ pinned: true });
    expect(parseMobileCommand({ ...head, type: 'project.setInactive', projectId: 'p', inactive: false })).toMatchObject({ inactive: false });
    for (const bad of [
      { type: 'project.setPinned', projectId: 'p' },
      { type: 'project.setPinned', projectId: 'p', pinned: 'yes' },
      { type: 'project.setPinned', projectId: '', pinned: true },
      { type: 'project.setInactive', projectId: 'p', inactive: true, at: 1 },
      { type: 'project.setInactive', projectId: 'p', pinned: true },
    ]) expect(() => parseMobileCommand({ ...head, ...bad })).toThrow(MobileControlError);
  });
  it('parses quick.dismiss and quick.clear, with ids and nothing else (#2467)', () => {
    const head = { version: 1, epoch: 'e', commandId: 'c' };
    expect(parseMobileCommand({ ...head, type: 'quick.dismiss', projectId: 'p', agentId: 'quick_1' })).toMatchObject({ projectId: 'p', agentId: 'quick_1' });
    expect(parseMobileCommand({ ...head, type: 'quick.clear', projectId: 'p' })).toMatchObject({ type: 'quick.clear', projectId: 'p' });
    for (const bad of [
      { type: 'quick.dismiss', projectId: 'p' },
      { type: 'quick.dismiss', projectId: 'p', agentId: '' },
      { type: 'quick.dismiss', projectId: 'p', agentId: 7 },
      { type: 'quick.clear' },
      { type: 'quick.clear', projectId: 'p', agentId: 'quick_1' },
    ]) expect(() => parseMobileCommand({ ...head, ...bad })).toThrow(MobileControlError);
  });
  it('parses the Dispatcher settings commands, with at least one field and confirmations required (#3206)', () => {
    const head = { version: 1, epoch: 'e', commandId: 'c' };
    expect(parseMobileCommand({ ...head, type: 'dispatcher.update', behavior: 'light', emoji: null, personality: { preset: 'friendly' } })).toMatchObject({ emoji: null });
    expect(parseMobileCommand({ ...head, type: 'dispatcher.setModels', byHand: true })).toMatchObject({ byHand: true });
    expect(parseMobileCommand({ ...head, type: 'dispatcher.setModels', role: 'chat', effort: null, contextWindow: null })).toMatchObject({ contextWindow: null });
    expect(parseMobileCommand({ ...head, type: 'dispatcher.clearChat', expectedState: 'abc' })).toMatchObject({ expectedState: 'abc' });
    expect(parseMobileCommand({ ...head, type: 'dispatcher.forgetEverything', expectedState: 'abc' })).toMatchObject({ expectedState: 'abc' });
    for (const bad of [
      { type: 'dispatcher.update' },
      { type: 'dispatcher.update', personality: {} },
      { type: 'dispatcher.update', personality: { text: 'x', voice: 'loud' } },
      { type: 'dispatcher.update', personality: 'friendly' },
      { type: 'dispatcher.update', name: 'x', model: 'opus' },
      { type: 'dispatcher.setModels' },
      { type: 'dispatcher.setModels', byHand: 'yes' },
      { type: 'dispatcher.clearChat' },
      { type: 'dispatcher.clearChat', expectedState: '' },
      { type: 'dispatcher.forgetEverything', expectedState: 'abc', all: true },
      { type: 'agent.update', agentId: 'a', access: 'root' },
      { type: 'agent.create', projectId: 'p', name: 'n', color: 'indigo', access: 7 },
    ]) expect(() => parseMobileCommand({ ...head, ...bad })).toThrow(MobileControlError);
    expect(parseMobileCommand({ ...head, type: 'agent.update', agentId: 'a', access: 'auto_edit' })).toMatchObject({ access: 'auto_edit' });
  });
  it('parses helper.approve and helper.decline (#159)', () => {
    const service = new MobileCommandService();
    const base = { version: 1, epoch: service.epoch, commandId: 'h-1' };
    expect(parseMobileCommand({ ...base, type: 'helper.approve', requestId: 'hdispose_1', force: true })).toMatchObject({ type: 'helper.approve', force: true });
    for (const followUp of ['recheck', 'sleep']) expect(parseMobileCommand({ ...base, type: 'helper.approve', requestId: 'hdispose_1', followUp })).toMatchObject({ followUp });
    expect(parseMobileCommand({ ...base, type: 'helper.approve', requestId: 'hstart_1' })).toMatchObject({ requestId: 'hstart_1' });
    expect(parseMobileCommand({ ...base, type: 'helper.decline', requestId: 'hstart_1' })).toMatchObject({ type: 'helper.decline' });
    for (const bad of [
      { type: 'helper.approve' },
      { type: 'helper.approve', requestId: '' },
      { type: 'helper.approve', requestId: 'hstart_1', force: 'yes' },
      { type: 'helper.approve', requestId: 'hdispose_1', followUp: 'delete' },
      { type: 'helper.decline', requestId: 'hstart_1', force: true },
      { type: 'helper.approve', requestId: 'hstart_1', helperId: 'h' },
    ]) expect(() => parseMobileCommand({ ...base, ...bad })).toThrow(MobileControlError);
  });
  it('preserves requested delivery and reports actual delivery', async () => {
    const service = new MobileCommandService(); const rt = runtime();
    const cmd = parseMobileCommand(command(service, { delivery: 'steer' }));
    expect(await executeChatCommand(cmd as any, rt, async () => true)).toEqual({ delivery: 'queued', messageId: 'message-1' });
    expect(rt.sendMessage).toHaveBeenCalledWith([{ type: 'text', text: 'hello' }], { source: 'annex', delivery: 'steer', clientCommandId: 'cmd-1' });
  });
  it.each(['/clear', ' /clear \n'])('executes bare %s as a fresh host context without sending a prompt', async (text) => {
    const rt = runtime(); rt.clearContext = vi.fn().mockResolvedValue(undefined);
    const cmd = parseMobileCommand(command(new MobileCommandService(), { text }));
    await expect(executeChatCommand(cmd as any, rt, async () => true)).resolves.toEqual({ delivery: 'prompt' });
    expect(rt.clearContext).toHaveBeenCalledOnce();
    expect(rt.sendMessage).not.toHaveBeenCalled();
  });
  it('propagates a host clear failure without claiming delivery or falling through to send', async () => {
    const rt = runtime(); rt.clearContext = vi.fn().mockRejectedValue(new Error('Host clear failed'));
    const cmd = parseMobileCommand(command(new MobileCommandService(), { text: '/clear' }));
    await expect(executeChatCommand(cmd as any, rt, async () => true)).rejects.toThrow('Host clear failed');
    expect(rt.sendMessage).not.toHaveBeenCalled();
  });
  it.each(['stale_session', 'authorization', 'can_send', 'session_changed_during_check'] as const)('blocks bare clear before mutation when %s', async (failure) => {
    const rt = runtime(); rt.clearContext = vi.fn();
    const cmd = parseMobileCommand(command(new MobileCommandService(), { text: '/clear', ...(failure === 'stale_session' && { sessionId: 'old-session' }) }));
    let authorizationChecks = 0;
    const assertCurrent = () => { if (failure === 'authorization' && ++authorizationChecks === 2) throw new MobileControlError('authorization_revoked', 403); };
    const canSend = async () => {
      if (failure === 'session_changed_during_check') rt.getSessionId = () => 'replacement-session';
      return failure !== 'can_send';
    };
    const code = failure === 'authorization' ? 'authorization_revoked' : failure === 'can_send' ? 'revert_in_progress' : 'session_mismatch';
    await expect(executeChatCommand(cmd as any, rt, canSend, assertCurrent)).rejects.toMatchObject({ code });
    expect(rt.clearContext).not.toHaveBeenCalled();
    expect(rt.sendMessage).not.toHaveBeenCalled();
  });
  it.each(['/compact', '/compact focus on tests', '/clear please', 'explain /clear'])('keeps %s as a guarded host message', async (text) => {
    const rt = runtime(); rt.clearContext = vi.fn();
    const cmd = parseMobileCommand(command(new MobileCommandService(), { text }));
    await executeChatCommand(cmd as any, rt, async () => true);
    expect(rt.clearContext).not.toHaveBeenCalled();
    expect(rt.sendMessage).toHaveBeenCalledWith([{ type: 'text', text }], { source: 'annex', delivery: 'auto', clientCommandId: 'cmd-1' });
  });
  it('keeps attached clear as a message and resolves its images without clearing context', async () => {
    const rt = runtime(); rt.clearContext = vi.fn(); rt.getCapabilities = () => ({ images: true }) as never;
    const image = { type: 'image', mimeType: 'image/png', path: '/staged/host.png' } as const;
    const cmd = parseMobileCommand(command(new MobileCommandService(), { text: '/clear', attachmentIds: ['att-1'] }));
    await executeChatCommand(cmd as any, rt, async () => true, () => {}, async () => [image]);
    expect(rt.clearContext).not.toHaveBeenCalled();
    expect(rt.sendMessage).toHaveBeenCalledWith([{ type: 'text', text: '/clear' }, image], expect.objectContaining({ source: 'annex' }));
  });
  it.each([{ attachmentIds: [] }, { attachmentIds: 'a' }, { attachmentIds: [''] }, { attachmentIds: ['a', 'a'] },
    { attachmentIds: Array.from({ length: 11 }, (_, i) => `a${i}`) }, { attachmentIds: ['x'.repeat(129)] }, { text: '', attachmentIds: [] },
  ])('rejects malformed attachmentIds %j', (bad) => {
    expect(() => parseMobileCommand({ ...command(new MobileCommandService()), ...bad })).toThrow();
  });
  it('sends image-only and captioned messages with resolved attachments (#2453)', async () => {
    const service = new MobileCommandService();
    const rt = Object.assign(runtime(), { getCapabilities: () => ({ images: true }) });
    const image = { type: 'image', mimeType: 'image/png', path: '/staged/x.png' } as const;
    const resolve = vi.fn().mockResolvedValue([image]);
    const imageOnly = parseMobileCommand(command(service, { text: '', attachmentIds: ['att-1'] }));
    await executeChatCommand(imageOnly as any, rt, async () => true, () => {}, resolve);
    expect(resolve).toHaveBeenCalledWith(['att-1'], { images: true });
    expect(rt.sendMessage).toHaveBeenLastCalledWith([image], { source: 'annex', delivery: 'auto', clientCommandId: 'cmd-1' });
    const captioned = parseMobileCommand(command(service, { attachmentIds: ['att-1'] }));
    await executeChatCommand(captioned as any, rt, async () => true, () => {}, resolve);
    expect(rt.sendMessage).toHaveBeenLastCalledWith([{ type: 'text', text: 'hello' }, image], expect.anything());
  });
  it('refuses image attachments without image support while allowing non-image file attachments (#4668)', async () => {
    const cmd = parseMobileCommand(command(new MobileCommandService(), { attachmentIds: ['att-1'] }));
    const image = { type: 'image', mimeType: 'image/png', path: '/staged/x.png' } as const;
    const file = { type: 'file', path: '/staged/notes.txt', name: 'notes.txt' } as const;
    for (const caps of [undefined, { images: false }]) {
      const rt = Object.assign(runtime(), { getCapabilities: () => caps });
      const resolveImage = vi.fn().mockResolvedValue([image]);
      await expect(executeChatCommand(cmd as any, rt, async () => true, () => {}, resolveImage)).rejects.toMatchObject({ code: 'images_not_supported' });
      expect(rt.sendMessage).not.toHaveBeenCalled();

      const resolveImageErr = vi.fn().mockRejectedValue(new MobileControlError('images_not_supported'));
      await expect(executeChatCommand(cmd as any, rt, async () => true, () => {}, resolveImageErr)).rejects.toMatchObject({ code: 'images_not_supported' });
      expect(rt.sendMessage).not.toHaveBeenCalled();

      const resolveFile = vi.fn().mockResolvedValue([file]);
      await executeChatCommand(cmd as any, rt, async () => true, () => {}, resolveFile);
      expect(rt.sendMessage).toHaveBeenCalledWith([{ type: 'text', text: 'hello' }, file], expect.objectContaining({ source: 'annex' }));
    }
    const rt = Object.assign(runtime(), { getCapabilities: () => ({ images: true }) });
    const failing = vi.fn().mockRejectedValue(new Error('/Users/me/secret.png moved'));
    const err = await executeChatCommand(cmd as any, rt, async () => true, () => {}, failing).catch((e) => e);
    expect(err).toMatchObject({ code: 'attachment_unavailable' });
    expect(err.message).not.toContain('/Users');
    expect(rt.sendMessage).not.toHaveBeenCalled();
  });
  it('fingerprints attachmentIds: a retry with other images is a conflict', async () => {
    const service = new MobileCommandService(); const run = vi.fn().mockResolvedValue({});
    const first = await service.execute('a', command(service, { attachmentIds: ['x', 'y'] }), run);
    expect(await service.execute('a', command(service, { attachmentIds: ['x', 'y'] }), run)).toEqual(first);
    expect((await service.execute('a', command(service, { attachmentIds: ['y', 'x'] }), run)).body.error?.code).toBe('command_conflict');
    expect((await service.execute('a', command(service), run)).body.error?.code).toBe('command_conflict');
    expect(run).toHaveBeenCalledTimes(1);
  });
  it('does not fall through to terminal input', async () => {
    const cmd = command(new MobileCommandService()); const rt = runtime(); Object.assign(rt, { kind: 'pty' });
    await expect(executeChatCommand(cmd as any, rt, async () => true)).rejects.toMatchObject({ code: 'not_chat' });
    expect(rt.sendMessage).not.toHaveBeenCalled();
  });
  it('rejects stale sessions and revert races', async () => {
    const rt = runtime(); const cmd = command(new MobileCommandService());
    await expect(executeChatCommand({ ...cmd, sessionId: 'stale' } as any, rt, async () => true)).rejects.toMatchObject({ code: 'session_mismatch' });
    await expect(executeChatCommand(cmd as any, rt, async () => false)).rejects.toMatchObject({ code: 'revert_in_progress' });
    expect(rt.sendMessage).not.toHaveBeenCalled();
  });
  it('interrupts the turn without stopping the agent', async () => {
    const rt = runtime(); const cmd = command(new MobileCommandService(), { type: 'chat.interrupt' });
    await executeChatCommand(cmd as any, rt, async () => true); expect(rt.interrupt).toHaveBeenCalledOnce();
  });
  it('requires an exact pending option and answers persistent ones as the approval dock does', async () => {
    const options = [{ optionId: 'once', kind: 'allow_once' }, { optionId: 'session', kind: 'allow_session' }, { optionId: 'always', kind: 'allow_always' }, { optionId: 'never', kind: 'reject_always' }];
    const rt = runtime([event('permission_request', { requestId: 'p', options })]);
    const cmd = command(new MobileCommandService(), { type: 'chat.permission', requestId: 'p', optionId: 'always' });
    await expect(executeChatCommand({ ...cmd, optionId: 'bogus' } as any, rt, async () => true)).rejects.toMatchObject({ code: 'pending_request_not_found' });
    for (const { optionId } of options) {
      expect(await executeChatCommand({ ...cmd, optionId } as any, rt, async () => true)).toEqual({ answered: true, requestId: 'p' });
    }
    expect(vi.mocked(rt.respondPermission).mock.calls).toEqual(options.map((o) => ['p', o.optionId]));
  });
  it('forwards deny feedback and edited input only when the live provider supports them', async () => {
    const options = [{ optionId: 'once', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }];
    const rt = runtime([event('permission_request', { requestId: 'p', toolName: 'ExitPlanMode', rawInput: { plan: 'Original plan', permissionMode: 'acceptEdits' }, options })]);
    rt.getCapabilities = () => ({ permissionExtras: { denyMessage: true, updatedInput: true } }) as never;
    const base = { version: 1, epoch: 'e', commandId: 'feedback', agentId: 'agent-1', sessionId: 'session-1', type: 'chat.permission', requestId: 'p', optionId: 'no', extras: { message: 'Please revise' } };
    expect(parseMobileCommand(base)).toMatchObject({ extras: { message: 'Please revise' } });
    await executeChatCommand(base as any, rt, async () => true);
    expect(rt.respondPermission).toHaveBeenLastCalledWith('p', 'no', { message: 'Please revise' });
    for (const extras of [{}, { message: '' }, { message: '   ' }]) {
      await executeChatCommand({ ...base, extras } as any, rt, async () => true);
      expect(rt.respondPermission).toHaveBeenLastCalledWith('p', 'no');
    }
    const edited = { ...base, optionId: 'once', extras: { updatedInput: { plan: 'Reviewed edits' } } };
    await executeChatCommand(edited as any, rt, async () => true);
    expect(rt.respondPermission).toHaveBeenLastCalledWith('p', 'once', { updatedInput: { plan: 'Reviewed edits', permissionMode: 'acceptEdits' } });
    await executeChatCommand({ ...base, extras: { message: '  Please revise  ' } } as any, rt, async () => true);
    expect(rt.respondPermission).toHaveBeenLastCalledWith('p', 'no', { message: 'Please revise' });
    await expect(executeChatCommand({ ...base, extras: { message: 'x'.repeat(16 * 1024 + 1) } } as any, rt, async () => true)).rejects.toMatchObject({ code: 'permission_extra_not_supported' });
    await expect(executeChatCommand({ ...base, optionId: 'once' } as any, rt, async () => true)).rejects.toMatchObject({ code: 'permission_extra_not_supported' });
    rt.getCapabilities = () => ({}) as never;
    await expect(executeChatCommand(base as any, rt, async () => true)).rejects.toMatchObject({ code: 'permission_extra_not_supported' });
    expect(() => parseMobileCommand({ ...base, extras: { message: 7 } })).toThrow('invalid_command');
    expect(() => parseMobileCommand({ ...base, extras: { unknown: true } })).toThrow('invalid_command');
  });

  it('refuses arbitrary tool replacement inputs, malformed edits and oversized plan text', async () => {
    const options = [{ optionId: 'once', kind: 'allow_once' }];
    const permission = (toolName: string) => runtime([event('permission_request', { requestId: 'p', toolName, rawInput: { command: 'ls', plan: 'Original' }, options })]);
    const base = command(new MobileCommandService(), { type: 'chat.permission', requestId: 'p', optionId: 'once' });
    for (const [toolName, updatedInput] of [
      ['Bash', { command: 'different command' }], ['Bash', { plan: 'Not a plan tool' }], ['Write', { plan: 'Not a plan tool' }],
      ['ExitPlanMode', 'not an object'], ['ExitPlanMode', null], ['ExitPlanMode', []], ['ExitPlanMode', { plan: 7 }],
      ['ExitPlanMode', { plan: 'text', command: 'injected' }], ['ExitPlanMode', { plan: ' ' }],
      ['ExitPlanMode', { plan: 'x'.repeat(256 * 1024 + 1) }],
    ] as const) {
      const rt = permission(toolName);
      rt.getCapabilities = () => ({ permissionExtras: { denyMessage: true, updatedInput: true } }) as never;
      await expect(executeChatCommand({ ...base, extras: { updatedInput } } as any, rt, async () => true)).rejects.toMatchObject({ code: 'permission_extra_not_supported' });
      expect(rt.respondPermission).not.toHaveBeenCalled();
    }
  });

  it('reports a lost runtime claim as refused rather than answered', async () => {
    const rt = runtime([event('permission_request', { requestId: 'p', options: [{ optionId: 'once', kind: 'allow_once' }] }), event('question', { requestId: 'q' }, 2)]);
    vi.mocked(rt.respondPermission).mockRejectedValue(new PendingChatRequestError());
    vi.mocked(rt.answerQuestion).mockRejectedValue(new PendingChatRequestError());
    for (const extra of [{ type: 'chat.permission', requestId: 'p', optionId: 'once' }, { type: 'chat.question', requestId: 'q', answers: {} }]) {
      await expect(executeChatCommand(command(new MobileCommandService(), extra) as any, rt, async () => true)).rejects.toMatchObject({ code: 'pending_request_not_found', statusCode: 409 });
    }
  });

  it('approves a large request only for a device that fetched it whole, with the options it was sent (#2731)', async () => {
    const options = [{ optionId: 'once', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }];
    const rt = runtime([event('permission_request', { requestId: 'big', title: 'Write', rawInput: { content: 'x'.repeat(300 * 1024) }, options })]);
    rt.getPendingPermissionOptions = () => options as never;
    const cmd = { ...command(new MobileCommandService(), { type: 'chat.permission', requestId: 'big', optionId: 'once' }), reviewedDigest: 'sha256:d' };
    const reviewed = vi.fn(() => true);
    await expect(executeChatCommand(cmd as any, rt, async () => true)).rejects.toMatchObject({ code: 'incomplete_representation' });
    expect(await executeChatCommand(cmd as any, rt, async () => true, () => {}, undefined, reviewed)).toEqual({ answered: true, requestId: 'big' });
    expect(reviewed).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ requestId: 'big' }) }), 'sha256:d');
    // The agent would act on options the phone wasn't sent, so what it fetched isn't what it would approve.
    rt.getPendingPermissionOptions = () => [{ optionId: 'once', kind: 'allow_always' }] as never;
    await expect(executeChatCommand(cmd as any, rt, async () => true, () => {}, undefined, reviewed)).rejects.toMatchObject({ code: 'incomplete_representation' });
  });
  describe('a small request the record does not cover', () => {
    const options = [{ optionId: 'once', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }];
    const stale = () => runtime([event('permission_request', { requestId: 'p', title: 'Write', rawInput: { file_path: '/x' }, options })]);
    const cmd = (optionId: string, reviewedDigest?: string) => ({ ...command(new MobileCommandService(), { type: 'chat.permission', requestId: 'p', optionId }), ...(reviewedDigest && { reviewedDigest }) });
    // The record starts after the request.
    beforeEach(() => _forgetSentPermissionsForTest(2));

    it('stays unapprovable while the runtime has no live options for it', async () => {
      const rt = stale(); rt.getPendingPermissionOptions = () => undefined;
      await expect(executeChatCommand(cmd('once') as any, rt, async () => true)).rejects.toMatchObject({ code: 'incomplete_representation', statusCode: 409 });
      await expect(executeChatCommand(cmd('no') as any, rt, async () => true)).rejects.toMatchObject({ code: 'pending_request_not_found', statusCode: 409 });
      await expect(executeChatCommand(cmd('bogus') as any, rt, async () => true)).rejects.toMatchObject({ code: 'pending_request_not_found', statusCode: 409 });
      // Even a review can't stand in for a live request.
      await expect(executeChatCommand(cmd('once', 'sha256:d') as any, rt, async () => true, () => {}, undefined, () => true)).rejects.toMatchObject({ code: 'pending_request_not_found', statusCode: 409 });
      expect(rt.respondPermission).not.toHaveBeenCalled();
    });

    it('needs the fetch-whole review to allow when still live, and a deny needs none', async () => {
      const rt = stale();
      await expect(executeChatCommand(cmd('once') as any, rt, async () => true)).rejects.toMatchObject({ code: 'incomplete_representation', statusCode: 409 });
      expect(rt.respondPermission).not.toHaveBeenCalled();
      expect(await executeChatCommand(cmd('no') as any, rt, async () => true)).toEqual({ answered: true, requestId: 'p' });
      const reviewed = vi.fn(() => true);
      expect(await executeChatCommand(cmd('once', 'sha256:d') as any, rt, async () => true, () => {}, undefined, reviewed)).toEqual({ answered: true, requestId: 'p' });
      expect(reviewed).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ requestId: 'p' }) }), 'sha256:d');
      expect(vi.mocked(rt.respondPermission).mock.calls).toEqual([['p', 'no'], ['p', 'once']]);
      // A review of other options than the agent would act on still isn't enough.
      rt.getPendingPermissionOptions = () => [{ optionId: 'once', kind: 'allow_always' }] as never;
      await expect(executeChatCommand(cmd('once', 'sha256:d') as any, rt, async () => true, () => {}, undefined, reviewed)).rejects.toMatchObject({ code: 'incomplete_representation' });
    });

    it('is approvable as before once the record covers it', async () => {
      _forgetSentPermissionsForTest(0);
      const rt = stale();
      expect(await executeChatCommand(cmd('once') as any, rt, async () => true)).toEqual({ answered: true, requestId: 'p' });
    });
  });
  it('rejects approval already settled while its transcript entry is still pending', async () => {
    const rt = runtime([event('permission_request', { requestId: 'p', options: [{ optionId: 'once', kind: 'allow_once' }] })]);
    rt.getPendingPermissionOptions = () => undefined;
    const cmd = command(new MobileCommandService(), { type: 'chat.permission', requestId: 'p', optionId: 'once' });
    await expect(executeChatCommand(cmd as any, rt, async () => true)).rejects.toMatchObject({ code: 'pending_request_not_found' });
    expect(rt.respondPermission).not.toHaveBeenCalled();
  });
  it('rechecks authorization after awaiting a send prerequisite', async () => {
    const rt = runtime(); let authorized = true;
    const guard = () => { if (!authorized) throw new MobileControlError('authorization_revoked', 403); };
    await expect(executeChatCommand(command(new MobileCommandService()) as any, rt, async () => { authorized = false; return true; }, guard)).rejects.toMatchObject({ code: 'authorization_revoked' });
    expect(rt.sendMessage).not.toHaveBeenCalled();
  });
  it('rechecks runtime identity after awaiting an approval transcript', async () => {
    const rt = runtime(); let current = true;
    rt.readTranscript = vi.fn().mockImplementation(async () => { current = false; return { events: [] }; });
    const cmd = command(new MobileCommandService(), { type: 'chat.permission', requestId: 'p', optionId: 'once' });
    await expect(executeChatCommand(cmd as any, rt, async () => true, () => {
      if (!current) throw new MobileControlError('session_mismatch');
    })).rejects.toMatchObject({ code: 'session_mismatch' });
    expect(rt.respondPermission).not.toHaveBeenCalled();
  });
  it('removes only the requested queued messages and reports actual removal', async () => {
    const rt = runtime(); rt.removeQueued = vi.fn().mockResolvedValue(['queued-1']);
    const cmd = command(new MobileCommandService(), { type: 'chat.queue.remove', messageIds: ['queued-1', 'already-delivered'] });
    expect(await executeChatCommand(cmd as any, rt, async () => true)).toEqual({ removed: ['queued-1'] });
    expect(rt.removeQueued).toHaveBeenCalledExactlyOnceWith(['queued-1', 'already-delivered']);
  });
  it('does not resurrect resolved or ended-session prompts', () => {
    const events = [event('permission_request', { requestId: 'p', options: [] }), event('question', { requestId: 'q', questions: [] }), event('permission_resolved', { requestId: 'p' })];
    expect(pendingInteractions(events).pendingPermissions).toEqual([]);
    expect(pendingInteractions(events).pendingQuestions).toHaveLength(1);
    expect(pendingInteractions([...events, event('session_ended', {})])).toEqual({ pendingPermissions: [], pendingQuestions: [] });
  });
});

describe('agent.create and agent.update parsing (#2451, #2452)', () => {
  const base = { version: 1, epoch: 'e', commandId: 'c' };
  const create = (extra: object = {}) => ({ ...base, type: 'agent.create', projectId: 'p', name: 'brave-otter', color: 'indigo', ...extra });
  const update = (extra: object = {}) => ({ ...base, type: 'agent.update', agentId: 'a', ...extra });
  const code = (input: unknown) => { try { parseMobileCommand(input); return 'ok'; } catch (e) { return (e as MobileControlError).code; } };

  it('accepts every New agent page field', () => {
    expect(code(create())).toBe('ok');
    expect(code(create({ orchestrator: 'codex-cli', model: 'default', persona: 'qa', useWorktree: true, mcpIds: [], branchName: 'feat/x', branchFrom: 'main', folderName: 'otter' }))).toBe('ok');
  });
  it('requires name and color, and types each field', () => {
    for (const bad of [{ name: undefined }, { color: undefined }, { name: '' }, { useWorktree: 'yes' }, { mcpIds: 'ado' }, { mcpIds: ['a', 'a'] }, { mcpIds: [''] }, { persona: null }, { branchName: 7 }]) {
      expect(code(create(bad))).toBe('invalid_command');
    }
  });
  it('rejects unknown fields on both commands', () => {
    expect(code(create({ mcpConfigs: {} }))).toBe('invalid_command');
    expect(code(create({ parentAgentId: 'x' }))).toBe('invalid_command');
    expect(code(update({ icon: 'x.png' }))).toBe('invalid_command');
    expect(code(update({ instructions: 'x' }))).toBe('invalid_command');
  });
  it('accepts Free Agent Mode as a boolean on both commands (#2462)', () => {
    for (const freeAgentMode of [true, false]) {
      expect(code(create({ freeAgentMode }))).toBe('ok');
      expect(code(update({ freeAgentMode }))).toBe('ok');
    }
    for (const freeAgentMode of [null, 'yes', 1]) {
      expect(code(create({ freeAgentMode }))).toBe('invalid_command');
      expect(code(update({ freeAgentMode }))).toBe('invalid_command');
    }
  });
  it('needs at least one setting on agent.update and validates each', () => {
    expect(code(update())).toBe('invalid_command');
    expect(code(update({ agentId: undefined, idleSleep: 30 }))).toBe('invalid_command');
    for (const ok of [{ idleSleep: 'inherit' }, { idleSleep: 'never' }, { idleSleep: 240 }, { emoji: null }, { emoji: '🦦' }, { persona: null },
      { runtime: 'default' }, { runtime: 'chat' }, { clubhouseMode: false }, { name: 'x', color: 'rose', model: 'opus', orchestrator: 'claude-code' }]) {
      expect(code(update(ok))).toBe('ok');
    }
    for (const bad of [{ idleSleep: 45 }, { idleSleep: 0 }, { idleSleep: '30' }, { runtime: 'headless' }, { clubhouseMode: 'on' }, { name: null },
      { model: null }, { emoji: 'x'.repeat(17) }, { color: '' }]) {
      expect(code(update(bad))).toBe('invalid_command');
    }
  });
  it('takes an orchestration object on both commands, and null only on update (#2228)', () => {
    expect(code(create({ orchestration: { orchestrate: true, maxHelpers: 3 } }))).toBe('ok');
    expect(code(update({ orchestration: { control: null } }))).toBe('ok');
    expect(code(update({ orchestration: null }))).toBe('ok');
    expect(code(create({ orchestration: null }))).toBe('invalid_command');
    for (const bad of ['on', true, [], 3]) {
      expect(code(create({ orchestration: bad }))).toBe('invalid_command');
      expect(code(update({ orchestration: bad }))).toBe('invalid_command');
    }
  });
  it('fingerprints every create field, so a retry with any change conflicts', async () => {
    const service = new MobileCommandService(); const run = vi.fn().mockResolvedValue({ agentId: 'durable_1' });
    const first = { ...create(), epoch: service.epoch, mcpIds: ['ado'], branchFrom: 'main' };
    expect((await service.execute('peer', first, run)).statusCode).toBe(200);
    expect((await service.execute('peer', { ...first }, run)).statusCode).toBe(200);
    for (const change of [{ mcpIds: ['kusto'] }, { branchFrom: 'dev' }, { useWorktree: false }, { persona: 'qa' }]) {
      expect((await service.execute('peer', { ...first, ...change }, run)).body.error?.code).toBe('command_conflict');
    }
    expect(run).toHaveBeenCalledTimes(1);
  });
  it('reports a refusal sentence in the receipt message', async () => {
    const service = new MobileCommandService();
    const response = await service.execute('peer', { ...update({ name: 'x y' }), epoch: service.epoch },
      async () => { throw new MobileControlError('invalid_name', 400, 'rejected', 'Names cannot contain spaces'); });
    expect(response).toMatchObject({ statusCode: 400, body: { status: 'rejected', error: { code: 'invalid_name', message: 'Names cannot contain spaces' } } });
  });
});


describe('mobile chatControls level (#4357)', () => {
  it('takes the CLI\'s handshake level from session_info, or from an older second session_started', () => {
    expect(chatControls([event('session_started', { level: 'ask' }), event('session_info', { level: 'plan' }, 2)], undefined)).toHaveProperty('level', 'plan');
    expect(chatControls([event('session_started', { level: 'ask' }), event('session_info', { models: [] }, 2)], undefined)).toHaveProperty('level', 'ask');
    expect(chatControls([event('session_started', { level: 'ask' }), event('session_started', { level: 'plan' }, 2)], undefined)).toHaveProperty('level', 'plan');
  });
});

describe('mobile chatControls startModel (#3408)', () => {
  it('always emits null until the session names a model', () => {
    expect(chatControls([], undefined)).toHaveProperty('startModel', null);
    expect(chatControls([event('session_started', {}), event('session_info', { model: null }, 2)], undefined)).toHaveProperty('startModel', null);
  });

  it('keeps the first model when the session switches, without relying on the model catalog', () => {
    const controls = chatControls([
      event('session_started', { model: 'opus' }),
      event('model_changed', { modelId: 'sonnet' }, 2),
      event('session_info', { model: 'sonnet', models: [{ id: 'sonnet', label: 'Sonnet' }] }, 3),
    ], undefined);
    expect(controls).toMatchObject({ model: 'sonnet', startModel: 'opus' });
  });

  it('emits equal IDs when the model has not changed', () => {
    expect(chatControls([event('session_started', { model: 'opus' }), event('model_changed', { modelId: 'opus' }, 2)], undefined))
      .toMatchObject({ model: 'opus', startModel: 'opus' });
  });

  it.each(['session_info', 'model_changed'])('fills an unset start model from the first non-null %s', (type) => {
    const first = type === 'session_info' ? { model: 'opus' } : { modelId: 'opus' };
    const events = [event('session_started', {}), event('session_info', { model: null }, 2), event(type, first, 3),
      event('session_info', { model: 'sonnet' }, 4), event('model_changed', { modelId: 'haiku' }, 5)];
    expect(chatControls(events, undefined)).toMatchObject({ model: 'haiku', startModel: 'opus' });
  });

  it('resets startModel when a new session starts with a model', () => {
    expect(chatControls([event('session_started', { model: 'opus' }), event('model_changed', { modelId: 'sonnet' }, 2),
      event('session_started', { model: 'haiku' }, 3)], undefined)).toMatchObject({ model: 'haiku', startModel: 'haiku' });
  });

  it('resets to null when a new session omits its model, then fills from that session', () => {
    const events = [event('session_started', { model: 'opus' }), event('session_started', {}, 2)];
    expect(chatControls(events, undefined)).toHaveProperty('startModel', null);
    expect(chatControls([...events, event('session_info', { model: null }, 3), event('model_changed', { modelId: 'sonnet' }, 4)], undefined))
      .toMatchObject({ model: 'sonnet', startModel: 'sonnet' });
  });
});


describe('managed create command parsing and retries (#3538)', () => {
  const fields = { type: 'agent.create', projectId: 'p1', name: 'otter', color: 'indigo' };
  const create = (service: MobileCommandService, extra = {}) => ({ version: 1, epoch: service.epoch, commandId: 'create-1', ...fields, ...extra });
  it('keeps legacy JSON untouched and accepts the two additive shapes', () => {
    const service = new MobileCommandService();
    for (const extra of [{}, { managed: true, templateId: 'tpl' }, { managed: true, blank: true }]) {
      const input = create(service, extra);
      expect(JSON.stringify(parseMobileCommand(input))).toBe(JSON.stringify(input));
    }
  });
  it.each([{ managed: 'true' }, { blank: 1 }, { templateId: '' }, { templateId: null }, { setup: {} }, { managed: true, templateId: 'tpl', grants: [] }])('refuses invalid field shapes and unknown fields %j', (extra) => {
    const service = new MobileCommandService();
    expect(() => parseMobileCommand(create(service, extra))).toThrow(MobileControlError);
  });
  it('deduplicates managed retries and fingerprints template, blank and managed', async () => {
    const service = new MobileCommandService();
    const input = create(service, { managed: true, templateId: 'tpl' });
    const run = vi.fn(async () => ({ agentId: 'created' }));
    const result = await service.execute('phone', input, run);
    expect(await service.execute('phone', input, run)).toEqual(result);
    for (const extra of [{ templateId: 'other' }, { blank: true }, { managed: false }]) {
      expect((await service.execute('phone', { ...input, ...extra }, run)).body.error?.code).toBe('command_conflict');
    }
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe('PHONE11 strict quick-start intent', () => {
  const base = { version: 1, epoch: 'reviewed-host', commandId: 'original-intent', type: 'agent.spawn', projectId: 'project', prompt: 'Synthetic task' };
  it('preserves legacy shape and accepts explicit host-parity choices only under v2', () => {
    expect(parseMobileCommand(base)).toEqual(base);
    expect(parseMobileCommand({ ...base, contractVersion: 2, access: 'plan', parentAgentId: 'parent-id' })).toMatchObject({ contractVersion: 2, access: 'plan', parentAgentId: 'parent-id' });
    for (const choice of [{ access: 'auto' }, { parentAgentId: 'parent-id' }]) expect(() => parseMobileCommand({ ...base, ...choice })).toThrow('unsupported_version');
  });
  it.each([{ access: 'root' }, { access: null }, { parentAgentId: '' }, { parentAgentId: 'x@host' }, { parentAgentId: 'remote||host||parent' }, { parentAgentId: '/arbitrary/host/path' }, { cwd: '/arbitrary/host/path' }, { freeAgentMode: true }, { contractVersion: 3 }])('rejects invalid or arbitrary-path choice %j', choice => {
    expect(() => parseMobileCommand({ ...base, contractVersion: 2, ...choice })).toThrow(MobileControlError);
  });
});

describe('restart command intent', () => {
  const base = { version: 1, epoch: 'epoch', commandId: 'restart' };
  it('accepts managed restart options and Dispatcher scopes only', () => {
    expect(parseMobileCommand({ ...base, type: 'agent.restart', agentId: 'agent', fresh: true, whenTurnEnds: true })).toMatchObject({ fresh: true, whenTurnEnds: true });
    expect(parseMobileCommand({ ...base, type: 'dispatcher.restart', scope: 'work' })).toMatchObject({ scope: 'work' });
    expect(() => parseMobileCommand({ ...base, type: 'dispatcher.restart', scope: 'everything' })).toThrow('invalid_command');
    expect(() => parseMobileCommand({ ...base, type: 'agent.restart', agentId: 'agent', fresh: 'true' })).toThrow('invalid_command');
  });
  it('replays a restart receipt without repeating its effect', async () => {
    const service = new MobileCommandService();
    const input = { ...base, epoch: service.epoch, type: 'dispatcher.restart', scope: 'both' };
    const run = vi.fn(async () => ({ work: 'now', chat: 'now' }));
    const first = await service.execute('desktop', input, run);
    expect(first.body.status).toBe('completed');
    expect(await service.execute('desktop', input, run)).toEqual(first);
    expect(run).toHaveBeenCalledTimes(1);
    expect((await service.execute('desktop', { ...input, scope: 'work' }, run)).body).toMatchObject({ error: { code: 'command_conflict' } });
  });
});


describe('PHONE11 host-only receipt lifetime', () => {
  it('isolates pending/completed v2 receipts and duplicate intent from an equal-scalar replacement', async () => {
    const service = new MobileCommandService();
    const input = { version: 1, epoch: service.epoch, commandId: 'same-intent', type: 'agent.spawn', contractVersion: 2, projectId: 'p', prompt: 'Synthetic' };
    let release!: () => void;
    const run = vi.fn(async () => { await new Promise<void>(resolve => { release = resolve; }); return { agentId: 'private-result' }; });
    const original = service.execute('human', input, run, 'mobile', 'same-scalars', 'original-lifetime');
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    expect(service.lookup('human', service.epoch, input.commandId, 'same-scalars', 'original-lifetime').body.status).toBe('pending');
    for (const key of [undefined, 'replacement-lifetime']) {
      expect(service.lookup('human', service.epoch, input.commandId, 'same-scalars', key).body.error?.code).toBe('receipt_unknown');
      expect((await service.execute('human', input, run, 'mobile', 'same-scalars', key)).body.status).toBe('rejected');
    }
    release(); await original;
    expect((await service.execute('human', input, run, 'mobile', 'same-scalars', 'replacement-lifetime')).body.error?.code).toBe('command_scope_changed');
    const completed = service.lookup('human', service.epoch, input.commandId, 'same-scalars', 'original-lifetime');
    expect(completed.body.status).toBe('completed'); expect(completed.body).not.toHaveProperty('result');
    expect(service.lookup('human', service.epoch, input.commandId, 'same-scalars', 'replacement-lifetime').body.error?.code).toBe('receipt_unknown');
    expect(run).toHaveBeenCalledOnce();
    expect(() => parseMobileCommand({ ...input, humanPairing: 'forged-wire-key' })).toThrow('invalid_command');
  });
  it('leaves ordinary command execution/replay and lookup independent of optional human lifetime metadata', async () => {
    const service = new MobileCommandService();
    const input = { version: 1, epoch: service.epoch, commandId: 'legacy', type: 'agent.spawn', projectId: 'p', prompt: 'Synthetic' };
    const run = vi.fn(async () => ({ agentId: 'legacy-result' }));
    const result = await service.execute('human', input, run, 'mobile', 'same-scalars', 'old');
    expect(await service.execute('human', input, run, 'mobile', 'same-scalars', 'new')).toEqual(result);
    expect(service.lookup('human', service.epoch, input.commandId, 'same-scalars', 'new').body.status).toBe('completed');
    expect(run).toHaveBeenCalledOnce();
  });
});

describe('PHONE16 independent execution-policy command shape', () => {
  const legacy = { version: 1, epoch: 'original-host-epoch', commandId: 'policy-intent', type: 'agent.update', agentId: 'registered' };
  const base = { ...legacy, expectedState: 'a'.repeat(48) };
  it.each(['read-only', 'workspace-write', 'danger-full-access'])('accepts sandbox %s without inventing the other axis or Access', sandbox => {
    expect(parseMobileCommand({ ...base, sandbox })).toEqual({ ...base, sandbox });
  });
  it.each(['untrusted', 'on-request', 'never'])('accepts approval %s independently and permits exact-axis clears with legacy settings', approvalPolicy => {
    expect(parseMobileCommand({ ...base, sandbox: null, approvalPolicy, access: 'ask', idleSleep: 'never' }))
      .toEqual({ ...base, sandbox: null, approvalPolicy, access: 'ask', idleSleep: 'never' });
    expect(parseMobileCommand({ ...base, approvalPolicy: null, model: 'selected' })).not.toHaveProperty('sandbox');
  });
  it.each([true, false, 1, '', [], {}, 'auto', 'full-access', 'on-failure'])('refuses an unknown axis value %j before execution', invalid => {
    expect(() => parseMobileCommand({ ...base, sandbox: invalid })).toThrow('invalid_command');
    expect(() => parseMobileCommand({ ...base, approvalPolicy: invalid })).toThrow('invalid_command');
  });
  it('preserves ordinary legacy updates, rejects unknown fields and never adds policy to other commands', () => {
    expect(parseMobileCommand({ ...legacy, name: 'Legacy' })).toEqual({ ...legacy, name: 'Legacy' });
    expect(parseMobileCommand({ ...base, sandbox: null, approvalPolicy: null })).toEqual({ ...base, sandbox: null, approvalPolicy: null });
    expect(() => parseMobileCommand({ ...base, sandbox: 'read-only', guessedPolicy: true })).toThrow('invalid_command');
    expect(() => parseMobileCommand({ ...base, type: 'agent.create', projectId: 'p', name: 'Agent', sandbox: 'read-only' })).toThrow('invalid_command');
  });
});

it('PHONE16 original effective lifetime scopes duplicate and receipt lookup independently of equal scalar pairing', async () => {
  const service = new MobileCommandService(), run = vi.fn(async () => ({ saved: true }));
  const input = { version: 1, epoch: service.epoch, commandId: 'policy-id', type: 'agent.update', agentId: 'registered', sandbox: null, expectedState: 'a'.repeat(48) };
  const first = await service.execute('human', input, run, 'annex_desktop', 'same-pin-role-time', 'original-life');
  expect(first.body.status).toBe('completed');
  expect((await service.execute('human', input, run, 'annex_desktop', 'same-pin-role-time', 'renewed-life')).body.error?.code).toBe('command_scope_changed');
  expect(service.lookup('human', service.epoch, input.commandId, 'same-pin-role-time', 'renewed-life').body.error?.code).toBe('receipt_unknown');
  expect(service.lookup('human', service.epoch, input.commandId, 'same-pin-role-time', 'original-life').body).toEqual({ version: 1, epoch: service.epoch, commandId: input.commandId, status: 'completed' });
  expect(run).toHaveBeenCalledOnce();
});
it.each([undefined, null, '', 'a'.repeat(47), 'a'.repeat(49), 'A'.repeat(48), {}, []])('PHONE16 refuses invalid original read handle %j', expectedState => {
  expect(() => parseMobileCommand({ version: 1, epoch: 'e', commandId: 'id', type: 'agent.update', agentId: 'registered', sandbox: null, expectedState })).toThrow('invalid_command');
});


describe('managed creation Context schema (#4273)', () => {
  const command = { version: 1, commandId: 'context-create', epoch: 'epoch', type: 'agent.create', projectId: 'p', name: 'context-agent', color: 'indigo', managed: true, blank: true };
  it.each(['long_context', null])('preserves the requested Context %s', contextWindow => {
    expect(parseMobileCommand({ ...command, contextWindow })).toMatchObject({ contextWindow });
  });
  it.each([1000000, {}, []])('refuses malformed Context %j', contextWindow => {
    expect(() => parseMobileCommand({ ...command, contextWindow })).toThrow('invalid_command');
  });
});

describe('request records across runs', () => {
  beforeEach(() => _forgetSentPermissionsForTest(0));
  it.each(['phone', 'paired-computer'])('refuses an old %s record before or after the transcript read', async (principal) => {
    for (const kind of ['permission', 'question'] as const) for (const timing of ['before', 'after'] as const) for (const oldId of ['perm-1', 'acp-question-2', '7', 'codex-12345678-1234-4123-8123-123456789abc-1']) {
      const newId = 'codex-abcdefab-abcd-4abc-8abc-abcdefabcdef-1';
      const options = [{ optionId: 'allow', kind: 'allow_once', label: 'Allow' }];
      const ask = (requestId: string) => event(kind === 'permission' ? 'permission_request' : 'question', kind === 'permission' ? { requestId, title: 'Synthetic command', rawInput: { command: 'printf synthetic' }, options } : { requestId, questions: [{ id: 'q', prompt: 'Synthetic choice?', allowFreeText: true, multiSelect: false }] });
      let liveId = timing === 'before' ? newId : oldId;
      const rt = runtime([ask(liveId)]);
      rt.getPendingPermissionOptions = (id) => id === liveId ? options as never : undefined;
      rt.hasPendingQuestion = (id) => id === liveId;
      vi.mocked(rt.readTranscript).mockImplementation(async () => {
        const events = [ask(liveId)];
        liveId = newId;
        return { kind: 'chat', events };
      });
      const service = new MobileCommandService();
      const input = { version: 1, epoch: service.epoch, commandId: 'old-record', agentId: 'agent-1', sessionId: 'session-1', type: kind === 'permission' ? 'chat.permission' : 'chat.question', requestId: oldId, ...(kind === 'permission' ? { optionId: 'allow' } : { answers: { q: 'yes' } }) };
      const receipt = await service.execute(principal, input, (cmd) => executeChatCommand(cmd as never, rt, async () => true), principal === 'phone' ? 'mobile' : 'annex_desktop');
      expect(receipt.body).toMatchObject({ status: 'rejected', error: { code: 'pending_request_not_found' } });
      expect(rt.readTranscript).toHaveBeenCalledOnce();
      expect(liveId).toBe(newId);
      expect(rt.respondPermission).not.toHaveBeenCalled();
      expect(rt.answerQuestion).not.toHaveBeenCalled();
    }
  });
});

it('round-trips a generated request id through the existing phone command contract', async () => {
  _forgetSentPermissionsForTest(0);
  const [draft] = new CodexChatEventMapper().mapServerRequest({ ...commandApprovalRequest, id: 'native:/?'.repeat(300) })!;
  if (draft.type !== 'permission_request') throw new Error('Synthetic request missing');
  const requestId = draft.data.requestId;
  expect(requestId.length).toBeLessThanOrEqual(256);
  expect(requestId).toMatch(/^[a-z0-9-]+$/);
  expect(decodeURIComponent(encodeURIComponent(requestId))).toBe(requestId);
  expect(new URLSearchParams(new URLSearchParams({ requestId }).toString()).get('requestId')).toBe(requestId);
  for (const fixture of [permissionFixture, questionFixture]) {
    const accepted = fixture.cases.find((entry) => entry.name === 'accepted')!.request;
    const service = new MobileCommandService();
    const request = { ...accepted, epoch: service.epoch, requestId };
    expect(JSON.parse(JSON.stringify(parseMobileCommand(request)))).toMatchObject({ requestId });
    const desktopAnswer = Object.fromEntries(Object.entries(request).filter(([key]) => !['version', 'epoch', 'commandId'].includes(key)));
    expect(() => assertDesktopChatAnswer(desktopAnswer)).not.toThrow();
    const pending = request.type === 'chat.permission'
      ? event('permission_request', { requestId, title: 'Synthetic proposal', rawInput: { command: 'printf synthetic' }, options: [{ optionId: 'allow', kind: 'allow_once', label: 'Allow' }] })
      : event('question', { requestId, questions: [{ id: 'which', prompt: 'Synthetic choice?', allowFreeText: true }] });
    const rt = runtime([pending]);
    rt.getSessionId = () => accepted.sessionId;
    const response = await service.execute('existing-phone', JSON.parse(JSON.stringify(request)), (cmd) => executeChatCommand(cmd as never, rt, async () => true));
    expect(response.body).toMatchObject({ status: 'completed', result: { answered: true, requestId } });
  }
});

it('keeps the accepted sender release check after the mobile request ends', async () => {
  const rt = runtime(); let requestOpen = true, paired = true;
  const assertCurrent = () => { if (!requestOpen) throw new Error('request ended'); };
  const stillAllowed = () => { if (!paired) throw new Error('original device revoked'); };
  const cmd = parseMobileCommand(command(new MobileCommandService()));
  await executeChatCommand(cmd as any, rt, async () => true, assertCurrent, undefined, undefined, stillAllowed);
  requestOpen = false;
  const release = vi.mocked(rt.sendMessage).mock.calls.at(-1)![1].stillAllowed!;
  expect(() => release()).not.toThrow(); paired = false;
  expect(() => release()).toThrow('original device revoked');
});

describe('Dispatcher Chat mid-call voice lock on Annex chat.send (#5929)', () => {
  afterEach(() => {
    _resetVoiceBusyForTesting();
  });

  it('returns 409 voice_call_active for Dispatcher Chat chat.send and /clear while a voice call is active, allows other agents and approvals, and resumes after', async () => {
    setDispatcherChatIdCheck((id) => id === 'dispatcher-chat');
    setDesktopVoiceBusy(() => true);

    const dispatcherRt = runtime([
      event('permission_request', { requestId: 'p1', title: 'Run check', options: [{ optionId: 'allow', kind: 'allow_once', label: 'Allow' }] }),
    ]);
    dispatcherRt.clearContext = vi.fn().mockResolvedValue(undefined);
    const otherRt = runtime();
    const service = new MobileCommandService();

    // Plain send refused with 409 voice_call_active before runtime.sendMessage.
    const sendReceipt = await service.execute(
      'phone',
      command(service, { commandId: 'cmd-voice-send', agentId: 'dispatcher-chat', text: 'hello' }),
      (c) => executeChatCommand(c as never, dispatcherRt, async () => true),
    );
    expect(sendReceipt).toMatchObject({
      statusCode: 409,
      body: { status: 'rejected', error: { code: 'voice_call_active', message: VOICE_CALL_ACTIVE_MESSAGE } },
    });
    expect(dispatcherRt.sendMessage).not.toHaveBeenCalled();

    // /clear refused with 409 voice_call_active before runtime.clearContext.
    const clearReceipt = await service.execute(
      'phone',
      command(service, { commandId: 'cmd-voice-clear', agentId: 'dispatcher-chat', text: '/clear' }),
      (c) => executeChatCommand(c as never, dispatcherRt, async () => true),
    );
    expect(clearReceipt).toMatchObject({
      statusCode: 409,
      body: { status: 'rejected', error: { code: 'voice_call_active', message: VOICE_CALL_ACTIVE_MESSAGE } },
    });
    expect(dispatcherRt.clearContext).not.toHaveBeenCalled();

    // Re-checked after awaiting canSend() if voice starts mid-flight.
    setDesktopVoiceBusy(() => false);
    const midFlight = command(service, { commandId: 'cmd-voice-midflight', agentId: 'dispatcher-chat', text: 'race' });
    await expect(executeChatCommand(midFlight as never, dispatcherRt, async () => {
      setOtherVoiceBusy(() => true);
      return true;
    })).rejects.toMatchObject({ code: 'voice_call_active', statusCode: 409, detail: VOICE_CALL_ACTIVE_MESSAGE });
    expect(dispatcherRt.sendMessage).not.toHaveBeenCalled();

    // Regular project agent is unaffected during an active voice call.
    const otherReceipt = await service.execute(
      'phone',
      command(service, { commandId: 'cmd-voice-other', agentId: 'agent-1', text: 'still allowed' }),
      (c) => executeChatCommand(c as never, otherRt, async () => true),
    );
    expect(otherReceipt.statusCode).toBe(200);
    expect(otherRt.sendMessage).toHaveBeenCalledOnce();

    // Permission approvals on Dispatcher Chat remain allowed during a voice call.
    const permReceipt = await service.execute(
      'phone',
      { version: 1, epoch: service.epoch, commandId: 'cmd-voice-perm', type: 'chat.permission', agentId: 'dispatcher-chat', sessionId: 'session-1', requestId: 'p1', optionId: 'allow' },
      (c) => executeChatCommand(c as never, dispatcherRt, async () => true),
    );
    expect(permReceipt.statusCode).toBe(200);
    expect(dispatcherRt.respondPermission).toHaveBeenCalledOnce();

    // Once the voice call ends, Dispatcher Chat resumes normally.
    setOtherVoiceBusy(null);
    const resumedReceipt = await service.execute(
      'phone',
      command(service, { commandId: 'cmd-voice-resumed', agentId: 'dispatcher-chat', text: 'back after call' }),
      (c) => executeChatCommand(c as never, dispatcherRt, async () => true),
    );
    expect(resumedReceipt.statusCode).toBe(200);
    expect(dispatcherRt.sendMessage).toHaveBeenCalledOnce();
  });
});


describe('mobile local delivery outcomes', () => {
  const command: Extract<MobileCommand, { type: 'chat.send' }> = {
    version: 1, commandId: 'delivery-command', epoch: 'epoch', type: 'chat.send', agentId: 'agent-1', sessionId: 'session-1', text: 'hello', delivery: 'steer',
  };
  it('returns the exact result and preserves the acceptance fence', async () => {
    const rt = runtime();
    const result = { delivery: 'queued' as const, messageId: 'accepted' };
    vi.mocked(rt.sendMessage).mockResolvedValueOnce(result);
    const stillAllowed = vi.fn();
    expect(await executeChatCommand(command, rt, async () => true, () => {}, undefined, undefined, stillAllowed)).toBe(result);
    expect(rt.sendMessage).toHaveBeenCalledWith([{ type: 'text', text: 'hello' }], { source: 'annex', delivery: 'steer', clientCommandId: 'delivery-command', stillAllowed });
  });
  it('preserves stopping errors', async () => {
    const rt = runtime();
    const error = new AgentStoppingError(rt.agentId);
    vi.mocked(rt.sendMessage).mockRejectedValueOnce(error);
    await expect(executeChatCommand(command, rt, async () => true)).rejects.toMatchObject({ name: error.name, code: error.code, message: error.message, agentId: rt.agentId });
  });
  it('keeps the initial not_chat boundary', async () => {
    const rt = runtime();
    rt.isRunning = () => false;
    await expect(executeChatCommand(command, rt, async () => true)).rejects.toMatchObject({ code: 'not_chat' });
  });
  it('preserves session error after a stop during the revert check', async () => {
    const rt = runtime();
    await expect(executeChatCommand(command, rt, async () => { rt.isRunning = () => false; return true; })).rejects.toThrow('Chat session for agent-1 is not running');
    expect(rt.sendMessage).not.toHaveBeenCalled();
  });
  it('propagates ordinary errors by identity', async () => {
    const rt = runtime();
    const error = new Error('send failed');
    vi.mocked(rt.sendMessage).mockRejectedValueOnce(error);
    await expect(executeChatCommand(command, rt, async () => true)).rejects.toBe(error);
  });
});
