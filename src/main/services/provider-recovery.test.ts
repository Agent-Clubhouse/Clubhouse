import { describe, expect, it, vi } from 'vitest';
import { beginProviderAttempt, getProviderRecovery, noteProviderRecovery, onProviderRecoveryChanged, retireProviderAttempt, finishProviderAttempt } from './provider-recovery';
import { isProviderRecovery, providerRecoveryMessage } from '../../shared/provider-recovery';

describe('provider sign-in recovery status', () => {
  it('deduplicates one attempt, never calls terminal availability recovery, and confirms only a later chat start', () => {
    const changed = vi.fn(); const off = onProviderRecoveryChanged(changed);
    try {
      const first = beginProviderAttempt('fixture', 'claude-code');
      noteProviderRecovery('fixture', first, 'login_required');
      const count = changed.mock.calls.length;
      noteProviderRecovery('fixture', first, 'login_required');
      expect(changed).toHaveBeenCalledTimes(count);
      noteProviderRecovery('fixture', first, 'terminal_ready');
      expect(getProviderRecovery('fixture')?.state).toBe('terminal_ready');
      expect(providerRecoveryMessage(getProviderRecovery('fixture')!, 'Fixture Host')).toContain('Chat has not started');
      noteProviderRecovery('fixture', first, 'terminal_closed');
      expect(getProviderRecovery('fixture')?.state).toBe('terminal_closed');
      const second = beginProviderAttempt('fixture', 'claude-code');
      expect(getProviderRecovery('fixture')).toMatchObject({ attemptId: second, state: 'login_required' });
      noteProviderRecovery('fixture', first, 'terminal_failed');
      expect(getProviderRecovery('fixture')).toMatchObject({ attemptId: second, state: 'login_required' });
      noteProviderRecovery('fixture', second, 'chat_ready');
      expect(getProviderRecovery('fixture')).toMatchObject({ attemptId: second, state: 'chat_ready' });
      noteProviderRecovery('fixture', first, 'terminal_ready');
      expect(getProviderRecovery('fixture')?.state).toBe('chat_ready');
    } finally { off(); }
  });
  it('retires old terminal completions immediately when a replacement launch begins', () => {
    const old = beginProviderAttempt('retired', 'claude-code'); noteProviderRecovery('retired', old, 'login_required');
    retireProviderAttempt('retired');
    noteProviderRecovery('retired', old, 'terminal_ready');
    expect(getProviderRecovery('retired')?.state).toBe('login_required');
    expect(getProviderRecovery('retired')?.attemptId).not.toBe(old);
  });
  it('does not publish absent status on clean begin/retire and discards settled clean attempts', () => {
    const changed = vi.fn(); const off = onProviderRecoveryChanged(changed);
    try {
      const first = beginProviderAttempt('clean-start', 'claude-code');
      retireProviderAttempt('clean-start');
      const current = beginProviderAttempt('clean-start', 'claude-code');
      expect(changed).not.toHaveBeenCalled();
      finishProviderAttempt('clean-start', current);
      noteProviderRecovery('clean-start', current, 'login_required');
      noteProviderRecovery('clean-start', first, 'login_required');
      finishProviderAttempt('incidental-quick', undefined);
      expect(getProviderRecovery('clean-start')).toBeUndefined();
      expect(changed).not.toHaveBeenCalled();
    } finally { off(); }
  });
  it('reports terminal failure without treating it as login or chat success', () => {
    const id = beginProviderAttempt('failed', 'copilot-cli');
    noteProviderRecovery('failed', id, 'login_required'); noteProviderRecovery('failed', id, 'terminal_failed');
    expect(providerRecoveryMessage(getProviderRecovery('failed')!, 'Host')).toContain('No sign-in or chat success was confirmed');
  });
  it('keeps legacy/unknown fields and raw provider content out of the public status', () => {
    expect(isProviderRecovery(undefined)).toBe(false);
    const id = beginProviderAttempt('safe', 'claude-code'); noteProviderRecovery('safe', id, 'login_required');
    const value = getProviderRecovery('safe')!;
    expect(isProviderRecovery(value)).toBe(true);
    expect(isProviderRecovery({ ...value, loginHint: 'fake-secret' })).toBe(false);
    expect(isProviderRecovery({ ...value, state: 'logged_in' })).toBe(false);
    const unknown = beginProviderAttempt('unknown', 'fake-secret'); noteProviderRecovery('unknown', unknown, 'login_required');
    expect(getProviderRecovery('unknown')).toBeUndefined();
  });
});
