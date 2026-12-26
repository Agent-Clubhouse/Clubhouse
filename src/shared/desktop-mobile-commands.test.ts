import { describe, expect, it } from 'vitest';
import { PERMISSION_MESSAGE_MAX_CHARS, PERMISSION_PLAN_MAX_CHARS } from './chat/permission-input';
import {
  assertDesktopChatAnswer, DESKTOP_HUMAN_ANSWER_COMMANDS, DESKTOP_REMOTE_COMMANDS,
} from './desktop-mobile-commands';
import { MOBILE_COMMAND_TYPES } from './mobile-control';

describe('desktop command routing', () => {
  const human = new Set<string>([
    'grant.answer', 'chat.permission', 'chat.question', 'helper.approve', 'helper.decline',
  ]);

  it('reserves exactly the five human answers for dedicated handlers', () => {
    expect(DESKTOP_HUMAN_ANSWER_COMMANDS).toStrictEqual(human);
  });

  it('keeps every other command in mobile protocol order', () => {
    expect(DESKTOP_REMOTE_COMMANDS).toStrictEqual(MOBILE_COMMAND_TYPES.filter(type => !human.has(type)));
  });
});

const target = { agentId: 'a', sessionId: 's', requestId: 'r' };
const permission = { ...target, type: 'chat.permission', optionId: 'y' };
const question = { ...target, type: 'chat.question' };
const maxId = '🚀'.repeat(128);
const maxText = '🚀'.repeat(32768);

function invalid(value: unknown): void {
  expect(() => assertDesktopChatAnswer(value)).toThrow(new Error('Invalid chat answer'));
}

function valid(value: unknown): void {
  expect(() => assertDesktopChatAnswer(value)).not.toThrow();
}

describe('desktop chat answer envelope', () => {
  it('rejects non-records and unrecognized answer types', () => {
    for (const value of [null, undefined, false, 1, 'chat.question', [], {}]) invalid(value);
    invalid(Object.assign([], permission));
    for (const type of ['grant.answer', 'unknown', null, 1]) invalid({ ...permission, type });
  });

  it('rejects extra fields even when valid on the other answer type', () => {
    invalid({ ...permission, other: true });
    invalid({ ...permission, answers: {} });
    invalid({ ...question, answers: {}, other: true });
    invalid({ ...question, answers: {}, optionId: 'y' });
  });

  it.each(['agentId', 'sessionId', 'requestId'])('requires 1 to 256 UTF-16 units for %s', field => {
    for (const answer of [permission, { ...question, answers: {} }]) {
      valid({ ...answer, [field]: maxId });
      for (const value of ['', maxId + 'x', 1, undefined]) invalid({ ...answer, [field]: value });
    }
  });
});

describe('chat.permission', () => {
  it('requires an option ID and accepts an optional reviewed digest', () => {
    valid(permission);
    valid({ ...permission, reviewedDigest: undefined });
    valid({ ...permission, reviewedDigest: 'd' });
    valid({ ...permission, optionId: maxId, reviewedDigest: maxId });
    invalid({ ...permission, optionId: undefined });
    for (const value of ['', maxId + 'x', 42, null]) {
      invalid({ ...permission, optionId: value });
      invalid({ ...permission, reviewedDigest: value });
    }
  });

  it('allows only message and updatedInput in the optional extras record', () => {
    for (const extras of [undefined, {}, { message: undefined, updatedInput: undefined }]) {
      valid({ ...permission, extras });
    }
    const invalidExtras: unknown[] = [null, [], false, 'text', { message: 'ok', other: true }];
    for (const extras of invalidExtras) invalid({ ...permission, extras });
  });

  it('accepts empty feedback through the message limit and rejects non-strings', () => {
    const limit = '🚀'.repeat(PERMISSION_MESSAGE_MAX_CHARS / 2);
    valid({ ...permission, extras: { message: '' } });
    valid({ ...permission, extras: { message: limit } });
    for (const message of [limit + ' ', null, false, 5]) invalid({ ...permission, extras: { message } });
  });

  it('preserves the entire reviewed plan, including its surrounding whitespace', () => {
    const limit = '🚀'.repeat(PERMISSION_PLAN_MAX_CHARS / 2);
    for (const plan of ['  ok  ', limit]) {
      const answer = { ...permission, extras: { message: 'approve', updatedInput: { plan } } };
      valid(answer);
      expect(answer.extras.updatedInput.plan).toBe(plan);
    }
    invalid({ ...permission, extras: { updatedInput: { plan: limit + ' ' } } });
  });

  it('requires a single non-blank plan field for edits', () => {
    for (const updatedInput of [
      null, false, 1, [], Object.assign([], { plan: 'ok' }), {}, { other: 'text' }, { plan: 'ok', other: 'text' },
      { plan: '' }, { plan: ' \t\n' }, { plan: 7 },
    ]) invalid({ ...permission, extras: { updatedInput } });
  });
});

describe('chat.question', () => {
  it('preserves whitespace in nonempty questions and responses', () => {
    const answer = { ...question, answers: { ' ': ' ', multi: ['  '] } };
    valid(answer);
    expect(answer.answers).toStrictEqual({ ' ': ' ', multi: ['  '] });
  });

  it('accepts a record of zero through one hundred answers', () => {
    valid({ ...question, answers: {} });
    const answers = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [i, 'x']));
    valid({ ...question, answers });
    invalid({ ...question, answers: { ...answers, extra: 'x' } });
    const nonRecords: unknown[] = [undefined, null, false, [], 'text'];
    for (const value of nonRecords) invalid({ ...question, answers: value });
  });

  it('checks each key and scalar answer for 1 to 65536 UTF-16 units', () => {
    valid({ ...question, answers: { q: 'x', [maxText]: maxText } });
    for (const text of ['', maxText + 'x']) {
      invalid({ ...question, answers: { q: 'x', [text]: 'answer' } });
      invalid({ ...question, answers: { q: 'x', next: text } });
    }
  });

  it('allows zero through one hundred selections, each within the text limit', () => {
    const selections = Array<string>(100).fill('x');
    valid({ ...question, answers: { a: [], b: selections, c: [maxText] } });
    invalid({ ...question, answers: { q: [...selections, 'x'] } });
    for (const item of ['', maxText + 'x', 1, null, ['x']]) {
      invalid({ ...question, answers: { q: ['ok', item] } });
    }
  });

  it('rejects answers that are neither strings nor arrays', () => {
    for (const value of [null, undefined, 3, false, {}]) invalid({ ...question, answers: { q: value } });
  });
});
