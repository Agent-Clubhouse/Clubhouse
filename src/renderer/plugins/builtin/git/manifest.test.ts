import { describe, it, expect } from 'vitest';
import { manifest } from './manifest';
import { validateBuiltinManifest } from '../../manifest-validator';

describe('git plugin manifest', () => {
  it('passes manifest validation', () => {
    const result = validateBuiltinManifest(manifest);
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it('has correct id', () => {
    expect(manifest.id).toBe('git');
  });

  it('is project-scoped', () => {
    expect(manifest.scope).toBe('project');
  });

  it('targets API v0.9', () => {
    expect(manifest.engine.api).toBe(0.9);
  });

  it('declares required permissions including canvas and projects', () => {
    expect(manifest.permissions).toEqual(
      expect.arrayContaining(['git', 'files', 'commands', 'notifications', 'storage', 'canvas', 'projects']),
    );
    expect(manifest.permissions).toHaveLength(8);
  });

  it('declares remote Git support', () => {
    expect(manifest.permissions).toContain('annex');
  });

  it('contributes tab.title', () => {
    expect(manifest.contributes!.tab!.title).toBe('Git');
  });

  it('declares a git-status canvas widget', () => {
    const widgets = manifest.contributes?.canvasWidgets;
    expect(widgets).toBeDefined();
    expect(widgets).toHaveLength(1);
    const widget = widgets![0];
    expect(widget.id).toBe('git-status');
    expect(widget.label).toBe('Git Diff');
    expect(widget.defaultSize).toEqual({ width: 700, height: 500 });
    expect(widget.metadataKeys).toEqual(['projectId', 'worktreePath', 'agentId', 'worktreeId']);
  });

  it('contributes help topics', () => {
    expect(manifest.contributes?.help).toBeDefined();
    expect(manifest.contributes!.help!.topics).toBeDefined();
    expect(manifest.contributes!.help!.topics!.length).toBeGreaterThan(0);
  });

  it('contributes a sidebar-content layout tab', () => {
    expect(manifest.contributes?.tab).toBeDefined();
    expect(manifest.contributes!.tab!.layout).toBe('sidebar-content');
    expect(manifest.contributes!.tab!.label).toBe('Git');
  });

  it('contributes a refresh command with defaultBinding', () => {
    const cmds = manifest.contributes?.commands;
    expect(cmds).toBeDefined();
    const refresh = cmds!.find((c) => c.id === 'refresh');
    expect(refresh).toBeDefined();
    expect(refresh!.defaultBinding).toBe('Meta+Shift+G');
  });

  it('has a tab icon (SVG string)', () => {
    expect(manifest.contributes!.tab!.icon).toContain('<svg');
  });

  it('does not contribute a rail item (project-scoped only)', () => {
    expect(manifest.contributes?.railItem).toBeUndefined();
  });
});
