import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { GroupCallCandidate, GroupCallSnapshot } from '../../../../../shared/voice-group';
import { GroupCallView, type GroupCallViewProps } from './GroupCallView';
import { GroupCallConfirm } from './GroupCallConfirm';

const SNAP: GroupCallSnapshot = {
  callId: 'c1',
  seq: 1,
  state: 'active',
  participants: [
    { id: 'a', hostId: 'this-computer', label: 'Atlas', providerLabel: 'Azure Voice Live', voiceLabel: 'Ava', status: 'speaking', queued: 0, primary: true, hearsMic: true },
    { id: 'b', hostId: 'peer:laptop', label: 'Nova', providerLabel: 'GPT-Live', voiceLabel: 'Marin', status: 'waiting', queued: 1, primary: false, hearsMic: true },
  ],
  addressedId: 'a',
  audibleId: 'a',
  transcript: [
    { id: 't1', participantId: null, speaker: 'You', text: 'Status?', final: true },
    { id: 't2', participantId: 'a', speaker: 'Atlas', text: 'All green', final: false },
  ],
  notices: [],
  remainingS: 125,
};

function renderProps(over: Partial<GroupCallViewProps> = {}): GroupCallViewProps {
  return {
    snapshot: SNAP, muted: false, onToggleMute: vi.fn(), onHangUp: vi.fn(), onHide: vi.fn(), onTalkTo: vi.fn(), onMute: vi.fn(), onRemove: vi.fn(),
    onInterrupt: vi.fn(), reducedMotion: true, levelDeps: { createContext: () => null, requestFrame: () => 0, cancelFrame: () => undefined }, ...over,
  };
}

function renderView(over: Partial<GroupCallViewProps> = {}) {
  const props = renderProps(over);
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
    expect(nova).toHaveTextContent('Listening, 1 reply waiting');
    expect(nova).not.toHaveTextContent('answers next');
    const transcript = screen.getByRole('region', { name: 'Call transcript' });
    expect(within(transcript).getByText('You')).toBeInTheDocument();
    expect(within(transcript).getByText('All green').closest('li')).toHaveAttribute('data-final', 'false');
    // #5649: no countdown to a cap; the call's one timer counts up.
    expect(screen.queryByText(/\d+:\d\d left/)).toBeNull();
  });

  it.each([
    ['listening', true], ['waiting', true], ['speaking', false], ['muted', false], ['paused', false], ['connecting', false],
  ] as const)('says the one main would have answer next only while it is just listening (%s)', (status, said) => {
    renderView({ snapshot: { ...SNAP, participants: [{ ...SNAP.participants[0], status }, SNAP.participants[1]], addressedId: 'a' } });
    const atlas = screen.getAllByTestId('group-call-participant')[0];
    if (said) expect(atlas).toHaveTextContent('answers next');
    else expect(atlas).not.toHaveTextContent('answers next');
  });

  it('wires interrupt, talk to, mute, remove, own mute, hide and hang up', () => {
    const props = renderView();
    const nova = screen.getAllByTestId('group-call-participant')[1];
    fireEvent.click(within(nova).getByRole('button', { name: 'Let speak' }));
    expect(props.onTalkTo).toHaveBeenCalledWith('b');
    fireEvent.click(within(nova).getByRole('button', { name: 'Mute Nova' }));
    expect(props.onMute).toHaveBeenCalledWith('b', true);
    fireEvent.click(within(nova).getByRole('button', { name: 'Remove Nova' }));
    expect(props.onRemove).toHaveBeenCalledWith('b');
    fireEvent.click(screen.getByRole('button', { name: 'Interrupt' }));
    expect(props.onInterrupt).toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('voice-call-mute'));
    expect(props.onToggleMute).toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('voice-call-hide'));
    expect(props.onHide).toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('group-call-end-all'));
    expect(props.onHangUp).toHaveBeenCalled();
    expect(screen.queryByTestId('voice-call-add')).toBeNull();
  });

  it('marks who answers next and offers the others that pick', () => {
    const idle = SNAP.participants.map((x) => ({ ...x, status: 'waiting' as const, queued: 0 }));
    const props = renderView({ snapshot: { ...SNAP, participants: idle, addressedId: 'a', audibleId: null } });
    const [atlas, nova] = screen.getAllByTestId('group-call-participant');
    expect(atlas).toHaveTextContent('Listening, answers next');
    expect(within(atlas).queryByRole('button', { name: 'Answer next' })).toBeNull();
    fireEvent.click(within(nova).getByRole('button', { name: 'Answer next' }));
    expect(props.onTalkTo).toHaveBeenCalledWith('b');
  });

  it('#5640 Q7: Keep asking is in a participant\'s context menu; a kept one says so and offers Back to auto', () => {
    const idle = SNAP.participants.map((x) => ({ ...x, status: 'waiting' as const, queued: 0 }));
    const onKeepAsking = vi.fn();
    const onAuto = vi.fn();
    const { unmount } = render(<GroupCallView {...renderProps({ snapshot: { ...SNAP, participants: idle, addressedId: 'a', audibleId: null }, onKeepAsking, onAuto })} />);
    let nova = screen.getAllByTestId('group-call-participant')[1];
    fireEvent.contextMenu(nova, { clientX: 40, clientY: 40 });
    const menu = screen.getByTestId('group-call-participant-menu');
    // Nothing is kept yet: no Back to auto.
    expect(within(menu).queryByRole('menuitem', { name: 'Back to auto' })).toBeNull();
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Keep asking Nova' }));
    expect(onKeepAsking).toHaveBeenCalledWith('b');
    unmount();

    render(<GroupCallView {...renderProps({ snapshot: { ...SNAP, participants: idle, addressedId: 'b', audibleId: null, pinnedId: 'b' }, onKeepAsking, onAuto })} />);
    nova = screen.getAllByTestId('group-call-participant')[1];
    expect(nova).toHaveTextContent('Listening, answers each time');
    fireEvent.click(within(nova).getByRole('button', { name: 'Back to auto' }));
    expect(onAuto).toHaveBeenCalledTimes(1);
    fireEvent.contextMenu(screen.getAllByTestId('group-call-participant')[0], { clientX: 40, clientY: 40 });
    const items = within(screen.getByTestId('group-call-participant-menu')).getAllByRole('menuitem').map((i) => i.textContent);
    expect(items).toEqual(['Keep asking Atlas', 'Back to auto']);
  });

  it('#5640 Q7 review: Back to auto removes its button, and focus goes to that participant, not the page', () => {
    const idle = SNAP.participants.map((x) => ({ ...x, status: 'waiting' as const, queued: 0 }));
    const kept = { ...SNAP, participants: idle, addressedId: 'b', audibleId: null, pinnedId: 'b' };
    const props = renderProps({ snapshot: kept, onKeepAsking: vi.fn(), onAuto: vi.fn() });
    const { rerender } = render(<GroupCallView {...props} />);
    const nova = screen.getAllByTestId('group-call-participant')[1];
    const back = within(nova).getByRole('button', { name: 'Back to auto' });
    back.focus();
    fireEvent.click(back);
    expect(props.onAuto).toHaveBeenCalledTimes(1);
    // Main answers with a snapshot that has no pin: the button goes.
    rerender(<GroupCallView {...props} snapshot={{ ...kept, pinnedId: undefined }} />);
    expect(within(nova).queryByRole('button', { name: 'Back to auto' })).toBeNull();
    expect(document.activeElement).toBe(nova);
  });

  it('#5640 Q7: no context menu or More options without the Keep asking control', () => {
    renderView();
    fireEvent.contextMenu(screen.getAllByTestId('group-call-participant')[1], { clientX: 40, clientY: 40 });
    expect(screen.queryByTestId('group-call-participant-menu')).toBeNull();
    expect(screen.queryByRole('button', { name: /More options/ })).toBeNull();
  });

  it('#5640 Q7 review: a More options button opens the same menu, for touch and screen readers', () => {
    const idle = SNAP.participants.map((x) => ({ ...x, status: 'waiting' as const, queued: 0 }));
    const onKeepAsking = vi.fn();
    renderView({ snapshot: { ...SNAP, participants: idle, addressedId: 'a', audibleId: null }, onKeepAsking, onAuto: vi.fn() });
    const nova = screen.getAllByTestId('group-call-participant')[1];
    const more = within(nova).getByRole('button', { name: 'More options for Nova' });
    expect(more).toHaveAttribute('aria-haspopup', 'menu');
    fireEvent.click(more);
    fireEvent.click(within(screen.getByTestId('group-call-participant-menu')).getByRole('menuitem', { name: 'Keep asking Nova' }));
    expect(onKeepAsking).toHaveBeenCalledWith('b');
  });

  it('#5640 phase 3: says "Hear each other" in the header and the call\'s label only while the relay is on', () => {
    const { unmount } = render(<GroupCallView {...renderProps({ snapshot: { ...SNAP, relay: true } })} />);
    expect(screen.getByTestId('group-call-title')).toHaveTextContent('Group call · Hear each other');
    expect(screen.getByRole('region', { name: 'Group call, hear each other' })).toBeInTheDocument();
    unmount();
    renderView();
    expect(screen.getByTestId('group-call-title')).toHaveTextContent(/^Group call$/);
    expect(screen.getByRole('region', { name: 'Group call' })).toBeInTheDocument();
  });

  it('hides who left, shows notices and says when the status stops updating', () => {
    renderView({
      snapshot: { ...SNAP, participants: [SNAP.participants[0], { ...SNAP.participants[1], status: 'left', queued: 0, hearsMic: false }] },
      notices: [{ id: 1, text: 'Nova left' }],
      stale: true,
    });
    expect(screen.getAllByTestId('group-call-participant')).toHaveLength(1);
    expect(screen.getByTestId('group-call-notices')).toHaveTextContent('Nova left');
    expect(screen.getByRole('alert')).toHaveTextContent("isn't updating");
  });
});

const CANDS: GroupCallCandidate[] = [
  { hostId: 'this-computer', label: 'Atlas', providerId: 'azure-voice-live', providerLabel: 'Azure Voice Live', audioRecipient: 'Microsoft Azure', voice: 'ava', voiceLabel: 'Ava', activePerMin: null, requiresDataChannel: true, phoneJoinable: false },
  { hostId: 'peer:laptop', label: 'Nova', computerLabel: 'Laptop', providerId: 'gpt-live', providerLabel: 'GPT-Live', audioRecipient: 'OpenAI', voice: 'marin', voiceLabel: 'Marin', activePerMin: 0.12, requiresDataChannel: false, phoneJoinable: true },
];

describe('GroupCallConfirm', () => {
  const handlers = () => ({ onPick: vi.fn(), onConfirm: vi.fn(), onCancel: vi.fn() });

  it('picks with one tap, and Escape backs out', () => {
    const h = handlers();
    render(<GroupCallConfirm add={{ step: 'list', hosts: { eligible: CANDS.slice(1), unavailable: [] }, error: null }} {...h} />);
    fireEvent.click(screen.getByRole('button', { name: /Nova · Laptop/ }));
    expect(h.onPick).toHaveBeenCalledWith('peer:laptop');
    fireEvent.keyDown(screen.getByTestId('group-call-pick'), { key: 'Escape' });
    expect(h.onCancel).toHaveBeenCalled();
  });

  it('cannot be confirmed twice, and can still be backed out of while adding', () => {
    const h = handlers();
    render(<GroupCallConfirm add={{ step: 'confirm', consent: { id: 'k1', participants: CANDS, capS: 1200 }, hostId: 'peer:laptop', busy: true }} {...h} />);
    expect(screen.getByTestId('group-call-start')).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(h.onCancel).toHaveBeenCalledTimes(1);
  });

  it('cannot be backed out of again while it is already cancelling', () => {
    const h = handlers();
    render(<GroupCallConfirm add={{ step: 'confirm', consent: { id: 'k1', participants: CANDS, capS: 1200 }, hostId: 'peer:laptop', busy: true, sent: true, cancelling: true }} {...h} />);
    expect(screen.getByTestId('group-call-start')).toHaveTextContent('Cancelling');
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    fireEvent.keyDown(screen.getByTestId('group-call-confirm'), { key: 'Escape' });
    expect(h.onCancel).not.toHaveBeenCalled();
  });
});
