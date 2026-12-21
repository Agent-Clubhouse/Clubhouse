#!/usr/bin/env node
/** Node 22.13+ (as scripts/profile-main-imports.mjs): strip types, with no npm loader or dependencies.
 * node scripts/annex-operations-schema.mjs [--check]
 * The imported source is pure and self-contained; app/server code is never loaded.
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { fileURLToPath } from 'node:url';

const source = new URL('../src/shared/annex-operations-contract.ts', import.meta.url);
const destination = new URL('../docs/contracts/annex-operations.schema.json', import.meta.url);
const javascript = stripTypeScriptTypes(readFileSync(source, 'utf8'), { mode: 'strip' });
const { buildAnnexOperationsSchema } = await import(`data:text/javascript,${encodeURIComponent(javascript)}`);
const expected = JSON.stringify(buildAnnexOperationsSchema(), null, 2) + '\n';
if (process.argv.includes('--check')) {
  if (!existsSync(destination) || readFileSync(destination, 'utf8') !== expected) {
    console.error('Annex operations schema is stale. Run npm run schema:annex-operations and commit docs/contracts/annex-operations.schema.json.');
    process.exitCode = 1;
  } else {
    console.log('Annex operations schema is current.');
  }
} else {
  mkdirSync(new URL('../docs/contracts/', import.meta.url), { recursive: true });
  writeFileSync(destination, expected);
  console.log(`Wrote ${fileURLToPath(destination)}`);
}
