import { ThemeDefinition } from '../../shared/types';
import { onAccentColor } from './theme-contrast';

export function hexToRgbChannels(hex: string): string {
  if (!hex) return '0 0 0';
  const h = hex.replace('#', '');
  const r = parseInt(h.substring(0, 2), 16);
  const g = parseInt(h.substring(2, 4), 16);
  const b = parseInt(h.substring(4, 6), 16);
  return `${r} ${g} ${b}`;
}

/**
 * The chevron every native select draws (#2443), in the theme's overlay1 color.
 * A data URI can't read a CSS variable, so each theme sets its own.
 */
export function selectChevron(hex: string | undefined): string {
  const color = `rgb(${hexToRgbChannels(hex ?? '#7f849c').split(' ').join(',')})`;
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 12 12'><path d='M3 4.5 6 7.5 9 4.5' fill='none' stroke='${color}' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'/></svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

/** Colors a theme may leave out, for index.css to default: chat emphasis and the mascot brand tints (#2019). */
function optionalColorMap(theme: ThemeDefinition): Record<string, string | undefined> {
  return {
    '--ctp-emphasis': theme.colors.emphasis,
    '--brand-claude': theme.colors.brandClaude,
    '--brand-claude-ink': theme.colors.brandClaudeInk,
    '--brand-copilot': theme.colors.brandCopilot,
    '--brand-codex': theme.colors.brandCodex,
  };
}

export interface ApplyThemeOptions {
  /** When true, apply font and gradient CSS variables from the theme. */
  experimentalGradients?: boolean;
  /**
   * Write the flash-prevention caches in localStorage (default true). localStorage is
   * shared by every window of the app, so a pop-out sets this false: it applies themes
   * to itself without replacing the main window's cache, e.g. with the Mocha fallback (#5635).
   */
  persistCache?: boolean;
}

export function applyTheme(theme: ThemeDefinition, options?: ApplyThemeOptions): void {
  const s = document.documentElement.style;
  const el = document.documentElement;
  const cache: Record<string, string> = {};

  // Set color CSS variables (space-separated RGB channels)
  const colorMap: Record<string, string> = {
    '--ctp-base': theme.colors.base,
    '--ctp-mantle': theme.colors.mantle,
    '--ctp-crust': theme.colors.crust,
    '--ctp-text': theme.colors.text,
    '--ctp-subtext0': theme.colors.subtext0,
    '--ctp-subtext1': theme.colors.subtext1,
    '--ctp-surface0': theme.colors.surface0,
    '--ctp-surface1': theme.colors.surface1,
    '--ctp-surface2': theme.colors.surface2,
    '--ctp-accent': theme.colors.accent,
    '--ctp-link': theme.colors.link,
    '--ctp-warning': theme.colors.warning,
    '--ctp-error': theme.colors.error,
    '--ctp-info': theme.colors.info,
    '--ctp-success': theme.colors.success,
    '--ctp-accent2': theme.colors.accent2,
    '--ctp-overlay': theme.colors.overlay,
    '--ctp-overlay0': theme.colors.overlay0,
    '--ctp-overlay1': theme.colors.overlay1,
    // Text on accent-filled buttons and tiles (#3086).
    '--ctp-on-accent': onAccentColor(theme.colors),
  };

  for (const [varName, hex] of Object.entries(colorMap)) {
    if (hex === undefined) continue;
    const rgb = hexToRgbChannels(hex);
    s.setProperty(varName, rgb);
    cache[varName] = rgb;
  }

  const chevron = selectChevron(theme.colors.overlay1);
  s.setProperty('--select-chevron', chevron);
  cache['--select-chevron'] = chevron;

  // Optional colors: clear an unset one so the previous theme's value
  // doesn't linger and the index.css default applies.
  for (const [varName, hex] of Object.entries(optionalColorMap(theme))) {
    if (hex === undefined) {
      s.removeProperty(varName);
      continue;
    }
    const rgb = hexToRgbChannels(hex);
    s.setProperty(varName, rgb);
    cache[varName] = rgb;
  }

  // Set highlight.js CSS variables (hex values)
  const hljsMap: Record<string, string> = {
    '--hljs-keyword': theme.hljs.keyword,
    '--hljs-string': theme.hljs.string,
    '--hljs-number': theme.hljs.number,
    '--hljs-comment': theme.hljs.comment,
    '--hljs-function': theme.hljs.function,
    '--hljs-type': theme.hljs.type,
    '--hljs-variable': theme.hljs.variable,
    '--hljs-regexp': theme.hljs.regexp,
    '--hljs-tag': theme.hljs.tag,
    '--hljs-attribute': theme.hljs.attribute,
    '--hljs-symbol': theme.hljs.symbol,
    '--hljs-meta': theme.hljs.meta,
    '--hljs-addition': theme.hljs.addition,
    '--hljs-deletion': theme.hljs.deletion,
    '--hljs-property': theme.hljs.property,
    '--hljs-punctuation': theme.hljs.punctuation,
  };

  for (const [varName, hex] of Object.entries(hljsMap)) {
    s.setProperty(varName, hex);
    cache[varName] = hex;
  }

  // Set shadow CSS variables (theme-aware for light/dark)
  const shadowMap: Record<string, Record<'dark' | 'light', string>> = {
    '--shadow-depth': {
      dark: '0 4px 24px rgba(0, 0, 0, 0.5)',
      light: '0 4px 24px rgba(0, 0, 0, 0.1)',
    },
    '--shadow-elevation': {
      dark: '0 12px 40px rgba(0, 0, 0, 0.6)',
      light: '0 12px 40px rgba(0, 0, 0, 0.08)',
    },
    '--grid-dot-color': {
      dark: 'rgba(255, 255, 255, 0.1)',
      light: 'rgba(0, 0, 0, 0.08)',
    },
  };

  for (const [varName, themeValues] of Object.entries(shadowMap)) {
    const value = themeValues[theme.type];
    s.setProperty(varName, value);
    cache[varName] = value;
  }

  const persistCache = options?.persistCache !== false;

  // Font override (Terminal theme)
  if (theme.fontOverride) {
    el.classList.add('theme-mono');
    if (persistCache) localStorage.setItem('clubhouse-theme-font', theme.fontOverride);
  } else {
    el.classList.remove('theme-mono');
    if (persistCache) localStorage.removeItem('clubhouse-theme-font');
  }

  // Custom fonts and gradients
  if (options?.experimentalGradients) {
    // Fonts
    if (theme.fonts?.ui) {
      s.setProperty('--theme-font-ui', theme.fonts.ui);
      el.classList.add('theme-font-ui');
      cache['--theme-font-ui'] = theme.fonts.ui;
    } else {
      s.removeProperty('--theme-font-ui');
      el.classList.remove('theme-font-ui');
    }
    if (theme.fonts?.mono) {
      s.setProperty('--theme-font-mono', theme.fonts.mono);
      el.classList.add('theme-font-mono');
      cache['--theme-font-mono'] = theme.fonts.mono;
    } else {
      s.removeProperty('--theme-font-mono');
      el.classList.remove('theme-font-mono');
    }

    // Gradients — class-based on <html> to avoid the Windows compositing
    // bug caused by always setting background-image: none on body.
    if (theme.gradients?.background) {
      s.setProperty('--theme-gradient-bg', theme.gradients.background);
      el.classList.add('theme-gradient-bg');
      cache['--theme-gradient-bg'] = theme.gradients.background;
    } else {
      s.removeProperty('--theme-gradient-bg');
      el.classList.remove('theme-gradient-bg');
    }
    if (theme.gradients?.surface) {
      s.setProperty('--theme-gradient-surface', theme.gradients.surface);
      cache['--theme-gradient-surface'] = theme.gradients.surface;
    } else {
      s.removeProperty('--theme-gradient-surface');
    }
    if (theme.gradients?.accent) {
      s.setProperty('--theme-gradient-accent', theme.gradients.accent);
      cache['--theme-gradient-accent'] = theme.gradients.accent;
    } else {
      s.removeProperty('--theme-gradient-accent');
    }
  } else {
    // Feature disabled — clean up any previously set font and gradient variables
    s.removeProperty('--theme-font-ui');
    s.removeProperty('--theme-font-mono');
    s.removeProperty('--theme-gradient-bg');
    s.removeProperty('--theme-gradient-surface');
    s.removeProperty('--theme-gradient-accent');
    el.classList.remove('theme-font-ui', 'theme-font-mono');
    el.classList.remove('theme-gradient-bg');
  }

  // Cache to localStorage for flash prevention
  if (persistCache) localStorage.setItem('clubhouse-theme-vars', JSON.stringify(cache));
}

/** Generate CSS variable overrides as a style object for scoped theme application (zones). */
export function themeToStyleVars(theme: ThemeDefinition): Record<string, string> {
  const vars: Record<string, string> = {};

  const colorMap: Record<string, string> = {
    '--ctp-base': theme.colors.base,
    '--ctp-mantle': theme.colors.mantle,
    '--ctp-crust': theme.colors.crust,
    '--ctp-text': theme.colors.text,
    '--ctp-subtext0': theme.colors.subtext0,
    '--ctp-subtext1': theme.colors.subtext1,
    '--ctp-surface0': theme.colors.surface0,
    '--ctp-surface1': theme.colors.surface1,
    '--ctp-surface2': theme.colors.surface2,
    '--ctp-accent': theme.colors.accent,
    '--ctp-link': theme.colors.link,
    '--ctp-warning': theme.colors.warning,
    '--ctp-error': theme.colors.error,
    '--ctp-info': theme.colors.info,
    '--ctp-success': theme.colors.success,
    '--ctp-accent2': theme.colors.accent2,
    '--ctp-overlay': theme.colors.overlay,
    '--ctp-overlay0': theme.colors.overlay0,
    '--ctp-overlay1': theme.colors.overlay1,
    // Text on accent-filled buttons and tiles (#3086).
    '--ctp-on-accent': onAccentColor(theme.colors),
  };

  for (const [varName, hex] of Object.entries(colorMap)) {
    if (hex !== undefined) vars[varName] = hexToRgbChannels(hex);
  }
  for (const [varName, hex] of Object.entries(optionalColorMap(theme))) {
    if (hex !== undefined) vars[varName] = hexToRgbChannels(hex);
  }
  vars['--select-chevron'] = selectChevron(theme.colors.overlay1);
  // The defaults that follow the text color use the zone's own, not the app theme's.
  if (theme.colors.text) {
    vars['--brand-codex'] ??= hexToRgbChannels(theme.colors.text);
    vars['--ctp-emphasis'] ??= hexToRgbChannels(theme.colors.text);
  }

  return vars;
}
