import { beforeEach, expect, it, vi } from 'vitest';
import { AnnexHelperSettings, HelperSettingsError, parseHelperSettingsIntent, type HelperSettingsHost } from './annex-helper-settings';
import type { HelperSettingsIntent } from '../../shared/remote-helper-settings';
let host: HelperSettingsHost, service: AnnexHelperSettings, now: number, allowed: boolean;
const current = () => { if (!allowed) throw new HelperSettingsError('helper_settings_authorization_revoked'); };
const intent = (owner = 'pairing'): HelperSettingsIntent => ({ ...service.admission(owner, current), change: { key: 'templateChoice', value: true, expected: false } });
beforeEach(() => {
  now = 1000; allowed = true;
  host = { read: vi.fn(async () => ({ defaultTemplate: 'host-template', templateChoice: false, globalHelperCap: 6, templates: [{ id: 'host-template', name: 'Host template' }] })), change: vi.fn(async (_change, check) => { check(); }) };
  service = new AnnexHelperSettings(host, () => now);
});
it('admission/read/status do not change settings and only a new consumed human intent does', async () => {
  const request = intent(); await service.read(current);
  expect(() => service.status('pairing', request.operation, current)).toThrow('helper_settings_outcome_unknown'); expect(host.change).not.toHaveBeenCalled();
  const [first, repeated] = await Promise.all([service.submit('pairing', request, current), service.submit('pairing', request, current)]);
  expect(first).toEqual({ operation: request.operation, state: 'completed' }); expect(repeated).toEqual(first); expect(host.change).toHaveBeenCalledTimes(1);
});
it('binds receipts and fresh admission to original pairing and process, with no reminted caller-chosen old ID', async () => {
  const old = intent(); await service.submit('pairing', old, current);
  await expect(service.submit('other-pairing', old, current)).rejects.toThrow('helper_settings_intent_conflict');
  await expect(service.submit('pairing', { ...old, change: { key: 'templateChoice', value: false, expected: false } }, current)).rejects.toThrow('helper_settings_intent_conflict');
  const restarted = new AnnexHelperSettings(host, () => now);
  await expect(restarted.submit('pairing', old, current)).rejects.toThrow('helper_settings_admission_invalid');
  expect(host.change).toHaveBeenCalledTimes(1);
});
it('expires admission before receipts and never executes an expired forgotten operation again', async () => {
  const used = intent(), unused = intent(); await service.submit('pairing', used, current);
  now += 5 * 60000;
  await expect(service.submit('pairing', unused, current)).rejects.toThrow('helper_settings_admission_expired');
  expect((await service.submit('pairing', used, current)).state).toBe('completed');
  now += 11 * 60000;
  expect(() => service.status('pairing', used.operation, current)).toThrow('helper_settings_outcome_unknown');
  await expect(service.submit('pairing', used, current)).rejects.toThrow('helper_settings_admission_expired');
  const fresh = intent(); await service.submit('pairing', fresh, current); expect(host.change).toHaveBeenCalledTimes(2);
});
it('preserves a safe rejected result after retirement while queued, with zero mocked setting effect', async () => {
  let release!: () => void; const effect = vi.fn();
  vi.mocked(host.change).mockImplementation(async (_change, check) => { await new Promise<void>(resolve => { release = resolve; }); check(); effect(); });
  const request = intent(), pending = service.submit('pairing', request, current);
  await vi.waitFor(() => expect(release).toBeTypeOf('function')); allowed = false; release();
  expect(await pending).toEqual({ operation: request.operation, state: 'rejected', error: 'helper_settings_authorization_revoked' }); expect(effect).not.toHaveBeenCalled();
});
it.each([{ key: 'autoHelpers', value: true, expected: false }, { key: 'globalHelperCap', value: 101, expected: 6 }, { key: 'templateChoice', value: true, expected: false, actor: 'agent' }])('refuses fields beyond the three helper settings and invalid values: %j', change => {
  expect(() => parseHelperSettingsIntent({ ...service.admission('pairing', current), change })).toThrow('invalid_helper_settings_intent');
});
