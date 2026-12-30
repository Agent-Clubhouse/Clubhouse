import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { RoutedMessagePart } from '../../../../shared/chat';
import type { Agent } from '../../../../shared/types';
import { useAgentStore } from '../../../stores/agentStore';
import { useDispatcherStore } from '../../dispatcher/dispatcherStore';
import { reduceChatEvent, type AgentMessageItem, type NoticeItem, type TurnEndItem, type UserMessageItem } from '../../../stores/chatStore';
import { AgentMessage, NoticeRow, TurnFooter } from './MessageBlocks';
import { isLongMessage, LONG_MESSAGE_CHARS, UserMessage } from './UserMessageBlock';
import { createTranscriptExpansionStore, TranscriptExpansionProvider } from './transcript-expansion';
import { useActionsNav } from '../../actions/useActions';
import { DISPATCHER_OFF } from '../../../../shared/dispatcher-types';

function item(over: Partial<UserMessageItem>): UserMessageItem {
  const text = over.text ?? '';
  return {
    id: 'user:s:m1', sessionId: 's', seq: 1, ts: 1, kind: 'user_message', messageId: 'm1',
    content: [{ type: 'text', text }], text, source: 'user', delivery: 'prompt', ...over,
  };
}

const agent = (over: Partial<Agent>): Agent => ({
  id: 'durable_1', projectId: 'p', name: 'typecheck-leak', kind: 'durable', status: 'running', color: 'emerald', ...over,
}) as Agent;

const long = 'x'.repeat(LONG_MESSAGE_CHARS + 1);
const routed = (text: string, id = 'durable_1', name = 'typecheck-leak'): RoutedMessagePart[] => [{ sender: { agentId: id, name }, text }];

beforeEach(() => {
  useAgentStore.setState({ agents: {}, agentIcons: {} });
  useDispatcherStore.setState({ state: null, project: null });
});

describe('UserMessage', () => {
  it('renders only the lightweight prompt subset, including nested lists', () => {
    render(<UserMessage item={item({ text: '**bold** and *italic*\n- bullet\n  * child\n3. step' })} />);
    const body = screen.getByTestId('chat-you-body');
    expect(body.querySelector('strong')).toHaveTextContent('bold');
    expect(body.querySelector('em')).toHaveTextContent('italic');
    expect(body.querySelectorAll('ul')).toHaveLength(2);
    expect(body.querySelector('ul ul')).toHaveTextContent('child');
    expect(body.querySelector('ol')).toHaveAttribute('start', '3');
  });

  it('keeps blank paragraphs and list boundaries in the sent bubble (#3619)', () => {
    render(<UserMessage item={item({ text: 'first\n\nsecond\n- a\n- b\nlast' })} />);
    const body = screen.getByTestId('chat-you-body');
    expect([...body.children].map((el) => `${el.tagName}:${el.textContent}`)).toEqual(['DIV:first', 'DIV:', 'DIV:second', 'UL:ab', 'DIV:last']);
    expect(body.children[1].querySelector('br')).not.toBeNull();
  });

  it('keeps other Markdown and HTML literal and escaped', () => {
    const text = '# heading\n```js\n**literal code**\n```\npath_with_underscores/file.ts\n<tag>hi</tag>\n[link](https://example.com)\n    **indented block**';
    render(<UserMessage item={item({ text })} />);
    const body = screen.getByTestId('chat-you-body');
    expect(body.textContent).toBe(text);
    expect(body.querySelector('h1, pre, code, a, tag, strong')).toBeNull();
  });

  it('labels the user\'s message You, on the right, with the text as typed', () => {
    render(<UserMessage item={item({ text: '[FROM:x] mine' })} />);
    const row = screen.getByTestId('chat-user-message');
    expect(row.dataset.from).toBe('you');
    expect(row.className).toContain('ml-auto');
    expect(screen.getByTestId('chat-you-label').textContent).toBe('You');
    expect(row.textContent).toContain('[FROM:x] mine');
  });

  it('fills the user\'s own bubble, and gives a routed one only a neutral hairline', () => {
    const { unmount } = render(<UserMessage item={item({ text: 'mine' })} />);
    expect(screen.getByTestId('chat-you-body').className).toContain('bg-surface-0');
    expect(screen.getByTestId('chat-you-body')).toHaveClass('chat-prompt', 'text-ctp-text');
    unmount();
    render(<UserMessage item={item({ text: 'x', source: 'mcp', routed: routed('Short') })} />);
    const body = screen.getByTestId('chat-sent-body');
    expect(body.className).toContain('border-surface-1');
    expect(body.className).not.toMatch(/\bbg-/);
    expect(body.getAttribute('style')).toBeNull();
  });

  it('keeps the source and steer labels readable', () => {
    render(<UserMessage item={item({ text: 'hi', source: 'annex', delivery: 'steer' })} />);
    expect(screen.getByTestId('chat-you-label').textContent).toBe('You · From another device · Steered into the running turn');
  });

  it('labels a shoulder tap the user sent as an urgent message', () => {
    const text = 'Group Project notification — shoulder tap from "user" in "Proj"\nLook here\n\n---\nRESPONSE INSTRUCTIONS:\nTask ID: tap_1';
    render(<UserMessage item={item({ text, source: 'shoulder_tap' })} />);
    expect(screen.getByTestId('chat-you-label').textContent).toBe('You · Urgent message');
  });

  it('says plainly when a queued message was not delivered, and nothing while it is sending', () => {
    const { rerender } = render(<UserMessage item={item({ text: 'hi', delivery: 'queued', sendState: 'not_delivered' })} />);
    expect(screen.getByTestId('chat-you-label').textContent).toBe('You · Not delivered');
    expect(screen.getByTestId('chat-user-message').dataset.sendState).toBe('not_delivered');
    rerender(<UserMessage item={item({ text: 'hi', delivery: 'queued', sendState: 'sending' })} />);
    expect(screen.getByTestId('chat-you-label').textContent).toBe('You');
  });

  it('says plainly when delivery is unknown (#5187)', () => {
    render(<UserMessage item={item({ text: 'hi', delivery: 'queued', sendState: 'delivery_unknown' })} />);
    expect(screen.getByTestId('chat-you-label').textContent).toBe('You · Delivery unknown');
    expect(screen.getByTestId('chat-user-message').dataset.sendState).toBe('delivery_unknown');
    expect(screen.getByTestId('chat-user-message').dataset.sendDurable).toBeUndefined();
  });

  it('never presents an unsaved unknown as saved (#5187)', () => {
    render(<UserMessage item={item({ text: 'hi', delivery: 'queued', sendState: 'delivery_unknown', sendDurable: false })} />);
    expect(screen.getByTestId('chat-you-label').textContent).toBe('You · Delivery unknown (record not saved)');
    expect(screen.getByTestId('chat-user-message').dataset.sendDurable).toBe('false');
  });

  it('shows another agent on the left with name and avatar and no routing text', () => {
    useAgentStore.setState({ agents: { durable_1: agent({}) } });
    render(<UserMessage item={item({ text: '[TASK:t] [FROM:typecheck-leak@p] Short one', source: 'mcp', routed: routed('Short one') })} />);
    const row = screen.getByTestId('chat-user-message');
    expect(row.dataset.from).toBe('others');
    expect(row.className).toContain('mr-auto');
    expect(screen.getByTestId('chat-sent-name').textContent).toBe('typecheck-leak');
    expect(screen.getByTestId('chat-sent-avatar').textContent).toBe('TL');
    expect(screen.getByTestId('chat-sent-body').textContent).toContain('Short one');
    expect(row.textContent).not.toContain('[FROM');
    expect(row.textContent).not.toContain('[TASK');
  });

  it('colors only the avatar', () => {
    useAgentStore.setState({ agents: { durable_1: agent({}) } });
    const { container } = render(<UserMessage item={item({ text: 'x', source: 'mcp', routed: routed('Short') })} />);
    const colored = [...container.querySelectorAll<HTMLElement>('[style]')];
    expect(colored).toHaveLength(1);
    expect(screen.getByTestId('chat-sent-avatar').contains(colored[0])).toBe(true);
  });

  it('uses the sender\'s picture', () => {
    useAgentStore.setState({ agents: { durable_1: agent({ icon: 'a.png' }) }, agentIcons: { durable_1: 'data:image/png;base64,AAAA' } });
    render(<UserMessage item={item({ text: 'x', source: 'mcp', routed: routed('Short') })} />);
    expect(screen.getByTestId('chat-sent-avatar').querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,AAAA');
  });

  it.each(['Dispatcher', 'Sage'])('keeps controller sender metadata unified under chat name %s and its avatar', (name) => {
    useDispatcherStore.setState({ state: { ...DISPATCHER_OFF, agentId: 'dispatcher_work', chatAgentId: 'dispatcher_chat' } });
    useAgentStore.setState({
      agents: {
        dispatcher_chat: agent({ id: 'dispatcher_chat', name, icon: 'd.png' }),
        // In the debug view (#3188) the controller is loaded too, with no picture of its own.
        dispatcher_work: agent({ id: 'dispatcher_work', name: 'Navi' }),
      },
      agentIcons: { dispatcher_chat: 'data:image/png;base64,DDDD' },
    });
    for (const [id, senderName] of [['dispatcher_work', 'Navi'], ['dispatcher_work', 'Dispatcher controller'], ['dispatcher_chat', name]]) {
      const { unmount } = render(<UserMessage item={item({ text: 'x', source: 'mcp', routed: routed('Short', id, senderName) })} />);
      expect(screen.getByTestId('chat-sent-name').textContent).toBe(name);
      expect(screen.getByTestId('chat-sent-avatar').querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,DDDD');
      expect(screen.getByTestId('chat-sent-avatar').textContent).not.toBe('N');
      unmount();
    }
  });

  it('shows the current name after a rename', () => {
    useAgentStore.setState({ agents: { durable_1: agent({ name: 'renamed' }) } });
    render(<UserMessage item={item({ text: 'x', source: 'mcp', routed: routed('Short') })} />);
    expect(screen.getByTestId('chat-sent-name').textContent).toBe('renamed');
  });

  it('still names an agent that no longer exists', () => {
    render(<UserMessage item={item({ text: 'x', source: 'mcp', routed: routed('Short') })} />);
    expect(screen.getByTestId('chat-sent-name').textContent).toBe('typecheck-leak');
    expect(screen.getByTestId('chat-sent-avatar').textContent).toBe('TL');
    expect(screen.getByTestId('chat-sent-avatar').querySelector<HTMLElement>('[style]')?.style.backgroundColor).toBe('rgb(99, 102, 241)');
  });

  it('doesn\'t fall back from an unknown id to an agent of the same name', () => {
    useAgentStore.setState({ agents: { other: agent({ id: 'other', color: 'rose' }) } });
    render(<UserMessage item={item({ text: 'x', source: 'mcp', routed: routed('Short') })} />);
    expect(screen.getByTestId('chat-sent-avatar').querySelector<HTMLElement>('[style]')?.style.backgroundColor).toBe('rgb(99, 102, 241)');
  });

  it('falls back to parsing an old message, finding the agent by its only name', () => {
    useAgentStore.setState({ agents: { durable_1: agent({ color: 'rose' }) } });
    render(<UserMessage item={item({ text: '[TASK:t] [FROM:typecheck-leak@p] Old one', source: 'mcp' })} />);
    expect(screen.getByTestId('chat-sent-body').textContent).toContain('Old one');
    expect(screen.getByTestId('chat-sent-avatar').querySelector<HTMLElement>('[style]')?.style.backgroundColor).toBe('rgb(244, 63, 94)');
  });

  it('doesn\'t guess between two agents of the same name', () => {
    useAgentStore.setState({ agents: { a: agent({ id: 'a', color: 'rose' }), b: agent({ id: 'b', color: 'rose' }) } });
    render(<UserMessage item={item({ text: '[FROM:typecheck-leak] Old', source: 'mcp' })} />);
    expect(screen.getByTestId('chat-sent-avatar').querySelector<HTMLElement>('[style]')?.style.backgroundColor).not.toBe('rgb(244, 63, 94)');
  });

  it('shows Clubhouse notices with no avatar', () => {
    render(<UserMessage item={item({ text: '[Clubhouse] Ready', source: 'mcp', routed: [{ fromClubhouse: true, text: 'Ready' }] })} />);
    expect(screen.getByTestId('chat-sent-name').textContent).toBe('Clubhouse');
    expect(screen.queryByTestId('chat-sent-avatar')).toBeNull();
    expect(screen.getByTestId('chat-sent-body').textContent).toBe('Ready');
  });

  it('labels a sender\'s steer and task beside the name', () => {
    render(<UserMessage item={item({ text: 'x', source: 'mission', delivery: 'steer', routed: routed('Short') })} />);
    expect(screen.getByTestId('chat-sent-part').textContent).toContain('· Task · Steered into the running turn');
  });

  it('shows each sender of a burst, in one row', () => {
    render(<UserMessage item={item({ text: 'x', source: 'mcp', routed: [...routed('one', 'a', 'first'), ...routed('two', 'b', 'second')] })} />);
    expect(screen.getAllByTestId('chat-user-message')).toHaveLength(1);
    expect(screen.getAllByTestId('chat-sent-name').map((n) => n.textContent)).toEqual(['first', 'second']);
  });

  it('shows a short message in full, with nothing to toggle', () => {
    render(<UserMessage item={item({ text: 'x', source: 'mcp', routed: routed('Short') })} />);
    expect(screen.queryByTestId('chat-sent-toggle')).toBeNull();
    expect(screen.getByTestId('chat-sent-body')).toBeTruthy();
  });

  it('folds a long message to a preview under its sender, and Show more and Show less toggle it', () => {
    render(<UserMessage item={item({ text: 'x', source: 'mcp', routed: routed(long) })} />);
    const toggle = screen.getByTestId('chat-sent-toggle');
    expect(screen.getByTestId('chat-sent-name').textContent).toBe('typecheck-leak');
    expect(screen.getByTestId('chat-sent-preview').textContent).toContain('xxx');
    expect(toggle.textContent).toBe('Show more');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.getAttribute('aria-label')).toBe('Show more of the message from typecheck-leak');
    expect(screen.queryByTestId('chat-sent-body')).toBeNull();
    fireEvent.click(toggle);
    expect(toggle.textContent).toBe('Show less');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('chat-sent-body').textContent).toContain(long);
    expect(screen.queryByTestId('chat-sent-preview')).toBeNull();
    fireEvent.click(toggle);
    expect(screen.queryByTestId('chat-sent-body')).toBeNull();
    expect(screen.getByTestId('chat-sent-name').textContent).toBe('typecheck-leak');
  });

  it('keeps the sender and avatar showing while a long message is folded', () => {
    render(<UserMessage item={item({ text: 'x', source: 'mcp', routed: routed('first line\nsecond line') })} />);
    expect(screen.getByTestId('chat-sent-name').textContent).toBe('typecheck-leak');
    expect(screen.getByTestId('chat-sent-avatar')).toBeTruthy();
    expect(screen.getByTestId('chat-sent-preview').textContent).toBe('first line\nsecond line');
  });

  it('copies the original source from an expanded routed message', async () => {
    const user = userEvent.setup();
    const copy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    const text = '**bold**\n- first\n  * nested';
    render(<UserMessage item={item({ text: 'x', source: 'mcp', routed: routed(text) })} />);
    await user.click(screen.getByTestId('chat-sent-toggle'));
    await user.click(screen.getByRole('button', { name: 'Copy message from typecheck-leak' }));
    expect(copy).toHaveBeenCalledWith(text);
    await user.click(screen.getByTestId('chat-sent-toggle'));
    expect(screen.queryByTestId('chat-sent-body')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Copy message from typecheck-leak' })).toBeNull();
  });

  it('keeps your own long formatted message fully expanded', () => {
    render(<UserMessage item={item({ text: '**bold**\n- ' + long })} />);
    expect(screen.queryByTestId('chat-sent-toggle')).toBeNull();
    expect(screen.getByTestId('chat-you-body')).toHaveTextContent(long);
  });

  it('expands from the keyboard', async () => {
    const user = userEvent.setup();
    render(<UserMessage item={item({ text: 'x', source: 'mcp', routed: routed(long) })} />);
    await user.tab();
    expect(document.activeElement).toBe(screen.getByTestId('chat-sent-toggle'));
    await user.keyboard('{Enter}');
    expect(screen.getByTestId('chat-sent-body')).toBeTruthy();
    await user.keyboard(' ');
    expect(screen.queryByTestId('chat-sent-body')).toBeNull();
  });

  it('keeps a message open when the stream unmounts and remounts it', () => {
    const store = createTranscriptExpansionStore();
    const row = () => (
      <TranscriptExpansionProvider store={store}>
        <UserMessage item={item({ text: 'x', source: 'mcp', routed: routed(long) })} expansionKey="k" />
      </TranscriptExpansionProvider>
    );
    const first = render(row());
    fireEvent.click(screen.getByTestId('chat-sent-toggle'));
    first.unmount();
    render(row());
    expect(screen.getByTestId('chat-sent-body')).toBeTruthy();
  });

  it('renders a restored transcript the same, from its stored event', () => {
    const state = reduceChatEvent(undefined, {
      v: 2, agentId: 'a', sessionId: 's', seq: 1, ts: 1, type: 'user_message',
      data: { messageId: 'm', content: [{ type: 'text', text: '[FROM:gone@p] Hi' }], source: 'mcp', delivery: 'prompt', routed: routed('Hi', 'durable_9', 'gone') },
    });
    render(<UserMessage item={state.items[0] as UserMessageItem} />);
    expect(screen.getByTestId('chat-sent-name').textContent).toBe('gone');
    expect(screen.getByTestId('chat-sent-body').textContent).toContain('Hi');
  });
});

describe('isLongMessage', () => {
  it('goes by length or by lines, past the limit only', () => {
    expect(isLongMessage('x'.repeat(LONG_MESSAGE_CHARS))).toBe(false);
    expect(isLongMessage('x'.repeat(LONG_MESSAGE_CHARS + 1))).toBe(true);
    expect(isLongMessage('one line\n')).toBe(false);
    expect(isLongMessage('two\nlines')).toBe(true);
  });
});

it('shows a refusal as a failed turn that names no cause (#3797)', () => {
  const end: TurnEndItem = { id: 'end:s:2', sessionId: 's', seq: 2, ts: 2, kind: 'turn_end', stopReason: 'refusal' };
  render(<TurnFooter item={end} turnNumber={1} capabilities={null} />);
  const label = screen.getByText('Refused by the provider');
  expect(label.className).toContain('text-ctp-error');
});

const TURN_LABELS = {
  end_turn: undefined,
  cancelled: ['Stopped', 'turn-stop text-ctp-subtext0'],
  max_tokens: ['Stopped at the output limit', 'turn-stop text-ctp-subtext0'],
  max_turns: ['Stopped at the turn limit', 'turn-stop text-ctp-subtext0'],
  refusal: ['Refused by the provider', 'turn-error text-ctp-error'],
  timeout: ['Timed out', 'turn-error text-ctp-error'],
  error: ['Turn failed', 'turn-error text-ctp-error'],
} satisfies Record<TurnEndItem['stopReason'], [string, string] | undefined>;

// .turn-stop and .turn-error let a paired side strengthen the label (index.css).
it.each(Object.keys(TURN_LABELS) as TurnEndItem['stopReason'][])('styles the footer of a %s turn', (stopReason) => {
  const end: TurnEndItem = { id: 'end:s:2', sessionId: 's', seq: 2, ts: 2, kind: 'turn_end', stopReason };
  render(<TurnFooter item={end} turnNumber={1} capabilities={null} />);
  const footer = screen.getByTestId('chat-turn-footer');
  expect(footer).toHaveClass('text-ctp-muted-text', 'turn-footer');
  const label = TURN_LABELS[stopReason];
  if (!label) {
    expect(footer.textContent).toBe('Turn 1');
    expect(footer.querySelector('.turn-stop, .turn-error')).toBeNull();
    return;
  }
  expect(screen.getByText(label[0])).toHaveAttribute('class', label[1]);
});

it('shows an empty response as a quiet notice rather than a failed turn (#3284)', () => {
  const notice: NoticeItem = { id: 'notice:s:1', sessionId: 's', seq: 1, ts: 1, kind: 'notice', level: 'info', code: 'empty_response', message: 'No response' };
  const end: TurnEndItem = { id: 'end:s:2', sessionId: 's', seq: 2, ts: 2, kind: 'turn_end', stopReason: 'end_turn' };
  render(<><NoticeRow item={notice} /><TurnFooter item={end} turnNumber={1} capabilities={null} /></>);
  expect(screen.getByTestId('chat-notice').textContent).toBe('No response');
  expect(screen.getByText('No response')).toHaveClass('text-ctp-secondary-text');
  // .turn-footer lets a paired side strengthen this text (index.css).
  expect(screen.getByTestId('chat-turn-footer')).toHaveClass('text-ctp-muted-text', 'turn-footer');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByText('Turn failed')).toBeNull();
});

it('marks voice talk in the chat with a mic, not the alert icon', () => {
  const note = (code: string, id: string): NoticeItem => ({ id, sessionId: 's', seq: 1, ts: 1, kind: 'notice', level: 'info', code, message: id });
  render(<>{['voice_reply', 'voice_heard', 'empty_response'].map((code) => <NoticeRow key={code} item={note(code, code)} />)}</>);
  const icon = (code: string) => screen.getByText(code).parentElement!.querySelector('svg')!.innerHTML;
  expect(icon('voice_reply')).toBe(icon('voice_heard'));
  expect(icon('voice_reply')).not.toBe(icon('empty_response'));
  expect(icon('voice_reply')).toContain('rect');
});

it('restores an Action summary and uses Settings navigation and the user turn-off path', async () => {
  let enabled = true;
  window.clubhouse.actions.list = vi.fn(async () => [{ id: 'a1', enabled } as import('../../../../shared/actions').ActionView]);
  window.clubhouse.actions.setEnabled = vi.fn(async () => { enabled = false; return { id: 'a1', enabled } as import('../../../../shared/actions').ActionView; });
  const state = reduceChatEvent(undefined, {
    v: 2, agentId: 'conversation', sessionId: 's', seq: 1, ts: 1, type: 'notice',
    data: {
      level: 'info', code: 'action_changed', message: 'raw fallback',
      actionSummary: { id: 'a1', name: 'Morning', trigger: 'Every day at 9:00 AM', steps: 'Notify you', enabled: true },
    },
  });
  render(<NoticeRow item={state.items[0] as NoticeItem} />);
  expect(screen.getByTestId('chat-action-summary').textContent).toContain('Morning');
  expect(screen.getByText('Every day at 9:00 AM')).toBeTruthy();
  expect(screen.getByText('Notify you')).toBeTruthy();
  expect(screen.queryByText('raw fallback')).toBeNull();
  await waitFor(() => expect(screen.getByRole('button', { name: 'Open' })).not.toBeDisabled());
  fireEvent.click(screen.getByRole('button', { name: 'Open' }));
  expect(useActionsNav.getState().pending).toEqual({ cardId: 'a1' });
  fireEvent.click(screen.getByRole('button', { name: 'Turn off' }));
  await waitFor(() => expect(window.clubhouse.actions.setEnabled).toHaveBeenCalledWith('a1', false));
  await waitFor(() => expect(screen.getByText('Off')).toBeTruthy());
});

it('shows a turn-off error without claiming the Action is off', async () => {
  window.clubhouse.actions.list = vi.fn(async () => [{ id: 'a1', enabled: true } as import('../../../../shared/actions').ActionView]);
  window.clubhouse.actions.setEnabled = vi.fn(async () => { throw new Error('Could not save'); });
  const notice: NoticeItem = {
    id: 'n', sessionId: 's', seq: 1, ts: 1, kind: 'notice', level: 'info', code: 'action_changed', message: '',
    actionSummary: { id: 'a1', name: 'Morning', trigger: 'Every day', steps: 'Notify you', enabled: true },
  };
  render(<NoticeRow item={notice} />);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Turn off' })).not.toBeDisabled());
  fireEvent.click(screen.getByRole('button', { name: 'Turn off' }));
  expect((await screen.findByRole('alert')).textContent).toContain('Could not save');
  expect(screen.getByText('On')).toBeTruthy();
});

describe('AgentMessage', () => {
  const message: AgentMessageItem = { id: 'msg:s:1', sessionId: 's', seq: 1, ts: 1, kind: 'agent_message', messageId: '1', text: 'Reply', streaming: false };

  it.each([true, false])('keeps body ink and the chat selectors on real Markdown (streaming=%s)', streaming => {
    const text = '## Review plan\n\nSee **key changes**.\n\n1. Read it.\n\n- [**Notes**](https://example.com)';
    render(<AgentMessage item={{ ...message, streaming, text }} />);
    const reply = screen.getByTestId('chat-agent-message');
    expect(reply).toHaveClass('text-ctp-text');
    const body = reply.querySelector('.chat-markdown')!;
    expect(body.querySelector('h2')).toHaveTextContent('Review plan');
    expect(body.querySelector('p strong')).toHaveTextContent('key changes');
    expect(body.querySelector('ol li')).toHaveTextContent('Read it.');
    expect(body.querySelector('ul li a strong')).toHaveTextContent('Notes');
  });

  it('shows a name only when given one', () => {
    const { rerender } = render(<AgentMessage item={message} name="rover" />);
    expect(screen.getByTestId('chat-agent-name').textContent).toBe('rover');
    rerender(<AgentMessage item={message} />);
    expect(screen.queryByTestId('chat-agent-name')).toBeNull();
  });

  it('hides a leading reply marker but not a command\'s own output', () => {
    const marked = { ...message, text: 'TASK_RESULT:t_1: Done' };
    const { rerender } = render(<AgentMessage item={marked} />);
    expect(screen.getByTestId('chat-agent-message').textContent).not.toContain('TASK_RESULT');
    rerender(<AgentMessage item={marked} preformatted />);
    expect(screen.getByTestId('chat-command-output').textContent).toBe('TASK_RESULT:t_1: Done');
  });
});


it.each(['src/*foo*/x', 'file_*name*', 'http://x/*a*/b', '/path/**glob**/name'])('keeps own-message paths and globs literal: %s', (text) => {
  render(<UserMessage item={item({ text })} />);
  const body = screen.getByTestId('chat-you-body');
  expect(body.textContent).toBe(text);
  expect(body.querySelector('em, strong')).toBeNull();
});
