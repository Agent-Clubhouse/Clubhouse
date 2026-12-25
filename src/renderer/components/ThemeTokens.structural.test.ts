import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'fs';
import { join, relative, sep } from 'path';

/**
 * Structural guard for theme token consistency across src/renderer/:
 * - No hardcoded Tailwind color palette classes (use --ctp-* / status-* tokens).
 * - No ad-hoc focus:border-* / focus:ring-* / focus-within:border-* / focus-within:ring-*
 *   (use canonical .focus-ring, .focus-ring-dim, .focus-ring-inset, .focus-ring-within).
 * - No low-contrast overlay0 placeholder text (use overlay1 or inherit index.css base rule).
 */

const RENDERER_ROOT = join(__dirname, '..');

const RULES: Array<{ name: string; pattern: RegExp }> = [
  {
    name: 'hardcoded Tailwind palette color',
    pattern: /(?<![\w-])(?:(?:hover|focus|focus-visible|focus-within|active|disabled|group-hover|peer-focus|placeholder|dark):)*(?:bg|text|border|ring|placeholder|from|to|via|divide|outline|decoration|caret|accent)-(?:gray|slate|zinc|neutral|stone|blue|indigo|purple|pink|red|green|yellow|amber|emerald|cyan|teal|sky|violet|fuchsia|rose|orange)-[0-9]+(?:\/[0-9]+)?(?![\w-])/,
  },
  {
    name: 'ad-hoc focus:border-* or focus:ring-* (use .focus-ring / .focus-ring-dim / .focus-ring-inset)',
    pattern: /(?<![\w-])focus:(?:border|ring)(?:-[-\w./[\]]+)?(?![\w-])/,
  },
  {
    name: 'ad-hoc focus-within:border-* or focus-within:ring-* (use .focus-ring-within)',
    pattern: /(?<![\w-])focus-within:(?:border|ring)(?:-[-\w./[\]]+)?(?![\w-])/,
  },
  {
    name: 'low-contrast overlay0 placeholder (use placeholder:text-ctp-overlay1 or inherit index.css)',
    pattern: /(?<![\w-])(?:placeholder|before):text-ctp-overlay0(?![\w-])/,
  },
];

/** Legitimate non-UI comments. Each entry permits exactly `count` matching lines. */
const ALLOWED: Array<{ file: string; line: string; count: number; reason: string }> = [
  {
    file: 'index.css',
    line: '/* Semantic status tokens — use these instead of raw palette classes like text-yellow-400 */',
    count: 1,
    reason: 'documentation comment explaining semantic tokens',
  },
];

function matchRule(line: string): string | null {
  for (const rule of RULES) {
    if (rule.pattern.test(line)) return rule.name;
  }
  return null;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    const rel = relative(RENDERER_ROOT, full).split(sep).join('/');
    if (entry.isDirectory()) {
      if (rel === 'plugins/builtin' || rel === 'themes') return [];
      return sourceFiles(full);
    }
    return /\.(tsx?|css)$/.test(entry.name) && !/\.(test|spec)\./.test(entry.name) ? [full] : [];
  });
}

describe('Theme token consistency structural invariants', () => {
  it('finds no un-tokenized colors, ad-hoc focus rings, or overlay0 placeholders outside the allowlist', () => {
    const used = ALLOWED.map(() => 0);
    const violations: string[] = [];

    for (const full of sourceFiles(RENDERER_ROOT)) {
      const file = relative(RENDERER_ROOT, full).split(sep).join('/');
      readFileSync(full, 'utf-8').split(/\r?\n/).forEach((line, index) => {
        const ruleName = matchRule(line);
        if (!ruleName) return;
        const allowed = ALLOWED.findIndex(
          (entry, i) => entry.file === file && used[i] < entry.count && line.includes(entry.line),
        );
        if (allowed >= 0) used[allowed] += 1;
        else violations.push(`${file}:${index + 1} [${ruleName}]: ${line.trim()}`);
      });
    }

    expect(violations).toEqual([]);
    // A stale allowlist entry would silently permit regressions later.
    expect(used).toEqual(ALLOWED.map((entry) => entry.count));
  });

  it.each([
    'className="bg-gray-800 text-gray-100"',
    'className="border-blue-500/40"',
    'className="hover:text-amber-400"',
    'className="placeholder:text-zinc-500"',
    'className="focus:border-ctp-accent"',
    'className="focus:ring-1 focus:ring-ctp-accent"',
    'className="focus-within:border-surface-2"',
    'className="focus-within:ring-1 focus-within:ring-ctp-accent"',
    'className="placeholder:text-ctp-overlay0"',
    'className="data-[empty=true]:before:text-ctp-overlay0"',
  ])('rejects %s', (line) => {
    expect(matchRule(line)).not.toBeNull();
  });

  it.each([
    'className="bg-ctp-crust border border-surface-1 text-ctp-text placeholder:text-ctp-overlay1 focus-ring"',
    'className="rounded-xl border border-surface-1 bg-ctp-mantle focus-ring-within"',
    'className="accent-ctp-accent focus-ring"',
    'className="text-ctp-emphasis font-semibold"',
    'className="text-ctp-link hover:underline"',
    'className="focus-visible:ring-1 focus-visible:ring-ctp-accent/60"',
    'className="focus-within:opacity-100"',
  ])('allows %s', (line) => {
    expect(matchRule(line)).toBeNull();
  });
});
