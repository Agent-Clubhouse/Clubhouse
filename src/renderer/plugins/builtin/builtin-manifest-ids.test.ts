import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { RESERVED_BUILTIN_PLUGIN_IDS, validateBuiltinManifest, validateManifest } from '../../../shared/manifest-validator';
import { manifest as goobersManifest } from './goobers/manifest';
import { getBuiltinPlugins } from './index';

// Goobers is added by hand because the registry leaves it out on Windows.
const manifests = [...new Set([
  ...getBuiltinPlugins({ goobers: true }).map(({ manifest }) => manifest),
  goobersManifest,
])];

describe('reserved built-in plugin ids', () => {
  it.each(manifests.map((manifest) => [manifest.id, manifest] as const))('refuses an external manifest with id %s', (id, manifest) => {
    const external = validateManifest({ ...manifest });
    expect(external.valid).toBe(false);
    expect(external.errors).toContain(`Plugin id "${id}" is reserved for a built-in plugin`);
    expect(validateBuiltinManifest(manifest).errors).toEqual([]);
  });

  it('lists exactly the ids of the built-in plugins', () => {
    expect([...RESERVED_BUILTIN_PLUGIN_IDS].sort()).toEqual(manifests.map(({ id }) => id).sort());
  });

  it('covers every built-in plugin folder, including ones a flag leaves out of the registry', () => {
    // Each built-in lives in a folder named after its id.
    const folders = readdirSync(__dirname, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && existsSync(path.join(__dirname, entry.name, 'manifest.ts')))
      .map((entry) => entry.name);
    expect(folders.sort()).toEqual([...RESERVED_BUILTIN_PLUGIN_IDS].sort());
  });
});
