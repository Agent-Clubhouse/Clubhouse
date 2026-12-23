import type { ReactNode } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent } from '../../../shared/types';
import type { NeedsAttentionItem } from '../../chrome/sidebar/treeModel';
import { VoiceCallShell } from './VoiceCallShell';
import { VoiceCallApprovals } from './VoiceCallApprovals';
import { IDLE_CALL } from './voice/voice-call';
import { resetVoiceCallStoreForTests, useVoiceCallStore } from './voice/voiceCallStore';

const queue = vi.hoisted(() => ({ items: [] as NeedsAttentionItem[] }));
vi.mock('../../chrome/sidebar/useNeedsAttention', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../chrome/sidebar/useNeedsAttention')>();
  return { ...actual, useWaitingQueue: () => ({ queue: actual.waitingEntries(queue.items, []), projectNames: { project: 'Project' } }) };
});
// The count and real cards share the queue; media ownership is covered by VoiceControls.test.tsx.
vi.mock('./voice/VoiceCallHost', () => ({ VoiceCallHost: ({ children }: { children: ReactNode }) => <>{children}</> }));

const item = (reason: NeedsAttentionItem['reason']): NeedsAttentionItem => ({
  agent: { id: reason, projectId: 'project', name: reason, kind: 'durable', status: 'running', color: 'teal' } as Agent,
  reason, message: reason, at: 1,
});

beforeEach(() => {
  resetVoiceCallStoreForTests();
  useVoiceCallStore.setState({ call: { ...IDLE_CALL, phase: 'live' }, screen: 'hidden' });
});
afterEach(() => { act(() => resetVoiceCallStoreForTests()); });

describe('the call pill waiting count', () => {
  it('matches the call cards, excluding errors and counting questions with neutral wording', () => {
    queue.items = [item('error'), item('permission'), item('tool_error'), item('question')];
    const view = render(<><VoiceCallShell /><VoiceCallApprovals /></>);
    expect(screen.getByTestId('voice-call-pill-pending')).toHaveTextContent('2 waiting');
    expect(screen.getByTestId('voice-call-approval-count')).toHaveTextContent('1 of 2');
    expect(screen.getByTestId('voice-call-approval')).toHaveAttribute('data-reason', 'permission');
    fireEvent.click(screen.getByTestId('voice-call-approval-next'));
    expect(screen.getByTestId('voice-call-approval')).toHaveAttribute('data-reason', 'question');
    expect(screen.getByTestId('voice-call-approval-count')).toHaveTextContent('2 of 2');

    queue.items = [item('error'), item('question')];
    view.rerender(<><VoiceCallShell /><VoiceCallApprovals /></>);
    expect(screen.getByTestId('voice-call-pill-pending')).toHaveTextContent('1 waiting');
    expect(screen.getByTestId('voice-call-approval-count')).toHaveTextContent('1 of 1');

    queue.items = [item('error'), item('tool_error')];
    view.rerender(<><VoiceCallShell /><VoiceCallApprovals /></>);
    expect(screen.queryByTestId('voice-call-pill-pending')).toBeNull();
    expect(screen.queryByTestId('voice-call-approval')).toBeNull();
  });
});
