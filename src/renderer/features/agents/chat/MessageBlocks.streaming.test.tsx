/** Streaming Markdown renders block by block (#4512); the finished message renders whole, as it always has. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import { marked } from 'marked';
import { useAgentStore } from '../../../stores/agentStore';
import { useProjectStore } from '../../../stores/projectStore';
import { renderMarkdownSafe } from '../../../utils/safe-markdown';
import { chatFixture, FIXTURE_PROVIDERS, FIXTURE_SCENARIOS } from './fixtures';
import { Markdown } from './MessageBlocks';
import { createBlockSplitter } from './streaming-blocks';
import { resetGithubRefClient } from './rich/github-ref-client';
import { loadRichChatContentFlag, resetRichChatContentFlag } from './rich/rich-flag';
import { RichLinkProvider } from './rich/RichLinks';

async function setRich(on: boolean) {
  resetRichChatContentFlag();
  window.clubhouse.app.getExperimentalSettings = vi.fn(async () => ({ richChatContent: on }));
  await loadRichChatContentFlag();
}

/** Mounts a streaming message. `to` streams more text and lets the throttled render happen; `finish` ends it. */
function stream(first: string, wrap: (ui: React.ReactElement) => React.ReactElement = (ui) => ui) {
  const view = render(wrap(<Markdown text={first} streaming />));
  let text = first;
  return {
    container: view.container,
    to: (next: string) => {
      text = next;
      view.rerender(wrap(<Markdown text={text} streaming />));
      act(() => { vi.advanceTimersByTime(80); });
    },
    finish: () => { view.rerender(wrap(<Markdown text={text} />)); },
    unmount: view.unmount,
  };
}

const blocksIn = (container: HTMLElement) => [...container.querySelectorAll('.chat-markdown-block')];

beforeEach(async () => {
  await setRich(false);
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetRichChatContentFlag();
});

describe('cost', () => {
  it('parses each complete block once, so the work grows with the message and not its square', () => {
    const chunks = Array.from({ length: 200 }, (_, i) => {
      const [open, close] = [['', ''], ['## ', ''], ['```\n', '\n```'], ['- ', '']][i % 4];
      return [`${open}Block ${i} starts with these words `, `and ends with these others.${close}\n\n`];
    }).flat();
    const parse = vi.spyOn(marked, 'parse');
    const lexer = vi.spyOn(marked, 'lexer');
    const message = stream(chunks[0]);
    let text = chunks[0];
    for (const chunk of chunks.slice(1)) message.to(text += chunk);

    const parsed = parse.mock.calls.map(([source]) => source);
    const blocks = createBlockSplitter()(text);
    expect(blocks).toHaveLength(200);
    expect(blocksIn(message.container)).toHaveLength(200);
    expect(blocks.filter((block) => parsed.filter((source) => source === block).length !== 1)).toEqual([]);

    message.finish();
    const size = (sources: string[]) => sources.reduce((sum, source) => sum + source.length, 0);
    expect(size(parse.mock.calls.map(([source]) => source))).toBeLessThan(3 * text.length);
    // Finding the blocks reads only the last few again, plus the one whole read just above.
    expect(size(lexer.mock.calls.map(([source]) => source))).toBeLessThan(7 * text.length);
  });
});

describe('DOM kept while streaming', () => {
  it('keeps complete blocks, and a selection in one, as later blocks arrive', () => {
    const message = stream('# Title\n\nFirst para');
    message.to('# Title\n\nFirst paragraph.\n\nSecond');
    const [title, first, second] = blocksIn(message.container);
    const kept = [title.firstChild, first.firstChild];
    const words = first.querySelector('p')!.firstChild!;
    const selection = window.getSelection()!;
    selection.setBaseAndExtent(words, 0, words, 5);

    message.to('# Title\n\nFirst paragraph.\n\nSecond paragraph.');
    message.to('# Title\n\nFirst paragraph.\n\nSecond paragraph.\n\n- a list');
    const now = blocksIn(message.container);
    expect(now.map((el) => el.textContent?.trim())).toEqual(['Title', 'First paragraph.', 'Second paragraph.', 'a list']);
    expect(now[0]).toBe(title);
    expect(now[1]).toBe(first);
    expect(now[2]).toBe(second);
    expect(now[0].firstChild).toBe(kept[0]);
    expect(now[1].firstChild).toBe(kept[1]);
    expect(selection.anchorNode).toBe(words);
    expect(selection.toString()).toBe('First');
  });

  it('keeps a complete block’s links, made once the repo is known', async () => {
    await setRich(true);
    resetGithubRefClient();
    window.clubhouse.git.githubRepo = vi.fn(async () => 'me/proj');
    useAgentStore.setState({ agents: { a1: { id: 'a1', projectId: 'p1', name: 'a', kind: 'durable', status: 'running', color: 'indigo' } as never } });
    useProjectStore.setState({ projects: [{ id: 'p1', name: 'proj', path: '/repo' } as never] });
    const message = stream('Fixes #5.\n\nNext', (ui) => <RichLinkProvider agentId="a1">{ui}</RichLinkProvider>);
    await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
    const token = message.container.querySelector('a[data-gh-token]');
    expect(token?.getAttribute('href')).toBe('https://github.com/me/proj/issues/5');
    message.to('Fixes #5.\n\nNext one, #6.\n\nLast');
    const tokens = [...message.container.querySelectorAll('a[data-gh-token]')];
    expect(tokens.map((a) => a.textContent)).toEqual(['#5', '#6']);
    expect(tokens[0]).toBe(token);
  });
});

describe('sanitizing while streaming', () => {
  it.each([false, true])('strips scripts and handlers from complete and open blocks (rich content %s)', async (rich) => {
    await setRich(rich);
    const attacks = ['<script>alert(1)</script>', '<img src=x onerror=alert(1)>', 'text <img src=x onerror=alert(1)> [link](javascript:alert(1))'];
    const expectClean = (container: HTMLElement) => {
      expect(container.querySelector('script, [onerror]')).toBeNull();
      expect(container.innerHTML).not.toContain('alert(1)');
    };
    for (const attack of attacks) {
      const message = stream('Before');
      message.to(`Before\n\n${attack}`);
      expectClean(message.container);
      message.to(`Before\n\n${attack}\n\nafter\n\nand\n\nmore`);
      expect(message.container.textContent).toContain('more');
      expectClean(message.container);
      message.finish();
      expectClean(message.container);
      message.unmount();
    }
  });
});

describe('the finished message', () => {
  const fixtureTexts = FIXTURE_PROVIDERS.flatMap((provider) => FIXTURE_SCENARIOS.flatMap((scenario) => chatFixture(provider, scenario).flatMap((event) => (
    event.type === 'agent_message' ? [event.data.text] : event.type === 'plan_document' ? [event.data.markdown] : []))));
  const texts = [...new Set([
    ...fixtureTexts,
    'See [the docs][d] and ![shot](./a.png).\n\nMore text.\n\n[d]: https://example.com/docs',
    '<div>\n\n**inside**\n\n</div>\n\n1. a\n\n2. b\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\n```js\nconst a = 1;\n\nconst b = 2;\n```',
  ])];

  it.each([false, true])('has the HTML it has when it never streamed (rich content %s)', async (rich) => {
    await setRich(rich);
    expect(fixtureTexts.length).toBeGreaterThan(0);
    for (const text of texts) {
      const direct = render(<Markdown text={text} />);
      const expected = direct.container.innerHTML;
      direct.unmount();
      if (!rich) {
        // Exactly what the page set before blocks: the whole text through one render.
        const before = document.createElement('div');
        before.innerHTML = `<div class="chat-markdown ">${renderMarkdownSafe(text)}</div>`;
        expect(expected).toBe(before.innerHTML);
      }
      const quarter = Math.ceil(text.length / 4);
      const message = stream(text.slice(0, quarter));
      for (const part of [2, 3, 4]) message.to(text.slice(0, quarter * part));
      expect(blocksIn(message.container).length).toBeGreaterThan(0);
      message.finish();
      expect(message.container.innerHTML).toBe(expected);
      message.unmount();
    }
  });

  it('resolves a link defined in a later block once it finishes', () => {
    const message = stream('See [the docs][d].\n\nMore');
    message.to('See [the docs][d].\n\nMore text.\n\n[d]: https://example.com/docs');
    expect(message.container.querySelector('a')).toBeNull();
    message.finish();
    expect(message.container.querySelector('a')?.getAttribute('href')).toBe('https://example.com/docs');
  });

  it('shows text that arrives with the end of the stream', () => {
    const view = render(<Markdown text="One" streaming />);
    view.rerender(<Markdown text={'One\n\nTwo'} />);
    expect(view.container.innerHTML).toBe('<div class="chat-markdown "><p>One</p>\n<p>Two</p>\n</div>');
  });
});

describe('labels and callouts', () => {
  const text = '**Changed**\n\n- **Packed Smart:** done in #5\n- plain **bold**\n\n**Needs you:** approve it.\n\nThis **Needs you:** is not one.';
  const tagged = (container: HTMLElement) => ['.chat-section-label', '.chat-lead-in', '.chat-needs-you']
    .map((selector) => [...container.querySelectorAll(selector)].map((el) => el.textContent));
  const expected = [['Changed'], ['Changed', 'Packed Smart:', 'Needs you:'], ['Needs you: approve it.']];

  it('are tagged while streaming, as each block completes, and in the finished message', async () => {
    await setRich(true);
    const message = stream('**Changed**\n\n- **Packed Sm');
    expect(tagged(message.container)).toEqual([['Changed'], ['Changed'], []]);
    message.to(text);
    expect(blocksIn(message.container).length).toBeGreaterThan(1);
    expect(tagged(message.container)).toEqual(expected);
    message.finish();
    expect(blocksIn(message.container)).toEqual([]);
    expect(tagged(message.container)).toEqual(expected);
  });

  it.each([true, false])('stay when the repo resolves and the links are made again (streaming %s)', async (streaming) => {
    await setRich(true);
    resetGithubRefClient();
    window.clubhouse.git.githubRepo = vi.fn(async () => 'me/proj');
    useAgentStore.setState({ agents: { a1: { id: 'a1', projectId: 'p1', name: 'a', kind: 'durable', status: 'running', color: 'indigo' } as never } });
    useProjectStore.setState({ projects: [{ id: 'p1', name: 'proj', path: '/repo' } as never] });
    const { container } = render(<RichLinkProvider agentId="a1"><Markdown text={text} streaming={streaming} /></RichLinkProvider>);
    await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
    expect(container.querySelector('a[data-gh-token]')?.getAttribute('href')).toBe('https://github.com/me/proj/issues/5');
    expect(tagged(container)).toEqual(expected);
  });

  it.each([true, false])('are left alone with rich content off (streaming %s)', (streaming) => {
    const { container } = render(<Markdown text={text} streaming={streaming} />);
    expect(container.querySelectorAll('strong')).toHaveLength(5);
    expect(tagged(container)).toEqual([[], [], []]);
  });
});
