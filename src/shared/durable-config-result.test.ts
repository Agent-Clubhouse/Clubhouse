import { describe, expect, it } from 'vitest';
import {
  DURABLE_CONFIG_LOCK_CODES,
  HOST_SENDER_REFUSED_ERROR,
  durableConfigInvokeFailure,
} from './durable-config-result';

const refusal = 'IPC request refused: local Clubhouse host window required';

describe('durable config failures', () => {
  it('classifies only the four file-lock codes as locks', () => {
    expect(DURABLE_CONFIG_LOCK_CODES).toStrictEqual(new Set(['EBUSY', 'EAGAIN', 'EWOULDBLOCK', 'ELOCKED']));
  });

  it('uses the IPC host guard’s exact refusal message', () => {
    expect(HOST_SENDER_REFUSED_ERROR).toBe(refusal);
  });

  it.each([
    { source: 'plain string', error: refusal },
    { source: 'local error', error: new Error(refusal) },
    {
      source: 'Electron invoke rejection',
      error: new Error(`Error invoking remote method 'agent:update-durable-config': Error: ${refusal}`),
    },
    { source: 'wrapped error with context', error: new Error(`Remote failure: ${refusal} (agent:update-durable-config)`) },
  ])('extracts the guard message from the $source', ({ error }) => {
    expect(durableConfigInvokeFailure(error)).toStrictEqual({ ok: false, kind: 'refused', message: refusal });
  });

  it.each<{ source: string; error: unknown; message: string }>([
    { source: 'Error subclass', error: new TypeError('invalid field'), message: 'invalid field' },
    { source: 'empty message', error: new Error(''), message: '' },
    { source: 'empty string', error: '', message: '' },
    { source: 'plain string', error: 'write rejected', message: 'write rejected' },
    { source: 'number', error: 42, message: '42' },
    { source: 'null', error: null, message: 'null' },
    { source: 'undefined', error: undefined, message: 'undefined' },
    { source: 'object with a message', error: { message: refusal }, message: '[object Object]' },
    { source: 'custom string conversion', error: { toString: () => 'offline' }, message: 'offline' },
    { source: 'different refusal', error: 'IPC request refused: invalid key', message: 'IPC request refused: invalid key' },
    { source: 'case mismatch', error: refusal.toLowerCase(), message: refusal.toLowerCase() },
  ])('leaves the failure unclassified for $source', ({ error, message }) => {
    expect(durableConfigInvokeFailure(error)).toStrictEqual({ ok: false, kind: 'unclassified', message });
  });
});
