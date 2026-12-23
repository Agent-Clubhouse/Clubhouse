import { describe, expect, it } from 'vitest';
import { parseRemoteAppSettingsPatch, parseRemoteAppSettings, isRemoteAppSettings, REMOTE_APP_SETTING_DEFINITIONS } from './remote-app-settings';
const valid = { version: 1, expectedRevision: 'a'.repeat(64), richChatContent: false };
describe('remote app settings contract', () => {
  it('accepts only a versioned boolean update bound to a reviewed revision', () => {
    expect(parseRemoteAppSettingsPatch(valid)).toEqual(valid);
  });
  it.each([null, [], {}, { ...valid, version: 2 }, { ...valid, expectedRevision: '' }, { ...valid, richChatContent: 'true' }, { ...valid, dispatcher: true }, { ...valid, settings: {} }])('rejects unsupported shape %j', (value) => {
    expect(parseRemoteAppSettingsPatch(value)).toBeNull();
  });
  it('validates every catalog control individually and rejects arbitrary keys or batches', () => {
    for (const definition of REMOTE_APP_SETTING_DEFINITIONS) {
      const value = definition.kind === 'text' ? definition.key === 'annex.color' ? 'indigo' : 'Studio' : definition.kind === 'choice' ? definition.choices[1] : true;
      const patch = { version: 1, expectedRevision: valid.expectedRevision, key: definition.key, value };
      expect(parseRemoteAppSettingsPatch(patch)).toEqual(patch);
      expect(parseRemoteAppSettingsPatch({ ...patch, value: definition.kind === 'text' ? false : 'true' })).toBeNull();
      if (definition.kind === 'choice') expect(parseRemoteAppSettingsPatch({ ...patch, value: true })).toBeNull();
    }
    for (const key of ['experimental.telemetry', 'experimental.futureFlag', 'annex.pairingPin', 'annex.enableServer', 'annex.enableClient', 'annex.networkEnabled', 'annex.autoReconnect', 'app.keepAwake', '__proto__']) {
      expect(parseRemoteAppSettingsPatch({ version: 1, expectedRevision: valid.expectedRevision, key, value: true })).toBeNull();
    }
    expect(parseRemoteAppSettingsPatch({ version: 1, expectedRevision: valid.expectedRevision, key: 'annex.alias', value: 'x'.repeat(201) })).toBeNull();
    expect(parseRemoteAppSettingsPatch({ version: 1, expectedRevision: valid.expectedRevision, key: 'annex.alias', value: '\nBad' })).toBeNull();
  });
  it('only permits the same finite telemetry acknowledgements as the local consent', () => {
    const patch = { version: 1, expectedRevision: valid.expectedRevision, key: 'telemetry.otlp.enabled', value: true, acknowledgements: { consent: true, host: 'collector.example', followHost: 'feedback.example', weakStorage: true } };
    expect(parseRemoteAppSettingsPatch(patch)).toEqual(patch);
    expect(parseRemoteAppSettingsPatch({ ...patch, acknowledgements: { consent: 'true' } })).toBeNull();
    expect(parseRemoteAppSettingsPatch({ ...patch, acknowledgements: { trustEverything: true } })).toBeNull();
    expect(parseRemoteAppSettingsPatch({ ...patch, key: 'experimental.chat' })).toBeNull();
  });
  it('refuses unsupported response catalog rows before controls become actionable', () => {
    const response = { version: 1, revision: valid.expectedRevision, richChatContent: { stored: null, effective: true, source: 'default' }, startup: { safeMode: false } };
    expect(isRemoteAppSettings(response)).toBe(true);
    expect(isRemoteAppSettings({ ...response, catalog: [{ key: 'app.keepAwake', revision: valid.expectedRevision, stored: true, effective: true, source: 'saved', writable: true }] })).toBe(false);
    expect(isRemoteAppSettings({ ...response, catalog: new Array(1) })).toBe(false);
  });
  it('retains known controls and the legacy view when a newer host adds a bounded unknown row', () => {
    const response = { version: 1, revision: valid.expectedRevision, richChatContent: { stored: null, effective: true, source: 'default' }, startup: { safeMode: false }, catalog: [
      { key: 'experimental.chat', revision: valid.expectedRevision, stored: true, effective: true, source: 'saved', writable: true },
      { key: 'future.newSwitch', revision: valid.expectedRevision, stored: true, effective: true, source: 'saved', writable: true },
    ] };
    const parsed = parseRemoteAppSettings(response)!;
    expect(parsed.catalog?.map((row) => row.key)).toEqual(['experimental.chat']);
    expect(parsed.richChatContent).toEqual(response.richChatContent);
    expect(response.catalog).toHaveLength(2);
    expect(parseRemoteAppSettings({ ...response, catalog: [{ ...response.catalog[0], effective: 'bad' }] })).toBeNull();
  });
  it.each([
    { result: { status: 'refused', message: 'x'.repeat(1001) } },
    { result: { status: 'needs_confirmation', host: 123 } },
    { result: { status: 'needs_confirmation', followHost: 'x'.repeat(301) } },
    { result: { status: 'needs_confirmation', needs: ['consent', 'consent'] } },
    { annexRuntime: { effectiveScope: 'unknown', processRestricted: true } },
    { annexRuntime: { effectiveScope: 'network', processRestricted: 'true' } },
    { annexRuntime: { effectiveScope: 'network', processRestricted: true, serverListening: null } },
  ])('refuses malformed or oversized optional response fields %j', (extra) => {
    const response = { version: 1, revision: valid.expectedRevision, richChatContent: { stored: null, effective: true, source: 'default' }, startup: { safeMode: false } };
    expect(parseRemoteAppSettings({ ...response, ...extra })).toBeNull();
  });
});
