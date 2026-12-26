import { randomUUID } from 'crypto';
import * as path from 'path';
import { describe, expect, it, vi } from 'vitest';
import {
  ANTIGRAVITY_LEVEL_POLICY, ANTIGRAVITY_LOGIN_HINT, antigravityAcpArgs, antigravityAcpLaunchSpec,
} from './launch';

vi.mock('crypto', async (importOriginal) => {
  const crypto = await importOriginal<typeof import('crypto')>();
  return { ...crypto, randomUUID: vi.fn(crypto.randomUUID) };
});

describe('Antigravity ACP launch', () => {
  it('identifies the provider, advertises supported features and refuses model fallback', () => {
    const spec = antigravityAcpLaunchSpec();
    expect(spec.id).toBe('antigravity_acp');
    expect(spec.provider).toBe('antigravity-cli');
    expect(spec.claims).toEqual({ questions: true, steer: true, limits: true });
    expect(spec.unofferedModel).toBe('refuse');
    expect(spec.legacyModels).toBe(true);
    expect(spec.loginHint).toBe(ANTIGRAVITY_LOGIN_HINT);
    expect(spec.loginHint).toContain('`agy`');
    expect(spec.loginHint).toContain('`agy acp --login`');
  });

  it('keeps full access process-only and leaves auto unavailable', () => {
    const { levels } = antigravityAcpLaunchSpec();
    expect(levels).toBe(ANTIGRAVITY_LEVEL_POLICY);
    expect(levels?.processLevels).toEqual(['full_access']);
    for (const [level, mode, start] of [
      ['plan', 'plan', 'plan'],
      ['ask', 'default', 'default'],
      ['auto_edit', 'accept-edits', 'accept-edits'],
      ['auto', undefined, undefined],
      ['full_access', undefined, 'default'],
    ] as const) {
      expect(levels?.mode(level), level).toBe(mode);
      expect(levels?.startMode?.(level), level).toBe(start);
    }
  });

  it('adds no flags for a probe or an ordinary launch without a log directory', () => {
    expect(antigravityAcpLaunchSpec().args({ extraArgs: [] })).toEqual(['acp']);
    for (const level of ['plan', 'ask', 'auto_edit', 'auto'] as const) {
      const args = antigravityAcpArgs({ level, extraArgs: ['--agent', 'two words'] }, { logDir: '' });
      expect(args, level).toEqual(['acp', '--agent', 'two words']);
    }
  });

  it('separates logs even within one millisecond and puts launch flags before caller arguments', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1712345678901);
    vi.mocked(randomUUID)
      .mockReturnValueOnce('abcde123-4567-489a-8123-abcdefabcdef')
      .mockReturnValueOnce('11112222-4567-489a-8123-abcdefabcdef');
    const spec = antigravityAcpLaunchSpec({ logDir: 'agent logs' });
    expect(spec.args({ level: 'full_access', extraArgs: ['--agent', 'two words'] })).toEqual([
      'acp', '--log-file', path.join('agent logs', 'antigravity-acp-1712345678901-abcde123.log'),
      '--dangerously-skip-permissions', '--agent', 'two words',
    ]);
    expect(spec.args({ extraArgs: [] })).toEqual([
      'acp', '--log-file', path.join('agent logs', 'antigravity-acp-1712345678901-11112222.log'),
    ]);
  });
});
