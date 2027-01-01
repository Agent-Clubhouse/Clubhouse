/**
 * The vendored Framebriar SDK (src/main/vendor/framebriar) must match its pinned manifest:
 * nobody edits vendored files in place. Re-vendor with
 * `npm run framebriar:vendor -- ~/source/framebriar`; compare against upstream with
 * `npm run framebriar:check -- --from ~/source/framebriar`.
 */
import { describe, expect, it } from 'vitest';

describe('vendored Framebriar SDK', () => {
  it('matches the pinned manifest', async () => {
    const { checkLocal } = await import('./vendor-framebriar.mjs');
    const { manifest, problems } = checkLocal();
    expect(problems).toEqual([]);
    expect(manifest.repo).toBe('https://github.com/masra91/framebriar');
    expect(manifest.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(Object.keys(manifest.files)).toEqual(expect.arrayContaining([
      'adapters/node/index.mjs', 'adapters/browser/telemetry.mjs', 'adapters/browser/otel-exporter.mjs', 'src/protocol.mjs',
    ]));
  });

  it('reports an import that leaves the vendored set', async () => {
    const { unvendoredImports } = await import('./vendor-framebriar.mjs');
    const source = [
      "import {a} from './here.mjs';",
      "export {b} from '../browser/gone.mjs';",
      "const c = await import('../../src/lazy.mjs');",
      "import './effect.mjs';",
      "import http from 'node:http';",
    ].join('\n');
    expect(unvendoredImports('adapters/node/index.mjs', source, ['adapters/node/here.mjs'])).toEqual([
      'adapters/browser/gone.mjs', 'src/lazy.mjs', 'adapters/node/effect.mjs',
    ]);
  });
});
