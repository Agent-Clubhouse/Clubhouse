import { describe, expect, it } from 'vitest';
import { isSettingsDiscoveryV1, type SettingsDiscoveryV1 } from './settings-discovery';

const discovery = (): SettingsDiscoveryV1 => ({
  schema_version: 1, coverage: 'generic-read-catalog',
  sections: [{ section: 'agent.cli', keys: ['agent.cli.provider'] }],
  aliases: { 'agent.cli.orchestrator': 'agent.cli.provider' },
  operations: { read: { tool: 'read_settings', select: 'listed-sections-or-keys' }, preview: 'not-provided-by-generic-settings', write: 'not-provided-by-generic-settings', specialized: 'not-classified' },
});

describe('Settings discovery version negotiation', () => {
  it('accepts bounded version-1 generic read discovery', () => expect(isSettingsDiscoveryV1(discovery())).toBe(true));
  it.each([null, { sections: [] }, { ...discovery(), schema_version: 2 }, { ...discovery(), operations: { ...discovery().operations, write: 'supported' } }])('rejects unknown/legacy/misleading capability responses: %j', value => {
    expect(isSettingsDiscoveryV1(value)).toBe(false);
  });
  it('rejects out-of-scope aliases, duplicate keys, invalid names and oversized responses', () => {
    expect(isSettingsDiscoveryV1({ ...discovery(), aliases: { 'old.key': 'app.system.hidden' } })).toBe(false);
    expect(isSettingsDiscoveryV1({ ...discovery(), sections: [{ section: 'agent.cli', keys: ['agent.cli.provider', 'agent.cli.provider'] }] })).toBe(false);
    expect(isSettingsDiscoveryV1({ ...discovery(), sections: [{ section: 'agent.cli', keys: ['other.key'] }] })).toBe(false);
    expect(isSettingsDiscoveryV1({ ...discovery(), sections: Array(33).fill(discovery().sections[0]) })).toBe(false);
    expect(isSettingsDiscoveryV1({ ...discovery(), stored: 'unreviewed-value' })).toBe(false);
    expect(isSettingsDiscoveryV1({ ...discovery(), sections: [{ ...discovery().sections[0], value: 'unreviewed-value' }] })).toBe(false);
    expect(isSettingsDiscoveryV1({ ...discovery(), extra: 'x'.repeat(8000) })).toBe(false);
  });
});
