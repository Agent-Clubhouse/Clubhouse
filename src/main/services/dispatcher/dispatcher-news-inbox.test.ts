import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearAgentMessages, findInInbox, lastAgentMessage, recordAgentMessage } from './dispatcher-news-inbox';

const sixHours = 6 * 60 * 60 * 1000;
const now = 1_800_000_000_000;

afterEach(() => {
  clearAgentMessages();
  vi.useRealTimers();
});

it('replaces the previous name and timestamp for the same agent', () => {
  recordAgentMessage('A', 'Old', now - 20);
  recordAgentMessage('A', 'New', now - 10);

  expect(lastAgentMessage('A', now)).toStrictEqual({ agentId: 'A', name: 'New', at: now - 10 });
  expect(findInInbox('Old', now)).toBeNull();
  expect(findInInbox('New', now)).toStrictEqual({ agentId: 'A', name: 'New' });
});

it('uses the current clock for both recording and reading', () => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  recordAgentMessage('A', 'Ada');
  vi.setSystemTime(now + sixHours - 1);
  expect(lastAgentMessage('A')).toStrictEqual({ agentId: 'A', name: 'Ada', at: now });
  expect(findInInbox('A')).toStrictEqual({ agentId: 'A', name: 'Ada' });
  vi.setSystemTime(now + sixHours);
  expect(lastAgentMessage('A')).toBeNull();
  expect(findInInbox('Ada')).toBeNull();
});

it('expires an entry exactly six hours after the message for both id and name lookups', () => {
  recordAgentMessage('A', 'Ada', now - sixHours);
  const sender = { agentId: 'A', name: 'Ada' };
  expect(findInInbox('A', now - 1)).toStrictEqual(sender);
  expect(findInInbox('Ada', now - 1)).toStrictEqual(sender);
  expect(lastAgentMessage('A', now - 1)).toStrictEqual({ ...sender, at: now - sixHours });
  expect(findInInbox('A', now)).toBeNull();
  expect(findInInbox('Ada', now)).toBeNull();
  expect(lastAgentMessage('A', now)).toBeNull();
});

describe('sender resolution', () => {
  it('prefers an exact id over a competing name even when the matching agent shares a name', () => {
    recordAgentMessage('first', 'A', now);
    recordAgentMessage('A', 'Ada', now);
    recordAgentMessage('second', 'Ada', now);
    expect(findInInbox('A', now)).toStrictEqual({ agentId: 'A', name: 'Ada' });
    expect(findInInbox('Ada', now)).toBeNull();
  });

  it('falls back to a recent name when the exact id has expired', () => {
    recordAgentMessage('Ada', 'Former', now - sixHours);
    recordAgentMessage('B', 'Ada', now);
    expect(findInInbox('Ada', now)).toStrictEqual({ agentId: 'B', name: 'Ada' });
    expect(lastAgentMessage('Ada', now)).toBeNull();
  });

  it('requires a complete, case-sensitive id and never looks up a timestamp by name', () => {
    recordAgentMessage('Agent-1', 'Ada', now);
    expect(findInInbox('agent-1', now)).toBeNull();
    expect(findInInbox('Agent', now)).toBeNull();
    expect(lastAgentMessage('agent-1', now)).toBeNull();
    expect(lastAgentMessage('Ada', now)).toBeNull();
    expect(lastAgentMessage('unknown', now)).toBeNull();
  });

  it('matches whole names case-insensitively only when unique among recent senders', () => {
    recordAgentMessage('A', 'Ada', now);
    recordAgentMessage('B', 'ADA', now - sixHours + 1);
    expect(findInInbox('aDa', now)).toBeNull();
    expect(findInInbox('aDa', now + 1)).toStrictEqual({ agentId: 'A', name: 'Ada' });
    expect(findInInbox('Ad', now + 1)).toBeNull();
    expect(findInInbox(' Ada ', now + 1)).toBeNull();
    expect(findInInbox('unknown', now + 1)).toBeNull();
  });

  it('returns independent copies and includes the timestamp only in lastAgentMessage', () => {
    recordAgentMessage('A', 'Ada', now);
    const byId = findInInbox('A', now);
    const byName = findInInbox('ada', now);
    const last = lastAgentMessage('A', now);
    expect(byId).toStrictEqual({ agentId: 'A', name: 'Ada' });
    expect(byName).toStrictEqual(byId);
    expect(byName).not.toBe(byId);
    expect(findInInbox('A', now)).not.toBe(byId);
    expect(findInInbox('ada', now)).not.toBe(byName);
    expect(last).toStrictEqual({ ...byId, at: now });
    expect(lastAgentMessage('A', now)).not.toBe(last);
  });
});

it('clears every entry from both lookups', () => {
  recordAgentMessage('A', 'Ada', now);
  recordAgentMessage('B', 'Ben', now);
  clearAgentMessages();
  for (const id of ['A', 'B']) {
    expect(findInInbox(id, now)).toBeNull();
    expect(lastAgentMessage(id, now)).toBeNull();
  }
  expect(findInInbox('Ben', now)).toBeNull();
});
