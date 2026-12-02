import type { OtherAppPreferences } from '../src/shared/remote-other-app-preferences';
const pref = <T extends string | boolean>(value: T) => ({ stored: { state: 'stored' as const, value }, default: value, resolved: { state: 'resolved' as const, value, source: 'stored' as const }, effective: { state: 'unavailable' as const, reason: 'host-cache-unobserved' as const } });
export const otherPreferencesUnavailable = (): OtherAppPreferences => ({ version: 1,
  update: { version: 1, state: 'unavailable', reason: 'unreadable' }, clipboard: { version: 1, state: 'unavailable', reason: 'unreadable' }, editor: { version: 1, state: 'unavailable', reason: 'unreadable' } });
export const otherPreferencesFixture = (): OtherAppPreferences => ({ version: 1,
  update: { version: 1, state: 'recorded', scope: 'preferences', updaterObserved: false,
    autoUpdate: { ...pref(false), default: true }, previewChannel: { ...pref(true), default: false } },
  clipboard: { version: 1, state: 'recorded', scope: 'clipboard', clipboardObserved: false, clipboardCompat: {
    stored: { state: 'absent', source: 'missing' }, default: { value: true, source: 'default', reason: 'platform' }, resolved: { state: 'resolved', value: true, source: 'default', reason: 'platform' }, effective: { state: 'unavailable', reason: 'host-cache-unobserved' } } },
  editor: { version: 1, state: 'recorded', scope: 'preferences', editorObserved: false, commandTreatment: 'text',
    editorCommand: { ...pref('  $(echo x); /not/probed/editor  '), default: 'code' }, editorName: { ...pref('Literal <Editor>'), default: 'VS Code' } },
});
