import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ChatEvent } from '../../../shared/chat';
const h = vi.hoisted(() => ({ base: '', tell: vi.fn(async (_notice: { message: string }) => {}), listener: undefined as ((event: ChatEvent) => void) | undefined }));
vi.mock('../base-dir', () => ({ getBaseDirPath: () => h.base }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('./dispatcher-channel', () => ({ CHAT_UPDATE_TAG: '[update]', deliverUpdateToChat: vi.fn() }));
vi.mock('./dispatcher-service', () => ({ getDispatcherChatAgentId: () => 'chat', isDispatcherAgentId: (id: string) => id === 'work' }));
vi.mock('./dispatcher-runtime-events', () => ({ onDispatcherRuntimeEvent: (_matches: unknown, listener: (event: ChatEvent) => void) => { h.listener = listener; return () => {}; } }));
vi.mock('../agent-runtime', () => ({ getAgentRuntime: () => chat }));
const chat = { isRunning: () => true, addNotice: h.tell };
import { _resetDispatcherRequestsForTesting, _whenRequestsSavedForTesting, getRequestsPath, pendingRestartRequestNotice } from './dispatcher-requests';
import { installRequestTracking } from './dispatcher-request-outcomes';
import { deliverUpdateToChat } from './dispatcher-channel';
h.base = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-held-requests-'));
afterAll(async () => { await _resetDispatcherRequestsForTesting(); fs.rmSync(h.base, { recursive: true, force: true }); });
beforeEach(async () => {
  await _resetDispatcherRequestsForTesting(); h.tell.mockClear();
  const now = Date.now();
  fs.writeFileSync(getRequestsPath(), JSON.stringify({ requests: [
    { id: 'unsent', text: 'Check the made-up build', at: now, handedOffAt: now, status: 'under_way', turn: 'awaiting', agents: [], recoveryHeld: true, recoveryUnsent: true },
    { id: 'uncertain', text: 'Prepare a made-up release', at: now, handedOffAt: now, status: 'under_way', turn: 'awaiting', agents: [], recoveryHeld: true },
  ] }));
});
it('records one readable notice after reopening and never resends the held requests', async () => {
  let stop = installRequestTracking();
  await vi.waitFor(() => expect(h.tell).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(pendingRestartRequestNotice()).toEqual([]));
  expect(h.tell.mock.calls[0][0].message).toContain('never sent: “Check the made-up build” (unsent)');
  expect(h.tell.mock.calls[0][0].message).toContain('may have been sent: “Prepare a made-up release” (uncertain)');
  expect(deliverUpdateToChat).not.toHaveBeenCalled(); stop();
  await _whenRequestsSavedForTesting(); await _resetDispatcherRequestsForTesting(); stop = installRequestTracking();
  expect(h.tell).toHaveBeenCalledOnce(); stop();
});
it('keeps the saved notice pending after recording fails and tries on the next chat start', async () => {
  h.tell.mockRejectedValueOnce(new Error('Synthetic notice failure'));
  const stop = installRequestTracking();
  await vi.waitFor(() => expect(h.tell).toHaveBeenCalledOnce());
  await new Promise(resolve => setImmediate(resolve));
  expect(pendingRestartRequestNotice()).toHaveLength(2);
  h.listener?.({ agentId: 'chat', type: 'session_started' } as ChatEvent);
  await vi.waitFor(() => expect(pendingRestartRequestNotice()).toEqual([]));
  expect(h.tell).toHaveBeenCalledTimes(2); expect(deliverUpdateToChat).not.toHaveBeenCalled(); stop();
});
