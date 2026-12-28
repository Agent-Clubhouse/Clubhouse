import { afterEach, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import pairing from '../../../specs/fixtures/annex-pairing-and-sync.json';
import control from '../../../specs/fixtures/paired-remote-control.json';
import type { AgentRuntime } from '../../shared/chat';
import type { AnnexPeer } from '../../shared/types';
import { authorize, isRefusal, reauthorize } from '../services/annex-authorizer';
import { commandCalls, type CommandHosts } from '../services/annex-command-client';
import * as replay from '../services/annex-event-replay';
import { heldFrames, holdFirstFrames, holdFrame } from '../services/annex-live-frames';
import { replayToMobile } from '../services/annex-phone-sync';
import { snapshotFrame, type BuiltSnapshot } from '../services/annex-snapshot-assemble';
import { deliverFirstSnapshot } from '../services/annex-snapshot';
import { mobileCommands, wsClientKinds } from '../services/annex-sockets';
import { MobileCommandService, executeChatCommand } from '../services/mobile-control';

afterEach(() => {
  replay.reset();
  vi.useRealTimers();
});

function peer(fingerprint: string, pin?: string): AnnexPeer {
  return {
    fingerprint, tlsCertificateFingerprint: pin, role: 'controller', publicKey: '', alias: 'Controller',
    icon: '', color: '', pairedAt: '2026-01-01T00:00:00Z', lastSeen: '2026-01-01T00:00:00Z',
  };
}

function trust(...peers: AnnexPeer[]) {
  const paired = new Map(peers.map(value => [value.fingerprint, value]));
  return { paired, findPeer: (identity: string) => paired.get(identity), isSessionOnly: () => false, networkEnabled: () => false };
}

function caller(fingerprint: string, pin: string) {
  return { fingerprint, pin, via: 'direct' as const };
}

it(pairing.confirmedPairing.scenario, () => {
  const { inputs, expected } = pairing.confirmedPairing;
  const saved = trust(peer(inputs.identity, inputs.pinnedCertificate));
  const presented = caller(inputs.identity, inputs.pinnedCertificate);
  const first = authorize(presented, saved);
  expect(first.ok).toBe(expected.authorized);
  expect(authorize({ ...presented }, saved)).toEqual(first);
});

it(pairing.differentCertificate.scenario, () => {
  const { inputs, expected } = pairing.differentCertificate;
  const saved = trust(peer(inputs.identity, inputs.pinnedCertificate));
  expect(authorize(caller(inputs.identity, inputs.presentedCertificate), saved))
    .toMatchObject({ ok: false, status: expected.status, error: expected.refusal });
  expect(authorize(caller(inputs.identity, inputs.pinnedCertificate), saved).ok).toBe(true);
});

it(pairing.removedPairing.scenario, () => {
  const { inputs, expected } = pairing.removedPairing;
  const saved = trust(peer(inputs.identity, inputs.pinnedCertificate), peer(inputs.remainingIdentity, inputs.remainingCertificate));
  const presented = caller(inputs.identity, inputs.pinnedCertificate);
  const before = authorize(presented, saved);
  if (isRefusal(before)) throw new Error(before.message);
  saved.paired.delete(inputs.identity);
  const refusal = { ok: false, status: expected.status, error: expected.refusal };
  expect(reauthorize(before.principal, saved)).toMatchObject(refusal);
  expect(authorize(presented, saved)).toMatchObject(refusal);
  expect(authorize(caller(inputs.remainingIdentity, inputs.remainingCertificate), saved).ok).toBe(true);
});

it(pairing.olderPairing.scenario, () => {
  const { inputs, expected } = pairing.olderPairing;
  const saved = trust(peer(inputs.identity));
  const presented = caller(inputs.identity, inputs.presentedCertificate);
  expect(authorize(presented, saved)).toMatchObject({ ok: false, status: expected.status, error: expected.refusal });
  saved.paired.set(inputs.identity, peer(inputs.identity, inputs.presentedCertificate));
  expect(authorize(presented, saved).ok).toBe(true);
});

function socket() {
  const send = vi.fn<(data: string) => void>();
  return {
    ws: { readyState: WebSocket.OPEN, send } as unknown as WebSocket,
    frames: () => send.mock.calls.map(([data]) => JSON.parse(data)),
  };
}

function snapshot(project: string, canvas?: string): BuiltSnapshot {
  return {
    payload: { protocolVersion: 2, projects: [{ id: project }], agents: {}, canvasState: { [project]: canvas } },
    icons: { iconCount: 0, iconBytes: 0, iconsLeftOut: 0 },
    iconRefs: { agents: {}, projects: {} },
  };
}

it(pairing.orderedCatchUp.scenario, () => {
  const { inputs, expected } = pairing.orderedCatchUp;
  const { ws, frames } = socket();
  replay.pushEvent('project:changed', { change: inputs.previousChange });
  holdFirstFrames(ws);
  const held = heldFrames.get(ws)!;
  for (const change of inputs.changesDuringSnapshot) {
    const payload = { change };
    const seq = replay.pushEvent('project:changed', payload);
    holdFrame(held, JSON.stringify({ type: 'project:changed', payload, seq }), undefined, seq);
  }
  expect(frames()).toEqual([]);
  expect(deliverFirstSnapshot(ws, held, snapshot('project-a'), 'connect')).toBe(true);
  expect(frames()).toEqual([
    expect.objectContaining({ type: 'snapshot', payload: expect.objectContaining({ lastSeq: expected.snapshotPosition }) }),
    ...inputs.changesDuringSnapshot.map((change, index) => ({ type: 'project:changed', payload: { change }, seq: expected.deliveredPositions[index] })),
  ]);
});

it(pairing.replayGap.scenario, () => {
  const { inputs, expected } = pairing.replayGap;
  const { ws, frames } = socket();
  vi.useFakeTimers({ toFake: ['Date'] });
  replay.pushEvent('project:changed', { change: inputs.change });
  vi.setSystemTime(Date.now() + inputs.elapsedMs);
  replay.evictStale();
  expect(replayToMobile(ws, mobileCommands.epoch, inputs.startPosition)).toBe(expected.outcome);
  expect(frames()).toEqual([expect.objectContaining({ type: expected.frame, lastSeq: expected.lastAvailablePosition })]);
});

it(pairing.omittedCanvas.scenario, () => {
  const { inputs, expected } = pairing.omittedCanvas;
  const { payload } = JSON.parse(snapshotFrame(snapshot(inputs.project, 'x'.repeat(inputs.canvasBytes)), 'connect'));
  expect(payload.projects).toEqual([{ id: expected.visibleProject }]);
  expect(payload).not.toHaveProperty('canvasState');
  expect(payload.snapshotTruncated.omitted).toEqual(expected.omitted);
});

it(pairing.phoneCanvas.scenario, () => {
  const { inputs, expected } = pairing.phoneCanvas;
  const { ws } = socket();
  wsClientKinds.set(ws, 'mobile');
  const { payload } = JSON.parse(snapshotFrame(snapshot(inputs.project, inputs.canvasTitle), 'connect', 'inline', undefined, 2, [], ws));
  expect(payload.projects).toEqual([{ id: expected.visibleProject }]);
  expect(Object.hasOwn(payload, 'canvasState')).toBe(expected.canvasIncluded);
  expect(Object.hasOwn(payload, 'snapshotTruncated')).toBe(expected.markedTruncated);
});

function sendRequest(service: MobileCommandService, { commandId, text, agentId = 'agent-a', sessionId = 'session-current' }:
  { commandId: string; text: string; agentId?: string; sessionId?: string }) {
  return { version: 1, epoch: service.epoch, type: 'chat.send', commandId, agentId, sessionId, text };
}

it(control.supportedCommands.scenario, async () => {
  const { inputs, expected } = control.supportedCommands;
  const service = new MobileCommandService();
  const request = { ...sendRequest(service, { commandId: 'unknown', text: 'Review.' }), type: inputs.unknownCommand };
  const run = vi.fn();
  expect((await service.execute('phone-a', request, run)).body).toMatchObject({ status: 'rejected', error: { code: expected.refusal } });
  expect(run).not.toHaveBeenCalled();
});

it(control.requestShape.scenario, async () => {
  const { inputs, expected } = control.requestShape;
  const service = new MobileCommandService();
  const request = sendRequest(service, inputs);
  const { sessionId: _session, ...withoutSession } = request;
  const run = vi.fn(async () => ({ delivery: 'prompt' }));
  for (const invalid of [withoutSession, { ...request, extraInstruction: inputs.extraInstruction }]) {
    expect((await service.execute('phone-a', invalid, run)).body).toMatchObject({ status: 'rejected', error: { code: expected.refusal } });
  }
  expect(run).not.toHaveBeenCalled();
  expect((await service.execute('phone-a', request, run)).body.status).toBe('completed');
  expect(run).toHaveBeenCalledTimes(expected.admittedCalls);
});

it(control.replacementConversation.scenario, async () => {
  const { inputs, expected } = control.replacementConversation;
  const service = new MobileCommandService();
  const sendMessage = vi.fn(async () => ({ delivery: 'prompt', messageId: expected.messageId }));
  const runtime = {
    kind: 'chat', agentId: inputs.agentId, isRunning: () => true, getState: () => 'idle',
    getSessionId: () => inputs.currentSession, sendMessage,
  } as unknown as AgentRuntime;
  const stale = sendRequest(service, { ...inputs, sessionId: inputs.oldSession });
  const send = (request: typeof stale) => service.execute('phone-a', request, command => {
    if (command.type !== 'chat.send') throw new Error('Expected a chat send');
    return executeChatCommand(command, runtime, async () => true);
  });
  expect((await send(stale)).body).toMatchObject({ status: 'rejected', error: { code: expected.refusal } });
  expect(sendMessage).not.toHaveBeenCalled();
  expect((await send({ ...stale, commandId: inputs.commandId + '-new', sessionId: inputs.currentSession })).body)
    .toMatchObject({ status: 'completed', result: { delivery: 'prompt', messageId: expected.messageId } });
  expect(sendMessage).toHaveBeenCalledTimes(expected.deliveredCalls);
});

it(control.queueRemoval.scenario, async () => {
  const { inputs, expected } = control.queueRemoval;
  const service = new MobileCommandService();
  const queue = new Set(inputs.queuedAtHost);
  const removeQueued = vi.fn(async (ids: string[]) => ids.filter(id => queue.delete(id)));
  const runtime = {
    kind: 'chat', isRunning: () => true, getSessionId: () => inputs.sessionId, removeQueued,
  } as unknown as AgentRuntime;
  const request = { version: 1, epoch: service.epoch, type: 'chat.queue.remove', commandId: inputs.commandId,
    agentId: inputs.agentId, sessionId: inputs.sessionId, messageIds: inputs.requested };
  const response = await service.execute('phone-a', request, command => {
    if (command.type !== 'chat.queue.remove') throw new Error('Expected a queue removal');
    return executeChatCommand(command, runtime, async () => true);
  });
  expect(removeQueued).toHaveBeenCalledExactlyOnceWith(inputs.requested);
  expect(response.body).toMatchObject({ status: 'completed', result: { removed: expected.removed } });
  expect([...queue]).toEqual(expected.remaining);
});

it(control.lostReply.scenario, async () => {
  const { inputs, expected } = control.lostReply;
  const service = new MobileCommandService();
  const request = sendRequest(service, inputs);
  const run = vi.fn(async () => ({ delivery: 'prompt', messageId: expected.messageId }));
  const inFlight = service.execute(inputs.peer, request, run);
  expect(service.lookup(inputs.peer, request.epoch, request.commandId)).toMatchObject({
    statusCode: 202, body: { epoch: request.epoch, commandId: request.commandId, status: 'pending' },
  });
  const original = await inFlight;
  expect(service.lookup(inputs.peer, request.epoch, request.commandId)).toMatchObject({
    statusCode: 200, body: { epoch: request.epoch, commandId: request.commandId, status: expected.disposition },
  });
  expect(run).toHaveBeenCalledTimes(expected.executions);
  expect(await service.execute(inputs.peer, { ...request }, run)).toEqual(original);
  expect(original.body).toMatchObject({ status: expected.disposition, result: { messageId: expected.messageId } });
  expect(run).toHaveBeenCalledTimes(expected.executions);
});

it(control.changedContent.scenario, async () => {
  const { inputs, expected } = control.changedContent;
  const service = new MobileCommandService();
  const request = sendRequest(service, inputs);
  const run = vi.fn(async () => ({}));
  await service.execute(inputs.peer, request, run);
  expect((await service.execute(inputs.peer, { ...request, text: inputs.changedText }, run)).body)
    .toMatchObject({ status: 'rejected', error: { code: expected.refusal } });
  expect(service.lookup(inputs.peer, request.epoch, request.commandId).body.status).toBe(expected.disposition);
  expect(run).toHaveBeenCalledTimes(expected.executions);
});

it(control.differentPairing.scenario, async () => {
  const { inputs, expected } = control.differentPairing;
  const service = new MobileCommandService();
  const request = sendRequest(service, inputs);
  const run = vi.fn(async () => ({}));
  await service.execute(inputs.peer, request, run);
  expect(service.lookup(inputs.otherPeer, request.epoch, request.commandId)).toMatchObject({
    statusCode: 404, body: { error: { code: expected.refusal } },
  });
  expect(service.lookup(inputs.peer, request.epoch, request.commandId).body.status).toBe(expected.disposition);
  expect(run).toHaveBeenCalledTimes(expected.executions);
});

it(control.expiredReceipt.scenario, async () => {
  const { inputs, expected } = control.expiredReceipt;
  let now = 0;
  const service = new MobileCommandService(() => now);
  const request = sendRequest(service, inputs);
  const run = vi.fn(async () => ({}));
  await service.execute(inputs.peer, request, run);
  now += inputs.elapsedMs;
  expect(service.lookup(inputs.peer, request.epoch, request.commandId)).toMatchObject({
    statusCode: 404, body: { error: { code: expected.refusal } },
  });
  expect(run).toHaveBeenCalledTimes(expected.executions);
});

it(control.restartedHost.scenario, async () => {
  const { inputs, expected } = control.restartedHost;
  const service = new MobileCommandService();
  const request = sendRequest(service, inputs);
  const run = vi.fn(async () => ({}));
  await service.execute(inputs.peer, request, run);
  service.reset();
  const refusal = { statusCode: 409, body: { error: { code: expected.refusal } } };
  expect(service.lookup(inputs.peer, request.epoch, request.commandId)).toMatchObject(refusal);
  expect(await service.execute(inputs.peer, request, run)).toMatchObject(refusal);
  expect(run).toHaveBeenCalledTimes(expected.executions);
});

it(control.retriedAfterRestart.scenario, async () => {
  const { inputs, expected } = control.retriedAfterRestart;
  const posts: Array<Record<string, unknown>> = [];
  let capabilityReads = 0;
  const sendJson = vi.fn<CommandHosts['sendJson']>(async (_machine, method, path, body) => {
    if (method === 'GET' && path === '/api/v1/mobile/capabilities') {
      capabilityReads += 1;
      return { status: 200, body: { epoch: inputs.newEpoch } };
    }
    if (method === 'POST' && path === '/api/v1/mobile/commands') {
      const payload = body as Record<string, unknown>;
      posts.push(payload);
      if (payload.epoch !== inputs.newEpoch) {
        return {
          status: 409,
          body: { version: 1, epoch: inputs.newEpoch, commandId: payload.commandId, status: 'rejected', error: { code: expected.refusal } },
        };
      }
      return {
        status: 200,
        body: { version: 1, epoch: inputs.newEpoch, commandId: payload.commandId, status: expected.freshDisposition, result: { epoch: inputs.newEpoch } },
      };
    }
    throw new Error(`Unexpected request: ${method} ${path}`);
  });
  const client = commandCalls({
    send: vi.fn<CommandHosts['send']>(),
    sendJson,
    captureConnection: (machine) => ({ machine, current: () => true }),
    helperRoutingRead: vi.fn(),
  });

  // Explicit commandId retry must not auto-resubmit into the new host epoch.
  client.rememberEpoch(inputs.peer, { epoch: inputs.oldEpoch });
  const retryReceipt = await client.sendChatCommand(
    inputs.peer,
    { type: 'chat.send', agentId: 'agent-a', sessionId: 'session-current', text: inputs.retryText },
    inputs.explicitCommandId,
  );
  expect(retryReceipt).toMatchObject({ status: 'rejected', error: { code: expected.refusal } });
  expect(posts).toHaveLength(expected.explicitPosts);
  expect(posts[0]).toMatchObject({ epoch: inputs.oldEpoch, commandId: inputs.explicitCommandId });
  expect(capabilityReads).toBe(0);

  // Clearing the stale cached epoch makes the next fresh command read the current run.
  posts.length = 0;
  const afterClear = await client.sendChatCommand(
    inputs.peer,
    { type: 'chat.send', agentId: 'agent-a', sessionId: 'session-current', text: inputs.freshText },
  );
  expect(afterClear).toMatchObject({ status: expected.freshDisposition, result: { epoch: expected.freshResultEpoch } });
  expect(capabilityReads).toBe(1);
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({ epoch: inputs.newEpoch });

  // A fresh command without an explicit commandId hitting a stale cached epoch refreshes once with a new commandId.
  posts.length = 0;
  capabilityReads = 0;
  client.rememberEpoch(inputs.peer, { epoch: inputs.oldEpoch });
  const freshReceipt = await client.sendChatCommand(
    inputs.peer,
    { type: 'chat.send', agentId: 'agent-a', sessionId: 'session-current', text: inputs.freshText },
  );
  expect(freshReceipt).toMatchObject({ status: expected.freshDisposition, result: { epoch: expected.freshResultEpoch } });
  expect(capabilityReads).toBe(1);
  expect(posts).toHaveLength(expected.freshPosts);
  expect(posts[0].epoch).toBe(inputs.oldEpoch);
  expect(posts[1].epoch).toBe(expected.freshResultEpoch);
  expect(posts[1].commandId).not.toBe(posts[0].commandId);
});
