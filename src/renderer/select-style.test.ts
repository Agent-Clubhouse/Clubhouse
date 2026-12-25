import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { selectChevron } from './themes/apply-theme';
import { CALLOUT_FILL_ALPHA } from './themes/theme-contrast';
import { NEEDS_YOU_CLASS } from './features/agents/chat/lead-ins';

// Every check on the shipped index.css that needs its text shares this one read (no-production-source-read).
// A Windows checkout has CRLF line endings, and the rules below match across lines.
const css = fs.readFileSync(path.resolve(__dirname, 'index.css'), 'utf-8').replace(/\r\n/g, '\n');

/**
 * One look for every native select (#2443): no native arrow, a chevron inset
 * from the right edge in the theme's color, and room for it in the padding.
 */
describe('the shared select style', () => {
  const rule = css.match(/\nselect:not\(\[multiple\]\):not\(\[size\]\):not\(\.select-native\) \{([^}]*)\}/);

  it('replaces the native arrow with an inset chevron and leaves room for it', () => {
    expect(rule).not.toBeNull();
    const body = rule![1];
    expect(body).toMatch(/appearance:\s*none;/);
    expect(body).toMatch(/padding-right:\s*2rem;/);
    expect(body).toMatch(/background-image:\s*var\(--select-chevron\);/);
    expect(body).toMatch(/background-repeat:\s*no-repeat;/);
    expect(body).toMatch(/background-position:\s*right 0\.625rem center;/);
    expect(body).toMatch(/background-size:\s*12px;/);
  });

  it('sits outside every layer, so a padding utility such as px-2 doesn\'t put the text under the chevron', () => {
    const before = css.slice(0, rule!.index);
    let depth = 0;
    for (const ch of before) {
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
    }
    expect(depth).toBe(0);
  });

  it('starts with the default theme\'s chevron, the same one applyTheme draws for it', () => {
    const value = css.match(/--select-chevron:\s*(url\("[^"]+"\));/);
    expect(value?.[1]).toBe(selectChevron('#7f849c'));
  });

  it('no select keeps its own right padding for the old arrow', () => {
    for (const file of ['chrome/pages/newAgentUi.tsx', 'features/managed/TemplatesSettingsView.tsx', 'features/actions/ActionForm.tsx']) {
      const src = fs.readFileSync(path.resolve(__dirname, file), 'utf-8');
      expect(src.match(/selectClass = [^;]*/)?.[0], file).not.toMatch(/\bpr-\d/);
    }
  });
});

describe('the chat emphasis and callout styles', () => {
  /** The body of the rule whose selector list ends with `selector`. */
  const rule = (selector: string) => css.split(`\n${selector} {`)[1]?.split('}')[0] ?? '';

  it('defaults emphasis to the text color, for a theme without one', () => {
    expect(css).toContain('--ctp-emphasis: var(--ctp-text);');
  });

  it('gives bold and headings the emphasis color, and leaves bold links looking like links', () => {
    expect(rule('.chat-markdown strong')).toMatch(/(^|[\s;])color: rgb\(var\(--ctp-emphasis\)\);/);
    expect(css).toMatch(/\n\.chat-markdown h1,\n\.chat-markdown h2,\n\.chat-markdown h3,\n\.chat-markdown h4 \{\s*color: rgb\(var\(--ctp-emphasis\)\);/);
    expect(rule('.chat-markdown a strong')).toContain('color: inherit;');
  });

  it('boxes a "Needs you" paragraph in the warning color, with text on the fill themes.test.ts checks', () => {
    const callout = rule(`.chat-markdown p:where(.${NEEDS_YOU_CLASS})`);
    expect(callout).toContain('border: 1px solid rgb(var(--ctp-warning));');
    expect(callout).toContain(`background-color: rgb(var(--ctp-warning) / ${CALLOUT_FILL_ALPHA});`);
    expect(callout).toMatch(/\n\s*color: rgb\(var\(--ctp-text\)\);/);
  });

  it('gives bold in a callout the text color too, and leaves its bold links to the link rule', () => {
    const bold = `.chat-markdown p:where(.${NEEDS_YOU_CLASS}) strong`;
    expect(rule(bold)).toContain('color: rgb(var(--ctp-text));');
    // Equal specificity, so the later rule wins.
    expect(css.indexOf('\n.chat-markdown a strong {')).toBeGreaterThan(css.indexOf(`\n${bold} {`));
  });

  it('spaces every block alike', () => {
    for (const block of ['p', 'ol', 'pre', 'blockquote', 'table']) expect(rule(`.chat-markdown ${block}`), block).toMatch(/margin: 0 0 0\.625rem;/);
  });

  it('wires markdown and rich chat links to the theme link token', () => {
    expect(rule('.chat-markdown a')).toContain('color: rgb(var(--ctp-link));');
    expect(rule('.chat-rich-link')).toContain('color: rgb(var(--ctp-link));');
    expect(rule('.chat-gh-token')).toContain('color: rgb(var(--ctp-link));');
    expect(rule('.sticky-note-prose a')).toContain('color: rgb(var(--ctp-link));');
    expect(rule('.help-content a')).toContain('color: rgb(var(--ctp-link));');
  });
});

describe('the shared form-control, focus, caret and selection styles', () => {
  it('wires color-scheme, accent-color and emphasis token in index.css', () => {
    expect(css).toContain('--color-ctp-emphasis: rgb(var(--ctp-emphasis));');
    expect(css).toMatch(/:root\s*\{[^}]*color-scheme:\s*dark;/);
    expect(css).toMatch(/:root\s*\{[^}]*accent-color:\s*rgb\(var\(--ctp-accent\)\);/);
  });

  it('defines canonical focus-ring utilities using the accent token', () => {
    expect(css).toMatch(/\.focus-ring:focus,\n\s*\.focus-ring:focus-visible\s*\{[^}]*border-color:\s*rgb\(var\(--ctp-accent\)\);/);
    expect(css).toMatch(/\.focus-ring-dim:focus,\n\s*\.focus-ring-dim:focus-visible\s*\{[^}]*border-color:\s*rgb\(var\(--ctp-accent\) \/ 0\.5\);/);
    expect(css).toMatch(/\.focus-ring-inset:focus,\n\s*\.focus-ring-inset:focus-visible\s*\{[^}]*border-color:\s*rgb\(var\(--ctp-accent\)\);/);
    expect(css).toMatch(/\.focus-ring-within:focus-within\s*\{[^}]*border-color:\s*rgb\(var\(--ctp-accent\)\);[^}]*box-shadow:\s*0 0 0 1px rgb\(var\(--ctp-accent\) \/ 0\.3\);/);
  });

  it('wires caret-color to accent for editable controls while keeping xterm helper textarea transparent', () => {
    expect(css).toMatch(/input,\n\s*textarea,\n\s*\[contenteditable="true"\],\n\s*\[contenteditable=""\]\s*\{[^}]*caret-color:\s*rgb\(var\(--ctp-accent\)\);/);
    expect(css).toMatch(/\.xterm \.xterm-helper-textarea\s*\{[^}]*caret-color:\s*transparent !important;/);
  });

  it('wires placeholder color to overlay1 with full opacity and selection highlight to accent', () => {
    expect(css).toMatch(/input::placeholder,\n\s*textarea::placeholder\s*\{[^}]*color:\s*rgb\(var\(--ctp-overlay1\)\);[^}]*opacity:\s*1;/);
    expect(css).toMatch(/::selection\s*\{[^}]*background-color:\s*rgb\(var\(--ctp-accent\) \/ 0\.28\);[^}]*color:\s*rgb\(var\(--ctp-text\)\);/);
  });
});
