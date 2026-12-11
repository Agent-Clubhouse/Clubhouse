/** #5639: each Dispatcher's own picture, avatars that scale with the view, and one tidy row of controls. */
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { Agent } from '../../../../../shared/types';
import type { GroupCallSnapshot } from '../../../../../shared/voice-group';

const shown = vi.hoisted(() => [] as Array<{ name: string; agentId: string | null }>);
vi.mock('../indicator/CallIndicator', () => ({
  CallIndicator: ({ agent, name }: { agent: Agent | null; name: string }) => {
    shown.push({ name, agentId: agent?.id ?? null });
    return <span data-testid="indicator" data-agent={agent?.id ?? ''} />;
  },
}));

import { GroupCallView, type GroupCallViewProps } from './GroupCallView';

const SNAP: GroupCallSnapshot = {
  callId: 'c1', seq: 1, state: 'active',
  participants: [
    { id: 'a', hostId: 'this-computer', label: 'Atlas', providerLabel: 'Azure Voice Live', voiceLabel: 'Ava', status: 'listening', queued: 0, primary: true, hearsMic: true },
    { id: 'b', hostId: 'peer:laptop', label: 'Nova', providerLabel: 'GPT-Live', voiceLabel: 'Marin', status: 'waiting', queued: 0, primary: false, hearsMic: true, agentId: 'chat-b' },
  ],
  addressedId: 'a', audibleId: null, transcript: [], notices: [], remainingS: 600,
};

function renderView(over: Partial<GroupCallViewProps> = {}) {
  const props: GroupCallViewProps = {
    snapshot: SNAP, muted: false, onToggleMute: vi.fn(), onHangUp: vi.fn(), onHide: vi.fn(), onTalkTo: vi.fn(), onMute: vi.fn(), onRemove: vi.fn(),
    onInterrupt: vi.fn(), reducedMotion: true, levelDeps: { createContext: () => null, requestFrame: () => 0, cancelFrame: () => undefined }, ...over,
  };
  render(<GroupCallView {...props} />);
}

const LOCAL = { id: 'chat-a', name: 'Atlas' } as Agent;
const REMOTE = { id: 'remote||sat-1||chat-b', name: 'Nova' } as Agent;

describe('GroupCallView avatars (#5639)', () => {
  it("shows the other Dispatcher's own agent, as it does this computer's", () => {
    renderView({ primaryAgent: LOCAL, participantAgents: { a: LOCAL, b: REMOTE } });
    const [atlas, nova] = screen.getAllByTestId('indicator');
    expect(atlas).toHaveAttribute('data-agent', 'chat-a');
    expect(nova).toHaveAttribute('data-agent', 'remote||sat-1||chat-b');
  });

  it('falls back to no agent (initials) only for one it has none for', () => {
    renderView({ primaryAgent: LOCAL, participantAgents: { a: LOCAL, b: null } });
    const [atlas, nova] = screen.getAllByTestId('indicator');
    expect(atlas).toHaveAttribute('data-agent', 'chat-a');
    expect(nova).toHaveAttribute('data-agent', '');
  });

  it('sizes each avatar from the view, not a fixed small box', () => {
    renderView({ primaryAgent: LOCAL });
    for (const avatar of screen.getAllByTestId('group-call-avatar')) {
      expect(avatar.className).toContain('w-full');
      expect(avatar.className).toMatch(/h-\[clamp\(/);
      expect(avatar.className).not.toMatch(/\bw-40\b/);
    }
  });

  it("keeps each Dispatcher's controls in one row that wraps on a narrow window rather than clipping", () => {
    renderView({ primaryAgent: LOCAL });
    const nova = screen.getAllByTestId('group-call-participant')[1];
    const row = within(nova).getByTestId('group-call-participant-controls');
    expect(row.className).toContain('flex-wrap');
    expect(row.className).not.toContain('flex-nowrap');
    expect(row.className).not.toContain('whitespace-nowrap');
    expect(within(row).getByRole('button', { name: 'Answer next' })).toBeInTheDocument();
    expect(within(row).getByRole('button', { name: 'Mute Nova' })).toBeInTheDocument();
    expect(within(row).getByRole('button', { name: 'Remove Nova' })).toBeInTheDocument();
  });
});
