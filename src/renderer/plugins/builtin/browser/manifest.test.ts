import { describe, it, expect } from 'vitest';
import { manifest } from './manifest';
import { validateBuiltinManifest } from '../../../../shared/manifest-validator';

describe('browser plugin manifest', () => {
  it('passes manifest validation', () => {
    const result = validateBuiltinManifest(manifest);
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it('has correct id', () => {
    expect(manifest.id).toBe('browser');
  });

  it('is dual-scoped', () => {
    expect(manifest.scope).toBe('dual');
  });

  it('targets API v0.9', () => {
    expect(manifest.engine.api).toBe(0.9);
  });

  it('declares required permissions including canvas and projects', () => {
    expect(manifest.permissions).toEqual(
      expect.arrayContaining(['commands', 'storage', 'canvas', 'widgets', 'projects']),
    );
    expect(manifest.permissions).toHaveLength(5);
  });

  it('does not declare annex permission', () => {
    expect(manifest.permissions).not.toContain('annex');
  });

  it('declares a webview canvas widget', () => {
    const widgets = manifest.contributes?.canvasWidgets;
    expect(widgets).toBeDefined();
    expect(widgets).toHaveLength(1);
    const webview = widgets![0];
    expect(webview.id).toBe('webview');
    expect(webview.label).toBe('Browser');
    expect(webview.defaultSize).toEqual({ width: 640, height: 480 });
    expect(webview.metadataKeys).toEqual(['url']);
  });

  it('contributes help topics', () => {
    expect(manifest.contributes?.help).toBeDefined();
    expect(manifest.contributes!.help!.topics).toBeDefined();
    expect(manifest.contributes!.help!.topics!.length).toBeGreaterThan(0);
  });

  it('declares allowLocalhost setting', () => {
    const settings = manifest.contributes?.settings;
    expect(settings).toBeDefined();
    const localhostSetting = settings!.find((s) => s.key === 'allowLocalhost');
    expect(localhostSetting).toBeDefined();
    expect(localhostSetting!.type).toBe('boolean');
    expect(localhostSetting!.default).toBe(false);
  });

  it('declares allowFileProtocol setting', () => {
    const settings = manifest.contributes?.settings;
    expect(settings).toBeDefined();
    const fileSetting = settings!.find((s) => s.key === 'allowFileProtocol');
    expect(fileSetting).toBeDefined();
    expect(fileSetting!.type).toBe('boolean');
    expect(fileSetting!.default).toBe(false);
  });

  it('uses declarative settings panel', () => {
    expect(manifest.settingsPanel).toBe('declarative');
  });

  it('contributes no commands, and the tab that a paired computer on v0.43 shows', () => {
    expect(manifest.contributes?.tab).toMatchObject({ label: 'Browser', title: 'Browser', layout: 'sidebar-content', icon: expect.stringContaining('<svg') });
    expect(manifest.contributes?.commands).toBeUndefined();
  });

  it('does not contribute a rail item', () => {
    expect(manifest.contributes?.railItem).toBeUndefined();
  });
});
