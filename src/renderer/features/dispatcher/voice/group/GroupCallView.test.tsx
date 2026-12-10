import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { GroupCallCandidate, GroupCallSnapshot } from '../../../../../shared/voice-group';
import { GroupCallView, type GroupCallViewProps } from './GroupCallView';
import { GroupCallConfirm } from './GroupCallConfirm';

const SNAP: GroupCallSnapshot = {
  callId: 'c1',
  seq: 1,
  notices: [],
  state: 'active',
  participants: [
    { id: 'a', hostId: 'desk', label: 'Atlas', providerLabel: 'Azure Voice Live', voiceLabel: 'Ava', status: 'speaking', queued: 0, primary: true, hearsMic: true },
    { id: 'b', hostId: 'laptop', label: 'Nova', providerLabel: 'GPT-Live', voiceLabel: 'Marin', status: 'waiting', queued: 1, primary: false, hearsMic: true },
  ],
  addressedId: 'a',
  audibleId: 'a',
  transcript: [
    { id: 't1', participantId: null, speaker: 'You', text: 'Status?', final: true },
    { id: 't2', participantId: 'a', speaker: 'Atlas', text: 'All green', final: false },
  ],
  remainingS: 125,
};

function renderView(over: Partial<GroupCallViewProps> = {}) {
  const props: GroupCallViewProps = {
    snapshot: SNAP, onPick: vi.fn(), onMute: vi.fn(), onEndLeg: vi.fn(), onRejoin: vi.fn(), onInterrupt: vi.fn(), onEndAll: vi.fn(), reducedMotion: true, ...over,
  };
  render(<GroupCallView {...props} />);
  return props;
}

describe('GroupCallView', () => {
  it('shows each participant with its label, voice and status, and attributes every line', () => {
    renderView();
    const [atlas, nova] = screen.getAllByTestId('group-call-participant');
    expect(atlas).toHaveTextContent('Atlas');
    expect(atlas).toHaveTextContent('Azure Voice Live, voice Ava');
    expect(atlas).toHaveTextContent('Speaking');
    expect(nova).toHaveTextContent('Waiting, 1 reply waiting');
    const transcript = screen.getByRole('region', { name: 'Call transcript' });
    expect(within(transcript).getByText('You')).toBeInTheDocument();
    expect(within(transcript).getByText('All green').closest('li')).toHaveAttribute('data-final', 'false');
    expect(screen.getByRole('timer')).toHaveTextContent('2:05 left');
  });

  it('wires interrupt, pick next, mute, end one and end all', () => {
    const props = renderView();
    const nova = screen.getAllByTestId('group-call-participant')[1];
    fireEvent.click(within(nova).getByRole('button', { name: 'Let speak' }));
    expect(props.onPick).toHaveBeenCalledWith('b');
    fireEvent.click(within(nova).getByRole('button', { name: 'Mute' }));
    expect(props.onMute).toHaveBeenCalledWith('b', true);
    fireEvent.click(within(nova).getByRole('button', { name: 'End' }));
    expect(props.onEndLeg).toHaveBeenCalledWith('b');
    fireEvent.click(screen.getByRole('button', { name: 'Interrupt' }));
    expect(props.onInterrupt).toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('group-call-end-all'));
    expect(props.onEndAll).toHaveBeenCalled();
  });

  it('offers reconnect for a paused participant and says why the call ended', () => {
    const props = renderView({ snapshot: { ...SNAP, participants: [SNAP.participants[0], { ...SNAP.participants[1], status: 'paused', queued: 0 }] } });
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    expect(props.onRejoin).toHaveBeenCalledWith('b');
    expect(props.onPick).not.toHaveBeenCalled();
  });

  it('ended: no call controls, and the reason is shown', () => {
    renderView({ snapshot: { ...SNAP, state: 'ended', endReason: 'cap', transcript: [] } });
    expect(screen.getByRole('timer')).toHaveTextContent('time limit');
    expect(screen.queryByTestId('group-call-end-all')).toBeNull();
  });
});

const CANDS: GroupCallCandidate[] = [
  { hostId: 'desk', label: 'Atlas', providerId: 'azure-voice-live', providerLabel: 'Azure Voice Live', audioRecipient: 'Microsoft Azure', voice: 'ava', voiceLabel: 'Ava', activePerMin: null, requiresDataChannel: true, phoneJoinable: false },
  { hostId: 'laptop', label: 'Nova', providerId: 'gpt-live', providerLabel: 'GPT-Live', audioRecipient: 'OpenAI', voice: 'marin', voiceLabel: 'Marin', activePerMin: 0.12, requiresDataChannel: false, phoneJoinable: true },
  { hostId: 'third', label: 'Sage', providerId: 'gpt-live', providerLabel: 'GPT-Live', audioRecipient: 'OpenAI', voice: 'marin', voiceLabel: 'Marin', activePerMin: 0.12, requiresDataChannel: false, phoneJoinable: true },
];

describe('GroupCallConfirm', () => {
  it('picks at most two Dispatchers, then asks main for the destinations', () => {
    const onReview = vi.fn();
    render(<GroupCallConfirm candidates={CANDS} consent={null} onReview={onReview} onConfirm={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.getByTestId('group-call-review')).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox', { name: /Atlas/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Nova/ }));
    expect(screen.getByRole('checkbox', { name: /Sage/ })).toBeDisabled();
    fireEvent.click(screen.getByTestId('group-call-review'));
    expect(onReview).toHaveBeenCalledWith(['desk', 'laptop']);
  });

  it('lists where audio goes, the price (never $0 when unknown) and the cap before Start call', () => {
    const onConfirm = vi.fn();
    render(<GroupCallConfirm candidates={CANDS} consent={{ id: 'k1', participants: CANDS.slice(0, 2), capS: 1200 }} onReview={vi.fn()} onConfirm={onConfirm} onCancel={vi.fn()} />);
    const rows = screen.getAllByTestId('group-call-destination');
    expect(rows[0]).toHaveTextContent('Your audio goes to Microsoft Azure. Price not known.');
    expect(rows[1]).toHaveTextContent('About $0.12 a minute');
    expect(screen.getByTestId('group-call-confirm')).toHaveTextContent('ends after 20 minutes');
    fireEvent.click(screen.getByTestId('group-call-start'));
    expect(onConfirm).toHaveBeenCalledWith('k1');
  });
});
