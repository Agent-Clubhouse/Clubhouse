import { describe, expect, it } from 'vitest';
import { AntigravityAccessError, antigravityAccessArgs, antigravityStartLevel } from './access';

describe('AntigravityAccessError', () => {
  it('preserves the refusal message and identifies itself to telemetry', () => {
    const error = new AntigravityAccessError('unsupported mode');
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe('unsupported mode');
    expect(error.telemetryName).toBe('AntigravityAccessError');
  });
});

describe('antigravityStartLevel', () => {
  it.each(['plan', 'ask', 'auto_edit', 'auto', 'full_access'] as const)(
    'honors explicit %s even when the legacy fields disagree',
    (access) => {
      expect(antigravityStartLevel({ access, freeAgentMode: false })).toBe(access);
      expect(antigravityStartLevel({ access, freeAgentMode: true, permissionMode: 'skip-all' })).toBe(access);
    },
  );

  it('defaults to Ask and ignores the legacy permission mode when free-agent mode is off', () => {
    expect(antigravityStartLevel({})).toBe('ask');
    expect(antigravityStartLevel({ permissionMode: 'skip-all' })).toBe('ask');
    expect(antigravityStartLevel({ freeAgentMode: false, permissionMode: 'skip-all' })).toBe('ask');
  });

  it('maps legacy free agents to Auto unless they skip all permissions', () => {
    expect(antigravityStartLevel({ freeAgentMode: true })).toBe('auto');
    expect(antigravityStartLevel({ freeAgentMode: true, permissionMode: 'auto' })).toBe('auto');
    expect(antigravityStartLevel({ freeAgentMode: true, permissionMode: 'skip-all' })).toBe('full_access');
  });
});

describe('antigravityAccessArgs', () => {
  it.each([
    ['plan', ['--mode', 'plan']],
    ['ask', ['--settings', '{"agentMode":""}']],
    ['auto_edit', ['--mode', 'accept-edits']],
    ['full_access', ['--settings', '{"agentMode":""}', '--dangerously-skip-permissions']],
  ] as const)('pins the exact CLI flags for %s', (level, args) => {
    expect(antigravityAccessArgs(level)).toStrictEqual(args);
  });

  it('refuses Auto with the supported alternatives', () => {
    const launch = () => antigravityAccessArgs('auto');
    expect(launch).toThrow(AntigravityAccessError);
    expect(launch).toThrow(new AntigravityAccessError(
      'Antigravity agents cannot start at Auto yet. Choose Auto-accept edits or Full access.',
    ));
  });
});
