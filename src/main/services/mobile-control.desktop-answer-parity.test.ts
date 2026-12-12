import { describe, expect, it } from 'vitest';
import { parseMobileCommand } from './mobile-control';
import { assertDesktopChatAnswer } from '../../shared/desktop-mobile-commands';
import { PERMISSION_MESSAGE_MAX_CHARS, PERMISSION_PLAN_MAX_CHARS } from '../../shared/chat/permission-input';

const wire = (answer: Record<string, unknown>) => ({ ...answer, version: 1, commandId: 'command-1', epoch: 'epoch-1' });
const permission = (fields: Record<string, unknown> = {}) => ({ type: 'chat.permission', agentId: 'agent', sessionId: 'session', requestId: 'request', optionId: 'allow', ...fields });
const question = (answers: unknown, fields: Record<string, unknown> = {}) => ({ type: 'chat.question', agentId: 'agent', sessionId: 'session', requestId: 'request', answers, ...fields });
const keys = (count: number, value: unknown = 'yes') => Object.fromEntries(Array.from({ length: count }, (_, index) => [`q${index}`, value]));
const id = 'i'.repeat(256);
const long = 'x'.repeat(65536);

const accepted: [string, Record<string, unknown>][] = [
  ['a minimal permission', permission()],
  ['ids and digest at 256', permission({ agentId: id, sessionId: id, requestId: id, optionId: id, reviewedDigest: id })],
  ['empty extras', permission({ extras: {} })],
  ['an empty message', permission({ extras: { message: '' } })],
  ['a message at its limit', permission({ extras: { message: 'm'.repeat(PERMISSION_MESSAGE_MAX_CHARS) } })],
  ['a plan at its limit', permission({ extras: { updatedInput: { plan: 'p'.repeat(PERMISSION_PLAN_MAX_CHARS) } } })],
  ['a message and a plan', permission({ extras: { message: 'why', updatedInput: { plan: 'plan' } } })],
  ['no answers', question({})],
  ['100 answers', question(keys(100))],
  ['an answer key and value at 65536', question({ [long]: long })],
  ['an empty answer list', question({ q: [] })],
  ['100 listed answers at 65536', question({ q: Array.from({ length: 100 }, () => long) })],
];

const refusedByHost: [string, Record<string, unknown>][] = [
  ...['agentId', 'sessionId', 'requestId', 'optionId', 'reviewedDigest'].flatMap((key): [string, Record<string, unknown>][] => [
    [`${key} at 257`, permission({ [key]: `${id}i` })],
    [`an empty ${key}`, permission({ [key]: '' })],
    [`a non-text ${key}`, permission({ [key]: 7 })],
  ]),
  ['a missing optionId', { type: 'chat.permission', agentId: 'agent', sessionId: 'session', requestId: 'request' }],
  ['a question id at 257', question({}, { requestId: `${id}i` })],
  ['an unknown permission field', permission({ answers: {} })],
  ['an unknown question field', question({}, { optionId: 'allow' })],
  ['an unknown extras field', permission({ extras: { message: 'm', note: 'n' } })],
  ['extras as a list', permission({ extras: [] })],
  ['a non-text message', permission({ extras: { message: 7 } })],
  ['101 answers', question(keys(101))],
  ['an answer key at 65537', question({ [`${long}x`]: 'yes' })],
  ['an empty answer key', question({ '': 'yes' })],
  ['an answer at 65537', question({ q: `${long}x` })],
  ['an empty answer', question({ q: '' })],
  ['101 listed answers', question({ q: Array.from({ length: 101 }, () => 'a') })],
  ['a listed answer at 65537', question({ q: [`${long}x`] })],
  ['an empty listed answer', question({ q: [''] })],
  ['a non-text answer', question({ q: 7 })],
  ['answers as a list', question(['yes'])],
];

describe('desktop chat answer parity with the host parser', () => {
  it.each(accepted)('both accept %s', (_name, answer) => {
    expect(() => assertDesktopChatAnswer(answer)).not.toThrow();
    expect(() => parseMobileCommand(wire(answer))).not.toThrow();
  });

  it.each(refusedByHost)('both refuse %s', (_name, answer) => {
    expect(() => parseMobileCommand(wire(answer))).toThrow();
    expect(() => assertDesktopChatAnswer(answer)).toThrow('Invalid chat answer');
  });

  it.each([
    ['a message over its limit', permission({ extras: { message: 'm'.repeat(PERMISSION_MESSAGE_MAX_CHARS + 1) } })],
    ['a plan over its limit', permission({ extras: { updatedInput: { plan: 'p'.repeat(PERMISSION_PLAN_MAX_CHARS + 1) } } })],
    ['a blank plan', permission({ extras: { updatedInput: { plan: ' \n ' } } })],
    ['a plan edit with another field', permission({ extras: { updatedInput: { plan: 'plan', allowedPrompts: [] } } })],
    ['another command type', { type: 'chat.send', agentId: 'agent', sessionId: 'session', text: 'hi' }],
    ['a non-text plan', permission({ extras: { updatedInput: { plan: 7 } } })],
    ['a plan edit that is not an object', permission({ extras: { updatedInput: 'plan' } })],
  ])('refuses %s, which is not a chat answer the host would act on', (_name, answer) => {
    expect(() => assertDesktopChatAnswer(answer)).toThrow('Invalid chat answer');
  });

  it.each(['version', 'epoch', 'commandId'])('refuses a caller-supplied %s', (key) => {
    expect(() => assertDesktopChatAnswer(permission({ [key]: key === 'version' ? 1 : 'value' }))).toThrow('Invalid chat answer');
    expect(() => assertDesktopChatAnswer(question({}, { [key]: key === 'version' ? 1 : 'value' }))).toThrow('Invalid chat answer');
  });

  it('passes values through unchanged', () => {
    const answer = question({ q: ['  spaced  ', 'b'] });
    const before = JSON.stringify(answer);
    assertDesktopChatAnswer(answer);
    expect(JSON.stringify(answer)).toBe(before);
  });
});
