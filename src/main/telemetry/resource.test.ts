import { describe, expect, it } from 'vitest';
import { TELEMETRY_SCHEMA_VERSION } from '../../shared/telemetry/attributes';
import {
  buildResourceAttributes, channelForVersion, majorMinor, osVersion, RESOURCE_KEYS, type ResourceInputs,
} from './resource';

const inputs: ResourceInputs = {
  appVersion: '2.3.4-beta.1', isPackaged: true,
  platform: 'win32', arch: 'x64', osRelease: '10.0.26100',
  nodeVersion: '22.4.1', electronVersion: '35.1.0',
  installId: 'install-id', instanceId: 'instance-id', annexRole: 'both', uiChrome: 'v2',
};

describe('telemetry resource', () => {
  it('emits only the approved attributes and keeps instance identity separate from the pseudonym', () => {
    const attributes = buildResourceAttributes(inputs);
    expect(attributes).toStrictEqual({
      'service.name': 'clubhouse',
      'service.version': '2.3.4-beta.1',
      'service.instance.id': 'instance-id',
      'clubhouse.install.id': 'install-id',
      'enduser.pseudo.id': 'install-id',
      'clubhouse.channel': 'preview',
      'deployment.environment.name': 'production',
      'os.type': 'windows',
      'os.version': '11.0',
      'host.arch': 'amd64',
      'process.runtime.version': '22.4.1',
      'clubhouse.electron.version': '35.1.0',
      'clubhouse.telemetry.schema': TELEMETRY_SCHEMA_VERSION,
      'clubhouse.annex.role': 'both',
      'clubhouse.ui.chrome': 'v2',
    });
    expect([...RESOURCE_KEYS].sort()).toEqual(Object.keys(attributes).sort());
  });

  it('identifies an unpackaged Mac separately from the release channel', () => {
    expect(buildResourceAttributes({
      ...inputs, appVersion: '2.3.4+beta', isPackaged: false, platform: 'darwin', arch: 'arm64', osRelease: '25.5.1',
    })).toMatchObject({
      'deployment.environment.name': 'development', 'clubhouse.channel': 'stable',
      'os.type': 'darwin', 'os.version': '25.5', 'host.arch': 'arm64',
    });
  });

  it.each([
    ['linux', 'ia32', 'linux', 'x86'],
    ['linux', 'arm', 'linux', 'arm32'],
    ['freebsd', 'unlisted-cpu', 'other', 'other'],
  ] as const)('normalizes %s on %s to bounded dimensions', (platform, arch, osType, hostArch) => {
    expect(buildResourceAttributes({ ...inputs, platform, arch })).toMatchObject({
      'os.type': osType, 'host.arch': hostArch,
    });
  });

  it.each([
    ['9-2-private', '9'],
    ['private-6.12.7', 'unknown'],
  ])('reduces %s to %s', (version, expected) => {
    expect(majorMinor(version)).toBe(expected);
  });

  it.each([
    ['win32', '10.0.21999', '10.0'],
    ['win32', '10.0.22000', '11.0'],
    ['win32', '6.3.22000', '6.3'],
    ['linux', '10.0.22000', '10.0'],
  ] as const)('classifies %s %s without sending the build', (platform, release, expected) => {
    expect(osVersion(platform, release)).toBe(expected);
  });

  it.each(['alpha', 'RC', 'preview'])('recognizes the %s channel', tag => {
    expect(channelForVersion('1.2.3-' + tag + '.2')).toBe('preview');
  });
});
