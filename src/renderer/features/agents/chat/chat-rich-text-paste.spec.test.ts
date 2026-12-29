import { createElement } from 'react';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import fixtures from '../../../../../specs/fixtures/chat-rich-text-paste.json';
import { MAX_CLIPBOARD_HTML_CHARS, clipboardPasteText } from './clipboard-html-to-markdown';
import { PromptEditor, promptView } from './PromptEditor';
import { serializePrompt } from './prompt-codec';

describe('chat-rich-text-paste behavior specification', () => {
  it('binds every fixture scenario 1:1 to specs/chat-rich-text-paste.feature', () => {
    expect(fixtures.schemaVersion).toBe(1);
    const feature = readFileSync('specs/chat-rich-text-paste.feature', 'utf8');
    const featureTitles = Array.from(feature.matchAll(/^ {2}Scenario: (.+)$/gm), ([, title]) => title);
    const fixtureTitles = fixtures.scenarios.map((entry) => entry.scenario);

    expect(new Set(fixtureTitles).size).toBe(fixtureTitles.length);
    expect(fixtureTitles).toEqual(featureTitles);
  });

  it.each(fixtures.scenarios)('$scenario', ({ inputs, expected }) => {
    const html = inputs.repeatCount > 0 ? inputs.repeatChunk.repeat(inputs.repeatCount) : inputs.html;
    if (inputs.repeatCount > 0) {
      expect(html.length).toBeGreaterThan(MAX_CLIPBOARD_HTML_CHARS);
    }

    // 1. Direct converter contract
    expect(clipboardPasteText({
      html,
      plainText: inputs.plainText,
      asPlainText: inputs.asPlainText,
    })).toBe(expected.markdown);

    // Also verify unformatted HTML fallback for the plain-text scenario.
    if (inputs.asPlainText) {
      expect(clipboardPasteText({
        html: `<div><span>${inputs.plainText}</span></div>`,
        plainText: inputs.plainText,
        asPlainText: false,
      })).toBe(expected.markdown);
    }

    // 2. Real mounted PromptEditor paste contract
    const view = render(
      createElement(PromptEditor, {
        text: '',
        onChange: vi.fn(),
        onSelection: vi.fn(),
        onKeyDown: () => false,
        onPasteFiles: () => false,
        placeholder: '',
        description: '',
        line: false,
      }),
    );
    const editor = view.container.querySelector<HTMLElement>('[role="textbox"]')!;

    if (inputs.asPlainText) {
      fireEvent.keyDown(editor, { metaKey: true, shiftKey: true, key: 'v' });
    }
    fireEvent.paste(editor, {
      clipboardData: {
        files: [],
        types: ['text/plain', 'text/html'],
        getData: (kind: string) => (kind === 'text/plain' ? inputs.plainText : kind === 'text/html' ? html : ''),
      },
    });

    expect(serializePrompt(promptView(editor).state.doc).text).toBe(expected.markdown);
    for (const selector of expected.forbiddenDomSelectors) {
      expect(editor.querySelector(selector), `unexpected DOM node matching ${selector}`).toBeNull();
    }
    view.unmount();
  });
});
