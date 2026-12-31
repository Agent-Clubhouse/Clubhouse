import * as path from 'path';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { Agent } from '../../../../shared/types';
import { foldChatEvents } from '../../../stores/chatStore';
import { useAgentStore } from '../../../stores/agentStore';
import { useProjectStore } from '../../../stores/projectStore';
import { ChatViewBody } from './ChatView';
import { ChatFixture, PROFILES } from './fixtures';
import type { ChatActions } from './useChatSession';
import { clearFileChipCache } from './rich/file-chip-matching';
import { resetRichChatContentFlag } from './rich/rich-flag';

vi.mock('../../../plugins/builtin/canvas/ReadOnlyMonacoEditor', async (original) => ({
  ...await original<typeof import('../../../plugins/builtin/canvas/ReadOnlyMonacoEditor')>(),
  ReadOnlyMonacoEditor: ({ value }: { value: string }) => <pre data-testid="preview-source">{value}</pre>,
}));

const agent: Agent = { id: 'chip-agent', projectId: 'chip-project', name: 'chip-agent', kind: 'durable', status: 'running', color: 'indigo' };
const file = path.join(path.resolve('chip-project'), 'src', 'util.ts');
const actions: ChatActions = {
  send: vi.fn(), interrupt: vi.fn(), respondPermission: vi.fn(), answerQuestion: vi.fn(), setLevel: vi.fn(), removeQueued: vi.fn(),
};

beforeEach(() => {
  resetRichChatContentFlag();
  clearFileChipCache();
  window.clubhouse.app.getExperimentalSettings = vi.fn(async () => ({ richChatContent: true }));
  window.clubhouse.chat.statPaths = vi.fn(async (_agent, paths) => paths.map(p => ({ path: p, exists: true, kind: 'text' as const, name: path.basename(p), size: 20 })));
  window.clubhouse.chat.readFilePreview = vi.fn(async () => ({ kind: 'text', name: path.basename(file), size: 20, text: 'UTIL_MARKER' }));
  window.clubhouse.git.githubRepo = vi.fn(async () => null);
  useAgentStore.setState({ agents: { [agent.id]: agent } });
  useProjectStore.setState({ projects: [{ id: agent.projectId, name: 'project', path: path.dirname(path.dirname(file)) }] });
});

function commandFixture() {
  return new ChatFixture(agent.id).start('claude', 'claude', PROFILES.claude.capabilities)
    .prompt('turn', 'List the files')
    .tool('turn', { toolCallId: 'ls', kind: 'execute', title: 'ls src', status: 'in_progress' }, {
      status: 'completed', content: [{ type: 'terminal', command: 'ls src', output: `${file}\n`, exitCode: 0 }],
    }).end('turn', { stopReason: 'end_turn' });
}

async function openCommandChip(container: HTMLElement) {
  fireEvent.click(screen.getByRole('button', { name: /^Expand command/ }));
  const chip = await waitFor(() => {
    const found = container.querySelector<HTMLElement>('[data-chat-file="text"]');
    expect(found).not.toBeNull();
    return found!;
  });
  chip.focus({ preventScroll: true });
  fireEvent.click(chip);
  await act(async () => { await Promise.resolve(); });
  return chip;
}

it('keeps a command-output preview open without scrolling focus into or back out of it', async () => {
  const f = commandFixture();
  const { container } = render(<ChatViewBody agent={agent} state={foldChatEvents(undefined, agent.id, f.events)} actions={actions} />);
  const focus = HTMLElement.prototype.focus;
  const calls: FocusOptions[] = [];
  vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (this: HTMLElement, options?: FocusOptions) {
    focus.call(this, options);
    if (this.matches('[data-testid="chat-file-preview"], [data-chat-file]')) {
      calls.push(options ?? {});
      // Browsers deliver focus-induced scroll asynchronously, after the popover's listener mounts.
      if (!options?.preventScroll) queueMicrotask(() => fireEvent.scroll(container));
    }
  });
  await openCommandChip(container);
  expect(screen.getByTestId('preview-source')).toHaveTextContent('UTIL_MARKER');
  expect(document.activeElement).toBe(screen.getByTestId('chat-file-preview'));
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(screen.queryByTestId('chat-file-preview')).not.toBeInTheDocument();
  expect(calls.slice(-2)).toEqual([{ preventScroll: true }, { preventScroll: true }]);
});

it('keeps the command preview mounted and focused across question context and draft updates', async () => {
  const f = commandFixture();
  const view = () => <ChatViewBody agent={agent} state={foldChatEvents(undefined, agent.id, f.events)} actions={actions} />;
  const { container, rerender } = render(view());
  await openCommandChip(container);
  const preview = screen.getByTestId('chat-file-preview');
  f.emit('question', { requestId: 'q', questions: [{ id: 'q', prompt: 'Which file?', allowFreeText: true }] });
  rerender(view());
  await screen.findByTestId('chat-question');
  fireEvent.change(screen.getByLabelText('Answer: Which file?'), { target: { value: 'util.ts' } });
  expect(screen.getByTestId('chat-file-preview')).toBe(preview);
  expect(document.activeElement).toBe(preview);
  expect(screen.getByTestId('preview-source')).toHaveTextContent('UTIL_MARKER');
  // A real transcript scroll still dismisses the anchored popover.
  fireEvent.scroll(screen.getByTestId('chat-stream'));
  expect(screen.queryByTestId('chat-file-preview')).not.toBeInTheDocument();
});
