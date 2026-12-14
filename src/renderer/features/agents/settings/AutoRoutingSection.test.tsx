import { useState } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentAutoRouting, DurableAgentAutoSwitchRecord } from '../../../../shared/agent-auto-routing';
import { AutoRoutingSection } from './AutoRoutingSection';

const mockUpdate = vi.fn();

const OPTIONS = [
  { id: 'claude-code', displayName: 'Claude Code' },
  { id: 'codex-cli', displayName: 'Codex' },
  { id: 'copilot-cli', displayName: 'GitHub Copilot' },
];

function Harness({
  initialConfig = null,
  lastSwitch = null,
}: {
  initialConfig?: DurableAgentAutoRouting | null;
  lastSwitch?: DurableAgentAutoSwitchRecord | null;
}) {
  const [config, setConfig] = useState<DurableAgentAutoRouting | null>(initialConfig);
  return (
    <AutoRoutingSection
      config={config}
      readState="ok"
      onReadAgain={() => {}}
      lastSwitch={lastSwitch}
      onUpdate={async (next) => {
        setConfig(next);
        await mockUpdate(next);
      }}
      currentProvider="claude-code"
      providerOptions={OPTIONS}
    />
  );
}

describe('AutoRoutingSection minimal Settings UI (#4766 PR 2)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUpdate.mockResolvedValue(undefined);
  });

  it('defaults to off and saves opt-in Auto routing with provider order and level when toggled on', async () => {
    render(<Harness />);

    const toggle = screen.getByRole('switch', { name: /Auto provider routing/i });
    expect(toggle).toHaveAttribute('aria-checked', 'false');

    fireEvent.click(toggle);

    await waitFor(() => {
      expect(mockUpdate).toHaveBeenCalledWith({
        enabled: true,
        providerOrder: ['claude-code', 'codex-cli', 'copilot-cli'],
        level: 'medium',
      });
    });
  });

  it('lets the user reorder preferred providers, change level, pause, and pin without losing saved order', async () => {
    render(
      <Harness
        initialConfig={{
          enabled: true,
          paused: false,
          providerOrder: ['claude-code', 'codex-cli'],
          level: 'medium',
        }}
        lastSwitch={{
          fromProvider: 'claude-code',
          toProvider: 'codex-cli',
          reason: 'current_quota_exhausted',
          safePoint: 'stalled_on_quota',
          switchedAt: '2026-12-05T14:00:00.000Z',
          level: 'medium',
          bootstrapped: true,
        }}
      />,
    );

    expect(screen.getByText(/Switched from Claude Code to Codex/i)).toBeTruthy();

    // Move Codex up to #1
    fireEvent.click(screen.getByRole('button', { name: /Move Codex up/i }));
    await waitFor(() => {
      expect(mockUpdate).toHaveBeenCalledWith(expect.objectContaining({
        enabled: true,
        providerOrder: ['codex-cli', 'claude-code'],
      }));
    });

    // Change preset level to hard
    fireEvent.change(screen.getByLabelText(/Preset level/i), { target: { value: 'hard' } });
    await waitFor(() => {
      expect(mockUpdate).toHaveBeenCalledWith(expect.objectContaining({ level: 'hard' }));
    });

    // Pause switching
    fireEvent.click(screen.getByRole('switch', { name: /Pause switching/i }));
    await waitFor(() => {
      expect(mockUpdate).toHaveBeenCalledWith(expect.objectContaining({ paused: true }));
    });

    // Pin provider (disables Auto while preserving providerOrder & level)
    fireEvent.click(screen.getByRole('button', { name: /Pin provider/i }));
    await waitFor(() => {
      expect(mockUpdate).toHaveBeenLastCalledWith(expect.objectContaining({
        enabled: false,
        providerOrder: ['codex-cli', 'claude-code'],
        level: 'hard',
      }));
    });
  });
});
