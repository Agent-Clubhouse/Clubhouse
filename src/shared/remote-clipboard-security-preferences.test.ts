import { describe, expect, it } from 'vitest';
import { isClipboardSecurityPreferencesSnapshot } from './remote-clipboard-security-preferences';
const pref = (value = false) => ({ stored: { state: 'absent', source: 'missing' }, default: { value, source: 'default', reason: 'platform' },
  resolved: { state: 'resolved', value, source: 'default', reason: 'platform' }, effective: { state: 'unavailable', reason: 'host-cache-unobserved' } });
const view = () => ({ version: 1, state: 'recorded', scope: 'clipboard', clipboardObserved: false, clipboardCompat: pref() });
describe('closed clipboard preference metadata', () => {
  it('keeps platform defaults separate from stored values and host-effective evidence', () => {
    expect(isClipboardSecurityPreferencesSnapshot(view())).toBe(true);
    expect(isClipboardSecurityPreferencesSnapshot({ ...view(), clipboardCompat: pref(true) })).toBe(true);
    expect(isClipboardSecurityPreferencesSnapshot({ ...view(), clipboardCompat: { ...pref(true), stored: { state: 'stored', value: false }, resolved: { state: 'resolved', value: false, source: 'stored' } } })).toBe(true);
    expect(isClipboardSecurityPreferencesSnapshot({ version: 1, state: 'unavailable', reason: 'changed' })).toBe(true);
  });
  it('rejects default/stored confusion, guessed effective values and unavailable values rendered as off', () => {
    for (const change of [
      { default: { value: false, source: 'stored', reason: 'platform' } },
      { default: { value: false, source: 'managed', reason: 'policy' } },
      { resolved: { state: 'resolved', value: true, source: 'default', reason: 'platform' } },
      { resolved: { state: 'resolved', value: false, source: 'stored' } },
      { effective: { state: 'observed', value: false, source: 'primary' } },
      { stored: { state: 'unavailable', reason: 'unreadable' } },
      { stored: { state: 'stored', value: 'false' } },
    ]) expect(isClipboardSecurityPreferencesSnapshot({ ...view(), clipboardCompat: { ...pref(), ...change } })).toBe(false);
    const unknown = { ...pref(), stored: { state: 'unavailable', reason: 'unreadable' }, resolved: { state: 'unavailable', reason: 'unreadable' } };
    expect(isClipboardSecurityPreferencesSnapshot({ ...view(), clipboardCompat: unknown })).toBe(true);
  });
  it('rejects retired security keys, clipboard contents, paths and unknown keys at every boundary', () => {
    for (const extra of [{ security: {} }, { allowLocalFileWebviews: true }, { allowFileProtocol: true }, { text: 'PRIVATE_CLIPBOARD' }, { path: '/PRIVATE' }]) expect(isClipboardSecurityPreferencesSnapshot({ ...view(), ...extra })).toBe(false);
    expect(isClipboardSecurityPreferencesSnapshot({ ...view(), clipboardObserved: true })).toBe(false);
    expect(isClipboardSecurityPreferencesSnapshot({ ...view(), scope: 'security' })).toBe(false);
    expect(isClipboardSecurityPreferencesSnapshot({ ...view(), clipboardCompat: { ...pref(), raw: {} } })).toBe(false);
    expect(isClipboardSecurityPreferencesSnapshot({ ...view(), clipboardCompat: { ...pref(), stored: { state: 'absent', source: 'field', path: '/PRIVATE' } } })).toBe(false);
    expect(isClipboardSecurityPreferencesSnapshot({ ...view(), clipboardCompat: { ...pref(), resolved: { ...pref().resolved, path: '/PRIVATE' } } })).toBe(false);
    expect(isClipboardSecurityPreferencesSnapshot({ ...view(), clipboardCompat: { ...pref(), effective: { ...pref().effective, value: false } } })).toBe(false);
    expect(isClipboardSecurityPreferencesSnapshot({ version: 1, state: 'unavailable', reason: 'PRIVATE_ERROR' })).toBe(false);
  });
});
