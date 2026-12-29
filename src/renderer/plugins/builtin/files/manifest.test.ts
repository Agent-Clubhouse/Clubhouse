import { describe, it, expect } from 'vitest';
import { manifest } from './manifest';
import { validateBuiltinManifest } from '../../../../shared/manifest-validator';

describe('files plugin manifest', () => {
  it('passes manifest validation', () => {
    const result = validateBuiltinManifest(manifest);
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it('has correct id', () => {
    expect(manifest.id).toBe('files');
  });

  it('is project-scoped', () => {
    expect(manifest.scope).toBe('project');
  });

  it('targets API v0.9', () => {
    expect(manifest.engine.api).toBe(0.9);
  });

  it('declares required permissions including canvas and projects', () => {
    expect(manifest.permissions).toEqual(
      expect.arrayContaining(['files', 'files.watch', 'git', 'commands', 'notifications', 'storage', 'canvas', 'annex', 'projects']),
    );
    expect(manifest.permissions).toHaveLength(9);
  });

  it('declares a file-viewer canvas widget', () => {
    const widgets = manifest.contributes?.canvasWidgets;
    expect(widgets).toBeDefined();
    expect(widgets).toHaveLength(1);
    const fileViewer = widgets![0];
    expect(fileViewer.id).toBe('file-viewer');
    expect(fileViewer.label).toBe('File Viewer');
    expect(fileViewer.defaultSize).toEqual({ width: 560, height: 480 });
    expect(fileViewer.metadataKeys).toEqual(['projectId', 'filePath', 'rootPath']);
  });

  it('contributes no commands, and the tab that a paired computer on v0.43 shows', () => {
    expect(manifest.contributes?.tab).toMatchObject({ label: 'Files', title: 'Files', layout: 'sidebar-content', icon: expect.stringContaining('<svg') });
    expect(manifest.contributes?.commands).toBeUndefined();
  });

  it('does not contribute a rail item (project-scoped only)', () => {
    expect(manifest.contributes?.railItem).toBeUndefined();
  });

  it('uses declarative settings panel', () => {
    expect(manifest.settingsPanel).toBe('declarative');
  });

  it('defaults showHiddenFiles to true', () => {
    const settings = manifest.contributes?.settings;
    expect(settings).toBeDefined();
    const hiddenSetting = settings!.find((s) => s.key === 'showHiddenFiles');
    expect(hiddenSetting).toBeDefined();
    expect(hiddenSetting!.default).toBe(true);
  });
});
