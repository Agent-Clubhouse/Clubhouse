import { describe, expect, it } from 'vitest';
import {
  ChatNonAdmissionError, isChatNonAdmissionError, PendingChatRequestError, refusedBeforeWrite, toPreWriteError,
} from './runtime';

describe('chat send refusal evidence', () => {
  it('only recognizes a pre-write refusal for its own attempt', () => {
    const error = refusedBeforeWrite('closed', 'session_not_open', 'send-1');
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({
      name: 'ChatNonAdmissionError', message: 'closed', stage: 'before_write', code: 'session_not_open',
    });
    expect(isChatNonAdmissionError(error, 'send-1')).toBe(true);
    expect(isChatNonAdmissionError(error, 'send-2')).toBe(false);
    expect(isChatNonAdmissionError(error)).toBe(true);
  });

  it('rejects lookalikes and never credits an untagged refusal to a specific attempt', () => {
    const untagged = refusedBeforeWrite('closed', 'session_not_open');
    expect(isChatNonAdmissionError(untagged)).toBe(true);
    expect(isChatNonAdmissionError(untagged, 'send-1')).toBe(false);
    const foreign = Object.assign(new Error('closed'), { ...untagged, attemptId: 'send-1' });
    expect(isChatNonAdmissionError(foreign, 'send-1')).toBe(false);
    expect(isChatNonAdmissionError(null)).toBe(false);
  });

  it('binds a local validation failure without losing the original cause', () => {
    const cause = new Error('missing image');
    const error = toPreWriteError(cause, 'invalid_image', 'send-2');
    expect(error).toBeInstanceOf(ChatNonAdmissionError);
    expect(error).toMatchObject({
      stage: 'before_write', code: 'invalid_image', message: 'missing image', attemptId: 'send-2',
    });
    expect(error.cause).toBe(cause);
  });

  it('preserves the RPC classification when rebinding a typed refusal', () => {
    const original = new ChatNonAdmissionError('bad params', {
      stage: 'rpc_pre_admission', code: 'rpc_invalid_params', rpcCode: -32602, attemptId: 'old',
    });
    const current = toPreWriteError(original, 'before_input_refused', 'new');
    expect(current).toMatchObject({
      message: 'bad params', stage: 'rpc_pre_admission', code: 'rpc_invalid_params', rpcCode: -32602, attemptId: 'new',
    });
    expect(current.cause).toBe(original);
    expect(original.attemptId).toBe('old');
  });

  it('returns the same typed error when no new binding is needed', () => {
    const error = refusedBeforeWrite('busy', 'command_busy', 'a');
    expect(toPreWriteError(error, 'invalid_command')).toBe(error);
    expect(toPreWriteError(error, 'invalid_command', 'a')).toBe(error);
  });

  it('preserves a falsy thrown value across conversion and rebinding', () => {
    const original = toPreWriteError(false, 'before_input_refused', '');
    expect(original.message).toBe('false');
    expect(isChatNonAdmissionError(original, '')).toBe(true);
    expect(original.cause).toBe(false);
    const rebound = toPreWriteError(original, 'invalid_command', 'b');
    expect(rebound.cause).toBe(false);
    expect(rebound.code).toBe('before_input_refused');
  });

  it('distinguishes a stale answer from proof of send refusal', () => {
    const error = new PendingChatRequestError();
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('PendingChatRequestError');
    expect(error.message).toContain('already answered or has ended');
    expect(isChatNonAdmissionError(error)).toBe(false);
  });
});
