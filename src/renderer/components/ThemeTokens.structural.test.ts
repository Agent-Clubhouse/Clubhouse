import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'fs';
import { join, relative, sep } from 'path';

/**
 * Structural guard for theme token consistency across the entire src/renderer/ tree
 * (including builtin plugins, excluding theme definition files and tests):
 * - No hardcoded Tailwind color palette classes (use --ctp-* / status-* tokens).
 * - No ad-hoc focus:border-* / focus:ring-* / focus-within:border-* / focus-within:ring-*
 *   (use canonical .focus-ring, .focus-ring-dim, .focus-ring-inset, .focus-ring-within).
 * - No low-contrast overlay0/overlay1 placeholder classes (use placeholder:text-ctp-placeholder
 *   or inherit the base input::placeholder / textarea::placeholder rule in index.css).
 */

const RENDERER_ROOT = join(__dirname, '..');

const RULES: Array<{ name: string; pattern: RegExp }> = [
  {
    name: 'hardcoded Tailwind palette color',
    pattern: /(?<![\w-])(?:(?:hover|focus|focus-visible|focus-within|active|disabled|group-hover|peer-focus|placeholder|dark):)*(?:bg|text|border(?:-[trblxyse])?|ring|placeholder|from|to|via|divide(?:-[xy])?|outline|decoration|caret|accent|stroke|fill)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-[0-9]+(?:\/[0-9]+)?(?![\w-])/,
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
    name: 'low-contrast overlay placeholder (use placeholder:text-ctp-placeholder or inherit index.css)',
    pattern: /(?<![\w-])(?:placeholder(?::text)?|before:text)-ctp-overlay[01](?![\w-])/,
  },
];

/**
 * Strip block and single-line comments outside string literals while preserving
 * line numbers, so quoted tokens like "image/*" or "https://..." are never stripped.
 */
function stripComments(source: string): string {
  const text = source.replace(/\r\n/g, '\n');
  let out = '';
  let i = 0;
  let quote: '"' | "'" | '`' | null = null;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < text.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end === -1 ? text.length : end + 2;
      out += '\n'.repeat((text.slice(i, stop).match(/\n/g) ?? []).length);
      i = stop;
      continue;
    }
    if (ch === '/' && next === '/') {
      const end = text.indexOf('\n', i + 2);
      i = end === -1 ? text.length : end;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function matchRule(line: string): string | null {
  for (const rule of RULES) {
    if (rule.pattern.test(line)) return rule.name;
  }
  return null;
}

// Chat uses semantic text utilities for colours. Keep literal sizes and
// alignment separate, and don't mistake an import of ./text-enrich for a class.
function chatInkViolation(line: string): string | null {
  const typography = /^(?:xs|sm|base|lg|(?:\d+)?xl|left|center|right|start|end|justify|wrap|nowrap|balance|pretty|ellipsis|clip|inherit|current|\[\d+(?:\.\d+)?(?:px|rem|em)\])$/;
  for (const [, utility] of line.matchAll(/(?<![\w/-])text-(\[[^\]]+\]|[\w-]+)/g)) {
    if (!typography.test(utility) && !/^(ctp|surface)-[\w-]+$/.test(utility)) return 'unrecognised chat text colour';
  }
  // A sender stub has an empty agent colour. It never styles chat text.
  if (/(?:\bcolor['"]?\s*[:=]\s*(?!\s*['"]{2})|--ctp-[\w-]+['"]?\s*:|setProperty\(\s*['"]color['"])/i.test(line)) {
    return 'inline chat colour override';
  }
  return null;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    const rel = relative(RENDERER_ROOT, full).split(sep).join('/');
    if (entry.isDirectory()) {
      if (rel === 'themes') return [];
      return sourceFiles(full);
    }
    return /\.(tsx?|css)$/.test(entry.name) && !/\.(test|spec)\./.test(entry.name) ? [full] : [];
  });
}

describe('Theme token consistency structural invariants', () => {
  it('finds no un-tokenized colors, ad-hoc focus rings, or overlay placeholders anywhere in src/renderer/', () => {
    const violations: string[] = [];

    for (const full of sourceFiles(RENDERER_ROOT)) {
      const file = relative(RENDERER_ROOT, full).split(sep).join('/');
      stripComments(readFileSync(full, 'utf-8')).split('\n').forEach((line, index) => {
        const chat = file.startsWith('features/agents/chat/') || file.endsWith('/TranscriptText.tsx');
        const ruleName = matchRule(line) ?? (chat && chatInkViolation(line));
        if (ruleName) violations.push(`${file}:${index + 1} [${ruleName}]: ${line.trim()}`);
      });
    }

    expect(violations).toEqual([]);
  });

  it.each([
    'className="text-white"', 'className="hover:text-[#358]"', 'className="text-ctpp-accent"',
    'style={{ color: "salmon" }}', 'element.style.color = "rgb(1 2 3)"', 'style={{ "--ctp-text": "0 0 0" }}',
  ])('rejects fixed or unknown chat ink in %s', line => {
    expect(chatInkViolation(line)).not.toBeNull();
  });

  it.each([
    'className="bg-gray-800 text-gray-100"',
    'className="bg-lime-500"',
    'className="stroke-emerald-400"',
    'className="border-t-blue-500/40"',
    'className="hover:text-amber-400"',
    'className="placeholder:text-zinc-500"',
    'className="focus:border-ctp-accent"',
    'className="focus:ring-1 focus:ring-ctp-accent"',
    'className="focus-within:border-surface-2"',
    'className="focus-within:ring-1 focus-within:ring-ctp-accent"',
    'className="placeholder:text-ctp-overlay0"',
    'className="placeholder-ctp-overlay0"',
    'className="placeholder:text-ctp-overlay1"',
    'className="data-[empty=true]:before:text-ctp-overlay0"',
  ])('rejects %s', (line) => {
    expect(matchRule(line)).not.toBeNull();
  });

  it.each([
    'className="bg-ctp-crust border border-surface-1 text-ctp-text placeholder:text-ctp-placeholder focus-ring"',
    'className="rounded-xl border border-surface-1 bg-ctp-mantle focus-ring-within"',
    'className="accent-ctp-accent"',
    'className="text-ctp-emphasis font-semibold"',
    'className="text-ctp-link hover:underline"',
    'className="focus-visible:ring-1 focus-visible:ring-ctp-accent/60"',
    'className="focus-within:opacity-100"',
  ])('allows %s', (line) => {
    expect(matchRule(line)).toBeNull();
  });

  it('ignores harmless comments mentioning legacy classes without stripping string literals containing /* or //', () => {
    const cleaned = stripComments(
      '/* avoid text-yellow-400 and focus:border-ctp-accent */\n// placeholder:text-ctp-overlay0\nconst accept = "image/*"; const bad = "bg-gray-800"; const url = "https://example.com";',
    );
    const lines = cleaned.split('\n');
    expect(matchRule(lines[0])).toBeNull();
    expect(matchRule(lines[1])).toBeNull();
    expect(lines[2]).toContain('"image/*"');
    expect(lines[2]).toContain('"https://example.com"');
    expect(matchRule(lines[2])).not.toBeNull();
  });
});
