/**
 * #5678: the pill doesn't ring its avatar for something waiting on the
 * person. The call screen shows no ring for it, so the pill's words ("1
 * waiting", "Waiting on you") carry that state in both places.
 */
import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VoiceCallPill } from './VoiceCallPill';
import { resetVoiceCallStoreForTests, useVoiceCallStore } from './voiceCallStore';
import { RemoteVoiceCallPill } from '../voice-remote/RemoteVoiceCallPill';
import { resetRemoteVoiceCallStoreForTests, useRemoteVoiceCallStore } from '../voice-remote/remoteVoiceCallStore';

const indicatorProps = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock('./indicator/CallIndicator', () => ({
  CallIndicator: (props: Record<string, unknown>) => { indicatorProps.push(props); return null; },
}));

beforeEach(() => {
  indicatorProps.length = 0;
  resetVoiceCallStoreForTests();
  resetRemoteVoiceCallStoreForTests();
});
afterEach(() => {
  resetVoiceCallStoreForTests();
  resetRemoteVoiceCallStoreForTests();
});

describe('#5678: the pill says what waits, with no ring', () => {
  it('this computer\'s call: "1 waiting" in words, and the indicator is never told an approval is pending', () => {
    useVoiceCallStore.setState((s) => ({ call: { ...s.call, phase: 'live' }, screen: 'hidden' }));
    render(<VoiceCallPill pending={1} onExpand={vi.fn()} reducedMotion />);
    expect(screen.getByTestId('voice-call-pill-pending').textContent).toBe('1 waiting');
    expect(indicatorProps.length).toBeGreaterThan(0);
    for (const props of indicatorProps) expect(props.approvalPending).toBeFalsy();
  });

  it('another computer\'s call: "Waiting on you" in words, and no ring', () => {
    useRemoteVoiceCallStore.setState((s) => ({ call: { ...s.call, phase: 'live', attention: { agentId: 'a1' } }, machine: 'm1', screen: 'hidden' }));
    render(<RemoteVoiceCallPill onReturn={vi.fn()} reducedMotion />);
    expect(screen.getByTestId('remote-voice-call-pill-waiting').textContent).toBe('Waiting on you');
    expect(indicatorProps.length).toBeGreaterThan(0);
    for (const props of indicatorProps) expect(props.approvalPending).toBeFalsy();
  });

  it('another computer\'s call with nothing waiting says nothing about it', () => {
    useRemoteVoiceCallStore.setState((s) => ({ call: { ...s.call, phase: 'live', attention: null }, machine: 'm1', screen: 'hidden' }));
    render(<RemoteVoiceCallPill onReturn={vi.fn()} reducedMotion />);
    expect(screen.queryByTestId('remote-voice-call-pill-waiting')).toBeNull();
  });
});
