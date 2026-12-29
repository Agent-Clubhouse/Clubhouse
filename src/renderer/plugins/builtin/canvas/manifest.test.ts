import { describe, it, expect } from 'vitest';
import { manifest } from './manifest';
import { validateBuiltinManifest } from '../../../../shared/manifest-validator';

describe('canvas manifest', () => {
  it('passes validateBuiltinManifest()', () => {
    const result = validateBuiltinManifest(manifest);
    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it('has id "canvas"', () => {
    expect(manifest.id).toBe('canvas');
  });

  it('has scope "dual"', () => {
    expect(manifest.scope).toBe('dual');
  });

  it('targets engine.api 0.9', () => {
    expect(manifest.engine.api).toBe(0.9);
  });

  it('contributes tab.title and railItem.title', () => {
    expect(manifest.contributes!.tab!.title).toBe('Canvas');
    expect(manifest.contributes!.railItem!.title).toBe('Canvas');
  });

  it('declares required permissions', () => {
    expect(manifest.permissions).toEqual(
      expect.arrayContaining([
        'commands', 'storage', 'agents', 'projects',
        'widgets', 'navigation', 'files',
      ]),
    );
    // 7 base permissions
    expect(manifest.permissions!.length).toBeGreaterThanOrEqual(7);
  });

  it('declares agents.free-agent-mode alongside its agents parent (#1564)', () => {
    // Deliberate grant: the "+ New Agent" picker exposes a user-initiated Free
    // Agent Mode toggle, so canvas needs this permission or every create with
    // it checked silently throws at the plugin-api-agents.ts gate.
    expect(manifest.permissions).toContain('agents.free-agent-mode');
    expect(manifest.permissions).toContain('agents');
  });

  it('contributes a tab with label and full layout', () => {
    expect(manifest.contributes?.tab).toBeDefined();
    expect(manifest.contributes!.tab!.label).toBe('Canvas');
    expect(manifest.contributes!.tab!.layout).toBe('full');
  });

  it('contributes a railItem with label and top position', () => {
    expect(manifest.contributes?.railItem).toBeDefined();
    expect(manifest.contributes!.railItem!.label).toBe('Canvas');
    expect(manifest.contributes!.railItem!.position).toBe('top');
  });

  it('contributes only the reset-viewport command, with a defaultBinding', () => {
    expect(manifest.contributes!.commands).toEqual([
      { id: 'reset-viewport', title: 'Reset Canvas Viewport', defaultBinding: 'Meta+Shift+0' },
    ]);
  });

  it('contributes project-local storage scope', () => {
    expect(manifest.contributes?.storage).toBeDefined();
    expect(manifest.contributes!.storage!.scope).toBe('project-local');
  });

  it('no longer contributes the dead cross-project-canvas setting', () => {
    expect(manifest.contributes!.settings!.find((s) => s.key === 'cross-project-canvas')).toBeUndefined();
  });

  it('contributes bidirectional-wires boolean setting with default false', () => {
    const setting = manifest.contributes!.settings!.find((s) => s.key === 'bidirectional-wires');
    expect(setting).toBeDefined();
    expect(setting!.type).toBe('boolean');
    expect(setting!.default).toBe(false);
  });

  it('contributes create-bidirectional-wires boolean setting with default true', () => {
    const setting = manifest.contributes!.settings!.find((s) => s.key === 'create-bidirectional-wires');
    expect(setting).toBeDefined();
    expect(setting!.type).toBe('boolean');
    expect(setting!.default).toBe(true);
  });

  it('uses declarative settings panel', () => {
    expect(manifest.settingsPanel).toBe('declarative');
  });
});
