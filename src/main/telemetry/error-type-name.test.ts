/** `exception.type` must survive a minified bundle, which renames classes (#5413). */
import { describe, expect, it } from 'vitest';
import { AppUpdateError } from '../../shared/app-update';
import { AntigravityAccessError } from '../orchestrators/antigravity/access';
import { ManagedError } from '../services/managed-agents/service';
import { OrchestrationPolicyChangedError } from '../services/orchestration-policy';
import { PatchRemovalError } from '../services/delete-patch-removal';
import { RemoteManagementAuthorityError } from '../services/remote-management-authority';
import { UnsupportedPermissionRulesError } from '../services/permission-rules-error';
import { errorTypeName } from './types';

/** What the minifier does to a class: its `constructor.name` becomes a letter. */
function renamed<C extends abstract new (...args: never[]) => Error>(cls: C): C {
  Object.defineProperty(cls, 'name', { value: 'a', configurable: true });
  return cls;
}
const errorWith = (props: Record<string, unknown>) => {
  const Minified = renamed(class extends Error {});
  return Object.assign(new Minified('secret /Users/someone/file'), props);
};

describe('errorTypeName in a renamed class', () => {
  it('uses the name the class sets', () => {
    const Named = renamed(class extends Error {
      constructor() { super('x'); this.name = 'LaunchRefused'; }
    });
    expect(errorTypeName(new Named())).toBe('LaunchRefused');
  });

  it('uses telemetryName without changing how the error prints', () => {
    const error = errorWith({ telemetryName: 'StoreError', code: 'not_found' });
    expect(errorTypeName(error)).toBe('StoreError');
    expect(String(error)).toBe('Error: secret /Users/someone/file');
  });

  it('keeps a subclass\'s own name over an inherited telemetryName', () => {
    expect(errorTypeName(errorWith({ name: 'ImportedGuardError', telemetryName: 'GuardError' }))).toBe('ImportedGuardError');
  });

  it.each(['not_found', 'ECONNRESET'])('uses the code word %s when there is no name', (code) => {
    expect(errorTypeName(errorWith({ code }))).toBe(code);
  });

  it('leaves a plain Error with a system code as Error', () => {
    expect(errorTypeName(Object.assign(new Error('x'), { code: 'ENOENT' }))).toBe('Error');
  });

  it.each([
    'Failed to open /Users/someone/file',
    '/Users/someone/file',
    'durable_1796889016419_b784cd3cbba46684',
    '0f8fad5b-d9cb-469f-a165-70867728950e',
    'A'.repeat(65),
    42,
  ])('never passes %s through as a type', (value) => {
    expect(errorTypeName(errorWith({ name: value, telemetryName: value, code: value }))).toBe('a');
  });

  it('falls back to the constructor name when nothing else is set', () => {
    expect(errorTypeName(errorWith({}))).toBe('a');
  });

  it('keeps native and DOM error names', () => {
    expect(errorTypeName(new TypeError('x'))).toBe('TypeError');
    expect(errorTypeName(new DOMException('x', 'AbortError'))).toBe('AbortError');
  });

  it.each([
    ['ManagedError', ManagedError, () => new ManagedError('not_found')],
    ['AppUpdateError', AppUpdateError, () => new AppUpdateError('unknown')],
    ['AntigravityAccessError', AntigravityAccessError, () => new AntigravityAccessError('x')],
    ['OrchestrationPolicyChangedError', OrchestrationPolicyChangedError, () => new OrchestrationPolicyChangedError('x')],
    ['PatchRemovalError', PatchRemovalError, () => new PatchRemovalError({ state: 'unknown' } as never)],
    ['RemoteManagementAuthorityError', RemoteManagementAuthorityError, () => new RemoteManagementAuthorityError()],
    ['UnsupportedPermissionRulesError', UnsupportedPermissionRulesError, () => new UnsupportedPermissionRulesError('x')],
  ] as const)('names %s once its class is renamed', (expected, cls, make) => {
    renamed(cls);
    expect(errorTypeName(make())).toBe(expected);
  });
});
