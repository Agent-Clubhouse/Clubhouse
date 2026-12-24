import { beforeEach, describe, expect, it, vi } from 'vitest';

const log = vi.hoisted(() => vi.fn());
vi.mock('./log-service', () => ({ appLog: log }));
import { boardCalls } from './annex-board-client';

const send = vi.fn(async (..._sent: unknown[]): Promise<unknown> => 'answer');
const list = vi.fn(async (..._asked: unknown[]): Promise<unknown[]> => ['entry']);
const board = boardCalls(send, list);
const GROUP = '/api/v1/group-projects/g%201';

beforeEach(() => { vi.clearAllMocks(); });

describe('group project boards on another computer', () => {
  it.each<[string, () => Promise<unknown>, unknown[]]>([
    ['reads a project', () => board.requestGroupProjectGet('m', 'g 1'), ['m', 'GET', GROUP]],
    ['changes a project', () => board.requestGroupProjectUpdate('m', 'g 1', { name: 'n' }), ['m', 'PATCH', GROUP, { name: 'n' }]],
    ['switches polling', () => board.requestGroupProjectSetPolling('m', 'g 1', false), ['m', 'POST', `${GROUP}/polling`, { enabled: false }]],
    ['posts', () => board.requestBulletinPostMessage('m', 'g 1', 's', 't', 'b'), ['m', 'POST', `${GROUP}/bulletin/messages`, { sender: 's', topic: 't', body: 'b' }]],
    ['deletes a message', () => board.requestDeleteMessage('m', 'g 1', 'a/b', '#1'), ['m', 'DELETE', `${GROUP}/bulletin/topics/a%2Fb/messages/%231`]],
    ['deletes a topic', () => board.requestDeleteTopic('m', 'g 1', 'a/b'), ['m', 'DELETE', `${GROUP}/bulletin/topics/a%2Fb`]],
    ['protects a topic', () => board.requestSetTopicProtection('m', 'g 1', 'a/b', true), ['m', 'PATCH', `${GROUP}/bulletin/topics/a%2Fb/protection`, { isProtected: true }]],
    ['taps an agent', () => board.requestShoulderTap('m', 'g 1', 'a', 'hi', 'me'), ['m', 'POST', `${GROUP}/shoulder-tap`, { targetAgentId: 'a', message: 'hi', sender: 'me' }]],
    ['taps everyone', () => board.requestShoulderTap('m', 'g 1', null, 'hi'), ['m', 'POST', `${GROUP}/shoulder-tap`, { targetAgentId: null, message: 'hi', sender: 'remote' }]],
    ['types into a terminal', () => board.requestInjectMessage('m', 'a', 'hi'), ['m', 'POST', '/api/v1/inject-message', { agentId: 'a', message: 'hi' }]],
  ])('%s', async (_what, call, sent) => {
    expect(await call()).toBe('answer');
    expect(send.mock.calls).toEqual([sent]);
    expect(list).not.toHaveBeenCalled();
  });

  it.each<[string, () => Promise<unknown[]>, string, string]>([
    ['all messages', () => board.requestBulletinAllMessages('m', 'g 1'), `${GROUP}/bulletin/messages`, 'Bulletin messages'],
    ['messages since', () => board.requestBulletinAllMessages('m', 'g 1', '2026-01-01T00:00', 0), `${GROUP}/bulletin/messages?since=2026-01-01T00%3A00&limit=0`, 'Bulletin messages'],
    ['a topic', () => board.requestBulletinTopicMessages('m', 'g 1', 'a/b', ''), `${GROUP}/bulletin/topics/a%2Fb`, 'Bulletin topic messages'],
    ['a page of a topic', () => board.requestBulletinTopicMessages('m', 'g 1', 'a/b', undefined, 5), `${GROUP}/bulletin/topics/a%2Fb?limit=5`, 'Bulletin topic messages'],
    ['the digest', () => board.requestBulletinDigest('m', 'g 1'), `${GROUP}/bulletin/digest`, 'Bulletin digest'],
    ['the digest since', () => board.requestBulletinDigest('m', 'g 1', 'x'), `${GROUP}/bulletin/digest?since=x`, 'Bulletin digest'],
  ])('lists %s', async (_what, call, path, label) => {
    expect(await call()).toEqual(['entry']);
    expect(list.mock.calls).toEqual([['m', path, label]]);
    expect(send).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it('asks for everything when the read marks are too long to send, and logs only how many there are', async () => {
    const since = Object.fromEntries(Array.from({ length: 2000 }, (_, at) => [`topic-${at}`, '2026-01-01T00:00:00.000Z']));
    await board.requestBulletinDigest('m', 'g 1', since);
    expect(list.mock.calls).toEqual([['m', `${GROUP}/bulletin/digest`, 'Bulletin digest']]);
    expect(log.mock.calls).toEqual([['core:annex-client', 'warn', expect.any(String), { meta: { fingerprint: 'm', groupProjectId: 'g 1', channels: 2000 } }]]);
  });
});
