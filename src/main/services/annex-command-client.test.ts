import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentRuntimeInfo, AgentRuntimeSwitchResult } from '../../shared/agent-runtime-switch';
import type { AgentSessionResumeResult } from '../../shared/agent-session-resume';
import { UPDATE_RECOVERY_PATH, type UpdateRecovery } from '../../shared/annex-update-recovery';
import { DESKTOP_HUMAN_ANSWER_COMMANDS } from '../../shared/desktop-mobile-commands';
import { commandCalls, RemoteAppUpdateRefusal, type CommandHosts } from './annex-command-client';

const FP = 'AA:BB:CC:DD';

function makeUpdateRecovery(overrides: Partial<UpdateRecovery> = {}): UpdateRecovery {
  return {
    version: 1,
    epoch: 'epoch-rec-1',
    machine: { fingerprint: FP, name: 'Remote Mac' },
    snapshotVersions: { min: 1, max: 3 },
    update: {
      state: 'ready',
      currentVersion: '1.0.0',
      availableVersion: '1.1.0',
      downloadProgress: 100,
      reason: null,
      request: null,
    },
    approval: {
      requestId: 'req-upd-1',
      version: '1.1.0',
      workingAgents: [],
      expiresAt: '2030-01-01T00:00:00.000Z',
      answers: ['allow_once', 'decline'],
    },
    ...overrides,
  };
}

function makeHosts() {
  let connCurrent = true;
  let connPresent = true;
  const send = vi.fn<CommandHosts['send']>();
  const sendJson = vi.fn<CommandHosts['sendJson']>();
  const captureConnection = vi.fn<CommandHosts['captureConnection']>((machine) =>
    connPresent ? { machine, current: () => connCurrent } : null,
  );
  const helperRoutingRead = vi.fn<CommandHosts['helperRoutingRead']>();
  const client = commandCalls({ send, sendJson, captureConnection, helperRoutingRead });
  return {
    client,
    send,
    sendJson,
    captureConnection,
    helperRoutingRead,
    setCurrent: (v: boolean) => { connCurrent = v; },
    setPresent: (v: boolean) => { connPresent = v; },
  };
}

function jsonBuf(data: unknown): Buffer {
  return Buffer.from(JSON.stringify(data), 'utf8');
}

describe('annex-command-client', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe('epoch cache, sendChatCommand allowlist, and standard epoch_mismatch retry', () => {
    it('fetches capabilities epoch once, remembers/forgets valid epochs, and rejects missing epoch', async () => {
      const { client, sendJson } = makeHosts();

      // Ignores non-string / empty / null epoch in rememberEpoch
      client.rememberEpoch(FP, null);
      client.rememberEpoch(FP, { epoch: '' });
      client.rememberEpoch(FP, { epoch: 42 });

      sendJson
        .mockResolvedValueOnce({ status: 200, body: { epoch: 'ep-1' } })
        .mockResolvedValueOnce({ status: 200, body: { version: 1, status: 'completed', result: { ok: 1 } } })
        .mockResolvedValueOnce({ status: 200, body: { version: 1, status: 'completed', result: { ok: 2 } } });

      const first = await client.sendChatCommand(FP, { type: 'chat.send', text: 'hi' }, 'cid-1');
      expect(first).toEqual({ version: 1, status: 'completed', result: { ok: 1 } });
      expect(sendJson).toHaveBeenNthCalledWith(1, FP, 'GET', '/api/v1/mobile/capabilities');
      expect(sendJson).toHaveBeenNthCalledWith(2, FP, 'POST', '/api/v1/mobile/commands', {
        type: 'chat.send',
        text: 'hi',
        version: 1,
        epoch: 'ep-1',
        commandId: 'cid-1',
      });

      // Second call uses cached epoch without re-fetching capabilities
      await client.sendChatCommand(FP, { type: 'chat.send', text: 'again' });
      expect(sendJson).toHaveBeenCalledTimes(3);
      const thirdBody = sendJson.mock.calls[2][3] as Record<string, unknown>;
      expect(thirdBody.epoch).toBe('ep-1');
      expect(typeof thirdBody.commandId).toBe('string');
      expect((thirdBody.commandId as string).length).toBeGreaterThan(0);

      // forgetEpoch forces re-fetch; missing epoch throws
      client.forgetEpoch(FP);
      sendJson.mockResolvedValueOnce({ status: 200, body: {} });
      await expect(client.sendChatCommand(FP, { type: 'chat.send', text: 'fail' }))
        .rejects.toThrow('No command epoch from that computer');
    });

    it('retries once with a fresh epoch and new commandId on epoch_mismatch when no caller commandId is supplied', async () => {
      const { client, sendJson } = makeHosts();
      client.rememberEpoch(FP, { epoch: 'ep-old' });

      sendJson
        .mockResolvedValueOnce({ status: 409, body: { status: 'rejected', error: { code: 'epoch_mismatch' } } })
        .mockResolvedValueOnce({ status: 200, body: { epoch: 'ep-new' } })
        .mockResolvedValueOnce({ status: 200, body: { status: 'completed', result: 'ok' } });

      const res = await client.sendChatCommand(FP, { type: 'chat.send', text: 'fresh' });
      expect(res).toEqual({ status: 'completed', result: 'ok' });
      expect(sendJson).toHaveBeenCalledTimes(3);
      expect(sendJson).toHaveBeenNthCalledWith(2, FP, 'GET', '/api/v1/mobile/capabilities');
      const firstBody = sendJson.mock.calls[0][3] as Record<string, unknown>;
      const retryBody = sendJson.mock.calls[2][3] as Record<string, unknown>;
      expect(firstBody).toMatchObject({ epoch: 'ep-old', version: 1, text: 'fresh' });
      expect(retryBody).toMatchObject({ epoch: 'ep-new', version: 1, text: 'fresh' });
      expect(typeof firstBody.commandId).toBe('string');
      expect(typeof retryBody.commandId).toBe('string');
      expect(retryBody.commandId).not.toBe(firstBody.commandId);

      // Two consecutive epoch_mismatch responses only retry once and forget the stale epoch
      sendJson.mockReset();
      sendJson
        .mockResolvedValueOnce({ status: 409, body: { status: 'rejected', error: { code: 'epoch_mismatch' } } })
        .mockResolvedValueOnce({ status: 200, body: { epoch: 'ep-stale-2' } })
        .mockResolvedValueOnce({ status: 409, body: { status: 'rejected', error: { code: 'epoch_mismatch' } } });

      await expect(client.sendChatCommand(FP, { type: 'chat.send', text: 'double-mismatch' }))
        .resolves.toEqual({ status: 'rejected', error: { code: 'epoch_mismatch' } });
      expect(sendJson).toHaveBeenCalledTimes(3);

      // Stale epoch from the failed retry was cleared, so the next command refreshes capabilities
      sendJson.mockReset();
      sendJson
        .mockResolvedValueOnce({ status: 200, body: { epoch: 'ep-current' } })
        .mockResolvedValueOnce({ status: 200, body: { status: 'completed', result: 'fresh-ok' } });
      await expect(client.sendChatCommand(FP, { type: 'chat.send', text: 'after-double-mismatch' }))
        .resolves.toEqual({ status: 'completed', result: 'fresh-ok' });
      expect(sendJson).toHaveBeenNthCalledWith(1, FP, 'GET', '/api/v1/mobile/capabilities');
      expect(sendJson).toHaveBeenNthCalledWith(2, FP, 'POST', '/api/v1/mobile/commands', expect.objectContaining({
        epoch: 'ep-current',
        text: 'after-double-mismatch',
      }));
    });

    it('never auto-resubmits an explicit caller commandId into a new epoch on epoch_mismatch', async () => {
      const { client, sendJson } = makeHosts();
      client.rememberEpoch(FP, { epoch: 'ep-old' });

      const mismatch = { status: 'rejected', error: { code: 'epoch_mismatch' } };
      sendJson.mockResolvedValueOnce({ status: 409, body: mismatch });

      const res = await client.sendChatCommand(FP, { type: 'chat.send', text: 'retry' }, 'explicit-id');
      expect(res).toEqual(mismatch);
      expect(sendJson).toHaveBeenCalledTimes(1);
      expect(sendJson).toHaveBeenCalledWith(FP, 'POST', '/api/v1/mobile/commands', {
        type: 'chat.send',
        text: 'retry',
        version: 1,
        epoch: 'ep-old',
        commandId: 'explicit-id',
      });

      // Stale cached epoch was forgotten so a subsequent fresh command fetches capabilities
      sendJson.mockReset();
      sendJson
        .mockResolvedValueOnce({ status: 200, body: { epoch: 'ep-new' } })
        .mockResolvedValueOnce({ status: 200, body: { status: 'completed', result: 'reconciled' } });

      await expect(client.sendChatCommand(FP, { type: 'chat.send', text: 'after-reconcile' }))
        .resolves.toEqual({ status: 'completed', result: 'reconciled' });
      expect(sendJson).toHaveBeenNthCalledWith(1, FP, 'GET', '/api/v1/mobile/capabilities');
      expect(sendJson).toHaveBeenNthCalledWith(2, FP, 'POST', '/api/v1/mobile/commands', expect.objectContaining({
        epoch: 'ep-new',
        text: 'after-reconcile',
      }));
    });

    it('rejects unknown commands and all dedicated human-answer commands on sendChatCommand', async () => {
      const { client, sendJson } = makeHosts();
      await expect(client.sendChatCommand(FP, { type: 'not.a.command' })).rejects.toThrow('Unsupported remote command');
      for (const humanCmd of DESKTOP_HUMAN_ANSWER_COMMANDS) {
        await expect(client.sendChatCommand(FP, { type: humanCmd })).rejects.toThrow('Unsupported remote command');
      }
      expect(sendJson).not.toHaveBeenCalled();
    });
  });

  describe('restart command polling (agent.restart & dispatcher.restart)', () => {
    it('retries epoch_mismatch once with a new commandId, polls pending with stable commandId, and does not retry epoch_mismatch after pending', async () => {
      vi.useFakeTimers();
      const { client, sendJson } = makeHosts();
      client.rememberEpoch(FP, { epoch: 'ep-1' });

      sendJson
        .mockResolvedValueOnce({ status: 409, body: { status: 'rejected', error: { code: 'epoch_mismatch' } } })
        .mockResolvedValueOnce({ status: 200, body: { epoch: 'ep-2' } })
        .mockResolvedValueOnce({ status: 202, body: { status: 'pending' } })
        .mockResolvedValueOnce({ status: 200, body: { status: 'completed', result: { restarted: true } } });

      const pending = client.sendChatCommand(FP, { type: 'agent.restart', agentId: 'a-1' });
      // Must wait the full 1000ms before polling again
      await vi.advanceTimersByTimeAsync(999);
      expect(sendJson).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toEqual({ status: 'completed', result: { restarted: true } });

      const firstBody = sendJson.mock.calls[0][3] as Record<string, unknown>;
      const secondPostBody = sendJson.mock.calls[2][3] as Record<string, unknown>;
      const thirdPostBody = sendJson.mock.calls[3][3] as Record<string, unknown>;
      expect(sendJson.mock.calls[0][2]).toBe('/api/v1/mobile/commands?receiptVersion=1');
      expect(firstBody.version).toBe(1);
      expect(firstBody.epoch).toBe('ep-1');
      expect(secondPostBody.epoch).toBe('ep-2');
      expect(secondPostBody.commandId).not.toBe(firstBody.commandId);
      expect(thirdPostBody.commandId).toBe(secondPostBody.commandId);

      // Two consecutive epoch_mismatch responses only retry once
      sendJson.mockReset();
      sendJson
        .mockResolvedValueOnce({ status: 409, body: { status: 'rejected', error: { code: 'epoch_mismatch' } } })
        .mockResolvedValueOnce({ status: 200, body: { epoch: 'ep-3' } })
        .mockResolvedValueOnce({ status: 409, body: { status: 'rejected', error: { code: 'epoch_mismatch' } } });
      await expect(client.sendChatCommand(FP, { type: 'agent.restart', agentId: 'a-1' }))
        .resolves.toEqual({ status: 'rejected', error: { code: 'epoch_mismatch' } });
      expect(sendJson).toHaveBeenCalledTimes(3);

      // Once accepted (pending), a later epoch_mismatch is NOT retried
      sendJson.mockReset();
      sendJson
        .mockResolvedValueOnce({ status: 202, body: { status: 'pending' } })
        .mockResolvedValueOnce({ status: 409, body: { status: 'rejected', error: { code: 'epoch_mismatch' } } });

      const p2 = client.sendChatCommand(FP, { type: 'dispatcher.restart' });
      await vi.advanceTimersByTimeAsync(1000);
      await expect(p2).resolves.toEqual({ status: 'rejected', error: { code: 'epoch_mismatch' } });
      expect(sendJson).toHaveBeenCalledTimes(2);
    });

    it('enforces exact 31-minute restart deadline boundary (still polls at deadline - 1ms, throws at deadline)', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(0);
      const { client, sendJson } = makeHosts();
      client.rememberEpoch(FP, { epoch: 'ep-1' });

      // 1ms before 31-minute deadline still polls and succeeds
      sendJson
        .mockImplementationOnce(async () => {
          vi.setSystemTime(31 * 60_000 - 1001);
          return { status: 202, body: { status: 'pending' } };
        })
        .mockResolvedValueOnce({ status: 200, body: { status: 'completed', result: { ok: true } } });
      const beforeDeadline = client.sendChatCommand(FP, { type: 'agent.restart', agentId: 'a-1' });
      await vi.advanceTimersByTimeAsync(1000);
      await expect(beforeDeadline).resolves.toEqual({ status: 'completed', result: { ok: true } });

      // Exactly at 31-minute deadline exits loop without another POST and throws
      vi.setSystemTime(0);
      sendJson.mockReset();
      sendJson.mockImplementationOnce(async () => {
        vi.setSystemTime(31 * 60_000 - 1000);
        return { status: 202, body: { status: 'pending' } };
      });
      const atDeadline = client.sendChatCommand(FP, { type: 'agent.restart', agentId: 'a-1' });
      const settled = expect(atDeadline).rejects.toThrow('Restart outcome is unknown. Check the host before retrying.');
      await vi.advanceTimersByTimeAsync(1000);
      await settled;
      expect(sendJson).toHaveBeenCalledTimes(1);
    });
  });

  describe('agent.spawn v2 and agent.update policy reconciliation', () => {
    it('enforces reviewedEpoch strictly for agent.spawn v2 without refreshing epoch on mismatch', async () => {
      const { client, sendJson } = makeHosts();
      client.rememberEpoch(FP, { epoch: 'ep-cached' });

      const badEpochs: unknown[] = [undefined, '', 'has space', 'tab\there', 'line\nbreak', 'ctrl\x1fchar', 'del\x7fchar', 'a'.repeat(129), 123];
      for (const epoch of badEpochs) {
        await expect(client.sendChatCommand(FP, { type: 'agent.spawn', contractVersion: 2, epoch }))
          .rejects.toThrow('A reviewed host epoch is required for quick-start choices. Reload the form.');
      }
      expect(sendJson).not.toHaveBeenCalled();

      // Exact boundary: 128 chars with printable ASCII (33..126) succeeds and does NOT retry on epoch_mismatch
      const validEpoch = '!~' + 'a'.repeat(126);
      sendJson.mockResolvedValueOnce({ status: 409, body: { status: 'rejected', error: { code: 'epoch_mismatch' } } });
      const res = await client.sendChatCommand(FP, { type: 'agent.spawn', contractVersion: 2, epoch: validEpoch }, 'spawn-id');
      expect(res).toEqual({ status: 'rejected', error: { code: 'epoch_mismatch' } });
      expect(sendJson).toHaveBeenCalledTimes(1);
      expect(sendJson).toHaveBeenCalledWith(FP, 'POST', '/api/v1/mobile/commands', {
        type: 'agent.spawn',
        contractVersion: 2,
        epoch: validEpoch,
        version: 1,
        commandId: 'spawn-id',
      });
    });

    it('handles agent.update policy commands: direct receipt, null resets, plain parse refusal, connection loss, and GET reconciliation', async () => {
      vi.useFakeTimers();
      const { client, sendJson, setCurrent, setPresent } = makeHosts();

      // Pre-populate epoch cache to prove reviewed policy updates & null resets never silently use cached epoch
      client.rememberEpoch(FP, { epoch: 'ep-cached' });

      // Missing epoch or offline connection fails closed for both explicit values and null resets
      for (const cmd of [
        { type: 'agent.update', sandbox: 'strict' },
        { type: 'agent.update', sandbox: null },
        { type: 'agent.update', approvalPolicy: null },
      ]) {
        await expect(client.sendChatCommand(FP, cmd))
          .rejects.toThrow('Reload the original host settings before saving.');
      }
      expect(sendJson).not.toHaveBeenCalled();

      // Null resets WITH a reviewed epoch use the reviewed endpoint & reviewed epoch (not cached epoch)
      for (const [field, cid] of [['sandbox', 'u-null-sb'], ['approvalPolicy', 'u-null-ap']] as const) {
        sendJson.mockReset();
        sendJson.mockResolvedValueOnce({
          status: 200,
          body: { version: 1, epoch: 'ep-reviewed', commandId: cid, status: 'completed', result: { reset: field } },
        });
        await expect(client.sendChatCommand(FP, { type: 'agent.update', [field]: null, epoch: 'ep-reviewed' }, cid))
          .resolves.toEqual({ version: 1, epoch: 'ep-reviewed', commandId: cid, status: 'completed', result: { reset: field } });
        expect(sendJson).toHaveBeenCalledTimes(1);
        expect(sendJson).toHaveBeenCalledWith(FP, 'POST', '/api/v1/mobile/commands?receiptVersion=1', {
          type: 'agent.update',
          [field]: null,
          epoch: 'ep-reviewed',
          version: 1,
          commandId: cid,
        });
      }

      setPresent(false);
      await expect(client.sendChatCommand(FP, { type: 'agent.update', approvalPolicy: 'never', epoch: 'ep-1' }))
        .rejects.toThrow('The original host connection is unavailable. Reload settings.');
      setPresent(true);

      // Direct 200 completed receipt (verifies version: 1 in POST body)
      sendJson.mockReset();
      sendJson.mockResolvedValueOnce({
        status: 200,
        body: { version: 1, epoch: 'ep-1', commandId: 'u-1', status: 'completed', result: { saved: true } },
      });
      await expect(client.sendChatCommand(FP, { type: 'agent.update', sandbox: 'strict', epoch: 'ep-1' }, 'u-1'))
        .resolves.toEqual({ version: 1, epoch: 'ep-1', commandId: 'u-1', status: 'completed', result: { saved: true } });
      expect(sendJson).toHaveBeenLastCalledWith(FP, 'POST', '/api/v1/mobile/commands?receiptVersion=1', {
        type: 'agent.update',
        sandbox: 'strict',
        epoch: 'ep-1',
        version: 1,
        commandId: 'u-1',
      });

      // Mismatching ONLY commandId, ONLY version, or ONLY epoch on a 200 completed POST receipt must NOT return directly; falls through to GET
      for (const badPostBody of [
        { version: 1, epoch: 'ep-1', commandId: 'u-wrong-id', status: 'completed' },
        { version: 2, epoch: 'ep-1', commandId: 'u-bad-post', status: 'completed' },
        { version: 1, epoch: 'ep-wrong', commandId: 'u-bad-post', status: 'completed' },
      ]) {
        sendJson.mockReset();
        sendJson
          .mockResolvedValueOnce({ status: 200, body: badPostBody })
          .mockResolvedValueOnce({ status: 200, body: { version: 1, epoch: 'ep-1', commandId: 'u-bad-post', status: 'completed' } });
        await expect(client.sendChatCommand(FP, { type: 'agent.update', sandbox: 'strict', epoch: 'ep-1' }, 'u-bad-post'))
          .resolves.toEqual({ version: 1, epoch: 'ep-1', commandId: 'u-bad-post', status: 'completed' });
        expect(sendJson.mock.calls.map(([m, method, p]) => [m, method, p])).toEqual([
          [FP, 'POST', '/api/v1/mobile/commands?receiptVersion=1'],
          [FP, 'GET', '/api/v1/mobile/command-receipt?epoch=ep-1&commandId=u-bad-post'],
        ]);
      }

      // Direct 400 rejected and 400 failed receipts return immediately without GET polling
      sendJson.mockReset();
      sendJson.mockResolvedValueOnce({
        status: 400,
        body: { version: 1, epoch: 'ep-1', commandId: 'u-2', status: 'rejected', error: { code: 'denied' } },
      });
      await expect(client.sendChatCommand(FP, { type: 'agent.update', approvalPolicy: 'auto', epoch: 'ep-1' }, 'u-2'))
        .resolves.toEqual({ version: 1, epoch: 'ep-1', commandId: 'u-2', status: 'rejected', error: { code: 'denied' } });
      expect(sendJson).toHaveBeenCalledTimes(1);

      sendJson.mockReset();
      sendJson.mockResolvedValueOnce({
        status: 400,
        body: { version: 1, epoch: 'ep-1', commandId: 'u-2f', status: 'failed', error: { code: 'io' } },
      });
      await expect(client.sendChatCommand(FP, { type: 'agent.update', approvalPolicy: 'auto', epoch: 'ep-1' }, 'u-2f'))
        .resolves.toEqual({ version: 1, epoch: 'ep-1', commandId: 'u-2f', status: 'failed', error: { code: 'io' } });
      expect(sendJson).toHaveBeenCalledTimes(1);

      // Status/body mismatches (399 rejected, 200 rejected, 201 completed, 400 pending) do NOT return directly; they reconcile via GET
      for (const [postStatus, postReceiptStatus, getReceiptStatus] of [
        [399, 'rejected', 'completed'],
        [200, 'rejected', 'rejected'],
        [201, 'completed', 'completed'],
        [400, 'pending', 'completed'],
      ] as const) {
        sendJson.mockReset();
        sendJson
          .mockResolvedValueOnce({ status: postStatus, body: { version: 1, epoch: 'ep-1', commandId: 'u-m', status: postReceiptStatus } })
          .mockResolvedValueOnce({ status: 200, body: { version: 1, epoch: 'ep-1', commandId: 'u-m', status: getReceiptStatus } });
        await expect(client.sendChatCommand(FP, { type: 'agent.update', sandbox: 'strict', epoch: 'ep-1' }, 'u-m'))
          .resolves.toEqual({ version: 1, epoch: 'ep-1', commandId: 'u-m', status: getReceiptStatus });
        expect(sendJson).toHaveBeenCalledTimes(2);
      }

      // Plain 400 invalid_command parse refusal (with and without string message)
      sendJson.mockResolvedValueOnce({
        status: 400,
        body: { status: 'rejected', error: { code: 'invalid_command', message: 'Bad sandbox field' } },
      });
      await expect(client.sendChatCommand(FP, { type: 'agent.update', sandbox: 'bad', epoch: 'ep-1' }, 'u-3'))
        .resolves.toEqual({
          version: 1,
          epoch: 'ep-1',
          commandId: 'u-3',
          status: 'rejected',
          error: { code: 'invalid_command', message: 'Bad sandbox field' },
        });

      sendJson.mockResolvedValueOnce({
        status: 400,
        body: { status: 'rejected', error: { code: 'invalid_command', message: 123 } },
      });
      await expect(client.sendChatCommand(FP, { type: 'agent.update', sandbox: 'bad', epoch: 'ep-1' }, 'u-4'))
        .resolves.toEqual({
          version: 1,
          epoch: 'ep-1',
          commandId: 'u-4',
          status: 'rejected',
          error: { code: 'invalid_command', message: 'invalid_command' },
        });

      // Negative cases for isPlainParseRefusal on 400 must fall through to GET reconciliation
      for (const badBody of [
        null,
        'not-an-object',
        { commandId: 'other', status: 'rejected', error: { code: 'invalid_command' } },
        { status: 'failed', error: { code: 'invalid_command' } },
        { status: 'rejected', error: null },
        { status: 'rejected', error: 'invalid_command' },
        { status: 'rejected', error: { code: 'other_error' } },
      ]) {
        sendJson.mockReset();
        sendJson
          .mockResolvedValueOnce({ status: 400, body: badBody })
          .mockResolvedValueOnce({ status: 200, body: { version: 1, epoch: 'ep-1', commandId: 'u-np', status: 'completed' } });
        await expect(client.sendChatCommand(FP, { type: 'agent.update', sandbox: 'bad', epoch: 'ep-1' }, 'u-np'))
          .resolves.toEqual({ version: 1, epoch: 'ep-1', commandId: 'u-np', status: 'completed' });
        expect(sendJson).toHaveBeenCalledTimes(2);
      }

      // Connection changed after POST throws immediately without GET polling
      sendJson.mockImplementationOnce(async () => {
        setCurrent(false);
        return { status: 200, body: { version: 1, epoch: 'ep-1', commandId: 'u-5', status: 'completed' } };
      });
      await expect(client.sendChatCommand(FP, { type: 'agent.update', sandbox: 'strict', epoch: 'ep-1' }, 'u-5'))
        .rejects.toThrow('The connection changed. Settings outcome is unconfirmed; reload before editing.');
      setCurrent(true);

      // Ambiguous POST throw -> immediate 1st GET (attempt 0), then 1000ms exact wait before 2nd GET (attempt 1) and 3rd GET (attempt 2)
      sendJson.mockReset();
      sendJson
        .mockRejectedValueOnce(new Error('socket reset'))
        .mockResolvedValueOnce({ status: 200, body: { version: 1, epoch: 'ep-1', commandId: 'u-6', status: 'pending' } })
        .mockResolvedValueOnce({ status: 200, body: { version: 1, epoch: 'ep-1', commandId: 'u-6', status: 'pending' } })
        .mockResolvedValueOnce({ status: 200, body: { version: 1, epoch: 'ep-1', commandId: 'u-6', status: 'failed', error: { code: 'io' } } });

      const reconciled = client.sendChatCommand(FP, { type: 'agent.update', sandbox: 'strict', epoch: 'ep-1' }, 'u-6');
      await Promise.resolve();
      await Promise.resolve();
      expect(sendJson).toHaveBeenCalledTimes(2); // POST + immediate attempt 0 GET
      await vi.advanceTimersByTimeAsync(999);
      expect(sendJson).toHaveBeenCalledTimes(2); // attempt 1 hasn't fired at 999ms
      await vi.advanceTimersByTimeAsync(1);
      expect(sendJson).toHaveBeenCalledTimes(3); // attempt 1 fired at 1000ms
      await vi.advanceTimersByTimeAsync(999);
      expect(sendJson).toHaveBeenCalledTimes(3); // attempt 2 hasn't fired at 1999ms
      await vi.advanceTimersByTimeAsync(1);
      await expect(reconciled).resolves.toEqual({ version: 1, epoch: 'ep-1', commandId: 'u-6', status: 'failed', error: { code: 'io' } });
      expect(sendJson.mock.calls.map(([m, method, p]) => [m, method, p])).toEqual([
        [FP, 'POST', '/api/v1/mobile/commands?receiptVersion=1'],
        [FP, 'GET', '/api/v1/mobile/command-receipt?epoch=ep-1&commandId=u-6'],
        [FP, 'GET', '/api/v1/mobile/command-receipt?epoch=ep-1&commandId=u-6'],
        [FP, 'GET', '/api/v1/mobile/command-receipt?epoch=ep-1&commandId=u-6'],
      ]);

      // Connection changed during GET reconciliation throws
      sendJson.mockReset();
      sendJson
        .mockRejectedValueOnce(new Error('timeout'))
        .mockImplementationOnce(async () => {
          setCurrent(false);
          return { status: 200, body: { version: 1, epoch: 'ep-1', commandId: 'u-7', status: 'completed' } };
        });
      await expect(client.sendChatCommand(FP, { type: 'agent.update', sandbox: 'strict', epoch: 'ep-1' }, 'u-7'))
        .rejects.toThrow('The connection changed. Settings outcome is unconfirmed; reload before editing.');
      setCurrent(true);

      // Non-200 with valid body OR 200 with ONLY epoch / commandId / version mismatched breaks immediately instead of polling
      for (const getResp of [
        { status: 404, body: { version: 1, epoch: 'ep-1', commandId: 'u-8', status: 'completed' } },
        { status: 200, body: { version: 1, epoch: 'ep-wrong', commandId: 'u-8', status: 'completed' } },
        { status: 200, body: { version: 1, epoch: 'ep-1', commandId: 'u-wrong', status: 'completed' } },
        { status: 200, body: { version: 2, epoch: 'ep-1', commandId: 'u-8', status: 'completed' } },
      ]) {
        sendJson.mockReset();
        sendJson
          .mockResolvedValueOnce({ status: 200, body: { version: 1, epoch: 'ep-wrong', commandId: 'u-8', status: 'completed' } })
          .mockResolvedValueOnce(getResp);
        await expect(client.sendChatCommand(FP, { type: 'agent.update', sandbox: 'strict', epoch: 'ep-1' }, 'u-8'))
          .rejects.toThrow('The host has not confirmed this settings command. Read settings before another explicit edit.');
        expect(sendJson.mock.calls.map(([m, method, p]) => [m, method, p])).toEqual([
          [FP, 'POST', '/api/v1/mobile/commands?receiptVersion=1'],
          [FP, 'GET', '/api/v1/mobile/command-receipt?epoch=ep-1&commandId=u-8'],
        ]);
      }

      // 5 pending GET polls exhaust and throw unconfirmed, sending strictly 1 POST followed by 5 GETs
      sendJson.mockReset();
      sendJson
        .mockResolvedValueOnce({ status: 202, body: { version: 1, epoch: 'ep-1', commandId: 'u-9', status: 'pending' } })
        .mockResolvedValue({ status: 200, body: { version: 1, epoch: 'ep-1', commandId: 'u-9', status: 'pending' } });
      const pExhaust = client.sendChatCommand(FP, { type: 'agent.update', sandbox: 'strict', epoch: 'ep-1' }, 'u-9');
      const exhaustExpect = expect(pExhaust).rejects.toThrow('The host has not confirmed this settings command. Read settings before another explicit edit.');
      await vi.advanceTimersByTimeAsync(4_000);
      await exhaustExpect;
      const receiptPath9 = '/api/v1/mobile/command-receipt?epoch=ep-1&commandId=u-9';
      expect(sendJson.mock.calls.map(([m, method, p]) => [m, method, p])).toEqual([
        [FP, 'POST', '/api/v1/mobile/commands?receiptVersion=1'],
        [FP, 'GET', receiptPath9],
        [FP, 'GET', receiptPath9],
        [FP, 'GET', receiptPath9],
        [FP, 'GET', receiptPath9],
        [FP, 'GET', receiptPath9],
      ]);

      // Ordinary agent.update without sandbox/approvalPolicy takes standard path (no reviewed epoch required)
      sendJson.mockReset();
      client.rememberEpoch(FP, { epoch: 'ep-std' });
      sendJson.mockResolvedValueOnce({ status: 200, body: { status: 'completed' } });
      await expect(client.sendChatCommand(FP, { type: 'agent.update', name: 'Renamed' }))
        .resolves.toEqual({ status: 'completed' });
      expect(sendJson).toHaveBeenCalledWith(FP, 'POST', '/api/v1/mobile/commands', expect.objectContaining({
        type: 'agent.update',
        name: 'Renamed',
        epoch: 'ep-std',
      }));
    });
  });

  describe('requestUpdateRecovery', () => {
    it('reads recovery state, validates fingerprint/schema, and handles check/request/answer actions', async () => {
      const { client, send } = makeHosts();
      const ac = new AbortController();

      // Invalid action rejected before any network call
      await expect(client.requestUpdateRecovery(FP, { kind: 'invalid' } as never))
        .rejects.toThrow('Invalid update recovery action');
      expect(send).not.toHaveBeenCalled();

      // Non-200 GET rejected
      send.mockResolvedValueOnce({ status: 404, body: Buffer.from('') });
      await expect(client.requestUpdateRecovery(FP, undefined, ac.signal))
        .rejects.toThrow('This host does not offer update recovery, or refused access. Update it locally if needed.');
      expect(send).toHaveBeenCalledWith(FP, {
        method: 'GET',
        path: UPDATE_RECOVERY_PATH,
        timeoutMs: 15_000,
        maxResponseBytes: 128 * 1024,
        updateRecovery: true,
        signal: ac.signal,
      });

      // Fingerprint mismatch rejected (case-insensitive match succeeds)
      send.mockResolvedValueOnce({ status: 200, body: jsonBuf(makeUpdateRecovery({ machine: { fingerprint: 'OTHER', name: 'X' } })) });
      await expect(client.requestUpdateRecovery(FP)).rejects.toThrow('Invalid host update recovery response');

      const recLower = makeUpdateRecovery({ machine: { fingerprint: FP.toLowerCase(), name: 'Remote Mac' } });
      send.mockResolvedValueOnce({ status: 200, body: jsonBuf(recLower) });
      await expect(client.requestUpdateRecovery(FP)).resolves.toEqual(recLower);

      // Answer action: expired/mismatched approval or choice rejected
      send.mockResolvedValueOnce({ status: 200, body: jsonBuf(makeUpdateRecovery({ approval: null })) });
      await expect(client.requestUpdateRecovery(FP, { kind: 'answer', requestId: 'req-upd-1', choice: 'decline' }))
        .rejects.toThrow('This update approval expired or changed. Refresh and review it again.');

      send.mockResolvedValueOnce({ status: 200, body: jsonBuf(makeUpdateRecovery()) });
      await expect(client.requestUpdateRecovery(FP, { kind: 'answer', requestId: 'wrong-id', choice: 'decline' }))
        .rejects.toThrow('This update approval expired or changed. Refresh and review it again.');

      send.mockResolvedValueOnce({ status: 200, body: jsonBuf(makeUpdateRecovery({
        approval: { requestId: 'req-upd-1', version: '1.1.0', workingAgents: [], expiresAt: '2030-01-01T00:00:00Z', answers: ['decline'] },
      })) });
      await expect(client.requestUpdateRecovery(FP, { kind: 'answer', requestId: 'req-upd-1', choice: 'allow_once', updateMode: 'now' }))
        .rejects.toThrow('This update approval expired or changed. Refresh and review it again.');

      // Check action succeeds and returns refreshed read
      const afterCheck = makeUpdateRecovery({ update: { ...makeUpdateRecovery().update, state: 'available' } });
      send
        .mockResolvedValueOnce({ status: 200, body: jsonBuf(makeUpdateRecovery()) })
        .mockResolvedValueOnce({ status: 200, body: jsonBuf({ status: 'completed' }) })
        .mockResolvedValueOnce({ status: 200, body: jsonBuf(afterCheck) });
      await expect(client.requestUpdateRecovery(FP, { kind: 'check' })).resolves.toEqual(afterCheck);
      const postCall = send.mock.calls[send.mock.calls.length - 2][1];
      expect(postCall).toMatchObject({
        method: 'POST',
        path: '/api/v1/mobile/commands',
        timeoutMs: 30_000,
        maxResponseBytes: 128 * 1024,
        updateRecovery: true,
        headers: { 'content-type': 'application/json' },
      });
      expect(JSON.parse(postCall.body as string)).toMatchObject({
        type: 'app.update.check',
        version: 1,
        epoch: 'epoch-rec-1',
      });

      // Request action sends app.update.request
      send
        .mockResolvedValueOnce({ status: 200, body: jsonBuf(makeUpdateRecovery()) })
        .mockResolvedValueOnce({ status: 200, body: jsonBuf({ status: 'completed' }) })
        .mockResolvedValueOnce({ status: 200, body: jsonBuf(afterCheck) });
      await expect(client.requestUpdateRecovery(FP, { kind: 'request' })).resolves.toEqual(afterCheck);
      expect(JSON.parse(send.mock.calls[send.mock.calls.length - 2][1].body as string)).toMatchObject({
        type: 'app.update.request',
      });
    });

    it('classifies POST auth/parse/HTTP/status errors and synthesizes restarting state only for allow_once + now', async () => {
      const { client, send } = makeHosts();

      // 401 and 403 refusal
      for (const status of [401, 403]) {
        send
          .mockResolvedValueOnce({ status: 200, body: jsonBuf(makeUpdateRecovery()) })
          .mockResolvedValueOnce({ status, body: Buffer.from('nope') });
        await expect(client.requestUpdateRecovery(FP, { kind: 'check' }))
          .rejects.toThrow('The host refused update access. Reconnect or pair again before retrying.');
      }

      // Unreadable JSON response
      send
        .mockResolvedValueOnce({ status: 200, body: jsonBuf(makeUpdateRecovery()) })
        .mockResolvedValueOnce({ status: 200, body: Buffer.from('{bad json') });
      await expect(client.requestUpdateRecovery(FP, { kind: 'check' }))
        .rejects.toThrow('The host returned an unreadable update response. The outcome is unconfirmed; refresh before retrying.');

      // HTTP 2xx exact boundaries: 199 and 300 fail, 299 succeeds
      send
        .mockResolvedValueOnce({ status: 200, body: jsonBuf(makeUpdateRecovery()) })
        .mockResolvedValueOnce({ status: 199, body: jsonBuf({ status: 'completed' }) });
      await expect(client.requestUpdateRecovery(FP, { kind: 'check' }))
        .rejects.toThrow('The host refused the update action (HTTP 199). Refresh before retrying.');

      send
        .mockResolvedValueOnce({ status: 200, body: jsonBuf(makeUpdateRecovery()) })
        .mockResolvedValueOnce({ status: 300, body: jsonBuf({ status: 'completed' }) });
      await expect(client.requestUpdateRecovery(FP, { kind: 'check' }))
        .rejects.toThrow('The host refused the update action (HTTP 300). Refresh before retrying.');

      const after299 = makeUpdateRecovery();
      send
        .mockResolvedValueOnce({ status: 200, body: jsonBuf(after299) })
        .mockResolvedValueOnce({ status: 299, body: jsonBuf({ status: 'completed' }) })
        .mockResolvedValueOnce({ status: 200, body: jsonBuf(after299) });
      await expect(client.requestUpdateRecovery(FP, { kind: 'check' })).resolves.toEqual(after299);

      // Non-2xx with message vs fallback message
      send
        .mockResolvedValueOnce({ status: 200, body: jsonBuf(makeUpdateRecovery()) })
        .mockResolvedValueOnce({ status: 500, body: jsonBuf({ error: { message: 'Host exploded' } }) });
      await expect(client.requestUpdateRecovery(FP, { kind: 'check' })).rejects.toThrow('Host exploded');

      send
        .mockResolvedValueOnce({ status: 200, body: jsonBuf(makeUpdateRecovery()) })
        .mockResolvedValueOnce({ status: 502, body: jsonBuf({}) });
      await expect(client.requestUpdateRecovery(FP, { kind: 'check' }))
        .rejects.toThrow('The host refused the update action (HTTP 502). Refresh before retrying.');

      // 200 with non-completed status (with and without message)
      send
        .mockResolvedValueOnce({ status: 200, body: jsonBuf(makeUpdateRecovery()) })
        .mockResolvedValueOnce({ status: 200, body: jsonBuf({ status: 'rejected', error: { message: 'Busy' } }) });
      await expect(client.requestUpdateRecovery(FP, { kind: 'check' })).rejects.toThrow('Busy');

      send
        .mockResolvedValueOnce({ status: 200, body: jsonBuf(makeUpdateRecovery()) })
        .mockResolvedValueOnce({ status: 200, body: jsonBuf({ status: 'pending' }) });
      await expect(client.requestUpdateRecovery(FP, { kind: 'check' }))
        .rejects.toThrow('The host did not confirm the update action. Refresh before retrying.');

      // Post-confirm read fails on allow_once + now -> returns synthesized restarting state
      const initial = makeUpdateRecovery();
      send
        .mockResolvedValueOnce({ status: 200, body: jsonBuf(initial) })
        .mockResolvedValueOnce({ status: 200, body: jsonBuf({ status: 'completed' }) })
        .mockRejectedValueOnce(new Error('ECONNRESET'));
      const restarting = await client.requestUpdateRecovery(FP, { kind: 'answer', requestId: 'req-upd-1', choice: 'allow_once', updateMode: 'now' });
      expect(restarting).toEqual({
        ...initial,
        approval: null,
        update: {
          ...initial.update,
          reason: 'Update approved; host is restarting.',
          request: {
            requestId: 'req-upd-1',
            version: '1.1.0',
            state: 'restarting',
            expiresAt: null,
            error: null,
          },
        },
      });
      const answerBody = JSON.parse(send.mock.calls[send.mock.calls.length - 2][1].body as string);
      expect(answerBody).toMatchObject({ type: 'grant.answer', requestId: 'req-upd-1', answer: 'allow_once', updateMode: 'now' });

      // Post-confirm read fails on when_idle or decline -> rethrows original error
      for (const action of [
        { kind: 'answer' as const, requestId: 'req-upd-1', choice: 'allow_once' as const, updateMode: 'when_idle' as const },
        { kind: 'answer' as const, requestId: 'req-upd-1', choice: 'decline' as const },
        { kind: 'check' as const },
      ]) {
        send
          .mockResolvedValueOnce({ status: 200, body: jsonBuf(initial) })
          .mockResolvedValueOnce({ status: 200, body: jsonBuf({ status: 'completed' }) })
          .mockRejectedValueOnce(new Error('network gone'));
        await expect(client.requestUpdateRecovery(FP, action)).rejects.toThrow('network gone');
      }
    });
  });

  describe('requestRemoteAppUpdate and checkRemoteAppUpdate', () => {
    it('lowercases fingerprint, returns completed result, and maps access/allowlisted/unconfirmed refusals', async () => {
      const { client, sendJson } = makeHosts();
      client.rememberEpoch(FP.toLowerCase(), { epoch: 'ep-u' });

      sendJson.mockResolvedValueOnce({ status: 200, body: { status: 'completed', result: { available: true } } });
      await expect(client.checkRemoteAppUpdate(FP)).resolves.toEqual({ available: true });
      expect(sendJson).toHaveBeenCalledWith(FP.toLowerCase(), 'POST', '/api/v1/mobile/commands', expect.objectContaining({
        type: 'app.update.check',
      }));

      // Access refusals
      for (const code of ['unauthorized', 'client_certificate_required', 'authorization_revoked', 'forbidden']) {
        sendJson.mockResolvedValueOnce({ status: 403, body: { status: 'rejected', error: { code, message: 'raw' } } });
        await expect(client.requestRemoteAppUpdate(FP)).rejects.toMatchObject({
          name: 'RemoteAppUpdateRefusal',
          code,
          message: 'The host refused update access. Reconnect or pair again before retrying.',
        });
      }

      // Allowlisted update refusals forward bounded message (500 chars) only when status=rejected and message !== code
      for (const code of ['update_unsupported', 'update_check_running', 'update_request_active', 'update_not_ready', 'update_approval_capacity']) {
        const longMsg = 'X'.repeat(600);
        sendJson.mockResolvedValueOnce({ status: 409, body: { status: 'rejected', error: { code, message: longMsg } } });
        try {
          await client.requestRemoteAppUpdate(FP);
          expect.unreachable();
        } catch (err) {
          expect(err).toBeInstanceOf(RemoteAppUpdateRefusal);
          expect((err as RemoteAppUpdateRefusal).code).toBe(code);
          expect((err as RemoteAppUpdateRefusal).message).toBe('X'.repeat(500));
        }
      }

      // Unlisted rejected error code carrying raw host text must NOT forward raw text; replaces with fixed unconfirmed wording
      sendJson.mockResolvedValueOnce({
        status: 409,
        body: { status: 'rejected', error: { code: 'unlisted_internal_err', message: 'RAW_SENSITIVE_HOST_STACK' } },
      });
      await expect(client.requestRemoteAppUpdate(FP)).rejects.toMatchObject({
        name: 'RemoteAppUpdateRefusal',
        code: 'unlisted_internal_err',
        message: 'The target computer did not confirm an update approval request. Check its update status before retrying.',
      });

      sendJson.mockResolvedValueOnce({
        status: 409,
        body: { status: 'rejected', error: { code: 'unlisted_internal_err', message: 'RAW_SENSITIVE_HOST_STACK' } },
      });
      await expect(client.checkRemoteAppUpdate(FP)).rejects.toMatchObject({
        name: 'RemoteAppUpdateRefusal',
        code: 'unlisted_internal_err',
        message: 'The target computer did not confirm an update check. Check its update status before retrying.',
      });

      // Message equal to code OR status !== 'rejected' falls back to unconfirmed message
      sendJson.mockResolvedValueOnce({ status: 409, body: { status: 'rejected', error: { code: 'update_not_ready', message: 'update_not_ready' } } });
      await expect(client.requestRemoteAppUpdate(FP)).rejects.toMatchObject({
        code: 'update_not_ready',
        message: 'The target computer did not confirm an update approval request. Check its update status before retrying.',
      });

      sendJson.mockResolvedValueOnce({ status: 500, body: { status: 'failed', error: { code: 'update_not_ready', message: 'Custom text' } } });
      await expect(client.checkRemoteAppUpdate(FP)).rejects.toMatchObject({
        code: 'update_not_ready',
        message: 'The target computer did not confirm an update check. Check its update status before retrying.',
      });

      // Pending without error code -> command_pending; unknown -> command_unconfirmed; long code truncated to 128
      sendJson.mockResolvedValueOnce({ status: 202, body: { status: 'pending' } });
      await expect(client.checkRemoteAppUpdate(FP)).rejects.toMatchObject({ code: 'command_pending' });

      sendJson.mockResolvedValueOnce({ status: 200, body: null });
      await expect(client.requestRemoteAppUpdate(FP)).rejects.toMatchObject({ code: 'command_unconfirmed' });

      // Null error object or empty-string error code handled without throwing TypeError or collapsing ''
      sendJson.mockResolvedValueOnce({ status: 500, body: { status: 'failed', error: null } });
      await expect(client.requestRemoteAppUpdate(FP)).rejects.toMatchObject({ code: 'command_unconfirmed' });

      sendJson.mockResolvedValueOnce({ status: 500, body: { status: 'failed', error: { code: '' } } });
      await expect(client.requestRemoteAppUpdate(FP)).rejects.toMatchObject({ code: '' });

      const longCode = 'c'.repeat(200);
      sendJson.mockResolvedValueOnce({ status: 500, body: { status: 'failed', error: { code: longCode, message: 'err' } } });
      await expect(client.requestRemoteAppUpdate(FP)).rejects.toMatchObject({ code: 'c'.repeat(128) });
    });
  });

  describe('dedicated human answers and lifecycle commands', () => {
    it('routes grant, chat interaction, helper, and lifecycle commands with strict allowlists', async () => {
      const { client, sendJson } = makeHosts();
      client.rememberEpoch(FP, { epoch: 'ep-h' });

      // answerRemoteGrantRequest
      sendJson.mockResolvedValueOnce({ status: 200, body: { status: 'completed' } });
      await client.answerRemoteGrantRequest(FP, 'gr-1', 'allow_once', 'dig-1', 'when_idle');
      expect(sendJson).toHaveBeenLastCalledWith(FP, 'POST', '/api/v1/mobile/commands', expect.objectContaining({
        type: 'grant.answer',
        requestId: 'gr-1',
        answer: 'allow_once',
        reviewedDigest: 'dig-1',
        updateMode: 'when_idle',
      }));

      sendJson.mockResolvedValueOnce({ status: 200, body: { status: 'completed' } });
      await client.answerRemoteGrantRequest(FP, 'gr-2', 'decline');
      const gr2Body = sendJson.mock.calls[sendJson.mock.calls.length - 1][3] as Record<string, unknown>;
      expect('reviewedDigest' in gr2Body).toBe(false);
      expect('updateMode' in gr2Body).toBe(false);

      // answerRemoteChatInteraction
      await expect(client.answerRemoteChatInteraction(FP, { type: 'chat.send' })).rejects.toThrow('Unsupported chat answer');
      sendJson.mockResolvedValue({ status: 200, body: { status: 'completed' } });
      await client.answerRemoteChatInteraction(FP, { type: 'chat.permission', requestId: 'p-1' });
      await client.answerRemoteChatInteraction(FP, { type: 'chat.question', requestId: 'q-1' });
      expect(sendJson).toHaveBeenLastCalledWith(FP, 'POST', '/api/v1/mobile/commands', expect.objectContaining({ type: 'chat.question' }));

      // answerRemoteHelperRequest
      expect(() => client.answerRemoteHelperRequest(FP, 'h-1', 'other' as never)).toThrow('Unsupported helper answer');
      await client.answerRemoteHelperRequest(FP, 'h-1', 'approve', true);
      expect(sendJson).toHaveBeenLastCalledWith(FP, 'POST', '/api/v1/mobile/commands', expect.objectContaining({
        type: 'helper.approve',
        requestId: 'h-1',
        force: true,
      }));
      await client.answerRemoteHelperRequest(FP, 'h-2', 'approve');
      expect('force' in (sendJson.mock.calls[sendJson.mock.calls.length - 1][3] as Record<string, unknown>)).toBe(false);
      await client.answerRemoteHelperRequest(FP, 'h-3', 'decline', true);
      const decBody = sendJson.mock.calls[sendJson.mock.calls.length - 1][3] as Record<string, unknown>;
      expect(decBody.type).toBe('helper.decline');
      expect('force' in decBody).toBe(false);

      // sendLifecycleCommand
      await expect(client.sendLifecycleCommand(FP, { type: 'agent.restart' })).rejects.toThrow('Unsupported lifecycle command');
      for (const type of ['agent.start', 'agent.stop', 'agent.spawn']) {
        sendJson.mockResolvedValueOnce({ status: 200, body: { status: 'completed', result: { ran: type } } });
        await expect(client.sendLifecycleCommand(FP, { type })).resolves.toEqual({ ran: type });
      }
      sendJson.mockResolvedValueOnce({ status: 400, body: { status: 'rejected', error: { message: 'Cannot start' } } });
      await expect(client.sendLifecycleCommand(FP, { type: 'agent.start' })).rejects.toThrow('Cannot start');
      sendJson.mockResolvedValueOnce({ status: 400, body: { status: 'rejected', error: { code: 'agent_busy' } } });
      await expect(client.sendLifecycleCommand(FP, { type: 'agent.stop' })).rejects.toThrow('agent_busy');
      sendJson.mockResolvedValueOnce({ status: 200, body: { status: 'pending' } });
      await expect(client.sendLifecycleCommand(FP, { type: 'agent.spawn' }))
        .rejects.toThrow('The host did not confirm this action. Check the agent before retrying.');
    });
  });

  describe('connection-pinned runtime, session, and mobile read endpoints', () => {
    it('enforces single-connection binding and schema validation on runtime info/switch and session resume/list', async () => {
      const { client, sendJson, setCurrent, setPresent } = makeHosts();

      // Offline
      setPresent(false);
      await expect(client.requestRuntimeInfo(FP, 'a/1')).rejects.toThrow('The host is offline.');
      setPresent(true);

      // requestRuntimeInfo
      const info: AgentRuntimeInfo = {
        version: 1,
        agentId: 'a/1',
        running: true,
        chat: true,
        chatAvailable: true,
        switchAvailable: true,
        runtime: 'chat',
        nextRuntime: 'chat',
        sessionId: 's-1',
      };
      sendJson.mockResolvedValueOnce({ status: 200, body: info });
      await expect(client.requestRuntimeInfo(FP, 'a/1')).resolves.toEqual(info);
      expect(sendJson).toHaveBeenLastCalledWith(FP, 'GET', '/api/v1/agents/a%2F1/runtime', undefined, undefined);

      sendJson.mockResolvedValueOnce({ status: 404, body: info });
      await expect(client.requestRuntimeInfo(FP, 'a/1')).rejects.toThrow('The host does not provide runtime controls.');
      sendJson.mockResolvedValueOnce({ status: 200, body: { ...info, agentId: 'other' } });
      await expect(client.requestRuntimeInfo(FP, 'a/1')).rejects.toThrow('The host does not provide runtime controls.');

      sendJson.mockImplementationOnce(async () => { setCurrent(false); return { status: 200, body: info }; });
      await expect(client.requestRuntimeInfo(FP, 'a/1')).rejects.toThrow('The host connection changed.');
      setCurrent(true);

      // requestRuntimeSwitch
      const sw: AgentRuntimeSwitchResult = { version: 1, agentId: 'a/1', runtime: 'terminal', sessionId: null, resumed: false };
      sendJson.mockResolvedValueOnce({ status: 200, body: sw });
      await expect(client.requestRuntimeSwitch(FP, 'a/1', 'terminal', 'chat')).resolves.toEqual(sw);
      expect(sendJson).toHaveBeenLastCalledWith(FP, 'POST', '/api/v1/agents/a%2F1/runtime', { mode: 'terminal', expectedRuntime: 'chat' }, undefined);

      // Mode mismatch, invalid schema with matching mode, or non-200 with valid body all rejected
      sendJson.mockResolvedValueOnce({ status: 200, body: { ...sw, runtime: 'chat' } });
      await expect(client.requestRuntimeSwitch(FP, 'a/1', 'terminal'))
        .rejects.toThrow('The host did not confirm the runtime switch. Check its state before retrying.');
      expect(sendJson.mock.calls[sendJson.mock.calls.length - 1][3]).toEqual({ mode: 'terminal' });

      sendJson.mockResolvedValueOnce({ status: 200, body: { ...sw, agentId: 'other-agent' } });
      await expect(client.requestRuntimeSwitch(FP, 'a/1', 'terminal'))
        .rejects.toThrow('The host did not confirm the runtime switch. Check its state before retrying.');

      sendJson.mockResolvedValueOnce({ status: 409, body: sw });
      await expect(client.requestRuntimeSwitch(FP, 'a/1', 'terminal'))
        .rejects.toThrow('The host did not confirm the runtime switch. Check its state before retrying.');

      sendJson.mockResolvedValueOnce({ status: 409, body: { error: { message: 'Agent busy' } } });
      await expect(client.requestRuntimeSwitch(FP, 'a/1', 'chat')).rejects.toThrow('Agent busy');

      sendJson.mockImplementationOnce(async () => { setCurrent(false); return { status: 200, body: sw }; });
      await expect(client.requestRuntimeSwitch(FP, 'a/1', 'terminal'))
        .rejects.toThrow('The connection changed before the switch was confirmed. Check the host before retrying.');
      setCurrent(true);

      // requestSessionResume
      const resumed: AgentSessionResumeResult = { version: 1, agentId: 'a/1', sessionId: 's/2', resumed: true, started: true };
      sendJson.mockResolvedValueOnce({ status: 200, body: resumed });
      await expect(client.requestSessionResume(FP, 'a/1', 's/2', '')).resolves.toEqual(resumed);
      expect(sendJson).toHaveBeenLastCalledWith(FP, 'POST', '/api/v1/agents/a%2F1/sessions/s%2F2/resume', { message: '' }, undefined);

      sendJson.mockResolvedValueOnce({ status: 200, body: resumed });
      await client.requestSessionResume(FP, 'a/1', 's/2');
      expect(sendJson.mock.calls[sendJson.mock.calls.length - 1][3]).toEqual({});

      sendJson.mockResolvedValueOnce({ status: 500, body: { error: { message: 'Corrupt session' } } });
      await expect(client.requestSessionResume(FP, 'a/1', 's/2')).rejects.toThrow('Corrupt session');

      sendJson.mockResolvedValueOnce({ status: 200, body: { ...resumed, sessionId: 'wrong' } });
      await expect(client.requestSessionResume(FP, 'a/1', 's/2'))
        .rejects.toThrow('The host did not confirm the selected session. Check its state before retrying.');

      sendJson.mockImplementationOnce(async () => { setCurrent(false); return { status: 200, body: resumed }; });
      await expect(client.requestSessionResume(FP, 'a/1', 's/2'))
        .rejects.toThrow('The connection changed before the session resume was confirmed. Check the host before retrying.');
      setCurrent(true);

      // requestSessionList
      sendJson.mockResolvedValueOnce({ status: 200, body: [{ id: 's-1' }] });
      await expect(client.requestSessionList(FP, 'a/1', 'proj-1', 'claude-code')).resolves.toEqual([{ id: 's-1' }]);
      expect(sendJson).toHaveBeenLastCalledWith(FP, 'GET', '/api/v1/agents/a%2F1/sessions?projectId=proj-1&orchestrator=claude-code', undefined, undefined);

      sendJson.mockResolvedValueOnce({ status: 200, body: [] });
      await client.requestSessionList(FP, 'a/1', 'proj-1');
      expect(sendJson).toHaveBeenLastCalledWith(FP, 'GET', '/api/v1/agents/a%2F1/sessions?projectId=proj-1', undefined, undefined);

      sendJson.mockResolvedValueOnce({ status: 200, body: { not: 'array' } });
      await expect(client.requestSessionList(FP, 'a/1', 'proj-1')).rejects.toThrow('The host could not list this agent’s sessions.');
      sendJson.mockResolvedValueOnce({ status: 500, body: [] });
      await expect(client.requestSessionList(FP, 'a/1', 'proj-1')).rejects.toThrow('The host could not list this agent’s sessions.');
    });

    it('handles requestMobileRead resources, dispatcher-off 404 carve-out, epoch capture, and helperRoutingRead callback', async () => {
      const { client, sendJson, helperRoutingRead, setCurrent, setPresent } = makeHosts();

      await expect(client.requestMobileRead(FP, 'agent-settings')).rejects.toThrow('Agent required');
      await expect(client.requestMobileRead(FP, 'create-options')).rejects.toThrow('Project required');
      await expect(client.requestMobileRead(FP, 'unknown')).rejects.toThrow('Unsupported remote read');

      setPresent(false);
      await expect(client.requestMobileRead(FP, 'dispatcher-settings'))
        .rejects.toThrow('The computer is offline. Reconnect and try again.');
      setPresent(true);

      // agent-settings & create-options URL encoding + 1 MiB response cap + epoch capture
      sendJson.mockResolvedValueOnce({ status: 200, body: { epoch: 'ep-from-read', settings: {} } });
      await client.requestMobileRead(FP, 'agent-settings', 'ag/1');
      expect(sendJson).toHaveBeenLastCalledWith(FP, 'GET', '/api/v1/mobile/agents/ag%2F1/settings', undefined, { maxResponseBytes: 1024 * 1024 });

      sendJson.mockResolvedValueOnce({ status: 200, body: { options: [] } });
      await client.requestMobileRead(FP, 'create-options', 'pr/1');
      expect(sendJson).toHaveBeenLastCalledWith(FP, 'GET', '/api/v1/mobile/projects/pr%2F1/create-options', undefined, { maxResponseBytes: 1024 * 1024 });

      // Remembered epoch from agent-settings is now used by sendChatCommand
      sendJson.mockResolvedValueOnce({ status: 200, body: { status: 'completed' } });
      await client.sendChatCommand(FP, { type: 'chat.send', text: 'hi' });
      expect(sendJson.mock.calls[sendJson.mock.calls.length - 1][3]).toMatchObject({ epoch: 'ep-from-read' });

      // dispatcher-settings 404 dispatcher_off carve-out (undefined, null, string expectedState allowed; invalid rejected)
      for (const body of [
        { error: 'dispatcher_off' },
        { error: 'dispatcher_off', forgetEverything: { expectedState: null } },
        { error: 'dispatcher_off', forgetEverything: { expectedState: 'hash-1' } },
      ]) {
        sendJson.mockResolvedValueOnce({ status: 404, body });
        await expect(client.requestMobileRead(FP, 'dispatcher-settings')).resolves.toEqual(body);
      }

      for (const badBody of [
        { error: 'dispatcher_off', forgetEverything: null },
        { error: 'dispatcher_off', forgetEverything: { expectedState: 123 } },
        { error: 'other_error' },
      ]) {
        sendJson.mockResolvedValueOnce({ status: 404, body: badBody });
        await expect(client.requestMobileRead(FP, 'dispatcher-settings')).rejects.toThrow();
      }

      // 404 dispatcher_off is NOT accepted on other resources
      sendJson.mockResolvedValueOnce({ status: 404, body: { error: 'dispatcher_off' } });
      await expect(client.requestMobileRead(FP, 'helper-routing')).rejects.toThrow('dispatcher_off');

      // Error message precedence: message -> error -> status fallback
      sendJson.mockResolvedValueOnce({ status: 500, body: { message: 'Custom msg', error: 'err_code' } });
      await expect(client.requestMobileRead(FP, 'dispatcher-settings')).rejects.toThrow('Custom msg');
      sendJson.mockResolvedValueOnce({ status: 503, body: { error: 'service_down' } });
      await expect(client.requestMobileRead(FP, 'dispatcher-settings')).rejects.toThrow('service_down');
      sendJson.mockResolvedValueOnce({ status: 502, body: null });
      await expect(client.requestMobileRead(FP, 'dispatcher-settings')).rejects.toThrow('The host refused this read (502).');

      // helper-routing refresh flag & providers callback guard
      sendJson.mockResolvedValueOnce({ status: 200, body: { providers: { claude: { ok: true } } } });
      await client.requestMobileRead(FP, 'helper-routing', undefined, { refresh: true });
      expect(sendJson).toHaveBeenLastCalledWith(FP, 'GET', '/api/v1/mobile/helper-routing?refresh=true', undefined, { maxResponseBytes: 1024 * 1024 });
      expect(helperRoutingRead).toHaveBeenCalledWith(FP, { claude: { ok: true } });

      helperRoutingRead.mockClear();
      sendJson.mockResolvedValueOnce({ status: 200, body: { providers: ['not-an-object'] } });
      await client.requestMobileRead(FP, 'helper-routing', undefined, { refresh: false });
      expect(sendJson).toHaveBeenLastCalledWith(FP, 'GET', '/api/v1/mobile/helper-routing', undefined, { maxResponseBytes: 1024 * 1024 });
      expect(helperRoutingRead).not.toHaveBeenCalled();

      // Non-helper-routing resource with providers field must NOT trigger helperRoutingRead
      helperRoutingRead.mockClear();
      sendJson.mockResolvedValueOnce({ status: 200, body: { providers: { claude: { ok: true } } } });
      await client.requestMobileRead(FP, 'dispatcher-settings');
      expect(helperRoutingRead).not.toHaveBeenCalled();

      // helper-routing with null or primitive body does not throw or invoke helperRoutingRead
      sendJson.mockResolvedValueOnce({ status: 200, body: null });
      await client.requestMobileRead(FP, 'helper-routing');
      sendJson.mockResolvedValueOnce({ status: 200, body: 'plain-text' });
      await client.requestMobileRead(FP, 'helper-routing');
      sendJson.mockResolvedValueOnce({ status: 200, body: ['array-body'] });
      await client.requestMobileRead(FP, 'helper-routing');
      expect(helperRoutingRead).not.toHaveBeenCalled();

      // Connection changed mid-read
      sendJson.mockImplementationOnce(async () => { setCurrent(false); return { status: 200, body: {} }; });
      await expect(client.requestMobileRead(FP, 'dispatcher-settings'))
        .rejects.toThrow('The connection changed. Reload before editing.');
    });
  });
});
