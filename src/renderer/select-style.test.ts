import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import postcss from 'postcss';
import tailwindcss from '@tailwindcss/postcss';
import { selectChevron } from './themes/apply-theme';
import { CALLOUT_FILL_ALPHA } from './themes/theme-contrast';
import { NEEDS_YOU_CLASS } from './features/agents/chat/lead-ins';

// Every check on the shipped index.css that needs its text shares this one read (no-production-source-read).
// A Windows checkout has CRLF line endings, and the rules below match across lines.
const cssPath = path.resolve(__dirname, 'index.css');
const css = fs.readFileSync(cssPath, 'utf-8').replace(/\r\n/g, '\n');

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

  it('gives bold and links in a callout the text color, and leaves bold links to inherit', () => {
    const bold = `.chat-markdown p:where(.${NEEDS_YOU_CLASS}) strong`;
    expect(rule(bold)).toContain('color: rgb(var(--ctp-text));');
    expect(css).toMatch(new RegExp(`\\.chat-markdown p:where\\(\\.${NEEDS_YOU_CLASS}\\) a,[\\s\\S]*?color: rgb\\(var\\(--ctp-text\\)\\);[\\s\\S]*?text-decoration: underline;`));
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
  it('wires color-scheme, derived input tokens, and accent-color on controls (not :root, so scoped zones inherit their own)', () => {
    expect(css).toContain('--color-ctp-emphasis: rgb(var(--ctp-emphasis));');
    expect(css).toContain('--color-ctp-placeholder: rgb(var(--ctp-placeholder));');
    expect(css).toMatch(/:root\s*\{[^}]*color-scheme:\s*dark;/);
    expect(css).not.toMatch(/:root\s*\{[^}]*accent-color:/);
    expect(css).toMatch(/input,\n\s*select,\n\s*progress\s*\{[^}]*accent-color:\s*rgb\(var\(--ctp-caret\)\);/);
    expect(css).toContain('--ctp-placeholder: 148 155 180;');
    expect(css).toContain('--ctp-caret: 137 180 250;');
    expect(css).toContain('--ctp-selection-bg: 62 75 107;');
    expect(css).toContain('--ctp-selection-fg: 205 214 244;');
  });

  it('wires caret-color to --ctp-caret for editable controls while keeping xterm helper textarea transparent', () => {
    expect(css).toMatch(/input,\n\s*textarea,\n\s*\[contenteditable="true"\],\n\s*\[contenteditable=""\]\s*\{[^}]*caret-color:\s*rgb\(var\(--ctp-caret\)\);/);
    expect(css).toMatch(/\.xterm \.xterm-helper-textarea\s*\{[^}]*caret-color:\s*transparent !important;/);
  });

  it('wires placeholder color to --ctp-placeholder with full opacity and ::selection to derived opaque tokens', () => {
    expect(css).toMatch(/input::placeholder,\n\s*textarea::placeholder\s*\{[^}]*color:\s*rgb\(var\(--ctp-placeholder\)\);[^}]*opacity:\s*1;/);
    expect(css).toMatch(/::selection\s*\{[^}]*background-color:\s*rgb\(var\(--ctp-selection-bg\)\);[^}]*color:\s*rgb\(var\(--ctp-selection-fg\)\);/);
  });

  it('compiles with Tailwind v4 so .focus-ring* stays unlayered, beats @layer utilities (border-surface-1, shadow-xl, outline-none), and preserves box-shadow', async () => {
    const compiled = await postcss([tailwindcss()]).process(css, { from: cssPath });
    const isUnlayered = (node: postcss.ChildNode) => {
      let parent: postcss.Container | postcss.Document | undefined = node.parent;
      while (parent && parent.type !== 'root') {
        if (parent.type === 'atrule' && (parent as postcss.AtRule).name === 'layer') return false;
        parent = parent.parent;
      }
      return true;
    };

    const focusRules = new Map<string, { unlayered: boolean; decls: Record<string, string> }>();
    let borderUtilityLayered = false;
    let shadowUtilityLayered = false;

    compiled.root.walkRules((r) => {
      const sel = r.selector.replace(/\s+/g, ' ').trim();
      if (sel === '.border-surface-1' && !isUnlayered(r)) borderUtilityLayered = true;
      if (sel === '.shadow-xl' && !isUnlayered(r)) shadowUtilityLayered = true;
      if (/focus-ring/.test(sel)) {
        const decls: Record<string, string> = {};
        r.walkDecls((d) => { decls[d.prop] = d.value; });
        focusRules.set(sel, { unlayered: isUnlayered(r), decls });
      }
    });

    expect(borderUtilityLayered).toBe(true);
    expect(shadowUtilityLayered).toBe(true);

    for (const needle of ['.focus-ring:focus', '.focus-ring-dim:focus', '.focus-ring-inset:focus', '.focus-ring-within:focus-within']) {
      const match = [...focusRules.entries()].find(([sel]) => sel.includes(needle));
      expect(match, needle).toBeDefined();
      const [, info] = match!;
      expect(info.unlayered, `${needle} must sit outside @layer to beat Tailwind v4 @layer utilities`).toBe(true);
      expect(info.decls['border-color'], `${needle} opaque caret border-color`).toBe('rgb(var(--ctp-caret))');
      expect(info.decls.outline, `${needle} visible outline (survives forced-colors & preserves shadow-xl)`).toContain('--ctp-caret');
      expect(info.decls.outline, `${needle} must not suppress outline`).not.toBe('none');
      expect(info.decls['box-shadow'], `${needle} must not clobber shadow-xl`).toBeUndefined();
    }

    const dashed = [...focusRules.entries()].find(([sel]) => sel.includes('.border-dashed.focus-ring-dim:focus'));
    expect(dashed).toBeDefined();
    expect(dashed![1].unlayered).toBe(true);
    expect(dashed![1].decls['border-style']).toBe('solid');
  });
});
