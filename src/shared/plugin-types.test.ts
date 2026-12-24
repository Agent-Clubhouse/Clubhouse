import { describe, it, expect } from 'vitest';
import {
  ALL_PLUGIN_PERMISSIONS,
  PERMISSION_HIERARCHY,
  PERMISSION_RISK_LEVELS,
} from './plugin-types';
import type { PluginPermission } from './plugin-types';

describe('permission hierarchy', () => {
  describe('PERMISSION_HIERARCHY', () => {
    it('every child key is a valid permission', () => {
      for (const child of Object.keys(PERMISSION_HIERARCHY)) {
        expect(ALL_PLUGIN_PERMISSIONS).toContain(child);
      }
    });

    it('every parent value is a valid permission', () => {
      for (const parent of Object.values(PERMISSION_HIERARCHY)) {
        expect(ALL_PLUGIN_PERMISSIONS).toContain(parent);
      }
    });

    it('no permission is its own parent', () => {
      for (const [child, parent] of Object.entries(PERMISSION_HIERARCHY)) {
        expect(child).not.toBe(parent);
      }
    });

    it('contains the expected parent-child relationships', () => {
      expect(PERMISSION_HIERARCHY['files.external']).toBe('files');
      expect(PERMISSION_HIERARCHY['files.watch']).toBe('files');
      expect(PERMISSION_HIERARCHY['agent-config.cross-project']).toBe('agent-config');
      expect(PERMISSION_HIERARCHY['agent-config.permissions']).toBe('agent-config');
      expect(PERMISSION_HIERARCHY['agent-config.mcp']).toBe('agent-config');
      expect(PERMISSION_HIERARCHY['agents.free-agent-mode']).toBe('agents');
    });

    it('has no cycles (hierarchy is a DAG)', () => {
      for (const startPerm of Object.keys(PERMISSION_HIERARCHY) as PluginPermission[]) {
        const visited = new Set<string>();
        let current: PluginPermission | null = startPerm;
        while (current !== null) {
          expect(visited.has(current)).toBe(false);
          visited.add(current);
          current = PERMISSION_HIERARCHY[current] ?? null;
        }
      }
    });
  });

  describe('PERMISSION_RISK_LEVELS', () => {
    it('covers all permissions', () => {
      for (const perm of ALL_PLUGIN_PERMISSIONS) {
        expect(PERMISSION_RISK_LEVELS[perm]).toBeDefined();
        expect(['safe', 'elevated', 'dangerous']).toContain(PERMISSION_RISK_LEVELS[perm]);
      }
    });

    it('classifies dangerous permissions correctly', () => {
      expect(PERMISSION_RISK_LEVELS['agent-config.permissions']).toBe('dangerous');
      expect(PERMISSION_RISK_LEVELS['agents.free-agent-mode']).toBe('dangerous');
    });

    it('classifies safe permissions correctly', () => {
      expect(PERMISSION_RISK_LEVELS['logging']).toBe('safe');
      expect(PERMISSION_RISK_LEVELS['theme']).toBe('safe');
      expect(PERMISSION_RISK_LEVELS['events']).toBe('safe');
      expect(PERMISSION_RISK_LEVELS['badges']).toBe('safe');
    });

    it('classifies elevated permissions correctly', () => {
      expect(PERMISSION_RISK_LEVELS['storage']).toBe('elevated');
      expect(PERMISSION_RISK_LEVELS['files']).toBe('elevated');
      expect(PERMISSION_RISK_LEVELS['files.watch']).toBe('elevated');
      expect(PERMISSION_RISK_LEVELS['terminal']).toBe('elevated');
      expect(PERMISSION_RISK_LEVELS['process']).toBe('elevated');
      expect(PERMISSION_RISK_LEVELS['annex']).toBe('elevated');
    });
  });
});
