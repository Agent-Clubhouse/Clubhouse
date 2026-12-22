import { describe, expect, it } from 'vitest';
import { renderMarkdownSafe } from '../../../utils/safe-markdown';
import { LEAD_IN_CLASS, NEEDS_YOU_CLASS, SECTION_LABEL_CLASS, tagLeadIns } from './lead-ins';

function tag(markdown: string) {
  const root = document.createElement('div');
  root.innerHTML = renderMarkdownSafe(markdown);
  tagLeadIns(root);
  const texts = (name: string) => [...root.querySelectorAll(`.${name}`)].map((el) => el.textContent!.trim());
  return { root, labels: texts(LEAD_IN_CLASS), sections: texts(SECTION_LABEL_CLASS), callouts: texts(NEEDS_YOU_CLASS) };
}

describe('lead-in labels', () => {
  it.each([
    ['a paragraph', '**Status:** all good', ['Status:']],
    ['a paragraph, colon outside', '**Status**: all good', ['Status']],
    ['tight list items', '- **One:** a\n- **Two:** b', ['One:', 'Two:']],
    ['loose list items', '- **One:** a\n\n- **Two:** b', ['One:', 'Two:']],
    ['ordered and nested items', '1. **One:** a\n   - **In:** b', ['One:', 'In:']],
    ['a task list item', '- [x] **Done:** a', ['Done:']],
    ['a quoted paragraph', '> **Note:** a', ['Note:']],
    ['only the first bold of a paragraph', '**One:** a **two** b', ['One:']],
  ])('tags bold that opens %s', (_what, markdown, labels) => {
    expect(tag(markdown).labels).toEqual(labels);
  });

  it.each([
    ['mid-sentence bold', 'This is **important** text'],
    ['mid-item bold', '- this is **important**'],
    ['bold after inline code', '`npm test` **passed**'],
    ['bold after a link', '[docs](https://example.com) **moved**'],
    ['bold after an image', '![shot](a.png) **shot**'],
    ['bold after a line break', 'one<br>**two**'],
    ['bold in a heading', '## **Title**'],
    ['bold in a table', '| a |\n| - |\n| **b** |'],
    ['bold in code', '`**x**`'],
    ['no bold', 'Status: fine'],
  ])('leaves %s alone', (_what, markdown) => {
    const { root, labels, sections, callouts } = tag(markdown);
    expect([labels, sections, callouts]).toEqual([[], [], []]);
    expect(root.innerHTML).toBe(renderMarkdownSafe(markdown));
  });
});

describe('section labels', () => {
  it.each(['**Changed**', '**Changed:**', '**Changed**:'])('are paragraphs of only a label: %s', (markdown) => {
    expect(tag(markdown).sections).toEqual([markdown.replaceAll('*', '')]);
  });

  it.each(['**Changed** a file', '**One** **Two**', '- **Changed**', '- **Changed**\n\n- b', '**Shot** ![a](a.png)'])('are not: %s', (markdown) => {
    const { labels, sections } = tag(markdown);
    expect(labels).toHaveLength(1);
    expect(sections).toEqual([]);
  });
});

describe('"Needs you" callouts', () => {
  it.each(['**Needs you:** approve it', '**Needs you**: approve it', '**needs you** approve it', '**NEEDS YOU:** approve it', '**Needs you :** approve it', '**Needs you:**'])('mark the paragraph: %s', (markdown) => {
    const { root, callouts, sections } = tag(markdown);
    expect(callouts).toHaveLength(1);
    expect(sections).toEqual([]);
    expect(root.querySelector(`.${NEEDS_YOU_CLASS}`)!.tagName).toBe('P');
  });

  it.each([
    'This **needs you:** now',
    'Needs you: approve it',
    '**Needs your review:** now',
    '**Nobody needs you:** relax',
    '*Needs you:* now',
    '## Needs you',
    '- **Needs you:** in a tight list',
    '- **Needs you:** in a loose list\n\n- b',
  ])('do not mark: %s', (markdown) => {
    expect(tag(markdown).callouts).toEqual([]);
  });

  it('marks only its own paragraph', () => {
    expect(tag('Before\n\n**Needs you:** this\n\nAfter').callouts).toEqual(['Needs you: this']);
  });
});

it('changes nothing when run again, and adds only classes', () => {
  const { root } = tag('**Changed**\n\n- **One:** a\n\n**Needs you:** b');
  const once = root.innerHTML;
  tagLeadIns(root);
  expect(root.innerHTML).toBe(once);
  for (const el of root.querySelectorAll('[class]')) el.removeAttribute('class');
  expect(root.innerHTML).toBe(renderMarkdownSafe('**Changed**\n\n- **One:** a\n\n**Needs you:** b'));
});
