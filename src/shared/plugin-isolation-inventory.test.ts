import { describe, it, expect } from 'vitest';
import {
  INVENTORY_API_VERSIONS,
  PLUGIN_ISOLATION_INVENTORY,
  PLUGIN_WORKSPACE_SUBHANDLE_INVENTORY,
  inventoryKeysForVersion,
  type IsolationRoute,
  type PluginApiInventoryEntry,
} from './plugin-isolation-inventory';
import { ALL_PLUGIN_PERMISSIONS, PERMISSION_HIERARCHY } from './plugin-types';
import { SUPPORTED_PLUGIN_API_VERSIONS } from './marketplace-types';

const VALID_ROUTES = new Set<IsolationRoute>([
  'broker-main',
  'broker-host',
  'read-model',
  'in-frame',
  'removed',
]);

const ALL_PERMS = new Set<string>(ALL_PLUGIN_PERMISSIONS);

function assertValidEntries(entries: Readonly<Record<string, PluginApiInventoryEntry>>): void {
  for (const [key, entry] of Object.entries(entries)) {
    expect(VALID_ROUTES.has(entry.route), `${key}: invalid route "${entry.route}"`).toBe(true);
    if (entry.permission !== null) {
      expect(ALL_PERMS.has(entry.permission), `${key}: unknown permission "${entry.permission}"`).toBe(true);
    }
    for (const cond of entry.conditionalPermissions ?? []) {
      expect(ALL_PERMS.has(cond), `${key}: unknown conditional permission "${cond}"`).toBe(true);
      // Conditional sub-permissions with a hierarchy parent must share a compatible base permission.
      const parent = PERMISSION_HIERARCHY[cond];
      if (parent && entry.permission !== null) {
        const entryBase = PERMISSION_HIERARCHY[entry.permission] ?? entry.permission;
        expect(parent, `${key}: conditional "${cond}" parent mismatch`).toBe(entryBase);
      }
    }
    expect(entry.versions.length, `${key}: must list at least one API version`).toBeGreaterThan(0);
    for (const v of entry.versions) {
      expect(INVENTORY_API_VERSIONS, `${key}: unknown API version ${v}`).toContain(v);
    }
    expect(entry.notes.trim().length, `${key}: notes must be non-empty`).toBeGreaterThan(0);
  }
}

describe('PLUGIN_ISOLATION_INVENTORY metadata integrity', () => {
  it('covers exactly the supported plugin API versions (0.7, 0.8, 0.9)', () => {
    expect([...INVENTORY_API_VERSIONS]).toEqual([...SUPPORTED_PLUGIN_API_VERSIONS]);
  });

  it('uses only valid routes, declared permissions, and non-empty notes', () => {
    assertValidEntries(PLUGIN_ISOLATION_INVENTORY);
    assertValidEntries(PLUGIN_WORKSPACE_SUBHANDLE_INVENTORY);
  });

  it('includes legacy hub only for API 0.7 and 0.8 (removed in 0.9)', () => {
    expect(inventoryKeysForVersion(0.7)).toContain('hub');
    expect(inventoryKeysForVersion(0.8)).toContain('hub');
    expect(inventoryKeysForVersion(0.9)).not.toContain('hub');
    expect(PLUGIN_ISOLATION_INVENTORY.hub.route).toBe('removed');
  });

  it('keeps all five classification routes represented in the inventory', () => {
    const usedRoutes = new Set(Object.values(PLUGIN_ISOLATION_INVENTORY).map((e) => e.route));
    for (const route of VALID_ROUTES) {
      expect(usedRoutes.has(route), `expected at least one entry with route "${route}"`).toBe(true);
    }
  });
});
