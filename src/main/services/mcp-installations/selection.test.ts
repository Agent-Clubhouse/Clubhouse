import { describe, expect, it, vi } from 'vitest';
import { parseInstallationCall } from './selection';

const selection = {
  agent: 'durable_1700000000000_0123456789abcdef', project: 'proj_1700000000000_abcdef',
  part: 'asset-12345678-0000-4000-8000-000000000001',
  definition: 'definition-12345678-0000-4000-8000-000000000002',
  settings: 'settings-12345678-0000-4000-8000-000000000003',
  secretRef: 'slot-12345678-0000-4000-8000-000000000004',
};

describe('installation selection', () => {
  it('accepts only closed selectors and never reads or serializes an accessor', () => {
    const read = vi.fn();
    const toJSON = vi.fn();
    for (const input of [
      { ...selection, toJSON }, { ...selection, secretRef: 'Bearer synthetic-value' },
      { ...selection, settings: { secret: 'synthetic-value' } }, { ...selection, path: '/tmp' },
      { ...selection, [Symbol()]: 'value' }, { ...selection, get agent() { return read(); } },
      Object.defineProperty({ ...selection }, 'hidden', { value: 1 }), Object.create(selection),
    ]) expect(parseInstallationCall('propose_mcp_install', input)).toBeNull();
    expect(toJSON).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    const parsed = parseInstallationCall('propose_mcp_install', selection);
    expect(parsed).toEqual(selection);
    expect(Object.isFrozen(parsed)).toBe(true);
  });
});
