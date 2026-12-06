import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig } from '../../../../shared/types';
import { AutoRoutingSection } from './AutoRoutingSection';

const mockGetDurableConfig = vi.fn();
const mockUpdateDurableConfig = vi.fn();

const OPTIONS = [
  { id: 'claude-code', displayName: 'Claude Code' },
  { id: 'codex-cli', displayName: 'Codex' },
  { id: 'copilot-cli', displayName: 'GitHub Copilot' },
];

function seedConfig(overrides: Partial<DurableAgentConfig> = {}): DurableAgentConfig {
  return {
    id: 'agent-1',
    name: 'Lead',
    color: 'indigo',
    createdAt: '2026-01-01T00:00:00.000Z',
    orchestrator: 'claude-code',
    ...overrides,
  };
}

describe('AutoRoutingSection minimal Settings UI (#4766 PR 2)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (window as unknown as { clubhouse: unknown }).clubhouse = {
      agent: {
        getDurableConfig: mockGetDurableConfig,
        updateDurableConfig: mockUpdateDurableConfig,
      },
    };
    mockUpdateDurableConfig.mockResolvedValue(undefined);
  });

  it('defaults to off and saves opt-in Auto routing with provider order and level when toggled on', async () => {
    mockGetDurableConfig.mockResolvedValue(seedConfig());

    render(
      <AutoRoutingSection
        projectPath="/proj"
        agentId="agent-1"
        currentProvider="claude-code"
        providerOptions={OPTIONS}
      />,
    );

    const toggle = await screen.findByLabelText(/Auto provider routing/i) as HTMLInputElement;
    expect(toggle.checked).toBe(false);

    fireEvent.click(toggle);

    await waitFor(() => {
      expect(mockUpdateDurableConfig).toHaveBeenCalledWith('/proj', 'agent-1', {
        autoRouting: {
          enabled: true,
          providerOrder: ['claude-code', 'codex-cli', 'copilot-cli'],
          level: 'medium',
        },
      });
    });
  });

  it('lets the user reorder preferred providers, change level, pause, and pin without losing saved order', async () => {
    mockGetDurableConfig.mockResolvedValue(seedConfig({
      autoRouting: {
        enabled: true,
        paused: false,
        providerOrder: ['claude-code', 'codex-cli'],
        level: 'medium',
      },
      lastAutoSwitch: {
        fromProvider: 'claude-code',
        toProvider: 'codex-cli',
        reason: 'current_quota_exhausted',
        safePoint: 'stalled_on_quota',
        switchedAt: '2026-12-05T14:00:00.000Z',
        level: 'medium',
        bootstrapped: true,
      },
    }));

    render(
      <AutoRoutingSection
        projectPath="/proj"
        agentId="agent-1"
        currentProvider="claude-code"
        providerOptions={OPTIONS}
      />,
    );

    expect(await screen.findByText(/Switched from Claude Code to Codex/i)).toBeTruthy();

    // Move Codex up to #1
    fireEvent.click(screen.getByRole('button', { name: /Move Codex up/i }));
    await waitFor(() => {
      expect(mockUpdateDurableConfig).toHaveBeenCalledWith('/proj', 'agent-1', {
        autoRouting: expect.objectContaining({
          enabled: true,
          providerOrder: ['codex-cli', 'claude-code'],
        }),
      });
    });

    // Change preset level to hard
    fireEvent.change(screen.getByLabelText(/Preset level/i), { target: { value: 'hard' } });
    await waitFor(() => {
      expect(mockUpdateDurableConfig).toHaveBeenCalledWith('/proj', 'agent-1', {
        autoRouting: expect.objectContaining({ level: 'hard' }),
      });
    });

    // Pause Auto switching
    fireEvent.click(screen.getByLabelText(/Pause Auto switching/i));
    await waitFor(() => {
      expect(mockUpdateDurableConfig).toHaveBeenCalledWith('/proj', 'agent-1', {
        autoRouting: expect.objectContaining({ paused: true }),
      });
    });

    // Pin provider (disables Auto while preserving providerOrder & level)
    fireEvent.click(screen.getByRole('button', { name: /Pin provider/i }));
    await waitFor(() => {
      expect(mockUpdateDurableConfig).toHaveBeenLastCalledWith('/proj', 'agent-1', {
        autoRouting: expect.objectContaining({
          enabled: false,
          providerOrder: ['codex-cli', 'claude-code'],
          level: 'hard',
        }),
      });
    });
  });
});
