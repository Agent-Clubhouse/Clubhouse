import { expect, it, vi } from 'vitest';
import { createAnnexNotificationSettingsRead } from './annex-notification-settings-host';
import { projectNotificationSnapshot } from '../../shared/remote-notification-settings';
import { sendPrivateJson } from './annex-private-read';
it('retains a detached snapshot and checks authority and file witnesses through final publication', () => {
  let live = true, allowed = true;
  const source = { value: projectNotificationSnapshot({ enabled: false, secret: 'PRIVATE' }), current: () => live };
  const read = createAnnexNotificationSettingsRead(() => source);
  const answer = read(() => { if (!allowed) throw new Error('retired'); });
  source.value = projectNotificationSnapshot({ enabled: true });
  expect(answer.data).toMatchObject({ fields: { enabled: { effective: false } } });
  expect(JSON.stringify(answer.data)).not.toContain('PRIVATE');
  const response = { destroyed: false, statusCode: 0, setHeader: vi.fn(() => { live = false; }), end: vi.fn() };
  expect(sendPrivateJson(response, 200, answer.data, answer.assertRecoveryCurrent)).toBe(false);
  expect(response.end).toHaveBeenCalledExactlyOnceWith('{"error":"authorization_revoked"}');
  live = true; allowed = false; expect(answer.assertRecoveryCurrent).toThrow('retired');
});
it('never substitutes defaults for an unreadable source, but publishes its bounded unavailable state', () => {
  const read = createAnnexNotificationSettingsRead(() => ({ value: { version: 1, state: 'unavailable', reason: 'unreadable' }, current: () => false }));
  const authorized = vi.fn(), answer = read(authorized); answer.assertRecoveryCurrent();
  expect(answer.data).toEqual({ version: 1, state: 'unavailable', reason: 'unreadable' }); expect(authorized).toHaveBeenCalledTimes(3);
});
it('refuses revoked authority before capturing anything and refuses available data without a witness', () => {
  const capture = vi.fn(() => ({ value: projectNotificationSnapshot(null, true), current: () => false }));
  const read = createAnnexNotificationSettingsRead(capture);
  expect(() => read(() => { throw new Error('revoked'); })).toThrow('revoked'); expect(capture).not.toHaveBeenCalled();
  expect(() => read(() => {})).toThrow('notification_settings_changed');
});
