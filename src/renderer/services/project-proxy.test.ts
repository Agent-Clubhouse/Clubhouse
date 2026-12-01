import { describe, it, expect, vi } from 'vitest';
import { agentKill } from './project-proxy';
import { useAnnexClientStore } from '../stores/annexClientStore';
import { useToastStore } from '../stores/toastStore';

describe('remote stop from project proxy', () => {
  it('shows a failure without an unhandled rejection, then permits success', async () => {
    window.clubhouse.annexClient.agentKill = vi.fn().mockRejectedValueOnce(new Error('Host refused')).mockResolvedValueOnce(undefined);
    agentKill('remote||sat||agent');
    await Promise.resolve();
    await Promise.resolve();
    expect(useToastStore.getState().toasts.some(t => t.message.includes('Host refused'))).toBe(true);
    agentKill('remote||sat||agent');
    await Promise.resolve();
    expect(window.clubhouse.annexClient.agentKill).toHaveBeenCalledTimes(2);
    expect(useAnnexClientStore.getState()).toBeDefined();
  });
});
