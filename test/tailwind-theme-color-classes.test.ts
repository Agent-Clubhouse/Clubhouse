/**
 * Regression (#2011): a `ctp-*` / `surface-*` color class with no matching
 * `--color-*` token in index.css `@theme` compiles to nothing, so the element
 * silently loses its color. Runtime-built names (`bg-${x}/10`) are invisible
 * to Tailwind's scanner and fail the same way. This scans renderer source for
 * both.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import * as path from 'path';
import postcss from 'postcss';
import { BUILTIN_THEMES } from '../src/renderer/themes';
import { themeToStyleVars } from '../src/renderer/themes/apply-theme';

const rendererRoot = path.resolve(__dirname, '../src/renderer');
const indexCss = readFileSync(path.join(rendererRoot, 'index.css'), 'utf8');

const UTILITY = String.raw`(?:bg|text|border(?:-[trblxy])?|ring(?:-offset)?|outline|fill|stroke|from|via|to|divide|placeholder|decoration|accent|caret|shadow)`;
const THEME_CLASS = new RegExp(String.raw`(?<![\w-])${UTILITY}-((?:ctp|surface)-[a-z0-9]+(?:-[a-z0-9]+)*)`, 'g');
const RUNTIME_CLASS = new RegExp(String.raw`(?<![\w-])${UTILITY}-(?:(?:ctp|surface)-)?\$\{`, 'g');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

const definedColors = new Set([...indexCss.matchAll(/--color-([a-z0-9-]+)\s*:/g)].map((m) => m[1]));

describe('Tailwind theme color classes', () => {
  const files = sourceFiles(rendererRoot);

  it('resolves every chat colour through a defined token at first paint and in every theme', () => {
    const css = postcss.parse(indexCss);
    const defaults = new Map<string, string>();
    const utilities = new Map<string, string>();
    const aliases: Record<string, string> = {
      'ctp-blue': 'ctp-accent', 'ctp-red': 'ctp-error', 'ctp-green': 'ctp-success',
      'ctp-peach': 'ctp-warning', 'ctp-yellow': 'ctp-warning', 'ctp-mauve': 'ctp-accent2',
    };
    const used = new Set<string>();
    const colour = /^rgb\(var\(--ctp-[\w-]+(?:, var\(--ctp-text\))?\)\)$/;
    const collect = (value: string) => {
      for (const [, key] of value.matchAll(/var\(\s*(--[\w-]+)/g)) used.add(key);
    };
    css.walkAtRules('theme', at => {
      at.walkDecls(/^--color-/, d => { utilities.set(d.prop.slice(8), d.value); });
    });
    css.walkRules(rule => {
      if (rule.selector === ':root') rule.walkDecls(/^--ctp-/, d => { defaults.set(d.prop, d.value); });
      if (!rule.selector.includes('chat-')) return;
      rule.walkDecls(d => {
        collect(d.value);
        expect(d.prop, rule.selector).not.toMatch(/^--ctp-/);
        if (d.prop === 'color' && !['inherit', 'currentColor'].includes(d.value)) expect(d.value, rule.selector).toMatch(colour);
      });
    });
    for (const file of files) {
      const name = path.relative(rendererRoot, file).split(path.sep).join('/');
      if (!name.startsWith('features/agents/chat/') && !name.endsWith('/TranscriptText.tsx') && !name.endsWith('/FilePreviewHost.tsx')) continue;
      const src = readFileSync(file, 'utf8');
      for (const [, token] of src.matchAll(THEME_CLASS)) {
        const value = utilities.get(token) ?? '';
        // An existing token can still be wrong, e.g. body mapped to emphasis.
        const target = aliases[token] ?? token.replace(/^surface-/, 'ctp-surface');
        const fallback = target === 'ctp-emphasis' ? ', var(--ctp-text)' : '';
        expect(value, name + ' ' + token).toBe(`rgb(var(--${target}${fallback}))`);
        collect(value);
      }
      // CSS classes generated from arbitrary values must carry the same fallback.
      for (const [use] of src.matchAll(/var\(--ctp-emphasis[^)]*\)/g)) {
        expect(use, name).toMatch(/^var\(--ctp-emphasis,\s*var\(--ctp-text\)/);
      }
      // Component colour overrides must resolve here too. The aspect ratio
      // is set on the video itself and is not a colour.
      collect(src.replaceAll('var(--chat-media-aspect)', ''));
    }
    expect(used).toContain('--ctp-emphasis');
    expect(used).toContain('--ctp-accent2');
    const channels = (s?: string) => !!s && /^\d{1,3} \d{1,3} \d{1,3}$/.test(s) && s.split(' ').every(ch => Number(ch) <= 255);
    for (const key of used) {
      const value = defaults.get(key);
      const alias = value?.match(/^var\((--ctp-[\w-]+)\)$/)?.[1];
      expect(channels(alias ? defaults.get(alias) : value), key + ' first paint').toBe(true);
    }
    for (const theme of Object.values(BUILTIN_THEMES)) {
      const vars = themeToStyleVars(theme);
      const missing = [...used].filter(key => !channels(vars[key]));
      expect(missing, theme.id).toEqual([]);
    }
  });

  it('finds the theme tokens', () => {
    expect(definedColors.has('ctp-base')).toBe(true);
    expect(definedColors.has('surface-0')).toBe(true);
  });

  it('every ctp-* / surface-* color class maps to a --color-* token in index.css', () => {
    const missing: string[] = [];
    for (const file of files) {
      const lines = readFileSync(file, 'utf8').split('\n');
      lines.forEach((line, i) => {
        for (const m of line.matchAll(THEME_CLASS)) {
          if (!definedColors.has(m[1])) {
            missing.push(`${path.relative(rendererRoot, file)}:${i + 1} ${m[0]}`);
          }
        }
      });
    }
    expect(missing).toEqual([]);
  });

  it('no color utility is built from a runtime template', () => {
    const offenders: string[] = [];
    for (const file of files) {
      const lines = readFileSync(file, 'utf8').split('\n');
      lines.forEach((line, i) => {
        if (RUNTIME_CLASS.test(line)) offenders.push(`${path.relative(rendererRoot, file)}:${i + 1}`);
        RUNTIME_CLASS.lastIndex = 0;
      });
    }
    expect(offenders).toEqual([]);
  });
});
