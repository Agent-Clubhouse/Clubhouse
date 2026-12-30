import { describe, expect, it } from 'vitest';
import { normalizeBrowserUserAgent } from './browser-user-agent';

describe('normalizeBrowserUserAgent', () => {
  it('strips Clubhouse and Electron tokens on macOS without spoofing OS or Chromium version', () => {
    const raw = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Clubhouse/0.44.0-beta.6 Chrome/130.0.6723.191 Electron/33.2.1 Safari/537.36';
    expect(normalizeBrowserUserAgent(raw)).toBe(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.6723.191 Safari/537.36',
    );
  });

  it('strips lowercase clubhouse and electron tokens on Windows', () => {
    const raw = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) clubhouse/1.0.0 Chrome/132.0.0.0 electron/34.1.0 Safari/537.36';
    expect(normalizeBrowserUserAgent(raw)).toBe(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36',
    );
  });

  it('strips tokens on Linux and handles adjacent tokens without mangling spaces', () => {
    const raw = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Clubhouse/0.44.0 Electron/33.2.1 Chrome/130.0.6723.191 Safari/537.36';
    expect(normalizeBrowserUserAgent(raw)).toBe(
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.6723.191 Safari/537.36',
    );
  });

  it('handles tokens at start, end, or without a version suffix', () => {
    expect(normalizeBrowserUserAgent('Clubhouse/1.0 Chrome/130.0.0.0 Electron')).toBe('Chrome/130.0.0.0');
    expect(normalizeBrowserUserAgent('Clubhouse Electron/33.0 Chrome/130.0.0.0 Safari/537.36')).toBe('Chrome/130.0.0.0 Safari/537.36');
  });

  it('leaves unrelated tokens containing clubhouse or electron as substrings intact', () => {
    const raw = 'Mozilla/5.0 (X11; Linux x86_64) MyClubhouse/1.0 ElectronApp/2.0 Chrome/130.0.0.0 Safari/537.36';
    expect(normalizeBrowserUserAgent(raw)).toBe(raw);
  });

  it('is idempotent on already-standard Chrome user agents and handles empty/whitespace input', () => {
    const standard = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.6723.191 Safari/537.36';
    expect(normalizeBrowserUserAgent(standard)).toBe(standard);
    expect(normalizeBrowserUserAgent(normalizeBrowserUserAgent(standard))).toBe(standard);
    expect(normalizeBrowserUserAgent('')).toBe('');
    expect(normalizeBrowserUserAgent('   \t\n  ')).toBe('');
  });
});
