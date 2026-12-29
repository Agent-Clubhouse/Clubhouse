import { describe, it, expect } from 'vitest';
import { manifest } from './manifest';
import { validateBuiltinManifest } from '../../../../shared/manifest-validator';

describe('terminal plugin manifest', () => {
  it('passes manifest validation', () => {
    const result = validateBuiltinManifest(manifest);
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it('has correct id', () => {
    expect(manifest.id).toBe('terminal');
  });

  it('is project-scoped', () => {
    expect(manifest.scope).toBe('project');
  });

  it('targets API v0.9', () => {
    expect(manifest.engine.api).toBe(0.9);
  });

  it('declares required permissions including canvas', () => {
    expect(manifest.permissions).toEqual(
      expect.arrayContaining(['terminal', 'commands', 'agents', 'canvas', 'annex', 'projects']),
    );
    expect(manifest.permissions).toHaveLength(6);
  });

  it('declares the projects permission required by its canvas widget', () => {
    // TerminalCanvasWidget calls api.projects.list() to populate the project
    // picker; without this permission the canvas widget is disabled at runtime.
    expect(manifest.permissions).toContain('projects');
  });

  it('declares a shell canvas widget', () => {
    const widgets = manifest.contributes?.canvasWidgets;
    expect(widgets).toBeDefined();
    expect(widgets).toHaveLength(1);
    const shell = widgets![0];
    expect(shell.id).toBe('shell');
    expect(shell.label).toBe('Terminal');
    expect(shell.defaultSize).toEqual({ width: 480, height: 360 });
    expect(shell.metadataKeys).toEqual(['projectId', 'cwd']);
  });

  it('contributes no commands, and the tab that a paired computer on v0.43 shows', () => {
    expect(manifest.contributes?.tab).toMatchObject({ label: 'Terminal', title: 'Terminal', layout: 'sidebar-content', icon: expect.stringContaining('<svg') });
    expect(manifest.contributes?.commands).toBeUndefined();
  });

  it('does not contribute a rail item (project-scoped only)', () => {
    expect(manifest.contributes?.railItem).toBeUndefined();
  });
});
