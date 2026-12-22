import { describe, it, expect } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'fs';
import { join, relative, sep } from 'path';

/**
 * Structural guard for docs/ui-design-rules.md: no thick left-border accent
 * stripes or vertical left accent bars in renderer source.
 */

const RENDERER_ROOT = join(__dirname, '..');
const REPO_ROOT = join(RENDERER_ROOT, '../..');

const STRIPE_PATTERNS: RegExp[] = [
  // Tailwind: border-l-2 and thicker, or any arbitrary value. 1px `border-l` is allowed.
  /(?<![\w-])border-[ls]-(?:[2-9]|\d{2,}|\[)/,
  // Inline and CSS-in-JS styles.
  /border(?:Left|InlineStart)/,
  // CSS declarations, including Tailwind arbitrary properties.
  /border-left(?:-width)?:[\s_]*(?:[2-9]|\d{2,})(?:\.\d+)?px/,
  /border-inline-start(?:-width)?:/,
  // Left-edge inset shadows.
  /inset[\s_]+(?:[2-9]|\d{2,})px[\s_]+0(?![.\d])/,
  // A narrow, tall element in one class string: a hand-drawn accent bar.
  /^(?=.*(?<![\w-])w-(?:0\.5|1|\[[2-4]px\])(?![\w./]))(?=.*(?<![\w-])(?:h-(?:[3-9]|1[0-2]|full)|self-stretch|inset-y-0)(?![\w./-]))/,
];

/** Legitimate non-card primitives. Each entry permits exactly `count` matching lines. */
const ALLOWED: Array<{ file: string; line: string; count: number; reason: string }> = [
  {
    file: 'index.css',
    line: 'border-left: 2px solid rgb(var(--ctp-surface1));',
    count: 2,
    reason: 'unrounded markdown blockquotes (sticky notes and chat)',
  },
  {
    file: 'features/welcome-tour/welcome-tour.css',
    line: 'border-left: 7px solid var(--wt-s2); border-top: 5px solid transparent',
    count: 1,
    reason: 'CSS triangle arrow head',
  },
  {
    file: 'plugins/builtin/files/MonacoEditor.ts',
    line: "linesDecorationsClassName: 'border-l-2 border-ctp-success'",
    count: 1,
    reason: 'code-diff gutter',
  },
];

function isStripe(line: string): boolean {
  return STRIPE_PATTERNS.some((pattern) => pattern.test(line));
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(tsx?|css)$/.test(entry.name) && !/\.(test|spec)\./.test(entry.name) ? [path] : [];
  });
}

describe('UI design rules: no left accent stripes', () => {
  it('finds no stripes in renderer source outside the allowlist', () => {
    const used = ALLOWED.map(() => 0);
    const violations: string[] = [];

    for (const path of sourceFiles(RENDERER_ROOT)) {
      const file = relative(RENDERER_ROOT, path).split(sep).join('/');
      readFileSync(path, 'utf-8').split(/\r?\n/).forEach((line, index) => {
        if (!isStripe(line)) return;
        const allowed = ALLOWED.findIndex(
          (entry, i) => entry.file === file && used[i] < entry.count && line.includes(entry.line),
        );
        if (allowed >= 0) used[allowed] += 1;
        else violations.push(`${file}:${index + 1}: ${line.trim()}`);
      });
    }

    expect(violations, 'See docs/ui-design-rules.md').toEqual([]);
    // A stale entry would silently permit a new stripe later.
    expect(used).toEqual(ALLOWED.map((entry) => entry.count));
  });

  it.each([
    'className="rounded-lg border-l-2 border-ctp-accent"',
    'className="border-l-4"',
    'className="hover:border-l-8"',
    'className="border-l-[3px]"',
    'className="border-s-2"',
    'className="border-s-[3px]"',
    'style={{ borderLeft: `3px solid ${color}` }}',
    'style={{ borderInlineStartColor: color }}',
    'border-left: 3px solid red;',
    'border-left-width: 4px;',
    'className="[border-left:3px_solid_red]"',
    'border-inline-start: 1px solid red;',
    'box-shadow: inset 3px 0 0 red;',
    'className="shadow-[inset_4px_0_0_red]"',
    'className="w-0.5 h-4 rounded-full flex-shrink-0"',
    'className="absolute inset-y-0 left-0 w-1 bg-ctp-accent"',
    'className="self-stretch w-[3px]"',
  ])('rejects %s', (line) => {
    expect(isStripe(line)).toBe(true);
  });

  it.each([
    'className="border-l border-surface-1"',
    'className="rounded-l-none border-l-ctp-base"',
    'className="border border-surface-1 rounded-lg"',
    'border-left: 1px solid rgb(var(--ctp-surface1));',
    'box-shadow: inset 0 0 0 1px red;',
    'className="w-2 h-2 rounded-full"',
    'className="w-1 h-1 rounded-full"',
    'className="w-1/2 h-full"',
  ])('allows %s', (line) => {
    expect(isStripe(line)).toBe(false);
  });

  it('keeps the rule documented and linked from CONTRIBUTING.md', () => {
    expect(existsSync(join(REPO_ROOT, 'docs/ui-design-rules.md'))).toBe(true);
    expect(readFileSync(join(REPO_ROOT, 'CONTRIBUTING.md'), 'utf-8')).toContain('docs/ui-design-rules.md');
  });
});
