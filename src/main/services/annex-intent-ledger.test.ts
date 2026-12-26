import { expect, it, vi } from 'vitest';
import type { HelperSettingsIntent, HelperSettingsReceipt } from '../../shared/remote-helper-settings';
import { HelperSettingsError, parseHelperSettingsIntent } from './annex-helper-settings';
import { AnnexIntentLedger, IntentError } from './annex-intent-ledger';

interface Receipt extends HelperSettingsReceipt {
  detail?: string;
  result?: { revision: number };
}

const minute = 60_000;

function setup() {
  const host = { now: 1000, authorized: true };
  const current = () => {
    if (!host.authorized) throw new HelperSettingsError('revoked');
  };
  const change = vi.fn(async (_change: HelperSettingsIntent['change'], check: () => void) => {
    check();
    return { result: { revision: 2 } };
  });
  const ledger = new AnnexIntentLedger<HelperSettingsIntent, Receipt>({
    prefix: 'settings', Refusal: HelperSettingsError, maxReceipts: 1, parse: parseHelperSettingsIntent, change,
  }, () => host.now);
  const intent = (): HelperSettingsIntent => ({
    ...ledger.admission('alice', current), change: { key: 'templateChoice', value: true, expected: false },
  });
  return { host, current, change, ledger, intent };
}

it('checks authorization before issuing, disclosing or parsing anything', async () => {
  const { host, current, ledger, intent } = setup();
  const request = intent();
  await ledger.submit('alice', request, current);
  host.authorized = false;
  expect(intent).toThrow('revoked');
  expect(() => ledger.status('alice', request.operation, current)).toThrow('revoked');
  await expect(ledger.submit('alice', null, current)).rejects.toThrow('revoked');
  await expect(ledger.submit('alice', request, current)).rejects.toThrow('revoked');
});

it('records revocation between reservation and execution without calling the host', async () => {
  const { host, current, ledger, intent, change } = setup();
  const request = intent();
  const pending = ledger.submit('alice', request, current);
  host.authorized = false;
  const rejection = { operation: request.operation, state: 'rejected', error: 'revoked' };
  expect(await pending).toEqual(rejection);
  host.authorized = true;
  expect(await ledger.submit('alice', request, current)).toEqual(rejection);
  expect(change).not.toHaveBeenCalled();
});

it('binds fresh admissions to their ledger, operation and owner before reserving space', async () => {
  const { ledger, current, change, intent } = setup();
  const request = intent();
  await expect(ledger.submit('bob', request, current)).rejects.toThrow('settings_admission_invalid');
  await expect(ledger.submit('alice', setup().intent(), current)).rejects.toThrow('settings_admission_invalid');
  await expect(ledger.submit('alice', { ...request, operation: intent().operation }, current))
    .rejects.toThrow('settings_admission_invalid');
  expect(change).not.toHaveBeenCalled();
  await expect(ledger.submit('alice', request, current)).resolves.toMatchObject({ state: 'completed' });
});

it('refuses invalid input and malformed signatures without consuming the admission', async () => {
  const { ledger, current, change, intent } = setup();
  const request = intent();
  await expect(ledger.submit('alice', { ...request, extra: true }, current)).rejects.toThrow('invalid_helper_settings_intent');
  for (const admission of [request.admission + '.', request.admission.slice(0, -1)]) {
    await expect(ledger.submit('alice', { ...request, admission }, current)).rejects.toThrow('settings_admission_invalid');
  }
  expect(change).not.toHaveBeenCalled();
  await expect(ledger.submit('alice', request, current)).resolves.toMatchObject({ state: 'completed' });
});

it('accepts the last millisecond of admission but never reopens an expired one on clock rollback', async () => {
  const { ledger, current, host, intent } = setup();
  const used = intent();
  const unused = intent();
  host.now += 5 * minute - 1;
  await expect(ledger.submit('alice', used, current)).resolves.toMatchObject({ state: 'completed' });
  host.now++;
  await expect(ledger.submit('alice', unused, current)).rejects.toThrow('settings_admission_expired');
  host.now -= minute;
  await expect(ledger.submit('alice', unused, current)).rejects.toThrow('settings_admission_expired');
});

it('reserves before yielding and coalesces concurrent retries regardless of change key order', async () => {
  const { ledger, current, change, intent } = setup();
  const request = intent();
  const first = ledger.submit('alice', request, current);
  const retry = ledger.submit('alice', {
    ...request, change: { expected: false, value: true, key: 'templateChoice' },
  }, current);
  expect(ledger.status('alice', request.operation, current)).toEqual({ operation: request.operation, state: 'pending' });
  const expected = { operation: request.operation, state: 'completed', result: { revision: 2 } };
  expect(await Promise.all([first, retry])).toEqual([expected, expected]);
  expect(change).toHaveBeenCalledExactlyOnceWith(request.change, current);
});

it('isolates nested results returned by first submission, retries and status reads', async () => {
  const { ledger, current, intent } = setup();
  const request = intent();
  const status = () => ledger.status('alice', request.operation, current);
  const first = await ledger.submit('alice', request, current);
  const retry = await ledger.submit('alice', request, current);
  for (const receipt of [first, retry, status()]) {
    receipt.result.revision = 99;
    expect(status().result.revision).toBe(2);
  }
});

it('protects receipts against other owners and conflicting retries', async () => {
  const { ledger, current, intent } = setup();
  const request = intent();
  await ledger.submit('alice', request, current);
  expect(() => ledger.status('bob', request.operation, current)).toThrow('settings_outcome_unknown');
  await expect(ledger.submit('bob', request, current)).rejects.toThrow('settings_intent_conflict');
  await expect(ledger.submit('alice', { ...request, admission: intent().admission }, current))
    .rejects.toThrow('settings_intent_conflict');
  await expect(ledger.submit('alice', { ...request, change: { ...request.change, value: false } }, current))
    .rejects.toThrow('settings_intent_conflict');
});

it('keeps a pending slot and retains its outcome through fifteen minutes after completion', async () => {
  const { ledger, current, host, intent, change } = setup();
  const request = intent();
  const pending = ledger.submit('alice', request, current);
  host.now += 16 * minute;
  const status = () => ledger.status('alice', request.operation, current);
  expect(status().state).toBe('pending');
  await expect(ledger.submit('alice', intent(), current)).rejects.toThrow('settings_receipt_budget');
  const completed = await pending;
  host.now += 15 * minute;
  expect(status()).toEqual(completed);
  expect(await ledger.submit('alice', request, current)).toEqual(completed);
  host.now++;
  expect(status).toThrow('settings_outcome_unknown');
  await expect(ledger.submit('alice', request, current)).rejects.toThrow('settings_admission_expired');
  expect(change).toHaveBeenCalledTimes(1);
});

it('caps public refusal detail and frees an expired rejected slot on the next submission', async () => {
  const { ledger, current, host, change, intent } = setup();
  const publicDetail = 'x'.repeat(2000);
  change.mockRejectedValueOnce(new HelperSettingsError('conflict', publicDetail + '!'));
  const request = intent();
  expect(await ledger.submit('alice', request, current)).toEqual({
    operation: request.operation, state: 'rejected', error: 'conflict', detail: publicDetail,
  });
  host.now += 15 * minute + 1;
  await expect(ledger.submit('alice', intent(), current)).resolves.toMatchObject({ state: 'completed' });
});

it('hides error codes and details from unrelated intent types', async () => {
  const { ledger, current, change, intent } = setup();
  change.mockRejectedValueOnce(new IntentError('internal', 'private'));
  const request = intent();
  expect(await ledger.submit('alice', request, current)).toEqual({
    operation: request.operation, state: 'rejected', error: 'settings_change_failed',
  });
});
