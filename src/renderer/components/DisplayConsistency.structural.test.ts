import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { BUILTIN_THEMES } from '../themes';
import { themeToStyleVars } from '../themes/apply-theme';
import { textRole } from './typography';

const FEATURES = join(__dirname, '..', 'features');

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    // Agent chat has its own message typography and model controls (#6308).
    if (path === join(FEATURES, 'agents', 'chat')) return [];
    if (entry.isDirectory()) return sources(path);
    return /\.(tsx?|css)$/.test(path) && !/\.(test|spec)\./.test(entry.name) ? [path] : [];
  });
}

const RAW_TEXT = /(?<![\w-])(?:text-(?:xs|sm|base|lg|\d*xl|\[[^\]]+\])|font-(?:thin|extralight|light|normal|medium|semibold|bold|extrabold|black|\[[^\]]+\]))(?![\w-])|font-(?:size|weight)\s*:/;
const SWITCH = /['"`]switch['"`]/;

function inspect(file: string, code: string) {
  const violations: string[] = [];
  const checkboxes: string[] = [];
  const artwork: string[] = [];
  if (file.endsWith('.css')) {
    code.split('\n').forEach((line, i) => {
      if (RAW_TEXT.test(line)) violations.push(`${file}:${i + 1} use textRole`);
    });
    return { violations, checkboxes, artwork };
  }

  // Check literals (including class constants and template fragments) without
  // matching comments. Inspect whole JSX elements for multi-line hand-built switches.
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
  function visit(node: ts.Node) {
    const report = (rule: string) => {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart());
      violations.push(`${file}:${line + 1} ${rule}`);
    };
    if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) {
      if (RAW_TEXT.test(node.text)) report('use textRole or glyphText');
    }
    if (ts.isJsxAttribute(node) || ts.isPropertyAssignment(node)) {
      const key = ts.isStringLiteral(node.name) ? node.name.text : node.name.getText();
      if (key === 'role' && node.initializer && SWITCH.test(node.initializer.getText())) report('use Toggle');
      if (/^font(?:Size|Weight|-size|-weight)$/.test(key)) artwork.push(`${file} ${node.getText()}`);
    }
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const attrs = new Map(node.attributes.properties.filter(ts.isJsxAttribute)
        .map(attr => [attr.name.getText(), attr.initializer?.getText()]));
      if (node.tagName.getText() === 'Toggle' && !attrs.has('aria-label') && !attrs.has('aria-labelledby')) {
        report('give Toggle an accessible name');
      }
      if (node.tagName.getText() === 'input' && /['"`]checkbox['"`]/.test(attrs.get('type') ?? '')) {
        checkboxes.push(`${file} ${attrs.get('checked')}`);
      }
      const classes = attrs.get('className') ?? '';
      if (/\brounded-full\b/.test(classes)) {
        const element = ts.isJsxOpeningElement(node) ? node.parent : node;
        if (/\btranslate-x-/.test(element.getText()) || (/\bw-7\b/.test(classes) && /\bh-4\b/.test(classes))) {
          report('use Toggle for a sliding pill');
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return { violations, checkboxes, artwork };
}

describe('Settings and agent display consistency (#5819)', () => {
  it('uses shared typography and Toggle throughout Settings and non-chat agent views', () => {
    const scans = ['settings', 'agents'].flatMap(dir => sources(join(FEATURES, dir))).map(path =>
      inspect(relative(FEATURES, path).split(sep).join('/'), readFileSync(path, 'utf8')));
    expect(scans.flatMap(scan => scan.violations)).toEqual([]);
    // Review a new checkbox as a selection or confirmation. Binary preferences use Toggle.
    expect(scans.flatMap(scan => scan.checkboxes).sort()).toEqual([
      'agents/AddAgentDialog.tsx {mcps.selected.includes(entry.id)}',
      'agents/helpers/ConnectionGuidanceEditor.tsx {draft.confirmed}',
      'agents/review/ChangesReview.tsx {f.staged}',
      'settings/ProjectSettings.tsx {checked}', // default MCP list
      'settings/RemoteManagedTemplates.tsx {chosen.includes(consumerKey(c))}',
    ]);
    // Only the scaled avatar emoji and the three decorative Zs in the mascot's
    // SVG coordinate system. Exact occurrences keep this from exempting prose.
    expect(scans.flatMap(scan => scan.artwork).sort()).toEqual([
      'agents/SleepingAgent.tsx fontSize: size * 0.55',
      'agents/SleepingMascots.tsx fontSize={10}',
      'agents/SleepingMascots.tsx fontSize={13}',
      'agents/SleepingMascots.tsx fontSize={8}',
      'agents/SleepingMascots.tsx fontWeight={700}',
    ]);
  });

  it.each([
    '<button role="switch" />',
    '<Toggle checked={on} onChange={save} />',
    "<button role={\n  enabled ? 'switch' : undefined\n} />",
    "const props = { role: 'switch' }",
    '<button className="rounded-full w-7 h-4" />',
    '<button className="rounded-full">\n<span className="translate-x-3 rounded-full" />\n</button>',
    '<p className="text-[11px]" />',
    "const heading = 'text-[12.5px]'",
    '<p className={`${color} md:text-[13px]`} />',
    '<span className="text-sm" />',
    '<h3 className="font-semibold" />',
    '<p className="font-[550]" />',
  ])('rejects %s', code => {
    expect(inspect('fixture.tsx', code).violations).not.toEqual([]);
  });

  it('permits a named switch, radio swatches, dots and themed status text', () => {
    expect(inspect('fixture.tsx', `
      // Use Toggle instead of role="switch" and textRole instead of text-[13px].
      <><Toggle checked={on} onChange={save} aria-label="Sounds" />
        <button role="radio" aria-checked={selected} className="w-7 h-7 rounded-full" />
        <span className="w-2 h-2 rounded-full" />
        <p className={textRole.error} />
      </>
    `).violations).toEqual([]);
  });

  it('resolves role colors from each scoped theme palette', () => {
    const tokens = new Set(Object.values(textRole).flatMap(classes =>
      classes.split(' ').filter(cls => cls.startsWith('text-ctp-')).map(cls => cls.replace('text-', '--'))));
    expect(tokens).toContain('--ctp-text');
    expect(tokens).toContain('--ctp-error');
    for (const theme of Object.values(BUILTIN_THEMES)) {
      const vars = themeToStyleVars(theme);
      for (const token of tokens) expect(vars[token], `${theme.id} ${token}`).toMatch(/^\d+ \d+ \d+$/);
    }
  });
});
