import { describe, expect, it } from 'vitest';
import { isUpdatePreferencesSnapshot } from './remote-update-preferences';
const pref = (value: boolean) => ({ stored: { state: 'absent', source: 'missing' }, default: value,
  resolved: { state: 'resolved', value, source: 'default' }, effective: { state: 'unavailable', reason: 'host-cache-unobserved' } });
const view = () => ({ version: 1, state: 'recorded', scope: 'preferences', updaterObserved: false, autoUpdate: pref(true), previewChannel: pref(false) });
describe('closed passive update-preference contract', () => {
  it('keeps stored off distinct from defaults, with no invented effective value', () => {
    expect(isUpdatePreferencesSnapshot(view())).toBe(true);
    const off = { ...pref(true), stored: { state: 'stored', value: false }, resolved: { state: 'resolved', value: false, source: 'stored' } };
    expect(isUpdatePreferencesSnapshot({ ...view(), autoUpdate: off })).toBe(true);
    expect(isUpdatePreferencesSnapshot({ version: 1, state: 'unavailable', reason: 'changed' })).toBe(true);
  });
  it('never accepts unavailable source data as auto-update off or a guessed default', () => {
    const unknown = { ...pref(true), stored: { state: 'unavailable', reason: 'unreadable' }, resolved: { state: 'unavailable', reason: 'unreadable' } };
    expect(isUpdatePreferencesSnapshot({ ...view(), autoUpdate: unknown })).toBe(true);
    for (const resolved of [{ state: 'resolved', value: false, source: 'stored' }, { state: 'resolved', value: true, source: 'default' }, { state: 'unavailable', reason: 'invalid' }]) expect(isUpdatePreferencesSnapshot({ ...view(), autoUpdate: { ...unknown, resolved } })).toBe(false);
    expect(isUpdatePreferencesSnapshot({ ...view(), autoUpdate: { ...pref(true), effective: { state: 'observed', value: false, source: 'primary' } } })).toBe(false);
    expect(isUpdatePreferencesSnapshot({ ...view(), autoUpdate: { ...pref(true), resolved: { state: 'resolved', value: false, source: 'default' } } })).toBe(false);
  });
  it('rejects unknown keys, raw errors, status, paths and widened scope at every boundary', () => {
    for (const extra of [{ path: '/PRIVATE' }, { lastCheckError: 'PRIVATE_ERROR' }, { status: 'idle' }, { previewEligible: true }, { grant: true }]) expect(isUpdatePreferencesSnapshot({ ...view(), ...extra })).toBe(false);
    expect(isUpdatePreferencesSnapshot({ ...view(), updaterObserved: true })).toBe(false);
    expect(isUpdatePreferencesSnapshot({ ...view(), scope: 'updater' })).toBe(false);
    expect(isUpdatePreferencesSnapshot({ ...view(), autoUpdate: { ...pref(true), raw: {} } })).toBe(false);
    expect(isUpdatePreferencesSnapshot({ ...view(), autoUpdate: { ...pref(true), stored: { state: 'absent', source: 'missing', path: '/PRIVATE' } } })).toBe(false);
    expect(isUpdatePreferencesSnapshot({ ...view(), autoUpdate: { ...pref(true), effective: { state: 'unavailable', reason: 'host-cache-unobserved', value: false } } })).toBe(false);
    expect(isUpdatePreferencesSnapshot({ ...view(), autoUpdate: pref(false) })).toBe(false);
    expect(isUpdatePreferencesSnapshot({ ...view(), previewChannel: pref(true) })).toBe(false);
    expect(isUpdatePreferencesSnapshot({ version: 1, state: 'unavailable', reason: 'PRIVATE_ERROR' })).toBe(false);
    expect(isUpdatePreferencesSnapshot({ ...view(), autoUpdate: { ...pref(true), stored: { state: 'stored', value: 'false' } } })).toBe(false);
  });
});
