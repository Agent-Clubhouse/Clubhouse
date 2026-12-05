import { describe, expect, it, vi } from 'vitest';
vi.mock('./agent-runtime', () => ({ isChatAgent: () => false }));
vi.mock('./agent-system', () => ({ spawnAgent: vi.fn(async () => {}), isHeadlessAgent: () => true }));
vi.mock('../util/ipc-broadcast', () => ({ broadcastToAllWindows: vi.fn() }));
import { spawnAgent } from './agent-system';
import { startQuickAgent } from './quick-agent-service';

describe('quick headless dependency forwarding', () => {
  it('carries an independent Action declaration to the runtime without changing its access', async () => {
    await startQuickAgent({ project: { id: 'p', path: '/p' }, prompt: 'inert', orchestrator: 'antigravity-cli', access: 'full_access', headless: true, requiresClubhouseTools: false });
    expect(spawnAgent).toHaveBeenLastCalledWith(expect.objectContaining({ orchestrator: 'antigravity-cli', access: 'full_access', headless: true, requiresClubhouseTools: false }));
  });
  it('does not add dependency metadata for an existing provider start', async () => {
    await startQuickAgent({ project: { id: 'p', path: '/p' }, prompt: 'inert', orchestrator: 'codex-cli', access: 'ask', headless: true });
    const [params] = vi.mocked(spawnAgent).mock.calls.at(-1)!;
    expect(params).toMatchObject({ access: 'ask', orchestrator: 'codex-cli' });
    expect(params).not.toHaveProperty('requiresClubhouseTools');
  });
});
