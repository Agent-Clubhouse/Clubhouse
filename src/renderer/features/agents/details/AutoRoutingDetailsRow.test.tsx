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

    fireEvent.click(screen.getByRole('switch', { name: 'Pause switching' }));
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

    // apply() keeps both buttons disabled until the awaited onUpdate settles; the call above is
    // observed at invocation, so wait for Pin to be enabled again before clicking it (#4596).
    await waitFor(() => {
      expect((screen.getByRole('button', { name: 'Pin' }) as HTMLButtonElement).disabled).toBe(false);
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

  it('reflects a saved pause and resumes with the same provider order', async () => {
    const onUpdate = vi.fn(async () => undefined);
    const config = makeConfig();
    const paused = { ...config, autoRouting: { ...config.autoRouting!, paused: true } };
    render(<AutoRoutingDetailsRow config={paused} onUpdate={onUpdate} />);
    const pause = screen.getByRole('switch', { name: 'Pause switching' });
    expect(pause).toBeChecked();
    fireEvent.click(pause);
    await waitFor(() => expect(pause).toBeEnabled());
    expect(onUpdate).toHaveBeenCalledWith({ autoRouting: config.autoRouting });
  });

  it('reports failed updates and retains the saved state', async () => {
    const onUpdate = vi.fn().mockRejectedValue(new Error('save failed'));
    render(<AutoRoutingDetailsRow config={makeConfig()} onUpdate={onUpdate} />);

    const pause = screen.getByRole('switch', { name: 'Pause switching' });
    for (const control of [pause, screen.getByRole('button', { name: 'Pin' })]) {
      fireEvent.click(control);
      expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t save that change');
      await waitFor(() => expect(control).toBeEnabled());
      expect(pause).not.toBeChecked();
      expect(screen.getByText(/On · Claude Code → Codex/i)).toBeInTheDocument();
    }
    expect(onUpdate).toHaveBeenCalledTimes(2);
  });

  it('keeps Pause and Pin disabled while an update is pending and ignores clicks until it settles (#4596)', async () => {
    let settle: () => void = () => undefined;
    const onUpdate = vi.fn(() => new Promise<void>((resolve) => { settle = resolve; }));
    render(<AutoRoutingDetailsRow config={makeConfig()} onUpdate={onUpdate} />);
    const pin = () => screen.getByRole('button', { name: 'Pin' }) as HTMLButtonElement;
    const pause = () => screen.getByRole('switch', { name: 'Pause switching' }) as HTMLButtonElement;

    fireEvent.click(pause());
    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect(onUpdate).toHaveBeenNthCalledWith(1, {
      autoRouting: {
        enabled: true,
        paused: true,
        providerOrder: ['claude-code', 'codex-cli'],
        level: 'hard',
      },
    });
    await waitFor(() => expect(pin().disabled).toBe(true));
    expect(pause().disabled).toBe(true);

    // A click while the first update is still pending lands on a disabled button and is dropped.
    fireEvent.click(pin());
    expect(onUpdate).toHaveBeenCalledTimes(1);

    settle();
    await waitFor(() => expect(pin().disabled).toBe(false));
    fireEvent.click(pin());
    await waitFor(() => {
      expect(onUpdate).toHaveBeenLastCalledWith({
        autoRouting: {
          enabled: false,
          paused: false,
          providerOrder: ['claude-code', 'codex-cli'],
          level: 'hard',
        },
      });
    });
    expect(onUpdate).toHaveBeenCalledTimes(2);
  });
});
