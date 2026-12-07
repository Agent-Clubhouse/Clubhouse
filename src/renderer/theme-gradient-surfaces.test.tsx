import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import ts from 'typescript';
import { render, screen } from '@testing-library/react';
import { Modal } from './components/Modal';
import { PopupMenu } from './components/PopupMenu';

/**
 * Regression test for #2095: with a gradient theme, `index.css` makes
 * bg-ctp-base/mantle/crust transparent so the body gradient shows through
 * layout wrappers. Floating surfaces (canvas cards, popovers, tooltips,
 * dialogs, menus) must keep their solid color, or whatever is behind them
 * shows through (overlapping canvas cards rendered both cards' text).
 *
 * jsdom doesn't apply the stylesheet, so these tests pull the transparent
 * rule's selector out of index.css and check which elements it matches.
 */

const css = fs.readFileSync(path.resolve(__dirname, 'index.css'), 'utf-8');

function transparentSelector(): string {
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)];
  const rule = rules.find(([, selector, body]) =>
    selector.includes('.theme-gradient-bg') && /background-color:\s*transparent\s*!important/.test(body),
  );
  if (!rule) throw new Error('gradient transparency rule not found in index.css');
  return rule[1]
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const SELECTOR = transparentSelector();
const SOLID_BG = /(?:^|\s)bg-ctp-(?:base|mantle|crust)(?=\s|$)/;
// Traits that mean an element sits on top of other content.
const FLOATING = /(?:^|\s)(?:fixed|absolute|sticky|z-\S+|shadow-\S+)(?=\s|$)/;

/** An element with exactly this class attribute: whitespace kept, as React would set it. */
function el(className: string, attrs: Record<string, string> = {}): HTMLElement {
  const node = document.createElement('div');
  node.setAttribute('class', className);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  document.body.appendChild(node);
  return node;
}

function isTransparent(node: Element): boolean {
  return node.matches(SELECTOR);
}

/**
 * Every string and template literal in one source file, read with the
 * TypeScript parser (#2124): apostrophes in JSX text can't desync it, and a
 * template's text keeps its newlines. A `${…}` becomes a space.
 */
export function stringsIn(file: string, src: string): string[] {
  const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, false, kind);
  const out: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) out.push(node.text);
    else if (ts.isTemplateExpression(node)) out.push([node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join(' '));
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/**
 * No match means no literal in the source can match SOLID_BG, so it needn't be
 * parsed. A literal's text copies the source except for backslash escapes and
 * line continuations (a template's CR LF → LF only changes whitespace). So a
 * match needs the class name written out, an escape after `bg-ctp-`, or an
 * escape that can build `bg-ctp-` itself: \x, \u, octal, \g \c \p \- or a line
 * continuation. The parser leaves JSX entities as written; parse those anyway.
 */
const MAY_HOLD_SOLID_BG = /bg-ctp-(?:base|mantle|crust|[a-z]*\\)|\\[xu0-7gcp\r\n  -]|&#?[0-9A-Za-z]+;/;

/** What the parser says: literals that set a solid base/mantle/crust background, as written (whitespace kept). */
function parsedSolidBgClasses(file: string, src: string): string[] {
  return stringsIn(file, src).filter((raw) => SOLID_BG.test(raw.replace(/\s+/g, ' ')));
}

/** The same answer, parsing only sources that could have one. */
function solidBgClassesIn(file: string, src: string): string[] {
  return MAY_HOLD_SOLID_BG.test(src) ? parsedSolidBgClasses(file, src) : [];
}

/** Every renderer .ts/.tsx source (not tests) literal that sets a solid base/mantle/crust background. */
function solidBgClassStrings(): { file: string; classes: string }[] {
  const root = __dirname;
  const out: { file: string; classes: string }[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!/\.tsx?$/.test(entry.name) || entry.name.includes('.test.') || entry.name.endsWith('.d.ts')) continue;
      for (const classes of solidBgClassesIn(full, fs.readFileSync(full, 'utf-8'))) {
        out.push({ file: path.relative(root, full), classes });
      }
    }
  };
  walk(root);
  return out;
}

/** Positioned, layered or shadowed: the class tokens, whatever whitespace separates them. */
const isFloating = (classes: string) => FLOATING.test(classes.replace(/\s+/g, ' '));

describe('gradient theme surfaces (#2095)', () => {
  beforeAll(() => { document.documentElement.classList.add('theme-gradient-bg'); });
  afterAll(() => { document.documentElement.classList.remove('theme-gradient-bg'); });

  it('still makes layout wrappers transparent so the gradient shows', () => {
    // App root, chrome sidebar and title bar
    expect(isTransparent(el('h-screen w-screen overflow-hidden bg-ctp-base text-ctp-text flex flex-col'))).toBe(true);
    expect(isTransparent(el('h-full min-h-0 flex flex-col bg-ctp-mantle border-r border-surface-0 overflow-hidden'))).toBe(true);
    expect(isTransparent(el('h-[38px] flex-shrink-0 drag-region bg-ctp-mantle border-b border-surface-0'))).toBe(true);
  });

  it('does nothing without the gradient class', () => {
    document.documentElement.classList.remove('theme-gradient-bg');
    try {
      expect(isTransparent(el('h-full bg-ctp-base'))).toBe(false);
    } finally {
      document.documentElement.classList.add('theme-gradient-bg');
    }
  });

  it('keeps the shared Modal panel solid (feedback dialog)', () => {
    render(<Modal open onClose={() => {}} title="Send feedback" testId="modal" footer={<span>footer</span>}>body</Modal>);
    const dialog = screen.getByRole('dialog');
    const panel = dialog.matches('.bg-ctp-base') ? dialog : dialog.querySelector('.bg-ctp-base');
    expect(panel).not.toBeNull();
    expect(isTransparent(panel!)).toBe(false);
  });

  it('keeps the shared PopupMenu solid', () => {
    render(<PopupMenu items={[{ id: 'a', label: 'A', onSelect: () => {} }]} position={{ x: 0, y: 0 }} label="Menu" onClose={() => {}} />);
    expect(isTransparent(screen.getByRole('menu'))).toBe(false);
  });

  describe('renderer source surfaces', () => {
    let sources: ReturnType<typeof solidBgClassStrings>;
    beforeAll(() => {
      // Parse the static renderer sources once, outside either assertion body.
      sources = solidBgClassStrings();
    }, 10_000);

    it('keeps the reported surfaces solid: canvas cards, sidebar hover card, tooltip', () => {
      const find = (file: string) => sources.filter((s) => s.file === file);
      for (const file of [
        path.join('plugins', 'builtin', 'canvas', 'CanvasView.tsx'),
        path.join('chrome', 'sidebar', 'AgentHoverCard.tsx'),
        path.join('components', 'Tooltip.tsx'),
      ]) {
        const floating = find(file).filter((s) => isFloating(s.classes));
        expect(floating.length, `${file} has no floating solid surface`).toBeGreaterThan(0);
        for (const s of floating) expect(isTransparent(el(s.classes)), `${file}: "${s.classes}"`).toBe(false);
      }
    });

    it('never makes a positioned, layered or shadowed solid surface transparent', () => {
      const offenders = sources
        .filter((s) => isFloating(s.classes))
        .filter((s) => isTransparent(el(s.classes)))
        .map((s) => `${s.file}: "${s.classes}"`);
      expect(offenders).toEqual([]);
    });
  });

  describe('the scan itself (#2124)', () => {
    const SURFACE = 'shadow-lg bg-ctp-base';

    it('reads past apostrophes in JSX text', () => {
      const src = `export const A = () => <div><p>Don't, won't, can't</p><div className="${SURFACE}" /></div>;`;
      expect(solidBgClassesIn('A.tsx', src)).toEqual([SURFACE]);
    });

    it('scans .ts files too', () => {
      expect(solidBgClassesIn('surface.ts', `export const cls = '${SURFACE}';`)).toEqual([SURFACE]);
    });

    it('finds classes that start after a newline in a multi-line template', () => {
      const src = 'export const cls = (x: string) => `relative ${x}\nz-10\n  bg-ctp-mantle`;';
      const [found] = solidBgClassesIn('m.tsx', src);
      expect(found).toContain('\nz-10');
      expect(isFloating(found)).toBe(true);
    });

    it('treats a layered or shadowed class after a newline or tab as floating, as the browser does', () => {
      // `[class*=" z-"]` alone misses these: the class attribute keeps the newline or tab.
      for (const classes of ['relative\nz-10 bg-ctp-mantle', 'relative\tz-10 bg-ctp-base', 'p-2\nshadow-md bg-ctp-crust', 'p-2\tshadow-md bg-ctp-base']) {
        expect(isTransparent(el(classes)), JSON.stringify(classes)).toBe(false);
      }
    });
  });

  describe('skipping the parse loses nothing', () => {
    it.each([
      { name: 'a hex escape', file: 'a.ts', src: 'const c = "\\x62g-ctp-base";' },
      { name: 'a unicode escape', file: 'a.ts', src: 'const c = "bg\\u002Dctp-base";' },
      { name: 'a braced unicode escape', file: 'a.ts', src: 'const c = "bg-ct\\u{70}-mantle";' },
      { name: 'an octal escape', file: 'a.ts', src: 'const c = "bg-ctp\\055crust";' },
      { name: 'identity escapes', file: 'a.ts', src: 'const c = "b\\g-\\ct\\p\\-base";' },
      { name: 'an escape in the color name', file: 'a.ts', src: 'const c = "bg-ctp-ba\\se";' },
      { name: 'an LF line continuation', file: 'a.ts', src: 'const c = "bg-ct\\\np-base";' },
      { name: 'a CR LF line continuation', file: 'a.ts', src: 'const c = "bg-ctp-man\\\r\ntle";' },
      { name: 'a U+2028 line continuation', file: 'a.ts', src: 'const c = "bg\\ -ctp-base";' },
      { name: 'an escaped template', file: 'a.ts', src: 'const c = `bg\\x2dctp-base`;' },
      { name: 'a template middle', file: 'a.ts', src: 'const c = `${x} shadow-lg bg-ctp-mantle ${y}`;' },
      { name: 'an escaped template tail', file: 'a.ts', src: 'const c = `p-2 ${x} bg-ctp\\x2dcrust`;' },
      { name: 'a CR LF template', file: 'a.ts', src: 'const c = `relative\r\nbg-ctp-base`;' },
      { name: 'an escape in a JSX expression', file: 'a.tsx', src: 'const A = <div className={"bg\\u002Dctp-base"} />;' },
    ])('finds a class written with $name', ({ file, src }) => {
      const parsed = parsedSolidBgClasses(file, src);
      expect(parsed).toHaveLength(1);
      expect(solidBgClassesIn(file, src)).toEqual(parsed);
    });

    it.each([
      { name: 'a JSX attribute entity', src: 'const A = <div className="bg-ctp&#45;base" />;' },
      { name: 'a JSX attribute backslash', src: 'const A = <div className="bg\\x2dctp-base" />;' },
    ])('leaves $name for the parser to decide', ({ src }) => {
      expect(MAY_HOLD_SOLID_BG.test(src)).toBe(true);
      expect(solidBgClassesIn('a.tsx', src)).toEqual(parsedSolidBgClasses('a.tsx', src));
    });

    it('misses no one-character escape, replacing or splitting any character of a class', () => {
      const name = 'bg-ctp-base';
      const escaped = [...Array.from({ length: 128 }, (_, code) => String.fromCharCode(code)), ' ', ' '];
      const sources = [...name].flatMap((_, at) => escaped.flatMap((ch) => [at, at + 1].map(
        (rest) => `const c = '${name.slice(0, at)}\\${ch}${name.slice(rest)}';`,
      )));
      expect(sources.filter((src) => !MAY_HOLD_SOLID_BG.test(src) && parsedSolidBgClasses('a.ts', src).length > 0)).toEqual([]);
    });

    it('skips sources that only hold other classes and escapes', () => {
      const src = 'const a = /\\s+\\./; const b = "one\\ntwo"; const c = `bg-ct${x}p-base bg-ctp-surface0`;';
      expect(MAY_HOLD_SOLID_BG.test(src)).toBe(false);
      expect(parsedSolidBgClasses('a.ts', src)).toEqual([]);
    });
  });

  it('keeps popup roles and the .surface-opaque escape hatch solid', () => {
    for (const role of ['dialog', 'alertdialog', 'menu', 'listbox', 'tooltip']) {
      expect(isTransparent(el('bg-ctp-mantle', { role })), role).toBe(false);
    }
    expect(isTransparent(el('bg-ctp-base surface-opaque'))).toBe(false);
  });
});
