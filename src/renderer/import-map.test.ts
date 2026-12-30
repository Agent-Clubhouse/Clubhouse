import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import * as path from 'path';
import { runInNewContext } from 'node:vm';
import { BUILTIN_THEMES } from './themes';
import { applyTheme, bootThemeVars, hexToRgbChannels } from './themes/apply-theme';
import { bootThemeArg, parseBootThemeArg } from '../shared/boot-theme';

// Regression guard for the v0.40+ plugin-launch failure
//   TypeError: Failed to fetch dynamically imported module
// caused by the renderer import map pointing at the WRONG shim path.
//
// Layout of the packaged renderer output (forge webpack plugin):
//   .webpack/renderer/index.html        ← NO: the entry is named 'main_window'
//   .webpack/renderer/main_window/index.html   ← the actual document
//   .webpack/renderer/shims/react.js           ← CopyWebpackPlugin: from src/renderer/shims → 'shims'
//
// Import-map addresses resolve against the *document's* URL, which is one level
// deep (main_window/). So the map must use '../shims/…' to climb out to the
// shims dir. './shims/…' resolves to main_window/shims/… which does not exist →
// 404 → the plugin's whole module graph fails to fetch. (It only worked in dev,
// where the dev server serves the entry without the main_window/ segment.)

const here = path.dirname(fileURLToPath(import.meta.url));
const html = readFileSync(path.join(here, 'index.html'), 'utf-8');

describe('first paint from the saved palette in index.html', () => {
  function restore(cache: object | null, validBackground = true) {
    const script = html.match(/<script nonce="%%NONCE%%">([\s\S]*?)<\/script>/)![1];
    const vars: Record<string, string> = {};
    const classes: string[] = [];
    const checked: string[] = [];
    const style = { setProperty: (name: string, value: string) => { vars[name] = value; } };
    runInNewContext(script, {
      CSS: { supports(property: string, value: string) {
        checked.push(value);
        return property === 'background-image' && validBackground;
      } },
      document: { documentElement: { style, classList: { add: (name: string) => classes.push(name) } } },
      localStorage: { getItem: (key: string) => key === 'clubhouse-theme-vars' && cache ? JSON.stringify(cache) : null },
    });
    return { vars, classes, checked };
  }

  it('paints the palette main sends over a stale cache, once per window, with the same checks (#2755)', () => {
    const script = html.match(/<script nonce="%%NONCE%%">([\s\S]*?)<\/script>/)![1];
    const session = new Map<string, string>();
    const paint = (bootTheme: object | null) => {
      const vars: Record<string, string> = {};
      runInNewContext(script, {
        window: { clubhouse: { bootTheme: bootTheme && Object.freeze(bootTheme) } },
        sessionStorage: { getItem: (key: string) => session.get(key) ?? null, setItem: (key: string, value: string) => { session.set(key, value); } },
        localStorage: { getItem: (key: string) => (key === 'clubhouse-theme-vars' ? JSON.stringify({ '--ctp-base': '30 30 46' }) : null) },
        document: { documentElement: { style: { setProperty: (name: string, value: string) => { vars[name] = value; } }, classList: { add() {} } } },
        CSS: { supports: () => false },
      });
      return vars;
    };
    expect(paint(null)).toEqual({ '--ctp-base': '30 30 46' });
    const boot = { '--ctp-base': '252 245 240', '--theme-gradient-bg': 'linear-gradient(#000, #12g)', gradientVersion: '1' };
    expect(paint(boot)).toEqual({ '--ctp-base': '252 245 240' });
    // A reload: the cache has been written since the window opened.
    expect(paint(boot)).toEqual({ '--ctp-base': '30 30 46' });
  });

  /** A window opening with what main sent, over what the last run left in localStorage. */
  function openWindow(boot: object | null, saved: { vars?: object; font?: string; current?: object } = {}) {
    const script = html.match(/<script nonce="%%NONCE%%">([\s\S]*?)<\/script>/)![1];
    const vars: Record<string, string> = {};
    const classes: string[] = [];
    const stored: Record<string, string | undefined> = {
      'clubhouse-theme-vars': saved.vars && JSON.stringify(saved.vars),
      'clubhouse-theme-font': saved.font,
    };
    runInNewContext(script, {
      window: { clubhouse: { bootTheme: boot, currentBootTheme: saved.current && { vars: saved.current } } },
      sessionStorage: { getItem: () => null, setItem() {} },
      localStorage: { getItem: (key: string) => stored[key] ?? null },
      document: { documentElement: {
        style: { setProperty: (name: string, value: string) => { vars[name] = value; } },
        classList: { add: (name: string) => classes.push(name) },
      } },
      CSS: { supports: () => true },
    });
    return { vars, classes };
  }

  /** The palette as a window receives it: through the launch argument. */
  const sent = (id: keyof typeof BUILTIN_THEMES, gradientsOn: boolean) =>
    parseBootThemeArg([bootThemeArg(bootThemeVars(BUILTIN_THEMES[id], gradientsOn))])!;
  const notCss = (vars: Record<string, string>) => Object.keys(vars).filter((name) => !name.startsWith('--') && name !== 'color-scheme');

  describe.each([true, false])('the palette main sends, gradients %s (#2755)', (gradientsOn) => {
    it.each(['terminal', 'cyberpunk'] as const)('paints %s monospaced', (id) => {
      const { vars, classes } = openWindow(sent(id, gradientsOn));
      expect(classes).toContain('theme-mono');
      expect(notCss(vars)).toEqual([]);
    });

    it('drops a stale monospaced cache for a replacement that is not', () => {
      const { vars, classes } = openWindow(sent('maple', gradientsOn), { vars: { '--ctp-base': '0 0 0' }, font: 'mono' });
      expect(classes).not.toContain('theme-mono');
      expect(classes.includes('theme-gradient-bg')).toBe(gradientsOn && !!BUILTIN_THEMES.maple.gradients?.background);
      expect(vars['--ctp-base']).toBe(hexToRgbChannels(BUILTIN_THEMES.maple.colors.base));
      expect(notCss(vars)).toEqual([]);
    });
  });

  it('paints the current host palette over stale OS-side launch arguments and plugin cache', () => {
    const result = openWindow(sent('cyberpunk', true), {
      vars: sent('cyberpunk', true),
      font: 'mono',
      current: sent('frost', false),
    });
    expect(result.vars['--ctp-base']).toBe(hexToRgbChannels(BUILTIN_THEMES.frost.colors.base));
    expect(result.classes).toEqual([]);
    expect(result.vars).not.toHaveProperty('--theme-gradient-bg');
  });

  it('filters invalid cached variables and CSS before painting', () => {
    const vars = {
      '--ctp-base': '30 30 46', '--ctp-text': '300 0 1', '--hljs-string': 'url(test)',
      '--theme-font-ui': 'var(--unsafe)', '--theme-gradient-surface': 'linear-gradient(var(--unsafe), #fff)',
      background: 'url(test)', '--anything': 'anything',
      '--select-chevron': 'url(test)', '--shadow-depth': '0 4px 24px rgba(0, 0, 0, 0.1)',
      '--shadow-elevation': '0 12px 40px rgba(0, 0, 0, 0.08)', '--grid-dot-color': 'rgba(0, 0, 0, 0.08)',
    };
    expect(restore(vars)).toEqual({ vars: { '--ctp-base': '30 30 46' }, classes: [], checked: [] });
  });

  it.each(['', '0', 'true', 1, true])('ignores a malformed monospace marker (%j)', (themeMono) => {
    const { vars, classes } = openWindow({ '--ctp-base': '0 0 0', themeMono }, { font: 'mono' });
    expect(classes).not.toContain('theme-mono');
    expect(vars).toEqual({ '--ctp-base': '0 0 0' });
  });

  it('takes the monospace class of an ordinary launch from the saved font alone', () => {
    const saved = { '--ctp-base': '0 0 0' };
    expect(openWindow(null, { vars: saved, font: 'mono' }).classes).toEqual(['theme-mono']);
    expect(openWindow(null, { vars: saved }).classes).toEqual([]);
    expect(openWindow(null, { vars: { ...saved, themeMono: '1' } })).toEqual({ vars: saved, classes: [] });
  });

  const solid = { '--ctp-base': '255 255 255', '--ctp-text': '0 0 0' };
  const ink = { ...solid, '--ctp-emphasis': '104 104 104', '--ctp-tool-link': '20 65 150' };
  const valid = 'linear-gradient(#fff, #eee)';

  it.each([
    ['valid', valid],
    ['malformed', 'linear-gradient(#000, #12g)'],
    ['layered', 'linear-gradient(#000,#000), linear-gradient(#fff,#fff)'],
    ['129 stops', 'linear-gradient(' + Array(129).fill('#000').join(',') + ')'],
  ])('defers a legacy %s background and its dependent colours until validation', (_, background) => {
    const cached = { ...ink, '--theme-gradient-bg': background };
    expect(restore(cached)).toEqual({ vars: solid, classes: [], checked: [] });
    expect(restore({ ...cached, gradientVersion: '0' })).toEqual({ vars: solid, classes: [], checked: [] });
  });

  it.each([42, null, '', valid.padEnd(8193)])('rejects corrupt or oversized marked values before CSS parsing (case %#)', background => {
    const cached = { ...ink, gradientVersion: '1', '--theme-gradient-bg': background };
    expect(restore(cached)).toEqual({ vars: solid, classes: [], checked: [] });
  });

  it('drops an invalid cached gradient and its highlight before first paint', () => {
    const background = 'linear-gradient(#000, #12g)';
    const cached = { ...ink, gradientVersion: '1', '--theme-gradient-bg': background };
    expect(restore(cached, false)).toEqual({ vars: solid, classes: [], checked: [background] });
  });

  it.each([valid, valid.padEnd(8192)])('restores a checked gradient with its class and colours but no metadata (case %#)', background => {
    const vars = { ...ink, '--theme-gradient-bg': background };
    expect(restore({ ...vars, gradientVersion: '1' })).toEqual({ vars, classes: ['theme-gradient-bg'], checked: [background] });
  });

  it('restores the cache written by applyTheme for every built-in background', ({ onTestFinished }) => {
    const storage = new Map<string, string>();
    onTestFinished(() => { vi.unstubAllGlobals(); });
    vi.stubGlobal('localStorage', { setItem: storage.set.bind(storage), removeItem: storage.delete.bind(storage) });
    vi.stubGlobal('document', { documentElement: {
      style: { setProperty() {}, removeProperty() {} }, classList: { toggle() {} },
    } });
    for (const theme of Object.values(BUILTIN_THEMES)) {
      applyTheme(theme, { experimentalGradients: true });
      const { vars, classes } = restore(JSON.parse(storage.get('clubhouse-theme-vars')!));
      expect(vars['--ctp-emphasis'], theme.id).toBe(hexToRgbChannels(theme.colors.emphasis));
      expect(vars['--theme-gradient-bg'], theme.id).toBe(theme.gradients?.background);
      expect(classes.includes('theme-gradient-bg'), theme.id).toBe(!!theme.gradients?.background);
      expect(vars).not.toHaveProperty('gradientVersion');
    }
  });

  it.each([undefined, '', 'plum', 123, '300 4 5', '1 2'])('leaves the text fallback in effect for an older or invalid emphasis (%s)', emphasis => {
    expect(restore({ '--ctp-text': '61 34 51', '--ctp-emphasis': emphasis }).vars).toEqual({ '--ctp-text': '61 34 51' });
  });

  it('keeps the initial palette without a cache and restores valid channels before loading the app', () => {
    expect(restore(null).vars).toEqual({});
    const current = { '--ctp-text': '61 34 51', '--ctp-emphasis': '160 36 97' };
    expect(restore(current).vars).toEqual(current);
  });
});

function getImportMap(): Record<string, string> {
  const m = html.match(/<script type="importmap"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) throw new Error('no importmap script block found in index.html');
  return JSON.parse(m[1]).imports as Record<string, string>;
}

describe('renderer index.html import map', () => {
  const imports = getImportMap();

  it('maps the React bare specifiers plugins need', () => {
    expect(Object.keys(imports).sort()).toEqual(
      ['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime'].sort(),
    );
  });

  it('points shims one level up (../shims), not at the main_window-relative ./shims', () => {
    for (const [spec, addr] of Object.entries(imports)) {
      expect(addr, `${spec} → ${addr}`).toMatch(/^\.\.\/shims\//);
      expect(addr, `${spec} must not be main_window-relative`).not.toMatch(/^\.\/shims\//);
    }
  });

  it('resolves each shim to .webpack/renderer/shims from the main_window document', () => {
    // Simulate resolution against the real document URL.
    const docUrl = new URL('https://app/.webpack/renderer/main_window/index.html');
    for (const addr of Object.values(imports)) {
      const resolved = new URL(addr, docUrl).pathname;
      expect(resolved.startsWith('/.webpack/renderer/shims/')).toBe(true);
    }
  });
});

const firstPaintScript = html.match(/<script nonce="%%NONCE%%">([\s\S]*?)<\/script>/)![1];

function paint(id: keyof typeof BUILTIN_THEMES, themeId: string = id, gradients = true) {
  const active = bootThemeVars(BUILTIN_THEMES[id], gradients);
  const stale = bootThemeVars(BUILTIN_THEMES.seattle, true);
  const cache = { ...stale, themeSelection: themeId, themeExtras: gradients ? '1' : '0' };
  const styles = new Map<string, string>();
  runInNewContext(firstPaintScript, {
    window: { clubhouse: { bootTheme: stale, currentBootTheme: { vars: active, themeId } } },
    localStorage: { getItem: () => JSON.stringify(cache) },
    sessionStorage: { getItem: () => '1' },
    document: { documentElement: { style: { setProperty: styles.set.bind(styles) }, classList: { add: () => {} } } },
    CSS: { supports: () => true },
  });
  return { active, styles };
}

describe('theme first paint', () => {
  it.each(['frost', 'polar-night'] as const)('paints current %s over stale launch arguments and cache on reload', (id) => {
    const { active, styles } = paint(id);
    expect(styles.get('--ctp-base')).toBe(active['--ctp-base']);
    expect(styles.get('color-scheme')).toBe(BUILTIN_THEMES[id].type);
  });

  it.each(['catppuccin-latte', 'catppuccin-mocha'] as const)(
    'paints the host fallback %s even if the cached plugin ID and gradient flag match',
    (id) => {
      const { active, styles } = paint(id, 'plugin:local:palette', false);
      expect(styles.get('--ctp-base')).toBe(active['--ctp-base']);
      expect(styles.get('color-scheme')).toBe(BUILTIN_THEMES[id].type);
      expect(styles.has('--theme-gradient-bg')).toBe(false);
    },
  );
});
