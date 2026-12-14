import { afterEach, describe, expect, it, vi } from 'vitest';
import { CHAT_CONTRACT_VERSION, type ChatEvent } from '../../../shared/chat';
import {
  captureInstallationOutput, onChatEvent, publishChatEvent, removeAllChatEventListeners,
  type InstallationOutput,
} from './chat-event-bus';

const base = { v: CHAT_CONTRACT_VERSION, agentId: 'a', sessionId: 's', ts: 1 } as const;
const events: ChatEvent[] = [
  { ...base, seq: 1, type: 'tool_call', data: {
    toolCallId: 'call', kind: 'other', title: 'Lookup', status: 'in_progress', rawInput: { filter: { tags: ['private'] } },
  } },
  { ...base, seq: 2, type: 'tool_call_update', data: {
    toolCallId: 'call', status: 'completed', rawOutput: { results: [{ value: 'private' }] },
  } },
  { ...base, seq: 3, type: 'session_state', data: { state: 'running' } },
];
const origin: InstallationOutput = { ...base, generation: 1, stale: () => false, isRuntime: () => true };

afterEach(removeAllChatEventListeners);

describe('chat bus installation output', () => {
  it('excludes ordinary listeners and invokes only the captured delivery, including nested tool data', () => {
    const ordinary = vi.fn(), direct = vi.fn(), captured = vi.fn(), declined = vi.fn();
    onChatEvent(ordinary);
    onChatEvent(direct, () => captured);
    onChatEvent(declined, () => undefined);
    for (const event of events) {
      publishChatEvent(event, origin.stale, captureInstallationOutput(origin));
      publishChatEvent(event, origin.stale);
    }
    expect(ordinary).not.toHaveBeenCalled();
    expect(direct).not.toHaveBeenCalled();
    expect(declined).not.toHaveBeenCalled();
    expect(captured.mock.calls).toEqual(events.map(event => [event]));
  });

  it('delivers ordinary events directly to every listener in subscription order', () => {
    const seen: ChatEvent[] = [], capture = vi.fn();
    onChatEvent(event => seen.push(event));
    onChatEvent(event => seen.push(event), capture);
    for (const event of events) publishChatEvent(event);
    expect(seen).toEqual(events.flatMap(event => [event, event]));
    expect(capture).not.toHaveBeenCalled();
  });

  it('stops when a captured delivery retires the lease mid-publish', () => {
    let retired = false;
    const stale = () => retired;
    const later = vi.fn();
    onChatEvent(vi.fn(), () => () => { retired = true; });
    onChatEvent(vi.fn(), () => later);
    publishChatEvent(events[0], stale, captureInstallationOutput({ ...origin, stale }));
    expect(retired).toBe(true);
    expect(later).not.toHaveBeenCalled();
  });

  it('isolates capture and delivery failures without falling back to direct delivery', () => {
    const fail = () => { throw new Error('consumer failed'); };
    const direct = vi.fn(), later = vi.fn();
    onChatEvent(direct, fail);
    onChatEvent(direct, () => fail);
    onChatEvent(direct, () => later);
    publishChatEvent(events[0], origin.stale, captureInstallationOutput(origin));
    expect(direct).not.toHaveBeenCalled();
    expect(later).toHaveBeenCalledWith(events[0]);
  });
});
