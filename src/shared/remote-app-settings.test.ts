import { describe, expect, it } from 'vitest';
import { parseRemoteAppSettingsPatch } from './remote-app-settings';
const valid = { version: 1, expectedRevision: 'a'.repeat(64), richChatContent: false };
describe('remote app settings contract', () => {
  it('accepts only a versioned boolean update bound to a reviewed revision', () => {
    expect(parseRemoteAppSettingsPatch(valid)).toEqual(valid);
  });
  it.each([null, [], {}, { ...valid, version: 2 }, { ...valid, expectedRevision: '' }, { ...valid, richChatContent: 'true' }, { ...valid, dispatcher: true }, { ...valid, settings: {} }])('rejects unsupported shape %j', (value) => {
    expect(parseRemoteAppSettingsPatch(value)).toBeNull();
  });
});
