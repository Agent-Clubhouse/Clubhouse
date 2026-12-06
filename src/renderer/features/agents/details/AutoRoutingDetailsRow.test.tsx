import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig } from '../../../../shared/types';
import { AutoRoutingDetailsRow } from './AutoRoutingDetailsRow';

function makeConfig(overrides: Partial<DurableAgentConfig> = {}): DurableAgentConfig {
  return {
    id: 'agent-1',
    name: 'Lead',
    color: 'indigo',
    createdAt: '2026-01-01T00:00:00.000Z',
    orchestrator: 'claude-code',
    autoRouting: {
      enabled: true,
      paused: false,
      providerOrder: ['claude-code', 'codex-cli'],
      level: 'hard',
    },
    lastAutoSwitch: {
      fromProvider: 'claude-code',
      toProvider: 'codex-cli',
      reason: 'current_quota_exhausted',
      safePoint: 'turn_boundary',
      switchedAt: '2026-12-05T14:00:00.000Z',
      level: 'hard',
      bootstrapped: true,
    },
    ...overrides,
  };
}

describe('AutoRoutingDetailsRow (#4766 PR 2)', () => {
  it('renders nothing when autoRouting is off and no lastAutoSwitch exists', () => {
    const { container } = render(
      <AutoRoutingDetailsRow config={makeConfig({ autoRouting: undefined, lastAutoSwitch: undefined })} onUpdate={vi.fn()} />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('displays Auto routing state, provider order, switch reason, and supports live Pause/Resume and Pin', async () => {
    const onUpdate = vi.fn(async () => undefined);
    render(<AutoRoutingDetailsRow config={makeConfig()} onUpdate={onUpdate} />);

    expect(screen.getByText(/On · Claude Code → Codex/i)).toBeTruthy();
    expect(screen.getByText(/Switched from Claude Code to Codex/i)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    await waitFor(() => {
      expect(onUpdate).toHaveBeenCalledWith({
        autoRouting: {
          enabled: true,
          paused: true,
          providerOrder: ['claude-code', 'codex-cli'],
          level: 'hard',
        },
      });
    });

    fireEvent.click(screen.getByRole('button', { name: 'Pin' }));
    await waitFor(() => {
      expect(onUpdate).toHaveBeenCalledWith({
        autoRouting: {
          enabled: false,
          paused: false,
          providerOrder: ['claude-code', 'codex-cli'],
          level: 'hard',
        },
      });
    });
  });
});
