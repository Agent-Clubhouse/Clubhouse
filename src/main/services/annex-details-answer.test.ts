import { describe, expect, it, vi } from 'vitest';
// Which details are well formed has its own tests; here each case is about the page that was asked for.
vi.mock('../../shared/remote-agent-details', () => ({ isRemoteAgentDetails: (body: { agentId?: string } | null, agentId: string) => body?.agentId === agentId }));

import type { RemoteDetailsQuery } from '../../shared/remote-details-query';
import { answerIf, answerOfStatus, detailsAnswer, detailsParams } from './annex-details-answer';

const KEY = 'a'.repeat(64), OTHER = 'b'.repeat(64);
const connections = { card: 'connections', source: 'helpers', offset: 8, projectOffset: 2 } as const;
const helpers = { card: 'orchestrate', source: 'helpers', offset: 8 } as const;
const actions = { card: 'actions', source: 'selected-action-relationships', offset: 4, selection: KEY } as const;
const board = { card: 'canvases', source: 'selected-canvas-board', member: KEY, selection: OTHER } as const;
const answered = (page: RemoteDetailsQuery | undefined, more: object) => {
  const body = { agentId: 'a', cards: [], ...more };
  const answer = detailsAnswer('a', page)(body);
  if (answer.status === 'ok') expect(answer.value).toBe(body);
  return answer.status;
};

describe('what a status settles', () => {
  it.each([[200, null], [401, 'forbidden'], [403, 'forbidden'], [404, 'unavailable'], [405, 'unavailable'], [400, 'error'], [409, 'error'], [204, 'error'], [500, 'error']])('%i', (status, settled) => {
    expect(answerOfStatus({ status })?.status ?? null).toBe(settled);
  });

  it('a busy host says how long to wait, or a second', () => {
    expect(answerOfStatus({ status: 429, retryAfterMs: 5 })).toEqual({ status: 'rate_limited', retryAfterMs: 5 });
    expect(answerOfStatus({ status: 429 })).toEqual({ status: 'rate_limited', retryAfterMs: 1000 });
  });

  it('a read can name more statuses of a host without the route', () => {
    expect(answerOfStatus({ status: 400 }, [409, 400])).toEqual({ status: 'unavailable' });
    expect(answerOfStatus({ status: 500 }, [409, 400])).toEqual({ status: 'error' });
    expect(answerOfStatus({ status: 403 }, [403])).toEqual({ status: 'forbidden' });
  });

  it('a body counts only when it has the right form', () => {
    const isText = answerIf((body): body is string => typeof body === 'string');
    expect(isText('x')).toEqual({ status: 'ok', value: 'x' });
    expect(isText(1)).toEqual({ status: 'error' });
  });
});

describe('a page of an agent’s details', () => {
  it.each<[RemoteDetailsQuery, string]>([
    [connections, 'card=connections&source=helpers&offset=8&projectOffset=2'],
    [{ card: 'connections', source: 'incoming' }, 'card=connections&source=incoming&offset=0&projectOffset=0'],
    [helpers, 'card=orchestrate&source=helpers&offset=8&projectOffset=0'],
    [actions, `card=actions&source=selected-action-relationships&offset=4&selection=${KEY}`],
    [{ card: 'actions', source: 'selected-action-relationships' }, 'card=actions&source=selected-action-relationships&offset=0'],
    [board, `card=canvases&source=selected-canvas-board&member=${KEY}&selection=${OTHER}`],
  ])('%j is asked for by its own parameters', (page, params) => {
    expect(detailsParams(page).toString()).toBe(params);
  });

  it('nothing but this agent’s details is taken', () => {
    expect(detailsAnswer('b')({ agentId: 'a', cards: [] })).toEqual({ status: 'error' });
    expect(detailsAnswer('b', helpers)(null)).toEqual({ status: 'error' });
  });

  it('whole details are never just one page', () => {
    expect(answered(undefined, {})).toBe('ok');
    for (const only of ['connectionPageOnly', 'helperPageOnly', 'inventoryPageOnly']) expect(answered(undefined, { [only]: true })).toBe('error');
  });

  const helperPage = { offset: 8 };
  it.each<[string, object]>([
    ['ok', { helperPages: 1, helperPageOnly: true, helperPage }],
    ['unavailable', {}],
    ['unavailable', { helperPages: 1 }],
    ['unavailable', { helperPageOnly: true, helperPage }],
    ['error', { helperPages: 1, helperPage }],
    ['error', { helperPages: 1, helperPageOnly: true, helperPage: { offset: 0 } }],
  ])('helpers: %s for %j', (status, body) => { expect(answered(helpers, body)).toBe(status); });
  it('helpers start at the first', () => {
    const first = { helperPages: 1, helperPageOnly: true, helperPage: { offset: 0 } };
    expect(answered({ card: 'orchestrate', source: 'helpers' }, first)).toBe('ok');
  });

  const shown = (more: object = {}) => ({ cards: [{ id: 'identity' }, { id: 'connections', connectionPage: { source: 'helpers', offset: 8, projectOffset: 2, ...more } }] });
  it.each<[string, object]>([
    ['ok', shown()],
    ['ok', { ...shown(), connectionPageEnvelope: 1, connectionPageOnly: true }],
    ['error', { ...shown(), connectionPageEnvelope: 1 }],
    ['error', shown({ source: 'incoming' })],
    ['error', shown({ offset: 0 })],
    ['error', shown({ projectOffset: 0 })],
    ['unavailable', { cards: [{ id: 'connections' }] }],
    ['unavailable', { connectionPageEnvelope: 1 }],
    ['error', { cards: [{ id: 'connections' }], connectionPages: 1 }],
  ])('connections: %s for %j', (status, body) => { expect(answered(connections, body)).toBe(status); });
  it('connections start at the first', () => {
    expect(answered({ card: 'connections', source: 'helpers' }, shown({ offset: 0, projectOffset: 0 }))).toBe('ok');
  });

  const inventory = (more: object = {}) => ({ inventoryPages: 1, inventoryPageOnly: true, inventoryPage: { source: actions.source, offset: 4, state: 'recorded', selection: KEY, ...more } });
  it.each<[string, object]>([
    ['ok', inventory()],
    ['ok', inventory({ state: 'unavailable', selection: undefined })],
    ['error', inventory({ selection: OTHER })],
    ['error', inventory({ offset: 0 })],
    ['error', inventory({ source: 'selected-canvas-board' })],
    ['error', { ...inventory(), inventoryPageOnly: undefined }],
    ['error', { inventoryPages: 1, inventoryPageOnly: true }],
    ['unavailable', { ...inventory(), inventoryPages: undefined }],
    ['unavailable', {}],
  ])('actions: %s for %j', (status, body) => { expect(answered(actions, body)).toBe(status); });
  it('a first page takes whichever selection it finds', () => {
    expect(answered({ card: 'actions', source: actions.source }, inventory({ offset: 0, selection: OTHER }))).toBe('ok');
  });

  const boardPage = { version: 1, source: board.source, agentId: 'a', projectId: 'p', member: KEY, selection: OTHER, observedAt: 1, notes: [], state: 'unavailable', reason: 'changed' };
  it.each<[string, object]>([
    ['ok', boardPage],
    ['error', { ...boardPage, agentId: 'b' }],
    ['error', { ...boardPage, member: OTHER }],
    ['error', { ...boardPage, selection: KEY }],
    ['error', { ...boardPage, reason: 'because' }],
    ['error', { ...boardPage, source: 'selected-canvas-memberships' }],
  ])('a board: %s for %j', (status, inventoryPage) => {
    expect(answered(board, { inventoryPages: 1, inventoryPageOnly: true, inventoryPage })).toBe(status);
    expect(answered(board, { inventoryPages: 1, inventoryPage })).toBe('error');
  });
});
