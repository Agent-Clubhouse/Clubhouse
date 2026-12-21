import { describe, expect, it } from 'vitest';
import {
  ANNEX_CONFIG_FORMAT_CONTRACTS,
  isSecretFlagName, redactArgs, redactEnv, sanitizeDisplayPath, sanitizeEmbeddedPaths,
} from './annex-config-format';

// Each row names the route consuming these exact value rules. Route-specific
// selection, URL handling, name filtering and message bounds stay in route tests.
describe.each(['agentConfig', 'managedReads'] as const)('%s config wire values', (route) => {
  it('declares its argument and environment contract', () => {
    expect(ANNEX_CONFIG_FORMAT_CONTRACTS[route].secrets).toContain('env');
  });
  it.each([
    { input: undefined, expected: undefined },
    { input: [], expected: [] },
    { input: ['--token=x', '--api-key', 'x', '--safe', 'value'], expected: ['--token=<redacted>', '--api-key', '<redacted>', '--safe', 'value'] },
    { input: ['--TOKEN=', '--password', '', '--pass', 'x'], expected: ['--TOKEN=', '--password', '', '--pass', '<redacted>'] },
    { input: ['--token'], expected: ['--token'] },
  ])('preserves exact args $input', ({ input, expected }) => {
    expect(redactArgs(input)).toEqual(expected);
  });
  it.each([
    { input: undefined, expected: undefined },
    { input: {}, expected: {} },
    { input: { API_KEY: 'x', TOKEN: '', SAFE: 'value' }, expected: { API_KEY: '<redacted>', TOKEN: '', SAFE: 'value' } },
    { input: { SAFE: 'token=x' }, expected: { SAFE: 'token=<redacted>' } },
  ])('preserves exact env $input', ({ input, expected }) => {
    expect(redactEnv(input)).toEqual(expected);
  });
});

describe.each(['managedReads', 'managedWrites', 'groupParity'] as const)('%s display rules', (route) => {
  it('names the path policy', () => {
    expect(ANNEX_CONFIG_FORMAT_CONTRACTS[route].paths).toContain('shortened');
  });
  it.each([
    ['', ''],
    ['/opt/project/file.md', '.../file.md'],
    ['/opt/project/', '.../project/'],
    ['C:\\Users\\alice\\file.md', '.../file.md'],
    ['C:/Users/alice/file.md', '.../file.md'],
    ['relative/file.md', 'relative/file.md'],
    ['~/file.md', '~/file.md'],
    ['relative/\u0000file.md', 'relative/\u0000file.md'],
    ['token=x', 'token=<redacted>'],
  ])('formats %j as %j', (input, expected) => {
    expect(sanitizeDisplayPath(input)).toBe(expected);
  });
  it.each([
    ['', ''],
    ['Read /opt/project/file.md now', 'Read .../file.md now'],
    ['Read C:\\Users\\alice\\file.md now', 'Read .../file.md now'],
    ['Read relative/file.md\u0000', 'Read relative/file.md\u0000'],
    ['token=x /opt/project/file.md', 'token=<redacted> .../file.md'],
  ])('formats embedded %j as %j', (input, expected) => {
    expect(sanitizeEmbeddedPaths(input)).toBe(expected);
  });
});

it.each([
  ['--token', true], ['API_KEY', true], ['--pwd', true], ['--safe', false],
] as const)('classifies flag %s', (name, expected) => {
  expect(isSecretFlagName(name)).toBe(expected);
});

it('keeps route contracts explicit and distinct', () => {
  expect(Object.keys(ANNEX_CONFIG_FORMAT_CONTRACTS)).toEqual(['agentConfig', 'managedReads', 'managedWrites', 'groupParity']);
  expect(ANNEX_CONFIG_FORMAT_CONTRACTS.agentConfig.paths).toContain('project-relative');
  expect(ANNEX_CONFIG_FORMAT_CONTRACTS.managedReads.secrets).toContain('URL');
  expect(ANNEX_CONFIG_FORMAT_CONTRACTS.managedWrites.paths).toContain('bounded');
  expect(ANNEX_CONFIG_FORMAT_CONTRACTS.groupParity.secrets).toContain('device-name');
});
