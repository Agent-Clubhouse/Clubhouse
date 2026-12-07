import { describe, it, expect } from 'vitest';
import {
  PLUGIN_PROTOCOL_SCHEME,
  PLUGIN_SANDBOX_PROTOCOL_SCHEME,
  PLUGIN_PROTOCOL_HOST,
  buildPluginModuleUrl,
  parsePluginModuleUrl,
  buildPluginSandboxOrigin,
  buildPluginSandboxRuntimeUrl,
  buildPluginSandboxModuleUrl,
  parsePluginSandboxModuleUrl,
  isPluginSandboxUrl,
} from './plugin-protocol-url';

describe('plugin-protocol-url', () => {
  describe('buildPluginModuleUrl', () => {
    it('builds a clubhouse-plugin:// URL with the version in the path', () => {
      const url = buildPluginModuleUrl('/Users/me/.clubhouse/plugins/automations/dist/main.js', 1780813375562);
      expect(url).toBe(
        'clubhouse-plugin://plugin/v1780813375562/Users/me/.clubhouse/plugins/automations/dist/main.js',
      );
    });

    it('round-trips through parse', () => {
      const abs = '/Users/me/.clubhouse/plugins/automations/dist/main.js';
      const parsed = parsePluginModuleUrl(buildPluginModuleUrl(abs, 42));
      expect(parsed).toEqual({ version: '42', filePath: abs });
    });

    it('percent-encodes path segments with spaces, and parse decodes them', () => {
      const abs = '/Users/me/my plugins/cool plugin/dist/main.js';
      const url = buildPluginModuleUrl(abs, 1);
      expect(url).toContain('my%20plugins');
      expect(parsePluginModuleUrl(url)).toEqual({ version: '1', filePath: abs });
    });

    it('normalizes Windows backslashes and round-trips the drive-letter path', () => {
      const url = buildPluginModuleUrl('C:\\Users\\me\\.clubhouse\\plugins\\p\\dist\\main.js', 7);
      expect(url).toBe('clubhouse-plugin://plugin/v7/C:/Users/me/.clubhouse/plugins/p/dist/main.js');
      expect(parsePluginModuleUrl(url)).toEqual({
        version: '7',
        filePath: 'C:/Users/me/.clubhouse/plugins/p/dist/main.js',
      });
    });
  });

  describe('relative-import resolution (the whole point)', () => {
    it('resolves a sibling import to the same version prefix', () => {
      const entry = buildPluginModuleUrl('/p/dist/main.js', 99);
      // What Chromium's standard-scheme URL resolver produces for `import './util.js'`:
      const sibling = new URL('./util.js', entry).href;
      expect(sibling).toBe('clubhouse-plugin://plugin/v99/p/dist/util.js');
      // And it parses back to the real sibling path with the SAME version → cache-bust propagates.
      expect(parsePluginModuleUrl(sibling)).toEqual({ version: '99', filePath: '/p/dist/util.js' });
    });

    it('resolves a nested sibling (../lib/x.js) within the version prefix', () => {
      const entry = buildPluginModuleUrl('/p/dist/main.js', 5);
      const nested = new URL('../lib/x.js', entry).href;
      expect(parsePluginModuleUrl(nested)).toEqual({ version: '5', filePath: '/p/lib/x.js' });
    });
  });

  describe('parsePluginModuleUrl — rejects malformed input', () => {
    it('returns null for a different scheme', () => {
      expect(parsePluginModuleUrl('file:///p/dist/main.js')).toBeNull();
      expect(parsePluginModuleUrl('clubhouse://open-file?path=/x')).toBeNull();
    });

    it('returns null for the wrong host', () => {
      expect(parsePluginModuleUrl('clubhouse-plugin://evil/v1/p/main.js')).toBeNull();
    });

    it('returns null when the version prefix is missing', () => {
      expect(parsePluginModuleUrl('clubhouse-plugin://plugin/p/dist/main.js')).toBeNull();
    });

    it('returns null for a non-URL string', () => {
      expect(parsePluginModuleUrl('not a url')).toBeNull();
    });

    it('exposes stable scheme/host constants', () => {
      expect(PLUGIN_PROTOCOL_SCHEME).toBe('clubhouse-plugin');
      expect(PLUGIN_SANDBOX_PROTOCOL_SCHEME).toBe('clubhouse-plugin-sandbox');
      expect(PLUGIN_PROTOCOL_HOST).toBe('plugin');
    });
  });

  describe('clubhouse-plugin-sandbox: URL helpers (#4939 step 4)', () => {
    it('builds and parses opaque-host module URLs and propagates version across relative imports', () => {
      expect(buildPluginSandboxOrigin('p-abc123')).toBe('clubhouse-plugin-sandbox://p-abc123');
      expect(buildPluginSandboxRuntimeUrl('p-abc123')).toBe('clubhouse-plugin-sandbox://p-abc123/runtime.html');

      const entry = buildPluginSandboxModuleUrl('p-abc123', './dist\\main.js', 77);
      expect(entry).toBe('clubhouse-plugin-sandbox://p-abc123/v77/dist/main.js');
      expect(parsePluginSandboxModuleUrl(entry)).toEqual({
        opaqueHost: 'p-abc123',
        version: '77',
        relativePath: 'dist/main.js',
      });

      const sibling = new URL('./lib/nested.js', entry).href;
      expect(parsePluginSandboxModuleUrl(sibling)).toEqual({
        opaqueHost: 'p-abc123',
        version: '77',
        relativePath: 'dist/lib/nested.js',
      });
    });

    it('rejects malformed hosts, traversal segments, and non-sandbox schemes', () => {
      expect(() => buildPluginSandboxOrigin('BAD_HOST')).toThrow();
      expect(parsePluginSandboxModuleUrl('clubhouse-plugin://plugin/v1/dist/main.js')).toBeNull();
      expect(parsePluginSandboxModuleUrl('clubhouse-plugin-sandbox://p-abc123/runtime.html')).toBeNull();
      expect(parsePluginSandboxModuleUrl('clubhouse-plugin-sandbox://p-abc123/v1/%2e%2e/secret.js')).toBeNull();
      expect(parsePluginSandboxModuleUrl('clubhouse-plugin-sandbox://p-abc123/v1/a%5cb.js')).toBeNull();
      expect(isPluginSandboxUrl('clubhouse-plugin-sandbox://p-abc123/runtime.html')).toBe(true);
      expect(isPluginSandboxUrl('blob:clubhouse-plugin-sandbox://p-abc123/uuid')).toBe(true);
      expect(isPluginSandboxUrl('file:///index.html')).toBe(false);
    });
  });
});
