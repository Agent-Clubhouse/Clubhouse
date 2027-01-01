import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { AgentArtifactDeliveryStatus, AgentArtifactMentionTarget, AgentArtifactPin } from '../../shared/agent-artifact-types';
import {
  ArtifactCommentCard, ArtifactPinMarkers, cardPosition, deliveryNotice, draftPicks, frameScale, livePicks, mentionQuery, movePicks, recipientLine,
  type ArtifactCommentCardProps, type ArtifactDraftEditor,
} from './ArtifactCommentCard';

const rect = { x: 100, y: 100, width: 50, height: 20 };
const anchor = { selector: 'body > div:nth-child(2)', textQuote: 'Revenue <b>chart</b>', offset: 0, rect };
const targets: AgentArtifactMentionTarget[] = [
  { agentId: 'chat', name: 'Navi', kind: 'dispatcher', running: true },
  { agentId: 'scout-a', name: 'Scout', kind: 'agent', projectName: 'Alpha', running: true },
  { agentId: 'scout-b', name: 'Scout', kind: 'agent', projectName: 'Beta', running: false },
];
const pin: AgentArtifactPin = { id: 'pin', version: 3, anchor, detached: false, comment: 'Root', createdAt: 1000, replies: [
  { id: 'late', authorKind: 'agent', authorId: 'scout-a', authorName: 'Scout', body: '<img src=x> done', createdAt: 3000 },
  { id: 'early', authorKind: 'user', authorName: 'User', body: 'Any news?', createdAt: 2000 },
] };
function show(change: Partial<ArtifactCommentCardProps> = {}) {
  const props: ArtifactCommentCardProps = { anchor, frame: { width: 800, height: 600 }, targets, preview: null, busy: false,
    onReview: vi.fn(), onConfirm: vi.fn(), onBack: vi.fn(), onClose: vi.fn(), ...change };
  const view = render(<ArtifactCommentCard {...props} />);
  return { ...props, update: (next: Partial<ArtifactCommentCardProps>) => view.rerender(<ArtifactCommentCard {...props} {...next} />) };
}
function type(value: string, caret = value.length) {
  const field = screen.getByRole<HTMLTextAreaElement>('textbox');
  fireEvent.change(field, { target: { value, selectionStart: caret, selectionEnd: caret } });
  return field;
}
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('card position', () => {
  const card = { width: 288, height: 200 };
  it('sits below the element, or above it near the bottom', () => {
    expect(cardPosition(rect, { width: 800, height: 600 }, card, 1)).toEqual({ left: 100, top: 126 });
    expect(cardPosition({ ...rect, y: 500 }, { width: 800, height: 600 }, card, 1)).toEqual({ left: 100, top: 294 });
  });
  it.each([
    [{ x: 780, y: 590, width: 20, height: 10 }, { width: 800, height: 600 }],
    [{ x: 0, y: 0, width: 800, height: 600 }, { width: 800, height: 600 }],
    [{ x: 5000, y: 5000, width: 1, height: 1 }, { width: 310, height: 220 }],
  ])('keeps %o inside %o', (target, container) => {
    const { left, top } = cardPosition(target, container, card, 1);
    expect(left).toBeGreaterThanOrEqual(8); expect(top).toBeGreaterThanOrEqual(8);
    expect(left + card.width).toBeLessThanOrEqual(container.width - 8);
    expect(top + card.height).toBeLessThanOrEqual(container.height - 8);
  });
  it('never goes past the top left, even when the panel is smaller than the card', () => {
    expect(cardPosition(rect, { width: 200, height: 100 }, card, 1)).toEqual({ left: 8, top: 8 });
  });
  it('projects through the same object-cover scale as the frame', () => {
    const scale = frameScale({ width: 400, height: 600 }, { width: 800, height: 300 });
    expect(scale).toBe(2);
    expect(cardPosition({ x: 10, y: 20, width: 5, height: 5 }, { width: 400, height: 600 }, card, scale)).toEqual({ left: 20, top: 56 });
  });
});

describe('mentions', () => {
  it('opens only for an @ that starts a word', () => {
    expect(mentionQuery('hi @Sc', 6)).toEqual({ start: 3, query: 'sc' });
    expect(mentionQuery('me@Sc', 5)).toBeNull();
    expect(mentionQuery('@Sc\nnext', 8)).toBeNull();
    expect(mentionQuery('', 0)).toBeNull();
  });
  it('moves picks with edits and drops the one that was deleted, even between equal names', () => {
    const picks = [{ agentId: 'a', name: 'Scout', start: 0 }, { agentId: 'b', name: 'Scout', start: 7 }];
    expect(movePicks(picks, '@Scout @Scout ', '@Scout ', 0)).toEqual([{ agentId: 'b', name: 'Scout', start: 0 }]);
    expect(movePicks(picks, '@Scout @Scout ', '@Scout ', 7)).toEqual([picks[0]]);
    expect(movePicks(picks, '@Scout @Scout ', 'Hi @Scout @Scout ', 3).map(pick => pick.start)).toEqual([3, 10]);
  });
  it('ignores a pick whose name was extended into another word', () => {
    const picks = [{ agentId: 'a', name: 'Scout', start: 0 }];
    expect(livePicks(picks, '@Scout.')).toEqual(picks);
    expect(livePicks(picks, '@Scouting')).toEqual([]);
    expect(livePicks(picks, '@Scout-bot')).toEqual([]);
  });
  it('picks one of two same-named agents by keyboard and sends its id', () => {
    const props = show();
    const field = type('Ask @sco');
    const options = within(screen.getByRole('listbox')).getAllByRole('option');
    expect(options.map(option => option.textContent)).toEqual(['ScoutAlpha', 'ScoutBeta']);
    fireEvent.keyDown(field, { key: 'ArrowDown' });
    expect(field).toHaveAttribute('aria-activedescendant', options[1].id);
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(field).toHaveValue('Ask @Scout ');
    expect(screen.queryByRole('listbox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Review & send' }));
    expect(props.onReview).toHaveBeenCalledExactlyOnceWith('Ask @Scout ', { mentions: ['scout-b'] });
  });
  it('picks by click, wraps with ArrowUp, and does not notify a name that was deleted', () => {
    const props = show();
    const field = type('@');
    expect(screen.getAllByRole('option')).toHaveLength(3);
    fireEvent.keyDown(field, { key: 'ArrowUp' });
    expect(screen.getAllByRole('option')[2]).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(screen.getAllByRole('option')[1]);
    expect(field).toHaveValue('@Scout ');
    type('Never mind');
    fireEvent.click(screen.getByRole('button', { name: 'Review & send' }));
    expect(props.onReview).toHaveBeenCalledWith('Never mind', undefined);
  });
  it('closes the list on Escape before the card', () => {
    const props = show();
    const field = type('@s');
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull(); expect(props.onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });
});

describe('Dispatcher checkbox', () => {
  it('uses the configured name and assigns only when checked', () => {
    const props = show();
    type('Look');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Assign to Navi' }));
    fireEvent.click(screen.getByRole('button', { name: 'Review & send' }));
    expect(props.onReview).toHaveBeenCalledWith('Look', { assignToDispatcher: true });
  });
  it('falls back to the store name, then to Dispatcher, and hides without a Dispatcher', () => {
    const unnamed = [{ ...targets[0], name: '' }];
    const { update } = show({ targets: unnamed, dispatcherName: 'Hub' });
    expect(screen.getByRole('checkbox', { name: 'Assign to Hub' })).toBeInTheDocument();
    update({ targets: unnamed, dispatcherName: undefined });
    expect(screen.getByRole('checkbox', { name: 'Assign to Dispatcher' })).toBeInTheDocument();
    update({ targets: targets.slice(1) });
    expect(screen.queryByRole('checkbox')).toBeNull();
  });
});

describe('thread and review', () => {
  it('shows replies oldest first, marks agents, and renders page and reply text as plain text without a selector', () => {
    show({ pin });
    expect(screen.getByRole('dialog', { name: 'Comment · v3' })).toHaveClass('w-72', 'max-w-[calc(100%-16px)]');
    const items = within(screen.getByRole('list', { name: 'Comment thread' })).getAllByRole('listitem');
    expect(items.map(item => item.querySelector('p')!.textContent)).toEqual(['Root', 'Any news?', '<img src=x> done']);
    expect(items.map(item => !!within(item).queryByText('Agent'))).toEqual([false, false, true]);
    expect(items[1]).toHaveTextContent('You');
    expect(screen.getByText('Revenue <b>chart</b>')).toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain('nth-child');
    expect(document.querySelector('code, img')).toBeNull();
    expect(document.body.innerHTML).not.toMatch(/border-[ls]-\d/);
    expect(screen.getByRole('textbox', { name: 'Reply text' })).toBeInTheDocument();
  });
  it('closes the composer on a full thread', () => {
    show({ pin: { ...pin, replies: Array.from({ length: 64 }, (_, i) => ({ ...pin.replies![0], id: String(i) })) } });
    expect(screen.getByText(/This thread is full/)).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).toBeNull();
  });
  it('names the recipients, needs Confirm, keeps focus off it, and returns to the same draft', () => {
    const props = show();
    type('Fix @Navi');
    fireEvent.click(screen.getByRole('button', { name: 'Review & send' }));
    props.update({ preview: { token: 't', kind: 'comment', payload: 'exact', expiresAt: 1 } });
    expect(screen.getByText('To Navi')).toBeInTheDocument();
    expect(screen.getByText('Message text').closest('details')).not.toHaveAttribute('open');
    expect(document.activeElement).toBe(screen.getByRole('dialog'));
    expect(props.onConfirm).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(props.onBack).toHaveBeenCalledTimes(1); expect(props.onClose).not.toHaveBeenCalled();
    props.update({ preview: null });
    expect(screen.getByRole('textbox')).toHaveValue('Fix @Navi');
  });
  it('includes the picture and conditional omission wording in the exact review', () => {
    show({ preview: {
      token: 't', kind: 'comment', payload: 'Reviewed comment', expiresAt: 1,
      image: 'data:image/png;base64,AAAA', imageOmission: 'Picture omitted.',
    } });
    expect(screen.getByText(/This picture comes from the artifact/)).toHaveTextContent('untrusted content');
    expect(screen.getByRole('img', { name: 'Native cropped preview of comment anchor' })).toBeInTheDocument();
    const details = screen.getByText('Message for recipients who can receive pictures').closest('details');
    expect(details).toHaveTextContent('Reviewed comment');
    expect(details).not.toHaveAttribute('open');
    const omission = screen.getByText(/Recipients who cannot receive the picture will see/);
    expect(omission).toBeVisible();
    expect(omission).toHaveTextContent('Picture omitted.');
    expect(omission.closest('details')).toBeNull();
    expect(details).not.toHaveTextContent('base64');
  });

  it('reviews data changes with the payload open and no composer', () => {
    const props = show({ anchor: undefined, preview: { token: 't', kind: 'send-changes', payload: 'diff', expiresAt: 1 } });
    expect(screen.getByText('diff').closest('details')).toHaveAttribute('open');
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });
});

describe('recipient line', () => {
  it('names an unresolved duplicate instead of dropping it, unless a pick settles it', () => {
    expect(recipientLine('@Navi @Scout', targets, [], false)).toBe('To Navi. Not sent to @Scout: more than one agent has that name.');
    expect(recipientLine('@Scout', targets, [], false)).toMatch(/^To nobody yet\. Not sent to @Scout/);
    expect(recipientLine('@Scout', targets, ['scout-b'], false)).toBe('To Scout (Beta)');
    expect(recipientLine('Look', targets, [], true)).toBe('To Navi');
  });
  it('claims the artifact agent only when that is certain', () => {
    expect(recipientLine('Look', targets, [], false)).toBe('To this artifact’s agent');
    expect(recipientLine('Look', null, [], false)).toBe('To this artifact’s agent');
    expect(recipientLine('Ask @Navi', null, [], false)).not.toContain('this artifact’s agent');
  });
  it('is shown in the review', () => {
    const props = show({ targets: null });
    type('Ask @Navi');
    fireEvent.click(screen.getByRole('button', { name: 'Review & send' }));
    props.update({ targets: null, preview: { token: 't', kind: 'comment', payload: 'exact', expiresAt: 1 } });
    expect(screen.getByText(/recipients aren’t known/)).toBeInTheDocument();
    expect(screen.queryByText(/this artifact’s agent/)).toBeNull();
  });
});

describe('delivery notice', () => {
  const outcome = (status: AgentArtifactDeliveryStatus, name = 'Scout') => ({ agentId: 'durable_1', name, status, reason: '/Users/private/path' });
  it('is empty when everyone got it', () => {
    expect(deliveryNotice(undefined)).toBe('');
    expect(deliveryNotice([outcome('delivered'), outcome('woken_and_delivered')])).toBe('');
  });
  it.each(['waiting', 'refused', 'ambiguous', 'unconfirmed', 'unavailable'] as const)('explains %s without a reason or id', status => {
    expect(deliveryNotice([outcome('delivered', 'Navi'), outcome(status)])).toMatch(/^Comment saved\. .*Scout/);
    expect(deliveryNotice([outcome(status, 'durable_1')])).not.toMatch(/private|durable_1/);
  });
  it('is bounded', () => {
    const text = deliveryNotice(Array.from({ length: 16 }, () => outcome('refused', 'x'.repeat(5000))));
    expect(text.length).toBeLessThan(500); expect(text).toContain('12 more');
  });
});

describe('saved draft', () => {
  const editor = (change: Partial<ArtifactDraftEditor> = {}): ArtifactDraftEditor =>
    ({ key: 'one', body: { text: 'Look @Scout ', picks: [{ agentId: 'scout-b', name: 'Scout', start: 5 }], assignToDispatcher: true },
      status: 'saved', onChange: vi.fn(), onRemove: vi.fn(), ...change });
  const review = () => screen.getByRole('button', { name: 'Review & send' });
  it.each([false, true])('leaves sending to the second step (reply = %s)', reply => {
    const draft = editor({ reply });
    const props = show({ editor: draft });
    expect(screen.getByText('Not sent yet').closest('[aria-live]')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Confirm & Send' })).toBeNull();
    fireEvent.click(review());
    expect(props.onReview).toHaveBeenCalledOnce();
    expect(props.onConfirm).not.toHaveBeenCalled();
    props.update({ preview: { token: 'checked', kind: 'comment', payload: 'Reviewed text', expiresAt: 1 } });
    expect(props.onConfirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm & Send' }));
    expect(props.onConfirm).toHaveBeenCalledOnce();
  });

  it('announces trouble without announcing each save or promising a previous send failed', () => {
    const props = show({ editor: editor({ status: 'saving' }) });
    expect(screen.getByText('Saving draft…').closest('[aria-live]')).toBeNull();
    props.update({ editor: editor({ status: 'failed' }) });
    expect(screen.getByText(/Draft not saved/).closest('[aria-live="polite"]')).not.toBeNull();
    props.update({ editor: editor({ uncertain: true }) });
    expect(screen.getByText(/^Not confirmed/).closest('[aria-live="polite"]')).not.toBeNull();
    expect(screen.queryByText('Not sent yet')).toBeNull();
  });

  it('says whether the last send was confirmed, and offers only what is safe', () => {
    const onRemove = vi.fn();
    const props = show({ editor: editor({ awaiting: true, uncertain: true, onRemove }) });
    expect(screen.getByText(/^Sent or queued\. Waiting for the agent/)).toBeInTheDocument();
    expect(screen.getByRole('textbox')).toHaveAttribute('readonly');
    expect(screen.queryByRole('button', { name: /send/i })).toBeNull();
    expect(screen.queryByRole('button', { name: 'It arrived' })).toBeNull();
    props.update({ editor: editor({ notSent: true, onRemove }) });
    expect(screen.getByText(/^Not sent\./)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'It arrived' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Send again' })).toBeEnabled();
    props.update({ editor: editor({ uncertain: true, onRemove }) });
    fireEvent.click(screen.getByRole('button', { name: 'Send again' }));
    expect(props.onReview).toHaveBeenCalledOnce();
    expect(props.onConfirm).not.toHaveBeenCalled();
    // Three actions wrap instead of overflowing a narrow card.
    expect(screen.getByRole('button', { name: 'It arrived' }).parentElement).toHaveClass('flex-wrap');
    fireEvent.click(screen.getByRole('button', { name: 'It arrived' }));
    expect(onRemove).toHaveBeenCalledOnce();
  });

  it.each([
    { state: 'edited since', change: { edited: true } },
    { state: 'edited, then sent again without success', change: { edited: true, notSent: true } },
    { state: 'being typed', change: { status: 'saving' as const } },
    { state: 'typed, with the save failed', change: { status: 'failed' as const } },
  ])('never offers "It arrived" for text that was not sent: $state', ({ change }) => {
    const props = show({ editor: editor({ uncertain: true, ...change }) });
    expect(screen.queryByRole('button', { name: 'It arrived' })).toBeNull();
    expect(screen.getByText(/^An earlier version may have arrived.*Changes since then weren’t sent\.$/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send again' })).toBeInTheDocument();
    props.update({ editor: editor({ uncertain: true }) });
    expect(screen.getByRole('button', { name: 'It arrived' })).toBeEnabled();
  });

  it('says when some recipients got it, but warns of a repeat first', () => {
    const props = show({ editor: editor({ notSent: true, partly: true }) });
    expect(screen.getByText(/^Not sent to everyone: some recipients got it/)).toBeInTheDocument();
    props.update({ editor: editor({ notSent: true, partly: true, uncertain: true }) });
    expect(screen.getByText(/Sending again could repeat it there/)).toBeInTheDocument();
  });

  it('names who didn’t get it, and never offers "It arrived" as if it covered them', () => {
    const [known] = targets.filter(target => target.agentId === 'scout-b');
    const missed = editor({ uncertain: true, missed: [known.agentId] });
    const props = show({ editor: missed });
    expect(screen.getByText(/^Scout \(Beta\) didn’t get this\. It may have reached the others/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'It arrived' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Send again' })).toBeEnabled();
    props.update({ editor: missed, targets: null });
    expect(screen.getByText(/^One recipient didn’t get this/)).toBeInTheDocument();
    props.update({ editor: editor({ awaiting: true, uncertain: true, missed: ['gone', known.agentId] }), targets });
    expect(screen.getByText('2 recipients didn’t get this. Waiting for the others to confirm. The draft stays.')).toBeInTheDocument();
    props.update({ editor: missed, preview: { token: 't', kind: 'comment', payload: 'exact', expiresAt: 1 } });
    expect(screen.getAllByText(/^Scout \(Beta\) didn’t get this/).length).toBeGreaterThan(0);
  });

  it('says an earlier version may be out there once a partly delivered draft is changed', () => {
    const props = show({ editor: editor({ edited: true }) });
    expect(screen.getByText(/^An earlier version may have arrived/)).toBeInTheDocument();
    expect(screen.queryByText('Not sent yet')).toBeNull();
    expect(screen.queryByRole('button', { name: 'It arrived' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Send again' })).toBeEnabled();
    props.update({ editor: editor({ partly: true }) });
    expect(screen.getByText(/Sending again leaves them out\.$/)).toBeInTheDocument();
    props.update({ editor: editor({ partly: true, edited: true }) });
    expect(screen.getByText(/Others may have an earlier version\.$/)).toBeInTheDocument();
    // Not known to be the same words until they are saved.
    props.update({ editor: editor({ partly: true, status: 'saving' }) });
    expect(screen.getByText(/^An earlier version may have arrived/)).toBeInTheDocument();
  });

  // Given an earlier version may be out there and nothing is waiting or in doubt
  // When the new words are reviewed
  // Then the review warns about the earlier version
  it('warns in the review about an earlier version when nothing is unconfirmed', () => {
    show({ editor: editor({ edited: true }), preview: { token: 't', kind: 'comment', payload: 'exact', expiresAt: 1 } });
    // The composer's own copy is hidden, so this is the review's.
    expect(screen.getAllByText(/^An earlier version may have arrived/, { ignore: '[hidden] *' })).toHaveLength(1);
  });

  // Given a recipient with a very long name missed the send
  // Then the warning shortens the name
  it('shortens a very long recipient name in the warning', () => {
    show({ editor: editor({ uncertain: true, missed: ['long'] }), targets: [{ agentId: 'long', name: 'n'.repeat(200), kind: 'agent', running: true }] });
    expect(screen.getByText(`${'n'.repeat(59)}… didn’t get this. It may have reached the others: check their chats first. Sending again could repeat it there.`)).toBeInTheDocument();
  });

  it.each([{ awaiting: true, uncertain: true }, { uncertain: true }])('says before removal that a sent message is not cancelled: %o', change => {
    const onRemove = vi.fn();
    show({ editor: editor({ ...change, onRemove }) });
    expect(screen.queryByText(/doesn’t cancel the message/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Remove draft' }));
    expect(screen.getByText(/doesn’t cancel the message\. If it’s queued, the agent can still get it\./)).toBeInTheDocument();
    expect(onRemove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm removal' }));
    expect(onRemove).toHaveBeenCalledOnce();
  });

  it('continues where it stopped, reports every change and removes only on request', () => {
    const draft = editor();
    const props = show({ editor: draft });
    expect(screen.getByRole('textbox')).toHaveValue('Look @Scout ');
    expect(screen.getByRole('checkbox', { name: 'Assign to Navi' })).toBeChecked();
    expect(screen.getByText('Not sent yet')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
    type('Look @Scout now');
    expect(draft.onChange).toHaveBeenLastCalledWith({ text: 'Look @Scout now', picks: [{ agentId: 'scout-b', name: 'Scout', start: 5 }], assignToDispatcher: true });
    fireEvent.click(screen.getByRole('checkbox'));
    expect(draft.onChange).toHaveBeenLastCalledWith(expect.objectContaining({ assignToDispatcher: false }));
    type('');
    expect(draft.onChange).toHaveBeenLastCalledWith({ text: '', picks: [], assignToDispatcher: false });
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(props.onClose).toHaveBeenCalledTimes(1); expect(draft.onRemove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Remove draft' }));
    expect(draft.onRemove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Keep draft' }));
    expect(draft.onRemove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Remove draft' }));
    type('A different note');
    expect(screen.queryByRole('button', { name: 'Confirm removal' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Remove draft' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm removal' }));
    expect(draft.onRemove).toHaveBeenCalledTimes(1);
  });
  it('reveals a reopened reply inside the card, without chasing the user as they scroll the thread', () => {
    const props = show({ pin, editor: editor({ loading: true }) });
    const body = screen.getByTestId('artifact-card-body');
    const field = screen.getByRole('textbox', { name: 'Reply text' });
    Object.defineProperty(field, 'offsetTop', { value: 180 });
    props.update({ editor: editor() });
    expect(body.scrollTop).toBe(180);
    body.scrollTop = 32;
    props.update({ editor: editor({ status: 'saving' }) });
    expect(body.scrollTop).toBe(32);
    props.update({ preview: { token: 't', kind: 'comment', payload: 'exact', expiresAt: 1 } });
    props.update({ preview: null, editor: editor() });
    expect(body.scrollTop).toBe(180);
    expect(screen.getByRole('dialog').scrollTop).toBe(0);
  });
  it('keeps Review and Send outside the part that scrolls', () => {
    const props = show({ pin, editor: editor() });
    const body = screen.getByTestId('artifact-card-body'), footer = screen.getByTestId('artifact-card-footer');
    // With no room left the card itself scrolls, so a warning is never cut short, and the actions stay at its edge.
    expect(screen.getByRole('dialog')).toHaveClass('flex', 'flex-col', 'overflow-y-auto');
    expect(body).toHaveClass('min-h-16', 'overflow-y-auto'); expect(footer).toHaveClass('shrink-0');
    expect(screen.getByText('Not sent yet').parentElement!.className).not.toMatch(/max-h|overflow/);
    expect(screen.getByRole('button', { name: 'Review & send' }).closest('.sticky')).toHaveClass('bottom-0', 'bg-ctp-base');
    expect(body).toContainElement(screen.getByRole('list', { name: 'Comment thread' }));
    expect(body).toContainElement(screen.getByRole('textbox'));
    expect(footer).toContainElement(screen.getByRole('button', { name: 'Review & send' }));
    props.update({ pin, editor: editor(), preview: { token: 't', kind: 'comment', payload: 'exact', expiresAt: 1 } });
    expect(footer).toContainElement(screen.getByRole('button', { name: 'Confirm & Send' }));
    expect(screen.queryByRole('button', { name: 'Review & send' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove draft' })).toBeNull();
  });
  it('shows the recipients the host resolved, doubt about an earlier send, and the whole picture on request', () => {
    show({ editor: editor({ uncertain: true }), preview: { token: 't', kind: 'comment', payload: 'exact', expiresAt: 1,
      image: 'data:image/png;base64,AAAA', draftRecipients: ['Scout <b>', 'Navi'] } });
    expect(screen.getByText('To Scout <b>, Navi')).toBeInTheDocument();
    expect(screen.getAllByText(/Sending again could repeat it there/).length).toBeGreaterThan(0);
    const picture = screen.getByRole('img');
    expect(picture).toHaveClass('max-h-24');
    fireEvent.click(screen.getByRole('button', { name: 'Show full picture' }));
    expect(picture).not.toHaveClass('max-h-24');
  });
  it.each([
    ['failed', 'Retry save', 'onRetry'],
    ['failed', 'Choose spot again', 'onPlace'],
    ['conflict', 'Keep my text', 'onKeepMine'],
    ['conflict', 'Use saved text', 'onUseSaved'],
  ] as const)('offers %s: %s', (status, label, action) => {
    const run = vi.fn();
    show({ editor: editor({ status, [action]: run }) });
    const choice = screen.getByRole('button', { name: label });
    expect(screen.getByTestId('artifact-card-footer')).toContainElement(choice);
    // Only the card itself may scroll, and then the choice stays at its edge.
    expect(choice.closest('.overflow-y-auto')).toBe(screen.getByRole('dialog'));
    expect(choice.closest('.sticky')).toHaveClass('bottom-0');
    fireEvent.click(choice);
    expect(run).toHaveBeenCalledTimes(1);
  });
  it.each(['failed', 'conflict', 'gone', 'unclear'] as const)('cannot be reviewed while %s', status => {
    show({ editor: editor({ status }) });
    expect(review()).toBeDisabled();
  });
  it('cannot be typed in while loading, and says why it is blocked', () => {
    show({ editor: editor({ loading: true, blocked: 'This thread is no longer available.' }) });
    expect(screen.getByRole('textbox')).toBeDisabled(); expect(review()).toBeDisabled();
    expect(screen.getByText('This thread is no longer available.')).toBeInTheDocument();
  });
  it('still shows text written for a thread that filled up', () => {
    show({ pin: { ...pin, replies: Array.from({ length: 64 }, (_, i) => ({ ...pin.replies![0], id: String(i) })) }, editor: editor() });
    expect(screen.getByRole('textbox')).toHaveValue('Look @Scout ');
    expect(screen.getByRole('button', { name: 'Review & send' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Remove draft' })).toBeEnabled();
  });
  it('keeps only names still written, within the host limit', () => {
    expect(draftPicks([{ agentId: 'a', name: 'Scout', start: 0 }], '@Scouting')).toEqual([]);
    const text = '@Scout '.repeat(20);
    const many = Array.from({ length: 20 }, (_, i) => ({ agentId: i % 2 ? 'a' : 'b', name: 'Scout', start: i * 7 }));
    expect(draftPicks(many, text).map(pick => pick.agentId)).toEqual(['b', 'a']);
    expect(draftPicks(many.slice(0, 16), text)).toHaveLength(16);
  });
});

describe('pin markers', () => {
  it('places scaled markers and leaves out ones with no meaningful place', () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 600));
    const onOpen = vi.fn();
    render(<ArtifactPinMarkers version={3} frame={{ width: 800, height: 300 }} activeId={null} disabled={false} onOpen={onOpen} pins={[
      pin, { ...pin, id: 'old', version: 1, detached: true }, { ...pin, id: 'below', anchor: { ...anchor, rect: { ...rect, y: 900 } } }, { ...pin, id: 'same', detached: true },
    ]} />);
    expect(screen.getAllByRole('button').map(button => button.textContent)).toEqual(['1', '4']);
    expect(screen.getByRole('button', { name: 'Open comment 1' })).toHaveStyle({ left: '200px', top: '200px' });
    fireEvent.click(screen.getByRole('button', { name: 'Open comment 4' }));
    expect(onOpen).toHaveBeenCalledExactlyOnceWith('same');
  });

  it('names a comment whose send is not settled', () => {
    render(<ArtifactPinMarkers version={3} frame={{ width: 800, height: 300 }} activeId={null} disabled={false} onOpen={vi.fn()} pins={[pin, { ...pin, id: 'sent' }]}
      unsettled={new Map([['sent', 'Waiting for confirmation']])} />);
    expect(screen.getByRole('button', { name: 'Open comment 1' })).toHaveAttribute('title', 'Root');
    expect(screen.getByRole('button', { name: 'Open comment 2: Waiting for confirmation' })).toHaveAttribute('title', 'Waiting for confirmation: Root');
  });
});
